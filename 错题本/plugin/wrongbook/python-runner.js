// 错题本插件 · Python 任务执行器（DESIGN §12 标准化的 Node↔Python 边界）
//
// 职责：把「跑一次 standardize.py」变成一个**可分类的失败**或一个**已校验的
// 结果对象**。这里不碰数据库、不决定 asset 状态、不发布文件 —— 那是
// standardize-service.js 的事。
//
// 六条必须守住的东西（每一条都对应一个真实会发生的故障）：
//
//  1. **参数数组化，绝不拼 shell**。文件名/路径里有中文、空格、括号、引号；
//     过 shell 就会分词或注入。execFile 的 args 数组绕过 shell 解析。
//  2. **stdout / stderr 有上限**。Python 若因 bug 打印巨量日志（或一个死循环
//     往 stdout 写），Node 侧不能跟着把内存吃穿。execFile 的 maxBuffer 会在
//     超限时杀掉子进程并报 ENOBUFS。
//  3. **超时必须真的杀掉进程**。execFile 的 timeout 会发 killSignal，但 Python
//     在 warp 大图时可能在 C 扩展里不响应 SIGTERM；用 SIGKILL 兜底。
//  4. **非零退出 / 坏 JSON / 形状不对要分开归类**。三种原因对应三种处理：
//     超时→PROCESS_TIMEOUT、非零退出→PROCESS_FAILED（带 Python 自己的错误码）、
//     形状不对→OUTPUT_INVALID（**绝不当成功**，因为下游要读 matrix 和四角写库）。
//  5. **诊断文本不进 last_error 的原文**。stderr 里可能有本机绝对路径；runner
//     只把错误码/一行摘要交出去，完整 stderr 放在 diagnostics 上仅供日志。
//  6. **Node 必须重新校验结果**，不能只信 Python 的 `ok:true` / `decision='ready'`。
//     Python 决定不了文件是否可发布、矩阵是否可用；一个 bug 让它输出 ready 但
//     零矩阵，下游会把一张黑图发布成 ready。

import { execFile } from 'node:child_process'

/** 任务失败分类 → 业务错误码。调用方按 code 决定 HTTP 状态与是否可重试。 */
export const RUNNER_ERROR_CODES = Object.freeze({
  /** 超过 60s 被 SIGKILL */
  PROCESS_TIMEOUT: 'PROCESS_TIMEOUT',
  /** 非零退出，或 Python 主动报 ok:false */
  PROCESS_FAILED: 'PROCESS_FAILED',
  /** stdout 不是合法 JSON / 不符合数据契约 / 输出超限 */
  OUTPUT_INVALID: 'OUTPUT_INVALID',
  /** 解释器或脚本不存在（配置错，不是任务错） */
  PYTHON_UNAVAILABLE: 'PYTHON_UNAVAILABLE',
})

/**
 * Python 任务失败。
 *
 * 刻意**不**把 stderr 原文放进 message：stderr 里可能含本机绝对路径
 * （Python 的 traceback 会带脚本路径）。原始文本放在 `diagnostics` 上，
 * 只供日志使用，调用方不得写进数据库。
 */
export class PythonTaskError extends Error {
  /**
   * @param {string} code RUNNER_ERROR_CODES 之一
   * @param {string} message 面向用户的中文说明（不含路径）
   * @param {{ pythonCode?: string|null, stderrTail?: string, stdoutTail?: string, exitCode?: number|null, timedOut?: boolean, reason?: string }} [diagnostics]
   */
  constructor(code, message, diagnostics = {}) {
    super(message)
    this.name = 'PythonTaskError'
    this.code = code
    /** Python 自己报告的 error.code（若有）；与 runner 的分类是两个层次 */
    this.pythonCode = diagnostics.pythonCode ?? null
    this.exitCode = diagnostics.exitCode ?? null
    this.timedOut = diagnostics.timedOut === true
    /** 契约校验失败时的具体原因（只进日志） */
    this.reason = diagnostics.reason ?? null
    /** 仅供日志的诊断尾巴（已截断），**不得落库、不得进 HTTP 响应** */
    this.diagnostics = diagnostics.stderrTail ?? ''
    this.stdoutTail = diagnostics.stdoutTail ?? ''
  }
}

/**
 * 取 stderr 的尾部若干字符作为诊断。
 *
 * 取尾部而不是头部：Python 的 traceback 最后一行是真正的异常类型与消息，
 * 头部反而是无关的 import 堆栈。截断到 2000 字符避免日志被单条任务撑爆。
 *
 * @param {string} text stderr 原文
 * @returns {string} 截断后的尾巴
 */
function tailOf(text) {
  const trimmed = String(text ?? '').trim()
  if (trimmed === '') return ''
  return trimmed.length <= 2000 ? trimmed : trimmed.slice(trimmed.length - 2000)
}

/**
 * 从一段文本里取第一行作为摘要。
 *
 * @param {string} text 候选文本
 * @returns {string} 一行摘要（裁到 200 字）
 */
function firstLine(text) {
  const line = String(text ?? '').split('\n', 1)[0].trim()
  return line.length <= 200 ? line : `${line.slice(0, 200)}…`
}

/**
 * 3×3 行列式（显式展开，不引第三方线性代数库）。
 *
 * @param {number[][]} matrix 3×3 数字矩阵
 * @returns {number} 行列式
 */
export function determinant3(matrix) {
  const [[a, b, c], [d, e, f], [g, h, i]] = matrix
  return a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)
}

const maxOf = (a, b) => (a > b ? a : b)

/**
 * 校验 Python 返回的结果对象形状。
 *
 * @param {any} result Python 的 stdout JSON
 * @param {{ standardizeMaxEdge: number, thumbnailMaxEdge: number }} options 上限
 * @returns {string|null} 通过返回 null，否则返回失败原因（面向日志）
 */
export function validateTaskResult(result, options) {
  const fail = (reason) => `结果不符合契约：${reason}`

  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return fail('顶层不是对象')
  }
  if (result.ok !== true) return fail('ok 不为 true')
  const ops = result.operations
  if (ops === null || typeof ops !== 'object' || Array.isArray(ops)) return fail('缺少 operations 对象')

  // ---- source ----
  const source = ops.source
  if (source === null || typeof source !== 'object') return fail('缺少 source')
  if (!Number.isInteger(source.origW) || source.origW <= 0) return fail('source.origW 无效')
  if (!Number.isInteger(source.origH) || source.origH <= 0) return fail('source.origH 无效')
  if (typeof source.coordinate_space !== 'string' || source.coordinate_space === '') {
    return fail('source.coordinate_space 缺失')
  }

  // ---- input.quad：四个点、原图像素、顺序 TL/TR/BR/BL ----
  const quad = ops.input?.quad
  if (!Array.isArray(quad) || quad.length !== 4) return fail('input.quad 必须是 4 个点')
  for (const point of quad) {
    if (!Array.isArray(point) || point.length !== 2) return fail('quad 的点必须是 [x, y]')
    const [x, y] = point
    if (!Number.isFinite(x) || !Number.isFinite(y)) return fail('quad 含非数')
    if (x < 0 || y < 0 || x > source.origW || y > source.origH) {
      return fail('quad 超出原图范围（四角必须基于原图像素）')
    }
  }
  // 顺时针：TL.x < TR.x、TR.y < BR.y、BL.x < BR.x、TL.y < BL.y。
  // 容差 1px 允许极小的透视抖动（正对拍摄时可能出现 -0.4）。
  const [tl, tr, br, bl] = quad
  if (!(tl[0] < tr[0] + 1 && tr[1] < br[1] + 1 && bl[0] < br[0] + 1 && tl[1] < bl[1] + 1)) {
    return fail('quad 不是 TL/TR/BR/BL 顺时针顺序')
  }

  // ---- homography：必须真的 3×3 且可逆 ----
  const homography = ops.homography
  if (homography === null || typeof homography !== 'object') return fail('缺少 homography')
  const matrix = homography.matrix
  if (!Array.isArray(matrix) || matrix.length !== 3) return fail('homography.matrix 必须是 3 行')
  for (const row of matrix) {
    if (!Array.isArray(row) || row.length !== 3) return fail('homography.matrix 每行必须 3 个元素')
    for (const value of row) {
      if (!Number.isFinite(value)) return fail('homography.matrix 含非数')
    }
  }
  if (Math.abs(determinant3(matrix)) < 1e-12) return fail('homography.matrix 退化（行列式接近 0）')

  // ---- output 尺寸 ----
  const output = ops.output
  if (output === null || typeof output !== 'object') return fail('缺少 output')
  if (!Number.isInteger(output.width) || output.width <= 0) return fail('output.width 无效')
  if (!Number.isInteger(output.height) || output.height <= 0) return fail('output.height 无效')
  if (homography.destination_width !== output.width) return fail('destination_width 与 output.width 不一致')
  if (homography.destination_height !== output.height) return fail('destination_height 与 output.height 不一致')
  if (output.upscaled === true) return fail('输出被放大（只缩不放）')
  if (maxOf(output.width, output.height) > options.standardizeMaxEdge * 1.0001) {
    return fail('standardized 长边超过配置上限')
  }

  // ---- rotation ----
  const rotation = ops.rotation
  if (rotation === null || typeof rotation !== 'object') return fail('缺少 rotation')
  if (![0, 1, 2, 3].includes(rotation.quarter_turns)) return fail('rotation.quarter_turns 无效')
  if (rotation.quarter_turns === 2) return fail('本步不判 180°，quarter_turns 不得为 2')
  if (typeof rotation.confidence !== 'number' || rotation.confidence < 0 || rotation.confidence > 1) {
    return fail('rotation.confidence 无效')
  }

  // ---- quality ----
  const quality = ops.quality
  if (quality === null || typeof quality !== 'object') return fail('缺少 quality')
  if (quality.decision !== 'ready' && quality.decision !== 'needs_review') {
    return fail('quality.decision 必须是 ready / needs_review')
  }
  if (!Array.isArray(quality.reason_codes)) return fail('quality.reason_codes 必须是数组')
  if (quality.decision === 'ready' && quality.reason_codes.length > 0) {
    return fail('quality.decision=ready 但带 reason_codes（自相矛盾）')
  }
  if (!Number.isInteger(quality.visible_edge_count) || quality.visible_edge_count < 0) {
    return fail('quality.visible_edge_count 无效')
  }

  // ---- edges：frame 边绝不能参与 warp ----
  if (!Array.isArray(ops.edges) || ops.edges.length !== 4) return fail('edges 必须是 4 条')
  for (const edge of ops.edges) {
    if (!['top', 'right', 'bottom', 'left'].includes(edge?.name)) return fail('edge.name 无效')
    if (!['visible', 'frame', 'unknown'].includes(edge?.visibility)) return fail('edge.visibility 无效')
    if (edge.visibility !== 'visible' && edge.used_for_warp === true) {
      return fail(`edge ${edge.name} 不是 visible 却用于 warp（frame 边不得外推）`)
    }
  }

  // ---- outputs：两个文件 ----
  const outputs = result.outputs
  if (outputs === null || typeof outputs !== 'object') return fail('缺少 outputs')
  for (const kind of ['standardized', 'thumbnail']) {
    const entry = outputs[kind]
    if (entry === null || typeof entry !== 'object') return fail(`outputs.${kind} 缺失`)
    if (typeof entry.path !== 'string' || entry.path === '') return fail(`outputs.${kind}.path 缺失`)
    if (!Number.isInteger(entry.width) || entry.width <= 0) return fail(`outputs.${kind}.width 无效`)
    if (!Number.isInteger(entry.height) || entry.height <= 0) return fail(`outputs.${kind}.height 无效`)
    if (entry.media_type !== 'image/jpeg') return fail(`outputs.${kind}.media_type 必须是 image/jpeg`)
  }
  if (outputs.standardized.width !== output.width || outputs.standardized.height !== output.height) {
    return fail('standardized 文件尺寸与 output 声明不一致')
  }
  if (maxOf(outputs.thumbnail.width, outputs.thumbnail.height) > options.thumbnailMaxEdge * 1.0001) {
    return fail('thumbnail 长边超过配置上限')
  }

  return null
}

/**
 * 跑一次 Python 标准化任务。
 *
 * 任务 JSON 经 **stdin** 传（不落临时文件）：既少一次磁盘往返，也避免在
 * work_dir 里留一个含绝对路径的明文任务文件。脚本也支持 argv[1]（便于人工
 * 复现），但 runner 走 stdin。
 *
 * @param {{
 *   pythonPath: string,
 *   scriptPath: string,
 *   task: object,
 *   timeoutMs: number,
 *   maxOutputBytes: number,
 *   standardizeMaxEdge: number,
 *   thumbnailMaxEdge: number,
 * }} options 执行参数
 * @returns {Promise<{operations: object, outputs: object, stderr: string}>} 已校验的结果
 */
export async function runStandardizeTask(options) {
  const {
    pythonPath,
    scriptPath,
    task,
    timeoutMs,
    maxOutputBytes,
    standardizeMaxEdge,
    thumbnailMaxEdge,
  } = options

  const run = await new Promise((resolve) => {
    const child = execFile(
      pythonPath,
      [scriptPath],
      {
        timeout: timeoutMs,
        // SIGKILL 兜底：Python 在 C 扩展（warp/encode）里可能不响应 SIGTERM，
        // 只用 SIGTERM 会让「60 秒超时」变成「挂到天荒地老」。
        killSignal: 'SIGKILL',
        maxBuffer: maxOutputBytes,
        encoding: 'utf8',
        windowsHide: true,
        env: {
          ...process.env,
          // 显式 UTF-8：中文路径与中文错误消息不能靠 locale 碰运气
          PYTHONIOENCODING: 'utf-8',
          PYTHONUNBUFFERED: '1',
        },
      },
      (error, childStdout, childStderr) => {
        resolve({
          error: error ?? null,
          stdout: String(childStdout ?? ''),
          stderr: String(childStderr ?? ''),
        })
      },
    )
    // 子进程 stdin 写完后必须 end()，否则 Python 的 sys.stdin.read() 会一直等
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(task), 'utf8')
  })

  const { error, stdout, stderr } = run
  const stderrTail = tailOf(stderr)

  // =========================================================================
  // 第 1 段：进程层面能确定失败的，先分类。
  //
  // 「非零退出」**不**在这里立刻抛：Python 故意在非零退出的同时把结构化
  // 错误 JSON 写到 stdout（见脚本 main()），先解析它才能拿到 Python 自己的
  // 错误码（例如 DETECTION_FAILED 与 SOURCE_UNREADABLE 的对策完全不同）。
  // 所以这里只处理「连 stdout 都不可能存在」的三种：超时、起不来、输出超限。
  // =========================================================================
  if (error !== null) {
    const signal = typeof error.signal === 'string' ? error.signal : null
    const codeText = typeof error.code === 'string' ? error.code : null
    if (signal === 'SIGKILL' || error.killed === true) {
      throw new PythonTaskError(RUNNER_ERROR_CODES.PROCESS_TIMEOUT, '标准化超时，请稍后重试', {
        timedOut: true,
        exitCode: null,
        stderrTail,
      })
    }
    if (codeText === 'ENOENT') {
      throw new PythonTaskError(
        RUNNER_ERROR_CODES.PYTHON_UNAVAILABLE,
        '标准化运行环境不可用（Python 解释器或脚本不存在）',
        { stderrTail },
      )
    }
    if (codeText === 'ENOBUFS' || codeText === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new PythonTaskError(RUNNER_ERROR_CODES.OUTPUT_INVALID, '标准化输出过大，已中止', {
        stderrTail,
      })
    }
  }

  // =========================================================================
  // 第 2 段：解析 stdout。必须恰好一个 JSON 对象。
  // =========================================================================
  const text = stdout.trim()
  let parsed = null
  let parseError = null
  if (text !== '') {
    try {
      parsed = JSON.parse(text)
    } catch (parseFailure) {
      parseError = parseFailure
    }
  }

  const exitCode = error === null ? 0 : typeof error.code === 'number' ? error.code : null

  if (parsed === null) {
    // 非零退出且 stdout 不是 JSON：Python 崩了（traceback 只到 stderr）
    if (error !== null) {
      throw new PythonTaskError(RUNNER_ERROR_CODES.PROCESS_FAILED, '标准化处理失败', {
        exitCode,
        stderrTail,
        stdoutTail: text.slice(0, 500),
      })
    }
    // 退出码 0 但没有可解析的输出：协议被破坏，绝不能当成功
    throw new PythonTaskError(
      RUNNER_ERROR_CODES.OUTPUT_INVALID,
      parseError === null ? '标准化没有输出结果' : '标准化输出不是合法 JSON',
      { exitCode, stderrTail, stdoutTail: text.slice(0, 500), reason: parseError?.message ?? null },
    )
  }

  // =========================================================================
  // 第 3 段：Python 主动报 ok:false（正常路径，带错误码）
  // =========================================================================
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PythonTaskError(RUNNER_ERROR_CODES.OUTPUT_INVALID, '标准化输出不是对象', {
      exitCode,
      stderrTail,
      reason: Array.isArray(parsed) ? 'arr' : typeof parsed,
    })
  }
  if (parsed.ok === false) {
    const pythonCode = typeof parsed.error?.code === 'string' ? parsed.error.code : null
    throw new PythonTaskError(
      RUNNER_ERROR_CODES.PROCESS_FAILED,
      pythonCode === null ? '标准化处理失败' : firstLine(parsed.error?.message ?? '标准化处理失败'),
      { pythonCode, exitCode, stderrTail },
    )
  }

  // 退出码非零但 ok=true：协议被破坏（Python 不该这样），不信它的内容
  if (error !== null) {
    throw new PythonTaskError(RUNNER_ERROR_CODES.PROCESS_FAILED, '标准化处理失败', {
      exitCode,
      stderrTail,
    })
  }

  // =========================================================================
  // 第 4 段：契约校验。Node 必须自己查，只信 ok:true 是不够的。
  // =========================================================================
  const reason = validateTaskResult(parsed, { standardizeMaxEdge, thumbnailMaxEdge })
  if (reason !== null) {
    throw new PythonTaskError(RUNNER_ERROR_CODES.OUTPUT_INVALID, '标准化输出不符合数据契约', {
      exitCode,
      stderrTail,
      reason,
    })
  }

  return { operations: parsed.operations, outputs: parsed.outputs, stderr: stderrTail }
}
