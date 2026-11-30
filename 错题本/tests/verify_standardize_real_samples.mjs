// 第 6 步 · 真实样本端到端验证（真原件 → 真 Python → 真派生图）
//
// 与 verify_standardize_service.mjs 的分工：
//  · service 测试用可注入的假 runner 验证 Node 的编排、事务、发布与状态机；
//  · 本文件用**真实的 9 张手机照片 + 真实的 Python 脚本**，验证「整条链路在
//    真实输入上成立」——包括 CV 能不能真的找到纸面、warp 出来的图是不是正的、
//    派生图是不是真的可读。
//
// 为什么这里不做「第 N 张必须转 90°」的硬编码断言：
//   1–8 张横躺需逆时针 90°、第 9 张不转，那是**这批样本的真值**，不是产品规则。
//   把真值写成断言会让算法「只要猜对这批就永远绿」，而换一批照片（不同拍摄
//   方向）就立刻失效 —— 那不是回归网，是过拟合的记忆。
//   所以这里断言的是**方向上的方向**：旋转决定必须来自文字投影（basis 字段），
//   且**统计上**与真值一致（≥ 8/9），并把这个统计数字打印出来供人复核。
//
// 用法：
//   node tests/verify_standardize_real_samples.mjs
//   REAL_SAMPLE_DIR=/path/to/photos node tests/verify_standardize_real_samples.mjs
//
// 样本不存在时**跳过而不是失败**：这个脚本依赖用户本机的真实照片，不该因为
// 换一台机器就红灯。

import childProcess, { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { createReporter } from './lib/strict-mock.mjs'

const run = promisify(execFile)

/**
 * 用 stdin 喂一段文本给子进程，返回 {stdout, stderr}。
 *
 * 为什么不用 promisify(execFile) 的 input 选项：那个选项要求子进程自己读
 * stdin 并很快退出，而这里还要设置超时与输出上限。手写 spawn 能同时表达
 * 「写 stdin → 关 stdin → 等 exit → 收集输出」，也不会像 `tee` 那样挂住。
 *
 * @param {string} command 可执行文件
 * @param {string[]} args 参数数组（不经过 shell）
 * @param {string} input stdin 内容
 * @param {number} timeoutMs 超时
 * @returns {Promise<{stdout: string, stderr: string}>} 输出
 */
function runWithStdin(command, args, input, timeoutMs) {
  return new Promise((resolve, reject) => {
    const { spawn } = childProcess
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      const error = new Error(`超时（${timeoutMs}ms）`)
      error.exitCode = null
      error.stderr = stderr
      reject(error)
    }, timeoutMs)

    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0) {
        resolve({ stdout, stderr })
        return
      }
      const error = new Error(`退出码 ${code}`)
      error.exitCode = code
      error.stdout = stdout
      error.stderr = stderr
      reject(error)
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input, 'utf8')
  })
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '../plugin/wrongbook')
const PYTHON = process.env.WRONGBOOK_PYTHON ?? `${process.env.HOME}/work/common/.venv/bin/python`
const SCRIPT = path.join(PLUGIN, 'python', 'standardize.py')
const SAMPLE_DIR = process.env.REAL_SAMPLE_DIR ?? '/mnt/c/Users/Think/Pictures/错题本照片/数学/一年级上'

const { check, finish } = createReporter()

// ---------------------------------------------------------------------------
// 前置检查
// ---------------------------------------------------------------------------

if (!existsSync(PYTHON)) {
  console.log(`SKIP  未找到 Python 解释器：${PYTHON}`)
  console.log('      设置 WRONGBOOK_PYTHON=/path/to/python 后重试')
  process.exit(0)
}
if (!existsSync(SCRIPT)) {
  console.log(`FAIL  标准化脚本不存在：${SCRIPT}`)
  process.exit(1)
}
if (!existsSync(SAMPLE_DIR)) {
  console.log(`SKIP  真实样本目录不存在：${SAMPLE_DIR}`)
  console.log('      设置 REAL_SAMPLE_DIR=/path/to/photos 后重试')
  process.exit(0)
}

const samples = readdirSync(SAMPLE_DIR)
  .filter((name) => /\.(jpe?g|png)$/i.test(name))
  .sort()
  .map((name) => path.join(SAMPLE_DIR, name))

if (samples.length < 3) {
  console.log(`SKIP  真实样本不足 3 张（实际 ${samples.length} 张）`)
  process.exit(0)
}

console.log(`样本目录：${SAMPLE_DIR}`)
console.log(`样本数：${samples.length}（只用前 9 张）`)
console.log(`Python：${PYTHON}`)
console.log('')

/**
 * 这批样本已知的真值（方向）。
 *
 * 来源：docs/research/corner-detection-vlm-eval.md §四「朝向判断：可靠」，
 * 以及 standardization-prototype.md。1–8 张横躺需逆时针 90°，第 9 张不转。
 *
 * **只用于统计核对**（打印 9 张里对几张），不用来驱动产品判断。
 * 产品必须只根据像素说话；这条真值在这里是「体检指标」，不是规则。
 */
const KNOWN_DIRECTION_TRUTH = {
  1: 1, 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 7: 1, 8: 1, 9: 0,
}

const workRoot = mkdtempSync(path.join(tmpdir(), 'wb-real-'))
const records = []

try {
  const targets = samples.slice(0, 9)

  // ---- 1. 逐张真实跑一遍 Python ----
  for (let index = 0; index < targets.length; index += 1) {
    const pageNumber = index + 1
    const source = targets[index]
    const workDir = path.join(workRoot, `p${pageNumber}`)
    const beforeDigest = createHash('sha256').update(readFileSync(source)).digest('hex')
    const beforeStat = statSync(source)

    let parsed = null
    let stderr = ''
    let exitCode = 0
    try {
      // 任务 JSON 走 **stdin**（脚本支持两种入口）。
      // 不落临时任务文件：既能少一次磁盘往返，也顺带验证了 stdin 入口。
      const task = JSON.stringify({
        source_path: source,
        work_dir: workDir,
        standardized_max_edge: 2560,
        thumbnail_max_edge: 640,
        jpeg_quality: 92,
      })
      const outcome = await runWithStdin(PYTHON, [SCRIPT], task, 120000)
      parsed = JSON.parse(outcome.stdout)
    } catch (error) {
      exitCode = typeof error.exitCode === 'number' ? error.exitCode : 1
      stderr = String(error.stderr ?? error.message ?? '')
    }

    const afterDigest = createHash('sha256').update(readFileSync(source)).digest('hex')
    const afterStat = statSync(source)

    records.push({
      pageNumber,
      source,
      parsed,
      exitCode,
      stderr,
      // 原件不可变，逐张核对
      originalUnchanged: beforeDigest === afterDigest && beforeStat.size === afterStat.size,
      workDir,
    })
  }

  // ---- 2. 每一张都必须成功（真实样本必须全部能被处理）----
  const failures = records.filter((record) => record.parsed?.ok !== true)
  check(
    `${records.length} 张真实照片全部成功处理`,
    failures.length === 0,
    failures.map((record) => `第${record.pageNumber}张: ${record.stderr.split('\n')[0]}`).join(' | '),
  )

  // 后续断言只针对成功的那些
  const ok = records.filter((record) => record.parsed?.ok === true)

  // ---- 3. 数据契约（每张）----
  check(
    '每张都返回完整 operations（顶层键齐全）',
    ok.every((record) => {
      const ops = record.parsed.operations
      return (
        ops !== null &&
        typeof ops === 'object' &&
        ['schema_version', 'algorithm', 'source', 'input', 'edges', 'homography', 'rotation', 'output', 'quality', 'review', 'created_with'].every(
          (key) => key in ops,
        )
      )
    }),
    ok.map((record) => record.pageNumber).join(','),
  )

  check(
    '每张的 algorithm 都是 lab-a-ransac-v1',
    ok.every((record) => record.parsed.operations.algorithm === 'lab-a-ransac-v1'),
    (ok.find((record) => record.parsed.operations.algorithm !== 'lab-a-ransac-v1')?.parsed?.operations?.algorithm) ?? '',
  )

  check(
    '每张都是恰好 4 条边，且 visibility 合法',
    ok.every((record) => {
      const edges = record.parsed.operations.edges
      return (
        Array.isArray(edges) &&
        edges.length === 4 &&
        edges.every((edge) => ['visible', 'frame', 'unknown'].includes(edge.visibility))
      )
    }),
    '',
  )

  // ---- 4. 硬约束：frame 边绝不参与 warp ----
  check(
    '所有 frame 边 used_for_warp=false（贴画框的边绝不被当成纸边外推）',
    ok.every((record) =>
      record.parsed.operations.edges
        .filter((edge) => edge.visibility === 'frame')
        .every((edge) => edge.used_for_warp === false),
    ),
    ok
      .filter((record) =>
        record.parsed.operations.edges.some((edge) => edge.visibility === 'frame' && edge.used_for_warp === true),
      )
      .map((record) => record.pageNumber)
      .join(','),
  )

  // ---- 5. 四角基于原图像素 ----
  check(
    '四角都在原图范围内（基于原图像素，不是检测画布坐标）',
    ok.every((record) => {
      const { quad, } = record.parsed.operations.input
      const { origW, origH } = record.parsed.operations.source
      return quad.every(
        ([x, y]) => x >= 0 && y >= 0 && x <= origW && y <= origH,
      )
    }),
    ok
      .filter((record) => {
        const { quad } = record.parsed.operations.input
        const { origW, origH } = record.parsed.operations.source
        return !quad.every(([x, y]) => x >= 0 && y >= 0 && x <= origW && y <= origH)
      })
      .map((record) => record.pageNumber)
      .join(','),
  )

  check(
    '四角顺序是 TL/TR/BR/BL 顺时针',
    ok.every((record) => {
      const [tl, tr, br, bl] = record.parsed.operations.input.quad
      return tl[0] < tr[0] + 1 && tr[1] < br[1] + 1 && bl[0] < br[0] + 1 && tl[1] < bl[1] + 1
    }),
    '',
  )

  // ---- 6. 矩阵：3×3、非退化、能把四角映射到输出矩形四角 ----
  check(
    '每张都有 3×3 且非退化的 homography',
    ok.every((record) => {
      const matrix = record.parsed.operations.homography.matrix
      if (!Array.isArray(matrix) || matrix.length !== 3) return false
      if (!matrix.every((row) => Array.isArray(row) && row.length === 3)) return false
      const [[a, b, c], [d, e, f], [g, h, i]] = matrix
      const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)
      return Math.abs(det) > 1e-12
    }),
    '',
  )

  // 矩阵把四角映射到输出矩形的**四个角**（顺序随旋转而变）。
  //
  // 为什么按「集合」比对而不是按固定顺序：quarter_turns=1 时最终矩阵**包含**
  // 旋转，于是 TL 会被映射到 (0, h-1)、TR 到 (0, 0)……顺序整体转了一位。
  // 这不是缺陷，正是「矩阵必须包含旋转」这条要求的可见证据 —— 若按固定
  // 顺序断言，反而会把正确实现判成失败。
  //
  // 按集合比对仍然是强断言：它同时能抓住「矩阵漏了旋转后的缩放」「四角顺序
  // 错位导致画面镜像」以及「矩阵退化」这三类真缺陷。
  check(
    '矩阵把原图四角映射到输出矩形的四个角（顺序随旋转变化，按集合比对）',
    ok.every((record) => {
      const ops = record.parsed.operations
      const matrix = ops.homography.matrix
      const width = ops.homography.destination_width
      const height = ops.homography.destination_height
      const expected = [
        [0, 0],
        [width - 1, 0],
        [width - 1, height - 1],
        [0, height - 1],
      ]
      const tolerance = Math.max(width, height) * 0.01
      const remaining = expected.map((point) => [...point])
      for (const [x, y] of ops.input.quad) {
        const vector = [
          matrix[0][0] * x + matrix[0][1] * y + matrix[0][2],
          matrix[1][0] * x + matrix[1][1] * y + matrix[1][2],
          matrix[2][0] * x + matrix[2][1] * y + matrix[2][2],
        ]
        if (Math.abs(vector[2]) < 1e-12) return false
        const gotX = vector[0] / vector[2]
        const gotY = vector[1] / vector[2]
        const index = remaining.findIndex(
          ([wantX, wantY]) => Math.hypot(gotX - wantX, gotY - wantY) <= tolerance,
        )
        if (index < 0) return false
        remaining.splice(index, 1)
      }
      return remaining.length === 0
    }),
    '',
  )

  // ---- 7. 长边约束 + 不放大 ----
  check(
    '每张输出长边 <= 2560 且 upscaled=false（只缩不放）',
    ok.every((record) => {
      const output = record.parsed.operations.output
      return Math.max(output.width, output.height) <= 2560 && output.upscaled === false
    }),
    ok
      .map((record) => {
        const output = record.parsed.operations.output
        return `${record.pageNumber}:${output.width}x${output.height}`
      })
      .join(' '),
  )

  // ---- 8. 比例由四边形决定（不是 A4/B5 常量）----
  check(
    '输出比例由 quad 边长决定（四角旋转后倒置），不是固定的 A4/B5',
    ok.every((record) => {
      const ops = record.parsed.operations
      const [tl, tr, br, bl] = ops.input.quad
      const quadWidth = Math.max(
        Math.hypot(tr[0] - tl[0], tr[1] - tl[1]),
        Math.hypot(br[0] - bl[0], br[1] - bl[1]),
      )
      const quadHeight = Math.max(
        Math.hypot(bl[0] - tl[0], bl[1] - tl[1]),
        Math.hypot(br[0] - tr[0], br[1] - tr[1]),
      )
      // 旋转 90° 会把宽高对调：这是「输出比例由四边形决定」的一部分，
      // 不是「按 A4 拉伸」。所以按 quarter_turns 决定该比 quadAspect 还是
      // 它的倒数。
      const quarterTurns = ops.rotation.quarter_turns
      const expectedAspect =
        quarterTurns === 1 || quarterTurns === 3 ? quadHeight / quadWidth : quadWidth / quadHeight
      const outAspect = ops.output.width / ops.output.height
      const closeToQuad = Math.abs(expectedAspect - outAspect) <= 0.03
      // 也不能碰巧等于「恰好 A4 或 B5」（无论正放还是转 90°）
      const isPaperConstant =
        Math.abs(outAspect - 297 / 210) < 0.002 ||
        Math.abs(outAspect - 210 / 297) < 0.002 ||
        Math.abs(outAspect - 257 / 182) < 0.002 ||
        Math.abs(outAspect - 182 / 257) < 0.002
      return closeToQuad && !isPaperConstant
    }),
    ok
      .map((record) => {
        const ops = record.parsed.operations
        return `${record.pageNumber}:${(ops.output.width / ops.output.height).toFixed(3)}`
      })
      .join(' '),
  )

  // ---- 9. 方向：只判 0/90，且必须来自文字投影 ----
  check(
    '每张的 quarter_turns ∈ {0,1}（本步不判 180°）',
    ok.every((record) => [0, 1].includes(record.parsed.operations.rotation.quarter_turns)),
    '',
  )

  check(
    '每张的旋转依据都是文字投影（basis 字段），不是硬编码',
    ok.every((record) => {
      const basis = record.parsed.operations.rotation.basis
      return typeof basis === 'string' && basis.startsWith('text-row-projection-')
    }),
    JSON.stringify(ok.map((record) => record.parsed.operations.rotation.basis)),
  )

  // ---- 10. 质量判据：decision 只有两个值，且与 reason_codes 自洽 ----
  check(
    '每张的 quality.decision ∈ {ready, needs_review} 且与 reason_codes 自洽',
    ok.every((record) => {
      const quality = record.parsed.operations.quality
      if (!['ready', 'needs_review'].includes(quality.decision)) return false
      // 有 reason_codes 就必须 needs_review
      if (quality.reason_codes.length > 0 && quality.decision !== 'needs_review') return false
      return true
    }),
    '',
  )

  check(
    '每张都记录了 visible_edge_count / frame_edge_count / paper_area_ratio',
    ok.every((record) => {
      const quality = record.parsed.operations.quality
      return (
        Number.isInteger(quality.visible_edge_count) &&
        Number.isInteger(quality.frame_edge_count) &&
        typeof quality.paper_area_ratio === 'number'
      )
    }),
    '',
  )

  // ---- 11. 派生图：真实可解码、尺寸与声明一致 ----
  check(
    '每张的 standardized.jpg 真实存在且能被解码（尺寸与声明一致）',
    await (async () => {
      for (const record of ok) {
        const output = record.parsed.outputs.standardized
        if (!existsSync(output.path)) return false
        const probe = await run('identify', ['-format', '%w %h', output.path]).catch(() => null)
        if (probe === null) return false
        const [width, height] = probe.stdout.trim().split(/\s+/).map(Number)
        if (width !== output.width || height !== output.height) return false
      }
      return true
    })(),
    '',
  )

  check(
    '每张的 thumbnail.jpg 真实存在、长边 <= 640',
    await (async () => {
      for (const record of ok) {
        const output = record.parsed.outputs.thumbnail
        if (!existsSync(output.path)) return false
        const probe = await run('identify', ['-format', '%w %h', output.path]).catch(() => null)
        if (probe === null) return false
        const [width, height] = probe.stdout.trim().split(/\s+/).map(Number)
        if (Math.max(width, height) > 640) return false
      }
      return true
    })(),
    '',
  )

  // ---- 12. JPEG 质量：派生图比同质量 PNG 小，但比强压缩版本大（说明 92 + 4:4:4）----
  check(
    '派生图是 JPEG 且体积合理（不是被过度压缩成几十 KB）',
    ok.every((record) => {
      const output = record.parsed.outputs.standardized
      const bytes = statSync(output.path).size
      // 2560 长边的练习页扫描件，质量 92 + 4:4:4 通常在 150 KB 以上；
      // 低于 50 KB 说明色度被砍或质量被降级（那就是「人读不清铅笔字」）。
      return output.media_type === 'image/jpeg' && bytes > 50000
    }),
    ok
      .map((record) => `${record.pageNumber}:${Math.round(statSync(record.parsed.outputs.standardized.path).size / 1024)}KB`)
      .join(' '),
  )

  // ---- 13. 原件不可变（逐张）----
  check(
    '所有原件在真实处理前后 SHA-256 / 字节数完全不变',
    records.every((record) => record.originalUnchanged),
    records.filter((record) => !record.originalUnchanged).map((record) => record.pageNumber).join(','),
  )

  // ---- 14. 方向真值的统计核对（不是硬编码断言）----
  const directionRows = ok.map((record) => {
    const truth = KNOWN_DIRECTION_TRUTH[record.pageNumber]
    const actual = record.parsed.operations.rotation.quarter_turns
    return {
      page: record.pageNumber,
      truth,
      actual,
      match: truth === undefined ? null : truth === actual,
    }
  })
  const comparable = directionRows.filter((row) => row.match !== null)
  const matches = comparable.filter((row) => row.match).length

  console.log('')
  console.log('方向统计（真值仅用于体检，不驱动产品判断）：')
  for (const row of directionRows) {
    console.log(
      `  第 ${row.page} 张：判定 ${row.actual === 1 ? '逆时针 90°' : '不转'}，` +
        `真值 ${row.truth === 1 ? '逆时针 90°' : '不转'} → ${row.match ? 'OK' : 'MISMATCH'}`,
    )
  }
  console.log(`  合计 ${matches}/${comparable.length}`)
  console.log('')

  check(
    `方向判定与已知真值统计一致（>= 8/${comparable.length}）`,
    matches >= Math.max(1, comparable.length - 1),
    `${matches}/${comparable.length}`,
  )

  // ---- 15. 质量分布打印（供人复核，不做断言）----
  console.log('质量判定分布：')
  for (const record of ok) {
    const quality = record.parsed.operations.quality
    const output = record.parsed.operations.output
    console.log(
      `  第 ${record.pageNumber} 张：${quality.decision} score=${quality.score} ` +
        `可见边=${quality.visible_edge_count} 贴框边=${quality.frame_edge_count} ` +
        `纸面占比=${(quality.paper_area_ratio * 100).toFixed(1)}% ` +
        `输出=${output.width}x${output.height} ` +
        (quality.reason_codes.length > 0 ? `[${quality.reason_codes.join(',')}]` : ''),
    )
  }
  console.log('')

  check(
    '每张的纸面占比都 > 15%（真实样本里纸张都占画面大部分）',
    ok.every((record) => record.parsed.operations.quality.paper_area_ratio > 0.15),
    ok.map((record) => record.parsed.operations.quality.paper_area_ratio.toFixed(3)).join(' '),
  )

  check(
    '每张至少有 1 条可见纸边（否则等于完全靠画框裁切）',
    ok.every((record) => record.parsed.operations.quality.visible_edge_count >= 1),
    ok.map((record) => record.parsed.operations.quality.visible_edge_count).join(' '),
  )
} finally {
  rmSync(workRoot, { recursive: true, force: true })
}

const ok = finish()
process.exit(ok ? 0 : 1)
