// 第 6 步 · 标准化服务验证（后端最小闭环）
//
// 覆盖范围（DESIGN §10.3 / §12 / §12.1 / §12.2 的 Host 侧）
// ------------------------------------------------------------
//  · 状态机：generating → ready（两个 asset 一起）；ready 是终态
//  · 预约：同事务插 transform(version=max+1) + 两个 generating asset
//  · 复用：已 ready 且非 force → 不重复处理；force → 新增版本，旧版本不动
//  · busy：同 Capture 有活跃任务 → STANDARDIZATION_BUSY(409)
//  · needs_review：两张图都生成成功**也绝不写 ready**，asset failed +
//    `NEEDS_REVIEW:<原因>`，transform 保留诊断
//  · 技术失败：asset failed + 错误码（超时 / 非零退出 / 输出不合契约）
//  · 发布：临时目录 rename 到最终路径、发布前目标必须存在性检查、
//    第二张失败不留「一张 ready 一张 failed」的半完成版本、旧文件不删
//  · 原件不可变：处理前后 SHA-256 / 字节数 / mtime 完全不变
//  · 路径：DB 只存 POSIX 相对路径、读取做 lexical + realpath 双重 containment
//  · pages.status 保持原值（标准化成功绝不设 organized）
//
// Python 用**可注入的 runner**（`overrides.runTask`）：这里测的是 Node 的编排、
// 事务与文件语义，Python 的 CV 行为由 verify_standardize_python.py 覆盖。
// runner 会写**真实的 JPEG 文件**到 work_dir，这样 inspectOutputs / publish
// 走的是真正解码与真 rename，而不是「假装有文件」。

import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

import { createReporter } from './lib/strict-mock.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '../plugin/wrongbook')

const { check, finish } = createReporter()

const {
  StandardizeService,
  StandardizeError,
  buildAssetRelativePath,
} = await import(`${PLUGIN}/standardize-service.js`)
const { PythonTaskError, RUNNER_ERROR_CODES, validateTaskResult } = await import(`${PLUGIN}/python-runner.js`)

// ---------------------------------------------------------------------------
// 假数据库：captures / page_transforms / image_assets + 事务
// ---------------------------------------------------------------------------

/**
 * 建一个只实现「标准化用到的那些 SQL」的内存数据库。
 *
 * 设计原则与项目里其他 mock 一致：**复刻约束，不复刻 PostgreSQL**，
 * 且未预期的 SQL 一律抛错（不静默返回空）。
 *
 * 复刻的约束：
 *   · page_transforms (page_id, version) 唯一
 *   · page_transforms 的 page_id / source_capture_id 非空
 *   · image_assets 的 (transform_id, kind) 唯一
 *   · image_assets ready 必须四列齐全（storage_path/media_type/byte_size/width/height/sha256）
 *   · image_assets 状态机：generating→ready/failed、failed→generating；ready 是终态
 *   · storage_path 唯一（NULL 不参与）
 *   · BEGIN/COMMIT/ROLLBACK：回滚丢弃本次事务的全部写入
 */
function createMockDb({ captures = [] } = {}) {
  const db = {
    captures: new Map(captures.map((row) => [row.id, { ...row }])),
    transforms: new Map(),
    assets: new Map(),
    log: [],
  }
  let counter = 0
  /**
   * 造一个**合法 UUID** 形状的 id。
   *
   * 必须是真 UUID：requireUuid 在服务层每个入口校验格式，mock 用 `tr-0001`
   * 这种字符串会让「未知 id → 404」这类用例在参数校验就失败，测不到真正的分支。
   */
  const nextId = () => {
    counter += 1
    return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`
  }
  /** 测试里显式指定的固定 id（同样是合法 UUID）。 */
  const fixedId = (n) => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`

  /**
   * mock 的「数据库时钟」。
   *
   * 真实实现用 SQL 的 `now()` 计算 `age_ms`。测试必须能**把某一行的
   * updated_at 推到过去**来模拟「Host 崩溃留下的陈旧 generating」，因此
   * 这里把 now 做成可注入的：`db.dbNow()` 默认返回真实时间，用例可以覆盖。
   */
  db.dbNow = () => new Date()

  /**
   * 给 asset 行补上 `age_ms`（复刻 SQL 里的 `now() - updated_at`）。
   *
   * 非 Date 的 updated_at（手写夹具可能给字符串）按 null 处理 —— 与服务层
   * 「缺 age_ms 就不算陈旧」的保守口径一致。
   */
  function withAge(row) {
    const stamp = row.updated_at instanceof Date ? row.updated_at.getTime() : null
    const age = stamp === null ? null : Math.round(db.dbNow().getTime() - stamp)
    return { ...row, age_ms: age }
  }

  /** 事务 overlay：写入先到这里，COMMIT 时合并进 db。 */
  function makeTx() {
    const overlay = { transforms: new Map(), assets: new Map() }
    /** 已执行但未提交的 advisory lock（本 mock 不需要真锁） */
    let finished = false

    const readTransform = (id) => overlay.transforms.get(id) ?? db.transforms.get(id)
    const readAsset = (id) => overlay.assets.get(id) ?? db.assets.get(id)

    const client = {
      get finished() {
        return finished
      },
      async query(sql, params = []) {
        const text = String(sql).replace(/\s+/g, ' ').trim()

        if (/^begin$/i.test(text)) return { rows: [], rowCount: 0, command: 'BEGIN' }
        if (/^commit$/i.test(text)) {
          if (finished) return { rows: [], rowCount: 0, command: 'COMMIT' }
          finished = true
          for (const [key, value] of overlay.transforms) db.transforms.set(key, value)
          for (const [key, value] of overlay.assets) db.assets.set(key, value)
          return { rows: [], rowCount: 0, command: 'COMMIT' }
        }
        if (/^rollback$/i.test(text)) {
          if (finished) return { rows: [], rowCount: 0, command: 'ROLLBACK' }
          finished = true
          overlay.transforms.clear()
          overlay.assets.clear()
          return { rows: [], rowCount: 0, command: 'ROLLBACK' }
        }

        // ---- advisory lock（版本分配的串行化点）----
        if (/^select pg_advisory_xact_lock/i.test(text)) {
          return { rows: [{ pg_advisory_xact_lock: null }], rowCount: 1 }
        }

        // ---- 锁 Capture ----
        if (/^select id, page_id, status, original_path/i.test(text) && /from app\.captures/i.test(text)) {
          const row = db.captures.get(params[0])
          return row === undefined ? { rows: [], rowCount: 0 } : { rows: [{ ...row }], rowCount: 1 }
        }

        // ---- 最新 transform ----
        if (/from app\.page_transforms where source_capture_id = \$1/i.test(text)) {
          const all = [...db.transforms.values(), ...overlay.transforms.values()]
            .filter((row) => row.source_capture_id === params[0])
            .sort((left, right) => right.version - left.version)
          return all.length === 0 ? { rows: [], rowCount: 0 } : { rows: [{ ...all[0] }], rowCount: 1 }
        }

        // ---- 某 transform 的 asset ----
        // 复刻 `age_ms`：真实实现用 SQL 的 `now() - updated_at`，这里用同一个
        // 「数据库时钟」替身，保证陈旧判定测的是 DB 时间语义而不是进程内时钟。
        if (/from app\.image_assets where transform_id = \$1/i.test(text)) {
          const all = [...db.assets.values(), ...overlay.assets.values()]
            .filter((row) => row.transform_id === params[0])
            .sort((left, right) => String(left.kind).localeCompare(String(right.kind)))
          return { rows: all.map((row) => withAge(row)), rowCount: all.length }
        }

        // ---- max(version)+1 ----
        if (/select coalesce\(max\(version\), 0\) \+ 1 as next_version/i.test(text)) {
          const versions = [...db.transforms.values(), ...overlay.transforms.values()]
            .filter((row) => row.page_id === params[0])
            .map((row) => row.version)
          return { rows: [{ next_version: (versions.length === 0 ? 0 : Math.max(...versions)) + 1 }], rowCount: 1 }
        }

        // ---- INSERT page_transforms ----
        if (/^insert into app\.page_transforms/i.test(text)) {
          const [pageId, sourceCaptureId, version, operationsJson] = params
          if (pageId === null || pageId === undefined) {
            throw constraintError('23502', 'page_id', 'page_transforms.page_id 不能为空')
          }
          const clash = [...db.transforms.values(), ...overlay.transforms.values()].some(
            (row) => row.page_id === pageId && row.version === version,
          )
          if (clash) {
            throw constraintError('23505', 'uq_page_transforms_page_id_version', '版本号重复')
          }
          const id = nextId()
          const row = {
            id,
            page_id: pageId,
            source_capture_id: sourceCaptureId,
            version,
            operations_json: JSON.parse(String(operationsJson)),
            created_at: new Date(),
          }
          overlay.transforms.set(id, row)
          return { rows: [{ ...row }], rowCount: 1 }
        }

        // ---- INSERT image_assets ----
        if (/^insert into app\.image_assets/i.test(text)) {
          const [captureId, transformId, kind, version] = params
          const transform = readTransform(transformId)
          if (transform === undefined) {
            throw constraintError('23503', 'fk_image_assets_transform_id', 'transform 不存在')
          }
          // 复合外键：(transform_id, version, capture_id) 必须与 transform 一致
          if (transform.version !== version || transform.source_capture_id !== captureId) {
            throw constraintError('23503', 'fk_image_assets_transform_id', '复合外键不匹配')
          }
          const clash = [...db.assets.values(), ...overlay.assets.values()].some(
            (row) => row.transform_id === transformId && row.kind === kind,
          )
          if (clash) {
            throw constraintError('23505', 'uq_image_assets_transform_id_kind', '同一版本同一 kind 只能有一份')
          }
          const id = nextId()
          const row = {
            id,
            capture_id: captureId,
            transform_id: transformId,
            kind,
            status: 'generating',
            storage_path: null,
            media_type: null,
            byte_size: null,
            width: null,
            height: null,
            sha256: null,
            version,
            last_error: null,
            created_at: new Date(),
            updated_at: new Date(),
          }
          overlay.assets.set(id, row)
          return { rows: [{ ...row }], rowCount: 1 }
        }

        // ---- UPDATE image_assets → ready ----
        if (/^update app\.image_assets set status = 'ready'/i.test(text)) {
          const [id, storagePath, mediaType, byteSize, width, height, digest] = params
          const row = readAsset(id)
          if (row === undefined) return { rows: [], rowCount: 0 }
          // WHERE status='generating'：ready 是终态，不许改回
          if (row.status !== 'generating') return { rows: [], rowCount: 0 }
          if (!(Number(byteSize) > 0) || !(Number(width) > 0) || !(Number(height) > 0)) {
            throw constraintError('23514', 'chk_image_assets_ready_complete', 'ready 必须四列齐全')
          }
          if (!Buffer.isBuffer(digest) || digest.length !== 32) {
            throw constraintError('23514', 'chk_image_assets_sha256_length', 'sha256 必须 32 字节')
          }
          // storage_path 唯一（NULL 不参与）
          const pathClash = [...db.assets.values(), ...overlay.assets.values()].some(
            (other) => other.id !== id && other.storage_path === storagePath,
          )
          if (pathClash) {
            throw constraintError('23505', 'uq_image_assets_storage_path', 'storage_path 重复')
          }
          const next = {
            ...row,
            status: 'ready',
            storage_path: storagePath,
            media_type: mediaType,
            byte_size: Number(byteSize),
            width: Number(width),
            height: Number(height),
            sha256: Buffer.from(digest),
            last_error: null,
            updated_at: new Date(),
          }
          overlay.assets.set(id, next)
          return { rows: [{ ...next }], rowCount: 1 }
        }

        // ---- UPDATE image_assets → failed（陈旧 generating 回收）----
        //
        // 与下面那条普通 failed 的区别是**多一个时间条件**：
        // `updated_at < now() - timeout`。这个条件必须复刻，否则「拒绝回收
        // 仍然新鲜的 generating」这条断言在 mock 里恒真，真库上的误杀就
        // 永远测不出来。必须排在普通分支**之前**判断（两者前缀相同）。
        if (/^update app\.image_assets set status = 'failed', last_error = \$2 where id = any/i.test(text) && /updated_at < now\(\)/i.test(text)) {
          const [ids, detail, timeoutMs] = params
          const threshold = db.dbNow().getTime() - Number(timeoutMs)
          let touched = 0
          for (const id of ids) {
            const row = readAsset(id)
            if (row === undefined) continue
            if (row.status !== 'generating') continue
            const stamp = row.updated_at instanceof Date ? row.updated_at.getTime() : null
            if (stamp === null || stamp >= threshold) continue
            overlay.assets.set(id, { ...row, status: 'failed', last_error: detail, updated_at: db.dbNow() })
            touched += 1
          }
          return { rows: [], rowCount: touched }
        }

        // ---- UPDATE image_assets → failed（markJobFailed / markJobNeedsReview）----
        if (/^update app\.image_assets set status = 'failed'/i.test(text)) {
          const [ids, detail] = params
          let touched = 0
          for (const id of ids) {
            const row = readAsset(id)
            if (row === undefined) continue
            // status='generating' 条件：ready 不得回退成 failed
            if (row.status !== 'generating') continue
            overlay.assets.set(id, { ...row, status: 'failed', last_error: detail, updated_at: db.dbNow() })
            touched += 1
          }
          return { rows: [], rowCount: touched }
        }


        // ---- UPDATE page_transforms.operations_json ----
        if (/^update app\.page_transforms set operations_json = \$2::jsonb/i.test(text)) {
          const [id, json] = params
          const row = readTransform(id)
          if (row === undefined) return { rows: [], rowCount: 0 }
          overlay.transforms.set(id, { ...row, operations_json: JSON.parse(String(json)) })
          return { rows: [], rowCount: 1 }
        }

        // ---- 单条 asset 查询（openAssetForRead）----
        if (/^select id, kind, status, storage_path, media_type, byte_size from app\.image_assets where id = \$1/i.test(text)) {
          const row = db.assets.get(params[0])
          return row === undefined ? { rows: [], rowCount: 0 } : { rows: [{ ...row }], rowCount: 1 }
        }

        // ---- 版本历史（listTransforms）----
        if (/from app\.page_transforms t where t\.source_capture_id = \$1/i.test(text)) {
          const rows = [...db.transforms.values()]
            .filter((row) => row.source_capture_id === params[0])
            .sort((left, right) => right.version - left.version)
            .slice(0, Number(params[1]))
            .map((row) => {
              const assets = [...db.assets.values()].filter((asset) => asset.transform_id === row.id)
              const pick = (kind) => assets.find((asset) => asset.kind === kind)?.status ?? null
              return {
                id: row.id,
                page_id: row.page_id,
                version: row.version,
                created_at: row.created_at,
                quality: row.operations_json?.quality ?? null,
                rotation: row.operations_json?.rotation ?? null,
                output: row.operations_json?.output ?? null,
                standardized_status: pick('standardized'),
                thumbnail_status: pick('thumbnail'),
              }
            })
          return { rows, rowCount: rows.length }
        }

        throw new Error(`mock db：事务内未预期的 SQL → ${text.slice(0, 160)}`)
      },
      release() {
        if (!finished) {
          finished = true
          overlay.transforms.clear()
          overlay.assets.clear()
        }
      },
    }
    return client
  }

  function constraintError(code, constraint, message) {
    const error = new Error(message)
    error.code = code
    error.constraint = constraint
    return error
  }

  return {
    db,
    async connect() {
      return makeTx()
    },
    async query(sql, params = []) {
      const text = String(sql).replace(/\s+/g, ' ').trim()
      db.log.push({ sql: text, params })

      if (/^select id, page_id, status, original_path/i.test(text) && /from app\.captures/i.test(text)) {
        const row = db.captures.get(params[0])
        return row === undefined ? { rows: [], rowCount: 0 } : { rows: [{ ...row }], rowCount: 1 }
      }
      if (/from app\.page_transforms where source_capture_id = \$1/i.test(text)) {
        const all = [...db.transforms.values()]
          .filter((row) => row.source_capture_id === params[0])
          .sort((left, right) => right.version - left.version)
        return all.length === 0 ? { rows: [], rowCount: 0 } : { rows: [{ ...all[0] }], rowCount: 1 }
      }
      if (/from app\.image_assets where transform_id = \$1/i.test(text)) {
        const all = [...db.assets.values()]
          .filter((row) => row.transform_id === params[0])
          .sort((left, right) => String(left.kind).localeCompare(String(right.kind)))
        return { rows: all.map((row) => withAge(row)), rowCount: all.length }
      }
      if (/^select id, kind, status, storage_path, media_type, byte_size from app\.image_assets where id = \$1/i.test(text)) {
        const row = db.assets.get(params[0])
        return row === undefined ? { rows: [], rowCount: 0 } : { rows: [{ ...row }], rowCount: 1 }
      }
      if (/from app\.page_transforms t where t\.source_capture_id = \$1/i.test(text)) {
        const rows = [...db.transforms.values()]
          .filter((row) => row.source_capture_id === params[0])
          .sort((left, right) => right.version - left.version)
          .slice(0, Number(params[1]))
          .map((row) => {
            const assets = [...db.assets.values()].filter((asset) => asset.transform_id === row.id)
            const pick = (kind) => assets.find((asset) => asset.kind === kind)?.status ?? null
            return {
              id: row.id,
              page_id: row.page_id,
              version: row.version,
              created_at: row.created_at,
              quality: row.operations_json?.quality ?? null,
              rotation: row.operations_json?.rotation ?? null,
              output: row.operations_json?.output ?? null,
              standardized_status: pick('standardized'),
              thumbnail_status: pick('thumbnail'),
            }
          })
        return { rows, rowCount: rows.length }
      }
      if (/^update app\.image_assets set status = 'failed'/i.test(text)) {
        const [ids, detail] = params
        let touched = 0
        for (const id of ids) {
          const row = db.assets.get(id)
          if (row === undefined || row.status !== 'generating') continue
          db.assets.set(id, { ...row, status: 'failed', last_error: detail, updated_at: new Date() })
          touched += 1
        }
        return { rows: [], rowCount: touched }
      }
      // 版本分配查询（忙用例手工造进行中版本时会走事务外这条）
      if (/select coalesce\(max\(version\), 0\) \+ 1 as next_version/i.test(text)) {
        const versions = [...db.transforms.values()]
          .filter((row) => row.page_id === params[0])
          .map((row) => row.version)
        return {
          rows: [{ next_version: (versions.length === 0 ? 0 : Math.max(...versions)) + 1 }],
          rowCount: 1,
        }
      }

      throw new Error(`mock db：未预期的 SQL → ${text.slice(0, 160)}`)
    },
  }
}

// ---------------------------------------------------------------------------
// 夹具：真实 JPEG 原件
// ---------------------------------------------------------------------------

const root = mkdtempSync(path.join(tmpdir(), 'wb-std-originals-'))
/**
 * 每个用例一个独立的 processed_root。
 *
 * 共享一个目录会让「本任务没有发布任何文件」这种断言看到**别的用例**留下的
 * 文件，从而恒假或恒真。派生图根目录本来就是按部署配置的，测试里按用例隔离
 * 才对应「一次观察只看一个任务的产物」。
 */
const processedRoots = []
function freshProcessedRoot() {
  const directory = mkdtempSync(path.join(tmpdir(), 'wb-std-processed-'))
  processedRoots.push(directory)
  return directory
}
let processedRoot = freshProcessedRoot()

/** 造一张真实 JPEG，写进 originals_root 下的指定相对路径。 */
function makeOriginal(relativePath, { width = 900, height = 1200, color = 'gray80' } = {}) {
  const absolute = path.join(root, relativePath)
  mkdirSync(path.dirname(absolute), { recursive: true })
  execFileSync('convert', ['-size', `${width}x${height}`, `xc:${color}`, absolute], { stdio: 'pipe' })
  return { absolute, relativePath, width, height }
}

function sha256File(absolutePath) {
  return createHash('sha256').update(readFileSync(absolutePath)).digest('hex')
}

/** 一张合格的「Python 结果」（契约完全合法）。 */
function goodOperations({ decision = 'ready', reasonCodes = [], width = 1600, height = 1200 } = {}) {
  const matrix = [
    [0.5, 0, 10],
    [0, 0.5, 20],
    [0, 0, 1],
  ]
  const edges = ['top', 'right', 'bottom', 'left'].map((name) => ({
    name,
    visibility: 'visible',
    used_for_warp: true,
    inlier_count: 90,
    sample_count: 100,
    inlier_ratio: 0.9,
    rms: 0.8,
    frame_clamped: false,
  }))
  return {
    schema_version: 1,
    algorithm: 'lab-a-ransac-v1',
    source: {
      capture_id: null,
      origW: 1200,
      origH: 1600,
      coordinate_space: 'exif-applied-original-pixels',
      exif_orientation: 1,
    },
    input: {
      mode: 'auto',
      quad: [
        [10, 10],
        [1190, 20],
        [1180, 1590],
        [20, 1580],
      ],
    },
    edges,
    homography: { matrix, destination_width: width, destination_height: height },
    rotation: { quarter_turns: 1, basis: 'text-row-projection-vertical', confidence: 0.9 },
    output: {
      width,
      height,
      scale: 0.5,
      max_edge: 2560,
      aspect_ratio: Number((width / height).toFixed(6)),
      upscaled: false,
      enhancement: 'none',
    },
    quality: {
      decision,
      score: decision === 'ready' ? 1 : 0.4,
      reason_codes: reasonCodes,
      warnings: [],
      visible_edge_count: 4,
      frame_edge_count: 0,
      paper_area_ratio: 0.9,
    },
    review: { needs_review: decision !== 'ready', reviewed_by: null, reviewed_at: null },
    created_with: { python: '3.14.4', opencv: '5.1.0', algorithm_version: 'lab-a-ransac-v1' },
  }
}

/**
 * 造一个「假 Python」runner：把真实 JPEG 写进 work_dir 并返回合法结果。
 *
 * @param {{decision?: string, reasonCodes?: string[], failWith?: Error, tamperOriginal?: string,
 *          skipThumbnail?: boolean, breakContract?: (result: object) => void}} [options] 行为
 */
function fakeRunner(options = {}) {
  const { decision = 'ready', reasonCodes = [], failWith = null, skipThumbnail = false } = options
  return async ({ task }) => {
    const { work_dir: workDir, source_path: sourcePath } = task
    if (failWith !== null) throw failWith

    // 可选：模拟「处理过程中改了原件」（必须被服务层抓出来）
    if (typeof options.tamperOriginal === 'string') {
      writeFileSync(sourcePath, options.tamperOriginal)
    }

    const width = 1600
    const height = 1200
    const standardizedPath = path.join(workDir, 'standardized.jpg')
    const thumbnailPath = path.join(workDir, 'thumbnail.jpg')
    execFileSync('convert', ['-size', `${width}x${height}`, 'xc:white', '-quality', '92', standardizedPath], {
      stdio: 'pipe',
    })
    if (!skipThumbnail) {
      execFileSync('convert', ['-size', '640x480', 'xc:white', '-quality', '92', thumbnailPath], { stdio: 'pipe' })
    }

    const operations = goodOperations({ decision, reasonCodes, width, height })
    const result = {
      ok: true,
      operations,
      outputs: {
        standardized: {
          path: standardizedPath,
          width,
          height,
          byte_size: statSync(standardizedPath).size,
          media_type: 'image/jpeg',
        },
        thumbnail: {
          path: thumbnailPath,
          width: 640,
          height: 480,
          byte_size: skipThumbnail ? 0 : statSync(thumbnailPath).size,
          media_type: 'image/jpeg',
        },
      },
    }
    if (typeof options.breakContract === 'function') options.breakContract(result)
    if (skipThumbnail) delete result.outputs.thumbnail
    return { operations: result.operations, outputs: result.outputs, stderr: '' }
  }
}

/** 建一个服务（每个用例独立 mock + 同一份临时根目录）。 */
function makeService(mockDb, overrides = {}) {
  return new StandardizeService({
    pool: mockDb,
    schema: 'app',
    processedRoot: overrides.processedRoot ?? processedRoot,
    originalsRoot: root,
    pythonPath: '/usr/bin/false',
    scriptPath: path.join(PLUGIN, 'python', 'standardize.py'),
    timeoutMs: 60000,
    standardizeMaxEdge: 2560,
    thumbnailMaxEdge: 640,
    jpegQuality: 92,
    pythonMaxOutputBytes: 2097152,
    identifyTimeoutMs: 10000,
    log: { warn() {}, info() {}, error() {} },
    ...overrides,
  })
}

/**
 * 手工造一个「进行中」的版本（transform + 两个 generating asset）。
 *
 * 用来模拟两种现场：
 *   · `ageMs` 很小 → 真实活跃任务（必须 BUSY）；
 *   · `ageMs` 超过任务超时 → Host 崩溃留下的陈旧死行（force 才能恢复）。
 *
 * `updated_at` 直接写成「数据库当前时间 - ageMs」，因此测的是服务层用
 * DB 时间算出的 age_ms，而不是任何进程内计时器。
 */
function seedGeneratingTransform(mockDb, capture, { ageMs = 0, version = 1 } = {}) {
  const transformId = `bbbbbbbb-bbbb-4bbb-8bbb-${String(version).padStart(12, '0')}`
  const updatedAt = new Date(mockDb.db.dbNow().getTime() - ageMs)
  mockDb.db.transforms.set(transformId, {
    id: transformId,
    page_id: capture.page_id,
    source_capture_id: capture.id,
    version,
    operations_json: { generation: { status: 'generating' } },
    created_at: updatedAt,
  })
  const assets = []
  for (const [index, kind] of ['standardized', 'thumbnail'].entries()) {
    const id = `cccccccc-cccc-4ccc-8ccc-${String(version * 10 + index).padStart(12, '0')}`
    const row = {
      id,
      capture_id: capture.id,
      transform_id: transformId,
      kind,
      status: 'generating',
      storage_path: null,
      media_type: null,
      byte_size: null,
      width: null,
      height: null,
      sha256: null,
      version,
      last_error: null,
      created_at: updatedAt,
      updated_at: updatedAt,
    }
    mockDb.db.assets.set(id, row)
    assets.push(row)
  }
  return { transformId, assets }
}

/** 一条已登记的 Capture（有 page_id，Option A 之后这是常态）。 */
function makeCapture({ id = '11111111-1111-4111-8111-111111111111', relativePath, pageId = '22222222-2222-4222-8222-222222222222' } = {}) {
  const original = makeOriginal(relativePath)
  return {
    id,
    page_id: pageId,
    status: 'registered',
    original_path: original.relativePath,
    media_type: 'image/jpeg',
    byte_size: statSync(original.absolute).size,
    width: original.width,
    height: original.height,
    last_error: null,
    absolute: original.absolute,
  }
}

/** 列出 processed_root 下所有文件（相对路径，POSIX 分隔符）。 */
function listProcessed() {
  const found = []
  function walk(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === '.wrongbook-tmp') continue
        walk(full)
      } else {
        found.push(path.relative(processedRoot, full).split(path.sep).join('/'))
      }
    }
  }
  walk(processedRoot)
  return found.sort()
}

// ===========================================================================
// 用例
// ===========================================================================

try {
  // -------------------------------------------------------------------------
  // 1. 正常路径：generating → ready，两个 asset 一起
  // -------------------------------------------------------------------------
  {
    processedRoot = freshProcessedRoot()
    const capture = makeCapture({ relativePath: '数学/一年级上/happy.jpg' })
    const mockDb = createMockDb({ captures: [capture] })
    const service = makeService(mockDb)
    const beforeDigest = sha256File(capture.absolute)
    const beforeStat = statSync(capture.absolute)

    const result = await service.startStandardize(
      { captureId: capture.id, mode: 'auto' },
      { runTask: fakeRunner() },
    )

    check('正常路径 → job.status=ready', result.job.status === 'ready', JSON.stringify(result.job))
    check('正常路径 → version=1（首版）', result.job.version === 1, String(result.job.version))
    check('正常路径 → reused=false（是本次新做的）', result.reused === false, String(result.reused))

    const assets = [...mockDb.db.assets.values()]
    check('两个 asset 都存在', assets.length === 2, String(assets.length))
    check(
      '两个 asset 都是 ready',
      assets.every((asset) => asset.status === 'ready'),
      JSON.stringify(assets.map((asset) => [asset.kind, asset.status])),
    )
    check(
      'asset 的 storage_path 是 POSIX 相对路径（不以 / 开头、无反斜杠）',
      assets.every(
        (asset) => typeof asset.storage_path === 'string' && !asset.storage_path.startsWith('/') && !asset.storage_path.includes('\\'),
      ),
      JSON.stringify(assets.map((asset) => asset.storage_path)),
    )
    check(
      'storage_path 符合约定（standardized/ 与 thumbnails/ 两个目录）',
      assets.some((asset) => asset.kind === 'standardized' && asset.storage_path.startsWith('standardized/')) &&
        assets.some((asset) => asset.kind === 'thumbnail' && asset.storage_path.startsWith('thumbnails/')),
      JSON.stringify(assets.map((asset) => asset.storage_path)),
    )
    check(
      'storage_path 里含 captureId 与 transformId（重做不会覆盖旧文件）',
      assets.every(
        (asset) => asset.storage_path.includes(capture.id) && asset.storage_path.includes(result.job.transformId),
      ),
      JSON.stringify(assets.map((asset) => asset.storage_path)),
    )
    check(
      'asset 填了 media_type / byte_size / width / height / sha256',
      assets.every(
        (asset) =>
          asset.media_type === 'image/jpeg' &&
          Number(asset.byte_size) > 0 &&
          Number(asset.width) > 0 &&
          Number(asset.height) > 0 &&
          Buffer.isBuffer(asset.sha256) &&
          asset.sha256.length === 32,
      ),
      JSON.stringify(assets.map((asset) => [asset.media_type, asset.byte_size, asset.width, asset.height])),
    )
    check(
      'asset 的 sha256 是**磁盘上真实文件**的摘要（不是 Python 声称的值）',
      assets.every((asset) => {
        const absolute = path.join(processedRoot, asset.storage_path)
        return sha256File(absolute) === asset.sha256.toString('hex')
      }),
      JSON.stringify(assets.map((asset) => asset.storage_path)),
    )
    check(
      '派生图真的写到了 processed_root 下',
      listProcessed().length === 2,
      JSON.stringify(listProcessed()),
    )

    const transform = mockDb.db.transforms.get(result.job.transformId)
    check('transform 存在且 version=1', transform?.version === 1, String(transform?.version))
    check(
      'transform 的 operations_json 是完整诊断（含 quality / homography / review）',
      transform?.operations_json?.quality !== undefined &&
        transform?.operations_json?.homography !== undefined &&
        transform?.operations_json?.review !== undefined,
      JSON.stringify(Object.keys(transform?.operations_json ?? {})),
    )
    check(
      'operations_json.source.capture_id 被服务层补齐',
      transform?.operations_json?.source?.capture_id === capture.id,
      String(transform?.operations_json?.source?.capture_id),
    )
    check(
      'operations_json 里没有绝对路径（诊断不含本机路径）',
      !JSON.stringify(transform?.operations_json).includes(root),
      '含绝对路径',
    )

    // 原件不可变
    const afterStat = statSync(capture.absolute)
    check('原件 SHA-256 未变', sha256File(capture.absolute) === beforeDigest, 'hash changed')
    check('原件字节数未变', afterStat.size === beforeStat.size, `${beforeStat.size} → ${afterStat.size}`)
    check('原件 mtime 未变', afterStat.mtimeMs === beforeStat.mtimeMs, `${beforeStat.mtimeMs} → ${afterStat.mtimeMs}`)

    // pages.status 不得被改成 organized
    check(
      '没有发出任何 UPDATE pages 语句（pages.status 保持原值）',
      mockDb.db.log.every((entry) => !/^update app\.pages/i.test(entry.sql)),
      JSON.stringify(mockDb.db.log.filter((entry) => /^update app\.pages/i.test(entry.sql)).map((e) => e.sql.slice(0, 60))),
    )

    // 临时目录已清理
    check(
      '成功发布后临时目录已清理',
      !readdirSync(path.join(processedRoot, '.wrongbook-tmp'), { withFileTypes: true }).some((entry) =>
        entry.isDirectory(),
      ) || readdirSync(path.join(processedRoot, '.wrongbook-tmp')).filter((n) => !n.startsWith('.')).length === 0,
      JSON.stringify(readdirSync(path.join(processedRoot, '.wrongbook-tmp'))),
    )
  }

  // -------------------------------------------------------------------------
  // 2. 复用：已 ready 且非 force 不重复处理
  // -------------------------------------------------------------------------
  {
    processedRoot = freshProcessedRoot()
    const capture = makeCapture({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000002', relativePath: '数学/一年级上/reuse.jpg' })
    const mockDb = createMockDb({ captures: [capture] })
    const service = makeService(mockDb)

    const first = await service.startStandardize({ captureId: capture.id, mode: 'auto' }, { runTask: fakeRunner() })
    const transformCountAfterFirst = mockDb.db.transforms.size

    let runnerCalls = 0
    const countingRunner = async (args) => {
      runnerCalls += 1
      return fakeRunner()(args)
    }
    const second = await service.startStandardize(
      { captureId: capture.id, mode: 'auto', force: false },
      { runTask: countingRunner },
    )

    check('非 force 且已 ready → reused=true', second.reused === true, String(second.reused))
    check('非 force 复用 → 不调用 Python（runnerCalls=0）', runnerCalls === 0, String(runnerCalls))
    check(
      '非 force 复用 → 不新增 transform 版本',
      mockDb.db.transforms.size === transformCountAfterFirst,
      `${transformCountAfterFirst} → ${mockDb.db.transforms.size}`,
    )
    check(
      '非 force 复用 → 返回同一个 transformId/version',
      second.job.transformId === first.job.transformId && second.job.version === first.job.version,
      JSON.stringify([first.job, second.job]),
    )
    check('非 force 复用 → job.status=ready', second.job.status === 'ready', second.job.status)
  }

  // -------------------------------------------------------------------------
  // 3. force：新增版本，旧版本与旧文件都不动
  // -------------------------------------------------------------------------
  {
    processedRoot = freshProcessedRoot()
    const capture = makeCapture({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000003', relativePath: '数学/一年级上/force.jpg' })
    const mockDb = createMockDb({ captures: [capture] })
    const service = makeService(mockDb)

    const first = await service.startStandardize({ captureId: capture.id, mode: 'auto' }, { runTask: fakeRunner() })
    const firstAssets = [...mockDb.db.assets.values()].map((asset) => ({ ...asset }))
    const firstFiles = listProcessed()

    const forced = await service.startStandardize(
      { captureId: capture.id, mode: 'auto', force: true },
      { runTask: fakeRunner() },
    )

    check('force → 新增版本（version=2）', forced.job.version === 2, String(forced.job.version))
    check('force → 新的 transformId', forced.job.transformId !== first.job.transformId, 'id 相同')
    check('force → 4 个 asset（两版本各两份）', mockDb.db.assets.size === 4, String(mockDb.db.assets.size))

    // 旧版本仍然是 ready 且内容未变
    const oldAssets = firstAssets.map((asset) => mockDb.db.assets.get(asset.id))
    check(
      'force → 旧版本 asset 仍是 ready（ready 是终态，不被改写）',
      oldAssets.every((asset) => asset.status === 'ready'),
      JSON.stringify(oldAssets.map((asset) => asset.status)),
    )
    check(
      'force → 旧版本 asset 的 storage_path / sha256 未被改写',
      oldAssets.every((asset, index) => {
        const before = firstAssets[index]
        return asset.storage_path === before.storage_path && asset.sha256.equals(before.sha256)
      }),
      '旧版本被改写了',
    )
    check(
      'force → 旧文件仍然在磁盘上（旧文件不删）',
      firstFiles.every((relative) => listProcessed().includes(relative)),
      JSON.stringify({ firstFiles, now: listProcessed() }),
    )
    check('force → 现在共 4 个派生文件', listProcessed().length === 4, JSON.stringify(listProcessed()))

    const versions = [...mockDb.db.transforms.values()].map((row) => row.version).sort()
    check('force → 版本号是 1,2（连续递增）', JSON.stringify(versions) === '[1,2]', JSON.stringify(versions))
  }

  // -------------------------------------------------------------------------
  // 4. needs_review：两张图都生成成功也绝不写 ready
  // -------------------------------------------------------------------------
  {
    processedRoot = freshProcessedRoot()
    const capture = makeCapture({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000004', relativePath: '数学/一年级上/review.jpg' })
    const mockDb = createMockDb({ captures: [capture] })
    const service = makeService(mockDb)

    let caught = null
    try {
      await service.startStandardize(
        { captureId: capture.id, mode: 'auto' },
        { runTask: fakeRunner({ decision: 'needs_review', reasonCodes: ['NO_VISIBLE_EDGE', 'ORIENTATION_UNCERTAIN'] }) },
      )
    } catch (error) {
      caught = error
    }

    check('needs_review → 抛 StandardizeError', caught instanceof StandardizeError, caught?.name)
    check('needs_review → 错误码 NEEDS_REVIEW', caught?.code === 'NEEDS_REVIEW', String(caught?.code))
    check('needs_review → HTTP 409', caught?.status === 409, String(caught?.status))
    check(
      'needs_review → extra 带 reasonCodes（供 6C 展示）',
      Array.isArray(caught?.extra?.reasonCodes) && caught.extra.reasonCodes.length === 2,
      JSON.stringify(caught?.extra),
    )

    const assets = [...mockDb.db.assets.values()]
    check('needs_review → 两个 asset 都是 failed', assets.every((asset) => asset.status === 'failed'),
      JSON.stringify(assets.map((asset) => asset.status)))
    check(
      'needs_review → last_error 以 NEEDS_REVIEW: 开头（6B/6C 按此前缀筛选）',
      assets.every((asset) => String(asset.last_error).startsWith('NEEDS_REVIEW:')),
      JSON.stringify(assets.map((asset) => asset.last_error)),
    )
    check(
      'needs_review → last_error 带具体原因码',
      assets.every((asset) => String(asset.last_error).includes('NO_VISIBLE_EDGE')),
      JSON.stringify(assets.map((asset) => asset.last_error)),
    )
    check(
      'needs_review → **没有任何 ready asset**',
      assets.every((asset) => asset.status !== 'ready'),
      JSON.stringify(assets.map((asset) => asset.status)),
    )
    check(
      'needs_review → 没有派生图被发布到 processed_root（不写假 ready）',
      listProcessed().filter((relative) => relative.startsWith('standardized/') || relative.startsWith('thumbnails/'))
        .length === 0,
      JSON.stringify(listProcessed()),
    )

    const transform = [...mockDb.db.transforms.values()][0]
    check(
      'needs_review → transform 保留完整诊断（含四角，6C 用来预填）',
      Array.isArray(transform?.operations_json?.input?.quad) &&
        transform.operations_json.input.quad.length === 4,
      JSON.stringify(transform?.operations_json?.input),
    )
    check(
      'needs_review → transform 的 quality.decision 记录为 needs_review',
      transform?.operations_json?.quality?.decision === 'needs_review',
      String(transform?.operations_json?.quality?.decision),
    )

    // ---- 6B：getStatus 必须把 needs_review 与普通 failed 分开 -------------
    //
    // 数据层只有 generating/ready/failed 三态，「待复核」靠两个 asset 的
    // `NEEDS_REVIEW:` 前缀编码。如果 getStatus 不认这个前缀，低置信度结果
    // 会显示成「标准化失败」，用户就永远看不到「需要人工确认四角」这个原因。
    const status = await service.getStatus({ captureId: capture.id })
    check(
      '6B：getStatus 对 NEEDS_REVIEW 返回 job.status=needs_review',
      status.job.status === 'needs_review',
      String(status.job.status),
    )
    check(
      '6B：isNeedsReview 认「恰两条 failed + 都带前缀」',
      service.isNeedsReview([
        { status: 'failed', last_error: 'NEEDS_REVIEW:LOW_CONFIDENCE' },
        { status: 'failed', last_error: 'NEEDS_REVIEW:LOW_CONFIDENCE' },
      ]) === true,
    )
    check(
      '6B：isNeedsReview 不认只有一条带前缀（那是真技术失败）',
      service.isNeedsReview([
        { status: 'failed', last_error: 'NEEDS_REVIEW:LOW_CONFIDENCE' },
        { status: 'failed', last_error: 'PROCESS_FAILED: boom' },
      ]) === false,
    )
    check(
      '6B：isNeedsReview 不认只有一条 asset',
      service.isNeedsReview([{ status: 'failed', last_error: 'NEEDS_REVIEW:X' }]) === false,
    )
  }

  // -------------------------------------------------------------------------
  // 4b. 6B：普通 failed 与陈旧 generating 的 getStatus 口径
  // -------------------------------------------------------------------------
  {
    processedRoot = freshProcessedRoot()
    const capture = makeCapture({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000f1', relativePath: '数学/一年级上/plainfail.jpg' })
    const mockDb = createMockDb({ captures: [capture] })
    const service = makeService(mockDb)

    let caught = null
    try {
      await service.startStandardize(
        { captureId: capture.id, mode: 'auto' },
        { runTask: fakeRunner({ failWith: new PythonTaskError(RUNNER_ERROR_CODES.PROCESS_FAILED, '处理失败') }) },
      )
    } catch (error) {
      caught = error
    }
    check('（前置）普通技术失败会抛错', caught !== null, String(caught))
    const plainStatus = await service.getStatus({ captureId: capture.id })
    check(
      '6B：普通 failed 仍是 job.status=failed（不被误判成 needs_review）',
      plainStatus.job.status === 'failed',
      String(plainStatus.job.status),
    )
  }

  // -------------------------------------------------------------------------
  // 5. 技术失败：超时 / 非零退出 / 输出不合契约
  // -------------------------------------------------------------------------
  {
    processedRoot = freshProcessedRoot()
    const capture = makeCapture({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000005', relativePath: '数学/一年级上/timeout.jpg' })
    const mockDb = createMockDb({ captures: [capture] })
    const service = makeService(mockDb)

    let caught = null
    try {
      await service.startStandardize(
        { captureId: capture.id, mode: 'auto' },
        {
          runTask: fakeRunner({
            failWith: new PythonTaskError(RUNNER_ERROR_CODES.PROCESS_TIMEOUT, '标准化超时，请稍后重试', {
              timedOut: true,
            }),
          }),
        },
      )
    } catch (error) {
      caught = error
    }
    check('超时 → PROCESS_TIMEOUT', caught?.code === 'PROCESS_TIMEOUT', String(caught?.code))
    check('超时 → HTTP 500', caught?.status === 500, String(caught?.status))
    const timeoutAssets = [...mockDb.db.assets.values()]
    check(
      '超时 → 两个 asset 都是 failed',
      timeoutAssets.every((asset) => asset.status === 'failed'),
      JSON.stringify(timeoutAssets.map((asset) => asset.status)),
    )
    check(
      '超时 → last_error 带错误码 PROCESS_TIMEOUT',
      timeoutAssets.every((asset) => String(asset.last_error).includes('PROCESS_TIMEOUT')),
      JSON.stringify(timeoutAssets.map((asset) => asset.last_error)),
    )
    check('超时 → 没有派生图被发布', listProcessed().filter((r) => r.includes(capture.id)).length === 0,
      JSON.stringify(listProcessed()))
  }

  {
    const capture = makeCapture({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000006', relativePath: '数学/一年级上/detfail.jpg' })
    const mockDb = createMockDb({ captures: [capture] })
    const service = makeService(mockDb)

    let caught = null
    try {
      await service.startStandardize(
        { captureId: capture.id, mode: 'auto' },
        {
          runTask: fakeRunner({
            failWith: new PythonTaskError(RUNNER_ERROR_CODES.PROCESS_FAILED, '未能在画面中找到纸面候选', {
              pythonCode: 'DETECTION_FAILED',
            }),
          }),
        },
      )
    } catch (error) {
      caught = error
    }
    check('Python 主动报错 → PROCESS_FAILED', caught?.code === 'PROCESS_FAILED', String(caught?.code))
    const failedAssets = [...mockDb.db.assets.values()]
    check(
      'Python 报错 → last_error 保留了 Python 的具体原因码',
      failedAssets.every((asset) => String(asset.last_error).includes('DETECTION_FAILED')),
      JSON.stringify(failedAssets.map((asset) => asset.last_error)),
    )
  }

  {
    const capture = makeCapture({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000007', relativePath: '数学/一年级上/badcontract.jpg' })
    const mockDb = createMockDb({ captures: [capture] })
    const service = makeService(mockDb)

    let caught = null
    try {
      await service.startStandardize(
        { captureId: capture.id, mode: 'auto' },
        {
          runTask: fakeRunner({
            failWith: new PythonTaskError(RUNNER_ERROR_CODES.OUTPUT_INVALID, '标准化输出不符合数据契约'),
          }),
        },
      )
    } catch (error) {
      caught = error
    }
    check('契约不符 → OUTPUT_INVALID', caught?.code === 'OUTPUT_INVALID', String(caught?.code))
    check(
      '契约不符 → 绝不写 ready',
      [...mockDb.db.assets.values()].every((asset) => asset.status !== 'ready'),
      JSON.stringify([...mockDb.db.assets.values()].map((asset) => asset.status)),
    )
  }

  // -------------------------------------------------------------------------
  // 6. 第二张图失败 → 不留半完成版本
  // -------------------------------------------------------------------------
  {
    processedRoot = freshProcessedRoot()
    const capture = makeCapture({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000008', relativePath: '数学/一年级上/partial.jpg' })
    const mockDb = createMockDb({ captures: [capture] })
    const service = makeService(mockDb)

    let caught = null
    try {
      // 只给 standardized，缺 thumbnail → inspectOutputs 必须拒绝
      await service.startStandardize(
        { captureId: capture.id, mode: 'auto' },
        { runTask: fakeRunner({ skipThumbnail: true }) },
      )
    } catch (error) {
      caught = error
    }
    check('缺缩略图 → OUTPUT_INVALID（不发布半成品）', caught?.code === 'OUTPUT_INVALID', String(caught?.code))
    const assets = [...mockDb.db.assets.values()]
    check(
      '缺缩略图 → 没有任何 ready asset（不是「一张 ready 一张 failed」）',
      assets.every((asset) => asset.status !== 'ready'),
      JSON.stringify(assets.map((asset) => [asset.kind, asset.status])),
    )
    check(
      '缺缩略图 → processed_root 下没有本任务的派生文件',
      listProcessed().filter((relative) => relative.includes(capture.id)).length === 0,
      JSON.stringify(listProcessed()),
    )
  }

  // -------------------------------------------------------------------------
  // 7. 原件在处理过程中被改动 → 中止，不发布
  // -------------------------------------------------------------------------
  {
    processedRoot = freshProcessedRoot()
    const capture = makeCapture({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000009', relativePath: '数学/一年级上/tampered.jpg' })
    const mockDb = createMockDb({ captures: [capture] })
    const service = makeService(mockDb)

    let caught = null
    try {
      await service.startStandardize(
        { captureId: capture.id, mode: 'auto' },
        // runner 在跑的过程中改写原件（模拟「有人动了归档文件」）
        { runTask: fakeRunner({ tamperOriginal: 'tampered-bytes' }) },
      )
    } catch (error) {
      caught = error
    }
    check('原件被改动 → 任务失败', caught !== null, '居然成功了')
    check(
      '原件被改动 → 错误码 PROCESS_FAILED',
      caught?.code === 'PROCESS_FAILED',
      String(caught?.code),
    )
    check(
      '原件被改动 → 绝不发布派生图',
      [...mockDb.db.assets.values()].every((asset) => asset.status !== 'ready'),
      JSON.stringify([...mockDb.db.assets.values()].map((asset) => asset.status)),
    )
  }

  // -------------------------------------------------------------------------
  // 8. busy：同 Capture 有活跃任务 → 409
  // -------------------------------------------------------------------------
  {
    processedRoot = freshProcessedRoot()
    const capture = makeCapture({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000010', relativePath: '数学/一年级上/busy.jpg' })
    const mockDb = createMockDb({ captures: [capture] })
    const service = makeService(mockDb)

    // 刚更新过的 generating：真实活跃任务，必须 BUSY
    const seeded = seedGeneratingTransform(mockDb, capture, { ageMs: 1000 })

    let caught = null
    try {
      await service.startStandardize({ captureId: capture.id, mode: 'auto' }, { runTask: fakeRunner() })
    } catch (error) {
      caught = error
    }
    check('有活跃任务 → STANDARDIZATION_BUSY', caught?.code === 'STANDARDIZATION_BUSY', String(caught?.code))
    check('有活跃任务 → HTTP 409', caught?.status === 409, String(caught?.status))
    check(
      '有活跃任务 → 不新插 transform（版本数不变）',
      mockDb.db.transforms.size === 1,
      String(mockDb.db.transforms.size),
    )
    check(
      'busy 错误带 transformId/version（前端可显示进度）',
      caught?.extra?.transformId === seeded.transformId,
      JSON.stringify(caught?.extra),
    )
    check(
      '新鲜 generating 不被标记为陈旧（不误报 stale）',
      caught?.extra?.stale === undefined,
      JSON.stringify(caught?.extra),
    )
  }

  // -------------------------------------------------------------------------
  // 8b. 陈旧 generating：崩溃遗留的死行不能永久锁死 Capture
  //
  // 现场：Host 在 Python 执行期间崩溃 → 两条 asset 永远是 generating，
  // 没有任何进程会再来收尾。若不加旁路，该 Capture 之后**永远** 409 BUSY
  // （force=true 也过不去），只能手工改库。
  // -------------------------------------------------------------------------
  {
    processedRoot = freshProcessedRoot()
    const capture = makeCapture({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000020', relativePath: '数学/一年级上/stale.jpg' })
    const mockDb = createMockDb({ captures: [capture] })
    const service = makeService(mockDb)
    // 把 generating 推到「任务超时（60s）之前」
    const seeded = seedGeneratingTransform(mockDb, capture, { ageMs: 60000 + 5000 })

    // (a) 无 force：仍然 BUSY —— 不替用户做破坏性决定
    let caught = null
    try {
      await service.startStandardize({ captureId: capture.id, mode: 'auto' }, { runTask: fakeRunner() })
    } catch (error) {
      caught = error
    }
    check('陈旧 generating（无 force）→ 仍然 BUSY(409)', caught?.code === 'STANDARDIZATION_BUSY' && caught?.status === 409,
      `${caught?.code}/${caught?.status}`)
    check('陈旧 generating 的 BUSY 明确标 stale=true（提示可 force 恢复）', caught?.extra?.stale === true,
      JSON.stringify(caught?.extra))
    check(
      '陈旧但无 force → 不新插 transform',
      mockDb.db.transforms.size === 1,
      String(mockDb.db.transforms.size),
    )
    check(
      '陈旧但无 force → 两条 asset 状态未被动过（仍是 generating）',
      [...mockDb.db.assets.values()].every((asset) => asset.status === 'generating'),
      JSON.stringify([...mockDb.db.assets.values()].map((asset) => asset.status)),
    )

    // (b) force：先合法收尾成 failed，再走新增版本
    const result = await service.startStandardize(
      { captureId: capture.id, mode: 'auto', force: true },
      { runTask: fakeRunner() },
    )
    check('陈旧 generating（force）→ 恢复成功并产出新版本', result.job.status === 'ready' && result.reused === false,
      JSON.stringify(result.job))
    check('陈旧恢复 → 新版本号 = 旧版本 + 1', result.job.version === 2, String(result.job.version))

    const oldAssets = seeded.assets.map((row) => mockDb.db.assets.get(row.id))
    check(
      '陈旧 asset 被置为 failed（不删记录）',
      oldAssets.every((asset) => asset?.status === 'failed'),
      JSON.stringify(oldAssets.map((asset) => asset?.status)),
    )
    check(
      '陈旧 asset 的 last_error 带 STALE_GENERATING_RECOVERED',
      oldAssets.every((asset) => typeof asset?.last_error === 'string' && asset.last_error.startsWith('STALE_GENERATING_RECOVERED')),
      JSON.stringify(oldAssets.map((asset) => asset?.last_error)),
    )
    const newAssets = [...mockDb.db.assets.values()].filter((asset) => asset.version === result.job.version)
    check('新版本的两个 asset 都 ready', newAssets.length === 2 && newAssets.every((asset) => asset.status === 'ready'),
      JSON.stringify(newAssets.map((asset) => [asset.kind, asset.status])))
  }

  // 8c. force 恢复陈旧记录时，**旧 ready 版本的文件不能被删**、旧 ready 行不被改写
  {
    processedRoot = freshProcessedRoot()
    const capture = makeCapture({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000021', relativePath: '数学/一年级上/stale-keep.jpg' })
    const mockDb = createMockDb({ captures: [capture] })
    const service = makeService(mockDb)

    // 先正常做一版，拿到真实的 ready 文件
    const first = await service.startStandardize({ captureId: capture.id, mode: 'auto' }, { runTask: fakeRunner() })
    check('前置：第一版 ready', first.job.status === 'ready', JSON.stringify(first.job))
    const readyBefore = [...mockDb.db.assets.values()].filter((asset) => asset.status === 'ready')
    check('前置：第一版两个 asset ready', readyBefore.length === 2, String(readyBefore.length))
    const filesBefore = listProcessed()
    check('前置：第一版发布了两个文件', filesBefore.length === 2, JSON.stringify(filesBefore))

    // 再造一个「崩溃遗留」的 updating 版本（版本号接在 ready 版本之后）
    seedGeneratingTransform(mockDb, capture, { ageMs: 60000 + 5000, version: 2 })

    const recovered = await service.startStandardize(
      { captureId: capture.id, mode: 'auto', force: true },
      { runTask: fakeRunner() },
    )
    check('强制恢复后产出第 3 版', recovered.job.version === 3, String(recovered.job.version))

    const readyAfter = [...mockDb.db.assets.values()].filter((asset) => asset.status === 'ready')
    check(
      '旧 ready 行未被改写（路径/摘要/版本都不变）',
      readyAfter.length === 4 &&
        readyBefore.every((before) => {
          const after = mockDb.db.assets.get(before.id)
          return after !== undefined && after.status === 'ready' && after.storage_path === before.storage_path
        }),
      JSON.stringify(readyAfter.map((asset) => [asset.version, asset.status])),
    )
    const filesAfter = listProcessed()
    check(
      '旧 ready 文件一个都没被删',
      filesBefore.every((file) => filesAfter.includes(file)),
      JSON.stringify({ filesBefore, filesAfter }),
    )
  }

  // 8d. 新鲜 generating 的阈值边界：age < 超时 → 不算陈旧
  {
    processedRoot = freshProcessedRoot()
    const capture = makeCapture({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000022', relativePath: '数学/一年级上/boundary.jpg' })
    const mockDb = createMockDb({ captures: [capture] })
    const service = makeService(mockDb)
    seedGeneratingTransform(mockDb, capture, { ageMs: 30000 })

    let caught = null
    try {
      await service.startStandardize({ captureId: capture.id, mode: 'auto', force: true }, { runTask: fakeRunner() })
    } catch (error) {
      caught = error
    }
    check(
      'age < 超时的 generating 即使 force=true 也仍然 BUSY（不误杀在跑任务）',
      caught?.code === 'STANDARDIZATION_BUSY',
      String(caught?.code),
    )
  }

  // -------------------------------------------------------------------------
  // 9. 非 registered / 无 page_id → 409
  // -------------------------------------------------------------------------
  {
    processedRoot = freshProcessedRoot()
    const capture = makeCapture({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000011', relativePath: '数学/一年级上/copied.jpg' })
    capture.status = 'copied'
    const mockDb = createMockDb({ captures: [capture] })
    const service = makeService(mockDb)

    let caught = null
    try {
      await service.startStandardize({ captureId: capture.id, mode: 'auto' }, { runTask: fakeRunner() })
    } catch (error) {
      caught = error
    }
    check('未 registered 的 Capture → CAPTURE_NOT_READY(409)', caught?.code === 'CAPTURE_NOT_READY' && caught?.status === 409,
      `${caught?.code}/${caught?.status}`)
  }

  {
    const capture = makeCapture({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000012', relativePath: '数学/一年级上/nopage.jpg', pageId: null })
    const mockDb = createMockDb({ captures: [capture] })
    const service = makeService(mockDb)

    let caught = null
    try {
      await service.startStandardize({ captureId: capture.id, mode: 'auto' }, { runTask: fakeRunner() })
    } catch (error) {
      caught = error
    }
    check(
      'page_id 为空的 Capture → CAPTURE_NOT_READY（不偷偷建页）',
      caught?.code === 'CAPTURE_NOT_READY',
      String(caught?.code),
    )
    check(
      'page_id 为空 → 没有插入任何 transform',
      mockDb.db.transforms.size === 0,
      String(mockDb.db.transforms.size),
    )
  }

  // -------------------------------------------------------------------------
  // 10. 不存在的 Capture → 404
  // -------------------------------------------------------------------------
  {
    processedRoot = freshProcessedRoot()
    const mockDb = createMockDb()
    const service = makeService(mockDb)
    let caught = null
    try {
      await service.startStandardize(
        { captureId: '99999999-9999-4999-8999-999999999999', mode: 'auto' },
        { runTask: fakeRunner() },
      )
    } catch (error) {
      caught = error
    }
    check('不存在的 Capture → CAPTURE_NOT_FOUND(404)', caught?.code === 'CAPTURE_NOT_FOUND' && caught?.status === 404,
      `${caught?.code}/${caught?.status}`)
  }

  // -------------------------------------------------------------------------
  // 11. 非法参数
  // -------------------------------------------------------------------------
  {
    processedRoot = freshProcessedRoot()
    const mockDb = createMockDb()
    const service = makeService(mockDb)

    let caught = null
    try {
      await service.startStandardize({ captureId: 'not-a-uuid' }, { runTask: fakeRunner() })
    } catch (error) {
      caught = error
    }
    check('capture_id 非 UUID → INVALID_UUID(400)', caught?.code === 'INVALID_UUID' && caught?.status === 400,
      `${caught?.code}/${caught?.status}`)

    caught = null
    try {
      await service.startStandardize({ captureId: '11111111-1111-4111-8111-111111111111', mode: 'manual' },
        { runTask: fakeRunner() })
    } catch (error) {
      caught = error
    }
    check('mode=manual → INVALID_BODY(400)（本切片只支持 auto）', caught?.code === 'INVALID_BODY',
      String(caught?.code))
  }

  // -------------------------------------------------------------------------
  // 12. 查询：getStatus / listTransforms
  // -------------------------------------------------------------------------
  {
    processedRoot = freshProcessedRoot()
    const capture = makeCapture({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000013', relativePath: '数学/一年级上/query.jpg' })
    const mockDb = createMockDb({ captures: [capture] })
    const service = makeService(mockDb)

    const before = await service.getStatus({ captureId: capture.id })
    check('未处理时 getStatus → transform=null', before.transform === null, JSON.stringify(before.transform))
    check('未处理时 job.status=none', before.job.status === 'none', String(before.job.status))
    check(
      'getStatus 返回 capture.originalUrl（不返回绝对路径）',
      typeof before.capture.originalUrl === 'string' && before.capture.originalUrl.startsWith('/wrongbook/originals/'),
      String(before.capture.originalUrl),
    )
    check(
      'getStatus 响应里没有绝对路径',
      !JSON.stringify(before).includes(root) && !JSON.stringify(before).includes(processedRoot),
      '含绝对路径',
    )

    await service.startStandardize({ captureId: capture.id, mode: 'auto' }, { runTask: fakeRunner() })
    const after = await service.getStatus({ captureId: capture.id })
    check('处理后 getStatus → transform 非空', after.transform !== null, 'null')
    check('处理后 job.status=ready', after.job.status === 'ready', String(after.job.status))
    check('处理后 assets 有两个且都 ready', after.assets.length === 2 && after.assets.every((a) => a.status === 'ready'),
      JSON.stringify(after.assets.map((a) => [a.kind, a.status])))
    check(
      'ready asset 带展示 URL（assets 路由）',
      after.assets.every((asset) => typeof asset.url === 'string' && asset.url.startsWith('/wrongbook/assets?asset_id=')),
      JSON.stringify(after.assets.map((asset) => asset.url)),
    )
    check(
      'getStatus 的 asset 不回传 storage_path',
      after.assets.every((asset) => asset.storagePath === undefined && asset.storage_path === undefined),
      JSON.stringify(after.assets[0]),
    )

    const history = await service.listTransforms({ captureId: capture.id })
    check('listTransforms → 1 条', history.items.length === 1, String(history.items.length))
    check(
      'listTransforms 摘要含 quality / rotation / output',
      history.items[0].quality !== null && history.items[0].rotation !== null && history.items[0].output !== null,
      JSON.stringify(Object.keys(history.items[0])),
    )
    check(
      'listTransforms 摘要里没有完整 homography 矩阵（历史列表只给摘要）',
      history.items[0].homography === undefined,
      JSON.stringify(Object.keys(history.items[0])),
    )
  }

  // -------------------------------------------------------------------------
  // 13. 读取派生图：ready 才可读、路径 containment
  // -------------------------------------------------------------------------
  {
    processedRoot = freshProcessedRoot()
    const capture = makeCapture({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000014', relativePath: '数学/一年级上/read.jpg' })
    const mockDb = createMockDb({ captures: [capture] })
    const service = makeService(mockDb)

    const result = await service.startStandardize({ captureId: capture.id, mode: 'auto' }, { runTask: fakeRunner() })
    const standardized = [...mockDb.db.assets.values()].find((asset) => asset.kind === 'standardized')

    const opened = await service.openAssetForRead(standardized.id)
    check('ready asset 可读', typeof opened.stream?.pipe === 'function', String(opened.stream))
    check('返回的媒体类型是 image/jpeg', opened.mediaType === 'image/jpeg', String(opened.mediaType))
    check('返回的 size 与数据库记录一致', opened.size === Number(standardized.byte_size), `${opened.size} vs ${standardized.byte_size}`)
    opened.stream.destroy()

    // 未知 id → 404
    let caught = null
    try {
      await service.openAssetForRead('88888888-8888-4888-8888-888888888888')
    } catch (error) {
      caught = error
    }
    check('未知 asset_id → ASSET_NOT_FOUND(404)', caught?.code === 'ASSET_NOT_FOUND' && caught?.status === 404,
      `${caught?.code}/${caught?.status}`)

    // generating → 409
    mockDb.db.assets.set('dddddddd-dddd-4ddd-8ddd-000000000001', {
      id: 'dddddddd-dddd-4ddd-8ddd-000000000001',
      capture_id: capture.id,
      transform_id: result.job.transformId,
      kind: 'thumbnail',
      status: 'generating',
      storage_path: null,
      media_type: null,
      byte_size: null,
      width: null,
      height: null,
      sha256: null,
      version: 1,
      last_error: null,
    })
    caught = null
    try {
      await service.openAssetForRead('dddddddd-dddd-4ddd-8ddd-000000000001')
    } catch (error) {
      caught = error
    }
    check(
      'generating 的 asset → ASSET_NOT_READY(409)',
      caught?.code === 'ASSET_NOT_READY' && caught?.status === 409,
      `${caught?.code}/${caught?.status}`,
    )

    // storage_path 越界 → 不读，报 NOT_FOUND
    const escaping = [...mockDb.db.assets.values()].find((asset) => asset.kind === 'thumbnail')
    const originalPath = escaping.storage_path
    escaping.storage_path = '../../etc/passwd'
    caught = null
    try {
      await service.openAssetForRead(escaping.id)
    } catch (error) {
      caught = error
    }
    check(
      'storage_path 含 ../ → 拒绝读取（不泄露文件内容）',
      caught !== null && caught.code === 'STORAGE_WRITE_FAILED',
      String(caught?.code),
    )
    check(
      'storage_path 越界错误里不回显那个路径',
      !String(caught?.message).includes('etc/passwd'),
      String(caught?.message),
    )
    escaping.storage_path = originalPath

    // 绝对路径 → 拒绝
    escaping.storage_path = '/etc/passwd'
    caught = null
    try {
      await service.openAssetForRead(escaping.id)
    } catch (error) {
      caught = error
    }
    check('storage_path 是绝对路径 → 拒绝', caught !== null, '居然读了 /etc/passwd')
    escaping.storage_path = originalPath
  }

  // -------------------------------------------------------------------------
  // 14. 发布冲突：目标已存在 → 拒绝覆盖
  // -------------------------------------------------------------------------
  {
    processedRoot = freshProcessedRoot()
    const capture = makeCapture({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000015', relativePath: '数学/一年级上/collide.jpg' })
    const mockDb = createMockDb({ captures: [capture] })
    const service = makeService(mockDb)

    // 预先在目标路径放一个文件（模拟「同一 transform id 已有文件」）
    // transformId 是随机的，所以只能先跑一次拿到 id，再删库重跑。
    const first = await service.startStandardize({ captureId: capture.id, mode: 'auto' }, { runTask: fakeRunner() })
    const standardizedRow = [...mockDb.db.assets.values()].find((asset) => asset.kind === 'standardized')
    const targetRelative = standardizedRow.storage_path
    check('首次发布成功，目标文件存在', statSync(path.join(processedRoot, targetRelative)).isFile(), targetRelative)

    // 造第二个 capture，用同一个 transform id 发布（手工塞一条 transform）
    const capture2 = makeCapture({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000016', relativePath: '数学/一年级上/collide2.jpg' })
    mockDb.db.captures.set(capture2.id, capture2)
    mockDb.db.transforms.set(first.job.transformId + '-clone', {
      id: first.job.transformId,
      page_id: capture2.page_id,
      source_capture_id: capture2.id,
      version: 1,
      operations_json: {},
      created_at: new Date(),
    })
    // 把已知存在的文件路径绑定到一个新 asset 上，验证 publish 的「目标必须不存在」
    let caught = null
    try {
      await service.publishOutputs(
        {
          standardized: { absolutePath: path.join(processedRoot, 'standardized', capture.id, first.job.transformId, 'standardized.jpg'), width: 1, height: 1, byteSize: 1, mediaType: 'image/jpeg', digest: Buffer.alloc(32) },
          thumbnail: { absolutePath: path.join(processedRoot, 'standardized', capture.id, first.job.transformId, 'standardized.jpg'), width: 1, height: 1, byteSize: 1, mediaType: 'image/jpeg', digest: Buffer.alloc(32) },
        },
        { id: first.job.transformId, version: 1 },
        capture,
      )
    } catch (error) {
      caught = error
    }
    check(
      '发布目标已存在 → PUBLISH_CONFLICT（绝不覆盖旧文件）',
      caught?.code === 'PUBLISH_CONFLICT',
      String(caught?.code),
    )
    check(
      '冲突时旧文件仍在（未被删除）',
      statSync(path.join(processedRoot, targetRelative)).isFile(),
      targetRelative,
    )
  }

  // -------------------------------------------------------------------------
  // 15. 契约校验函数本身（Node 必须自己查，不能只信 Python）
  // -------------------------------------------------------------------------
  {
    processedRoot = freshProcessedRoot()
    const limits = { standardizeMaxEdge: 2560, thumbnailMaxEdge: 640 }
    const good = {
      ok: true,
      operations: goodOperations(),
      outputs: {
        standardized: { path: '/x/a.jpg', width: 1600, height: 1200, byte_size: 100, media_type: 'image/jpeg' },
        thumbnail: { path: '/x/b.jpg', width: 640, height: 480, byte_size: 50, media_type: 'image/jpeg' },
      },
    }
    check('契约校验：合法结果通过', validateTaskResult(good, limits) === null, String(validateTaskResult(good, limits)))

    // 零矩阵
    const zeroMatrix = structuredClone(good)
    zeroMatrix.operations.homography.matrix = [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 1],
    ]
    check(
      '契约校验：退化矩阵（行列式 0）被拒',
      validateTaskResult(zeroMatrix, limits) !== null,
      '居然通过了',
    )

    // 四角越界
    const escapingQuad = structuredClone(good)
    escapingQuad.operations.input.quad[0] = [-5, 10]
    check(
      '契约校验：四角越出原图被拒',
      validateTaskResult(escapingQuad, limits) !== null,
      '居然通过了',
    )

    // frame 边参与 warp
    const frameWarp = structuredClone(good)
    frameWarp.operations.edges[0] = { ...frameWarp.operations.edges[0], visibility: 'frame', used_for_warp: true }
    check(
      '契约校验：frame 边被标为 used_for_warp 时被拒',
      validateTaskResult(frameWarp, limits) !== null,
      '居然通过了',
    )

    // ready 但带 reason_codes
    const contradiction = structuredClone(good)
    contradiction.operations.quality.reason_codes = ['X']
    check(
      '契约校验：decision=ready 却带 reason_codes 被拒（自相矛盾）',
      validateTaskResult(contradiction, limits) !== null,
      '居然通过了',
    )

    // 放大
    const upscaled = structuredClone(good)
    upscaled.operations.output.upscaled = true
    check('契约校验：输出被声明为放大时被拒', validateTaskResult(upscaled, limits) !== null, '居然通过了')

    // 180°
    const halfTurn = structuredClone(good)
    halfTurn.operations.rotation.quarter_turns = 2
    check('契约校验：quarter_turns=2（180°）被拒（本步不判 180°）',
      validateTaskResult(halfTurn, limits) !== null, '居然通过了')

    // 尺寸不一致
    const mismatch = structuredClone(good)
    mismatch.outputs.standardized.width = 999
    check('契约校验：文件尺寸与声明不一致被拒', validateTaskResult(mismatch, limits) !== null, '居然通过了')

    // 缩略图超限
    const bigThumb = structuredClone(good)
    bigThumb.outputs.thumbnail.width = 1280
    check('契约校验：缩略图长边超过配置上限被拒', validateTaskResult(bigThumb, limits) !== null, '居然通过了')
  }

  // -------------------------------------------------------------------------
  // 16. 路径构造
  // -------------------------------------------------------------------------
  {
    processedRoot = freshProcessedRoot()
    const standardized = buildAssetRelativePath('standardized', 'cap-x', 'tr-y')
    const thumbnail = buildAssetRelativePath('thumbnail', 'cap-x', 'tr-y')
    check(
      'standardized 路径形如 standardized/<cap>/<tr>/standardized.jpg',
      standardized === 'standardized/cap-x/tr-y/standardized.jpg',
      standardized,
    )
    check(
      'thumbnail 路径形如 thumbnails/<cap>/<tr>/thumbnail.jpg',
      thumbnail === 'thumbnails/cap-x/tr-y/thumbnail.jpg',
      thumbnail,
    )
  }
} finally {
  rmSync(root, { recursive: true, force: true })
  for (const directory of processedRoots) rmSync(directory, { recursive: true, force: true })
}

const ok = finish()
process.exit(ok ? 0 : 1)
