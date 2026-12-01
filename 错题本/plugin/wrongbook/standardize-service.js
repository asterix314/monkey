// 错题本插件 · 标准化业务服务（DESIGN §10.3 / §12 / §12.1 / §12.2）
//
// 这一层是切片的**唯一**知道「数据库 + 文件系统 + Python 三者如何对齐」的地方。
// 路由层不做业务判断，Python 不碰数据库与发布。
//
// 一次标准化的完整时序（每一步的失败语义都写在对应方法上）：
//
//   1. 锁 Capture（FOR UPDATE）→ 取 page_id / original_path / 状态
//   2. 判定「已 ready 且非 force」→ 直接返回既有结果（不重复处理）
//   3. 判定「同 Capture 有活跃任务」→ STANDARDIZATION_BUSY(409)
//      活跃的判定不含**陈旧** generating（updated_at 早于配置超时）：那种
//      任务几乎必然是 Host 在 Python 执行期间崩溃留下的死行。非 force 时
//      仍报 BUSY（并提示可 force），force 时先按状态机把它们收尾成 failed
//      （last_error=STALE_GENERATING_RECOVERED），再走新增版本 —— 否则这张
//      Capture 会永久 409，只能手工改库。
//   4. 同事务插入 transform(version=max+1) + 两个 asset(status='generating')
//   5. **提交事务**（Python 是长任务，绝不持事务）
//   6. 跑 Python（60s 超时，stdout/stderr 有上限，SIGKILL 兜底）
//   7. Node 复核：矩阵 / 四角 / 尺寸 / 契约（不信 Python 的 decision）
//   8. 两个文件都校验后按「临时目录 rename」发布（发布前目标必须不存在）
//   9. 一个事务里把两个 asset 一起 UPDATE 成 ready（或 failed）
//
// 关键不变量（违反任何一条都是数据损坏）：
//   · 原件只读：处理前后 SHA-256 / 字节数 / mtime 必须完全一致；
//   · ready 是终态：重做永远新增版本，绝不 UPDATE 旧版本的 asset；
//   · needs_review 时绝不写 ready（哪怕两张图都生成成功）；
//   · pages.status 保持原值：标准化成功不得改写页面状态；
//   · 数据里只存 POSIX 相对路径，绝不存绝对路径；读取时 lexical + realpath 双重校验。

import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, realpath, rename, rm, stat, unlink } from 'node:fs/promises'
import path from 'node:path'

import { ArchiveError, ArchiveStore, isSafeRelativePath } from './archive-store.js'
import { ImportError, importError } from './import-service.js'
import { probeImage } from './image-probe.js'
import { PythonTaskError, runStandardizeTask } from './python-runner.js'

/** 标准化专属错误码 → HTTP 状态 + 可重试性。 */
const STANDARDIZE_ERROR_TABLE = {
  INVALID_BODY: { status: 400, retryable: false },
  INVALID_UUID: { status: 400, retryable: false },
  CAPTURE_NOT_FOUND: { status: 404, retryable: false },
  ASSET_NOT_FOUND: { status: 404, retryable: false },
  ASSET_NOT_READY: { status: 409, retryable: false },
  STANDARDIZATION_BUSY: { status: 409, retryable: true },
  CAPTURE_NOT_READY: { status: 409, retryable: false },
  TRANSFORM_NOT_FOUND: { status: 404, retryable: false },
  PROCESS_FAILED: { status: 500, retryable: true },
  PROCESS_TIMEOUT: { status: 500, retryable: true },
  OUTPUT_INVALID: { status: 500, retryable: true },
  PYTHON_UNAVAILABLE: { status: 503, retryable: true },
  // 低置信度不是「服务器错误」：任务本身成功跑完，只是结果需要人工确认。
  // 用 409 表达「当前状态不满足直接使用 ready 图」，与 ASSET_NOT_READY 同族。
  NEEDS_REVIEW: { status: 409, retryable: false },
  STORAGE_WRITE_FAILED: { status: 500, retryable: true },
  PUBLISH_CONFLICT: { status: 500, retryable: true },
}

/**
 * 标准化失败的错误。
 *
 * 继承 ImportError 是为了让 index.js 的 sendFailure() 一行都不用改：
 * 它只认识 ImportError / ArchiveError 两种类型，PageError 也是同样的做法。
 */
export class StandardizeError extends ImportError {
  /**
   * @param {string} code 业务错误码（见 STANDARDIZE_ERROR_TABLE）
   * @param {string} message 面向用户的中文说明（不得含绝对路径、SQL、stack）
   * @param {number} [status] HTTP 状态码；缺省按错误码表
   * @param {boolean} [retryable] 是否可原样重试；缺省按错误码表
   * @param {object} [extra] 附加给 UI 的上下文（如 { reasonCodes })
   */
  constructor(code, message, status, retryable, extra = {}) {
    const entry = STANDARDIZE_ERROR_TABLE[code]
    super(
      code,
      message,
      retryable === undefined ? (entry?.retryable ?? false) : retryable,
      status === undefined ? (entry?.status ?? 500) : status,
    )
    this.name = 'StandardizeError'
    this.extra = extra ?? {}
  }
}

/** 规范 UUID 文本形式（8-4-4-4-12）。与 page-service 同一规则。 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 临时目录名：与 archive-store 的 staging 目录同名，便于人工识别与清理。 */
export const TMP_DIR_NAME = '.wrongbook-tmp'

/** asset kind 白名单：只两种，路由层也按这个集合校验。 */
export const ASSET_KINDS = Object.freeze(['standardized', 'thumbnail'])

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100

/**
 * 生成派生图的 POSIX 相对路径（相对 processed_root）。
 *
 * 路径里含 captureId 与 transformId 两层：重做会得到新 transformId，
 * 因此旧版本的文件**永远不会**被新版本覆盖 —— 这是「旧文件不删」能够成立的
 * 前提，而不是靠调用方自觉。
 *
 * @param {'standardized'|'thumbnail'} kind 资产类型
 * @param {string} captureId captures.id
 * @param {string} transformId page_transforms.id
 * @returns {string} 形如 `standardized/<uuid>/<uuid>/standardized.jpg`
 */
export function buildAssetRelativePath(kind, captureId, transformId) {
  const directory = kind === 'standardized' ? 'standardized' : 'thumbnails'
  const filename = kind === 'standardized' ? 'standardized.jpg' : 'thumbnail.jpg'
  const joined = path.posix.join(directory, captureId, transformId, filename)
  if (!isSafeRelativePath(joined)) {
    // 两个参数都来自数据库的 uuid 列；拼出不安全路径只可能是数据被手工改坏。
    throw new StandardizeError('STORAGE_WRITE_FAILED', '派生图路径不安全')
  }
  return joined
}

/** 校验并返回一个 UUID 参数（INVALID_UUID 而不是让 PG 抛 22P02 → 500）。 */
export function requireUuid(value, field) {
  if (typeof value !== 'string' || value === '') {
    throw new StandardizeError('INVALID_BODY', `缺少必填字段：${field}`)
  }
  if (!UUID_PATTERN.test(value)) {
    throw new StandardizeError('INVALID_UUID', `${field} 不是合法的 UUID`)
  }
  return value.toLowerCase()
}

/** 把 limit 夹到 [1, MAX_LIMIT]。 */
export function clampLimit(value) {
  const numeric = Number(value)
  if (!Number.isInteger(numeric) || numeric <= 0) return DEFAULT_LIMIT
  return Math.min(numeric, MAX_LIMIT)
}

/**
 * 从数据库行里读一个 bytea 值为 32 字节 Buffer。
 *
 * pg 默认把 bytea 读成 Buffer；但 mock / 某些驱动配置会返回 hex 字符串。
 * 两种都接受，长度不对则返回 null（调用方按「记录不完整」处理）。
 *
 * @param {any} value bytea 值
 * @returns {Buffer|null} 32 字节摘要或 null
 */
export function toDigest(value) {
  if (value === null || value === undefined) return null
  if (Buffer.isBuffer(value)) return value.length === 32 ? value : null
  if (typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value)) {
    return Buffer.from(value, 'hex')
  }
  return null
}

/**
 * 标准化服务。
 */
export class StandardizeService {
  /**
   * @param {{
   *   pool: import('pg').Pool,
   *   schema: string,
   *   processedRoot: string,
   *   originalsRoot: string,
   *   pythonPath: string,
   *   scriptPath: string,
   *   timeoutMs: number,
   *   standardizeMaxEdge: number,
   *   thumbnailMaxEdge: number,
   *   jpegQuality: number,
   *   pythonMaxOutputBytes: number,
   *   identifyTimeoutMs?: number,
   *   log?: any,
   * }} options 依赖
   */
  constructor(options) {
    this.pool = options.pool
    this.schema = options.schema
    this.processedRoot = path.resolve(options.processedRoot)
    this.pythonPath = options.pythonPath
    this.scriptPath = options.scriptPath
    this.timeoutMs = options.timeoutMs
    this.standardizeMaxEdge = options.standardizeMaxEdge
    this.thumbnailMaxEdge = options.thumbnailMaxEdge
    this.jpegQuality = options.jpegQuality
    this.pythonMaxOutputBytes = options.pythonMaxOutputBytes
    // probeImage 的超时（identify）。缺省 10s 与导入层一致。
    this.identifyTimeoutMs = options.identifyTimeoutMs ?? 10000
    this.log = options.log
    // 复用导入层的路径安全实现：originals_root 的越界防护只有一份真源。
    this.originals = new ArchiveStore({ root: options.originalsRoot })
    /** @type {Promise<string> | undefined} realpath 结果缓存 */
    this._canonicalProcessedRoot = undefined
  }

  // ---- 路径安全 ----------------------------------------------------------

  /**
   * 解析 processed_root 的真实路径（穿透 symlink）。
   *
   * @returns {Promise<string>} 规范化后的根目录
   */
  async canonicalProcessedRoot() {
    if (this._canonicalProcessedRoot === undefined) {
      this._canonicalProcessedRoot = (async () => {
        // 先 mkdir -p 再 realpath。
        //
        // 为什么允许自动创建：processed_root 是**本插件自己的**目录（不是用户
        // 的归档盘），首次运行时它必然还不存在；要求用户先手工建目录只会让
        // 「第一次标准化就失败」。而 originals_root 相反：那是用户的归档目录，
        // 不存在就应该报错（原件不可变，不能替用户在他没想到的位置建树）。
        try {
          await mkdir(this.processedRoot, { recursive: true })
        } catch {
          throw new StandardizeError(
            'STORAGE_WRITE_FAILED',
            '无法创建派生图根目录（processed_root 的父目录不可写）',
          )
        }
        return await realpath(this.processedRoot)
      })().catch((error) => {
        // 失败不缓存：目录被创建/挂载后下一次应能成功
        this._canonicalProcessedRoot = undefined
        if (error instanceof StandardizeError) throw error
        throw new StandardizeError(
          'STORAGE_WRITE_FAILED',
          '派生图根目录不可访问（processed_root 指向的目录不存在或没有权限）',
        )
      })
    }
    return this._canonicalProcessedRoot
  }

  /**
   * 把数据库里的相对路径解析成绝对路径，并确保没有越出 processed_root。
   *
   * 三道闸门与 ArchiveStore.resolveOriginal 一致：
   *   1. 相对路径规则（不接受客户端传路径，只接受库里读出的值）；
   *   2. path.resolve 之后仍在 root + sep 之下；
   *   3. 存在时 realpath 复核（防有人在派生目录里放指向外面的符号链接）。
   *
   * @param {string} relPath 数据库 storage_path
   * @param {{ mustExist?: boolean }} [options] mustExist=true 时要求文件存在
   * @returns {Promise<string>} 绝对路径
   */
  async resolveProcessedPath(relPath, { mustExist = true } = {}) {
    const root = await this.canonicalProcessedRoot()
    if (!isSafeRelativePath(relPath)) {
      // 库里读到坏路径说明数据被改坏；对外只说「不存在」，不回显那个路径
      throw new StandardizeError('STORAGE_WRITE_FAILED', '派生图路径不合法')
    }
    const absolute = path.resolve(root, relPath)
    if (absolute !== root && !absolute.startsWith(root + path.sep)) {
      throw new StandardizeError('STORAGE_WRITE_FAILED', '派生图路径越界')
    }
    if (!mustExist) return absolute

    let canonical
    try {
      canonical = await realpath(absolute)
    } catch {
      throw new StandardizeError('ASSET_NOT_FOUND', '派生图文件不存在')
    }
    if (canonical !== root && !canonical.startsWith(root + path.sep)) {
      throw new StandardizeError('ASSET_NOT_FOUND', '派生图路径越界（符号链接指向根之外）')
    }
    return canonical
  }

  // ---- 事务辅助 ----------------------------------------------------------

  /**
   * 在**专用连接**上跑一个事务。
   *
   * 为什么必须专用连接而不是 pool.query：事务的 BEGIN/COMMIT 必须落在同一条
   * 物理连接上；pool.query 每次可能借出不同连接，那种「事务」是假的。
   *
   * 失败一律 ROLLBACK；即使 ROLLBACK 本身失败也把原始错误抛出去
   * （掩盖原始错误比泄漏一个事务更糟）。
   *
   * @template T
   * @param {(client: import('pg').PoolClient) => Promise<T>} work 事务体
   * @returns {Promise<T>} 事务体返回值
   */
  async withTransaction(work) {
    const client = await this.pool.connect()
    let begun = false
    try {
      await client.query('BEGIN')
      begun = true
      const result = await work(client)
      await client.query('COMMIT')
      begun = false
      return result
    } catch (error) {
      if (begun) {
        try {
          await client.query('ROLLBACK')
        } catch (rollbackError) {
          this.log?.warn('标准化事务回滚失败：%s', rollbackError?.message ?? String(rollbackError))
        }
      }
      throw error
    } finally {
      // 必须归还连接：漏 release 会把连接池耗尽（长期运行后整插件卡死）
      client.release()
    }
  }

  /** 把 pg 错误收敛成业务错误，与导入层的口径一致。 */
  translateDatabaseError(error, stage) {
    if (error instanceof ImportError) return error
    if (typeof error?.code === 'string' && ['57P01', '57P02', '57P03', '08000', '08001', '08003', '08004', '08006'].includes(error.code)) {
      this.log?.warn('%s 失败：数据库不可用（%s）', stage, error.code)
      return importError('DATABASE_UNAVAILABLE', '数据库暂时不可用，请稍后重试')
    }
    return error
  }

  // ---- 查询 --------------------------------------------------------------

  /**
   * 取一张 Capture 的关键字段（含 page_id）。
   *
   * @param {any} runner pool 或事务 client
   * @param {string} captureId captures.id
   * @param {{ forUpdate?: boolean }} [options] forUpdate=true 时加行锁
   * @returns {Promise<any>} 行；不存在时抛 CAPTURE_NOT_FOUND
   */
  async fetchCaptureRow(runner, captureId, { forUpdate = false } = {}) {
    const sql =
      `select id, page_id, status, original_path, media_type, byte_size, width, height, last_error
         from ${this.schema}.captures
        where id = $1` + (forUpdate ? ' for update' : '')
    const result = await runner.query(sql, [captureId])
    if (result.rowCount === 0) {
      throw new StandardizeError('CAPTURE_NOT_FOUND', '照片不存在或已被删除')
    }
    return result.rows[0]
  }

  /**
   * 取某张 Capture 的最新 transform（按版本倒序）。
   *
   * @param {any} runner pool 或事务 client
   * @param {string} captureId captures.id
   * @returns {Promise<any|null>} 行或 null
   */
  async fetchLatestTransform(runner, captureId) {
    const result = await runner.query(
      `select id, page_id, source_capture_id, version, operations_json, created_at
         from ${this.schema}.page_transforms
        where source_capture_id = $1
        order by version desc, created_at desc
        limit 1`,
      [captureId],
    )
    if (result.rowCount === 0) return null
    return result.rows[0]
  }

  /**
   * 取某个 transform 的两个 asset。
   *
   * `age_ms` 由**数据库时间**算出（`now() - updated_at`），不用进程内时钟：
   * 陈旧判定必须在 Host 重启后依然成立，而进程内存里的「任务开始时间」
   * 一重启就没了；同时避免 Host 与 PostgreSQL 的时区/时钟偏差把 60s 的
   * 阈值放大或缩小。
   *
   * @param {any} runner pool 或事务 client
   * @param {string} transformId page_transforms.id
   * @returns {Promise<any[]>} asset 行（按 kind 排序）
   */
  async fetchAssetsForTransform(runner, transformId) {
    const result = await runner.query(
      `select id, capture_id, transform_id, kind, status, storage_path, media_type,
              byte_size, width, height, sha256, version, last_error, created_at, updated_at,
              (extract(epoch from (now() - updated_at)) * 1000)::bigint as age_ms
         from ${this.schema}.image_assets
        where transform_id = $1
        order by kind`,
      [transformId],
    )
    return result.rows
  }

  /**
   * 判断一个 transform 是否「两个 asset 都 ready」。
   *
   * 只有这种版本才算「已完成」：一个 ready 一个 failed 说明发布中途失败，
   * 不能被当成可复用结果（那会把半成品当成成品返回给 UI）。
   *
   * @param {any[]} assets asset 行
   * @returns {boolean} 两个都 ready 才 true
   */
  isTransformReady(assets) {
    if (!Array.isArray(assets) || assets.length !== 2) return false
    return assets.every((asset) => asset.status === 'ready')
  }

  /**
   * 一条 generating asset 是否已**陈旧**。
   *
   * 判定依据是 `updated_at` 距今超过任务超时（`timeoutMs`，默认 60s）。
   * 为什么用它做阈值：Python 任务的硬超时就是 `timeoutMs`，超时后 runner
   * 会杀进程并把 asset 写成 failed。所以「generating 且年龄 > 超时」只可能
   * 是**没人会再来收尾**的死行（Host 崩溃、进程被 SIGKILL、机器断电），
   * 而不是一个仍在跑的任务。
   *
   * `age_ms` 由 SQL 用 `now()` 算出（见 fetchAssetsForTransform）：判定用
   * 数据库时间，因此 Host 重启后仍然有效，也不受进程内时钟漂移影响。
   *
   * 缺 `age_ms`（老查询/手写行）时按「不陈旧」处理 —— 宁可多报一次 BUSY，
   * 也不要把一个可能仍在跑的任务误判成死行。
   *
   * @param {any} asset asset 行
   * @returns {boolean} 陈旧才 true
   */
  isStaleGenerating(asset) {
    if (asset === null || typeof asset !== 'object') return false
    if (asset.status !== 'generating') return false
    const ageMs = Number(asset.age_ms)
    if (!Number.isFinite(ageMs)) return false
    return ageMs > this.staleTimeoutMs()
  }

  /**
   * 陈旧判定的阈值（毫秒）：与 Python 任务硬超时同源。
   *
   * 取 `timeoutMs` 而不是另配一个常量：两个值一旦分叉，「任务还在跑但已被
   * 判死」或「任务已死却还占着 BUSY」就必然出现其中一种。
   *
   * @returns {number} 毫秒
   */
  staleTimeoutMs() {
    const configured = Number(this.timeoutMs)
    return Number.isFinite(configured) && configured > 0 ? configured : 60000
  }

  /**
   * 过滤掉陈旧 generating，只留真正活跃的 asset。
   *
   * @param {any[]} assets asset 行
   * @returns {any[]} 活跃（非陈旧 generating）的行
   */
  activeAssets(assets) {
    if (!Array.isArray(assets)) return []
    return assets.filter((asset) => asset.status === 'generating' && !this.isStaleGenerating(asset))
  }

  /**
   * 判断一个 transform 是否「有活跃任务」（非陈旧 generating）。
   *
   * @param {any[]} assets asset 行
   * @returns {boolean} 存在**未陈旧**的 generating 才 true
   */
  hasActiveJob(assets) {
    return this.activeAssets(assets).length > 0
  }

  /**
   * 判断一次「失败」到底是技术失败，还是**待复核**（低置信度）。
   *
   * 数据层没有第三态：DDL 只有 generating/ready/failed。所以「待复核」被编码成
   * 两个 asset 都 failed、且两条 last_error 都以 `NEEDS_REVIEW:` 开头
   * （markJobNeedsReview 写入的口径）。
   *
   * 为什么必须两条都满足：只有一条带前缀说明发布中途出了问题，那是真正的
   * 技术失败，把它显示成「待复核」会让用户去做一次不可能有用的人工确认。
   *
   * @param {any[]} assets asset 行
   * @returns {boolean} 恰好两条 failed 且都带待复核前缀才 true
   */
  isNeedsReview(assets) {
    if (!Array.isArray(assets) || assets.length !== 2) return false
    return assets.every(
      (asset) =>
        asset.status === 'failed' &&
        typeof asset.last_error === 'string' &&
        asset.last_error.startsWith('NEEDS_REVIEW:'),
    )
  }

  /**
   * 判断一个 transform 是否有**陈旧** generating（此前崩溃留下的死行）。
   *
   * @param {any[]} assets asset 行
   * @returns {boolean} 存在陈旧 generating 才 true
   */
  hasStaleGenerating(assets) {
    return Array.isArray(assets) && assets.some((asset) => this.isStaleGenerating(asset))
  }

  /**
   * 把 asset 行整理成 UI/API 友好的形状。
   *
   * `url` 只给路由相对地址（`/wrongbook/assets?asset_id=...`），
   * **绝不**回传 storage_path 之外的任何文件系统信息，更不回传绝对路径。
   *
   * @param {any} row image_assets 行
   * @returns {object} 面向 UI 的 asset
   */
  presentAsset(row) {
    const digest = toDigest(row.sha256)
    return {
      id: row.id,
      kind: row.kind,
      status: row.status,
      version: row.version,
      mediaType: row.media_type,
      byteSize: row.byte_size === null || row.byte_size === undefined ? null : Number(row.byte_size),
      width: row.width,
      height: row.height,
      sha256: digest === null ? null : digest.toString('hex'),
      // 只有 ready 才有可读 URL：generating/failed 时文件可能还不存在或不完整
      url: row.status === 'ready' ? `/wrongbook/assets?asset_id=${encodeURIComponent(row.id)}` : null,
      lastError: row.last_error,
      createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
      updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    }
  }

  /**
   * 把 operations_json 整理成 API 返回的诊断（只挑 UI 需要的部分）。
   *
   * 完整 operations 里有 homography.matrix（9 个数），6B 的四角编辑器与
   * 重放都需要它，所以原样带上；但**不带**任何文件系统路径。
   *
   * @param {any} operations jsonb 值（pg 已解析成对象）
   * @returns {object|null} 诊断
   */
  presentOperations(operations) {
    if (operations === null || typeof operations !== 'object') return null
    return operations
  }

  /**
   * GET /wrongbook/standardize 的查询：最新 transform + 两个 asset + 诊断。
   *
   * @param {{ captureId: string }} input 参数
   * @returns {Promise<object>} 状态
   */
  async getStatus({ captureId } = {}) {
    const id = requireUuid(captureId, 'capture_id')
    const capture = await this.fetchCaptureRow(this.pool, id)
    const transform = await this.fetchLatestTransform(this.pool, id)

    if (transform === null) {
      return {
        captureId: id,
        capture: {
          id: capture.id,
          pageId: capture.page_id,
          status: capture.status,
          width: capture.width,
          height: capture.height,
          originalUrl: this.originalUrl(capture.original_path),
        },
        transform: null,
        assets: [],
        job: { status: 'none' },
      }
    }

    const assets = await this.fetchAssetsForTransform(this.pool, transform.id)
    return {
      captureId: id,
      capture: {
        id: capture.id,
        pageId: capture.page_id,
        status: capture.status,
        width: capture.width,
        height: capture.height,
        originalUrl: this.originalUrl(capture.original_path),
      },
      transform: {
        id: transform.id,
        pageId: transform.page_id,
        version: transform.version,
        createdAt: transform.created_at instanceof Date ? transform.created_at.toISOString() : transform.created_at,
        operations: this.presentOperations(transform.operations_json),
      },
      assets: assets.map((row) => this.presentAsset(row)),
      job: {
        // 陈旧 generating 视为失败：它背后没有任何活着的进程会再来推进，
        // 继续显示「生成中」只会让 UI 无限转圈且不给用户 force 的入口。
        //
        // 判定顺序是「ready → generating → needs_review → failed」：
        //   · ready 必须最先，因为它是终态且是唯一可用的结果；
        //   · needs_review 排在 failed 之前，否则低置信度会被当成技术失败，
        //     用户就看不到「需要人工确认四角」这个真实原因。
        status: this.isTransformReady(assets)
          ? 'ready'
          : this.hasActiveJob(assets)
            ? 'generating'
            : this.isNeedsReview(assets)
              ? 'needs_review'
              : 'failed',
        transformId: transform.id,
        version: transform.version,
      },
    }
  }

  /**
   * 启动恢复候选：宿主重启后应该自动重跑的那些 Capture（决定②）。
   *
   * 候选必须**同时**满足（缺一不可，每一条都对应一类误判）：
   *   1. Capture 本身可处理：`status='registered'` 且已挂页 —— 否则
   *      startStandardize 会直接 CAPTURE_NOT_READY，排进去只是白跑；
   *   2. 它的**最新** transform 上至少有一条陈旧的 generating —— 最新的
   *      已经是 ready/failed/needs_review 时，重跑会覆盖一个有效的终态决定；
   *   3. 同 transform 上**没有**活跃 generating —— 否则那个任务可能还活着，
   *      把它判死会与仍在写盘的进程打架；
   *   4. 同 Capture 的**任何**历史版本都没有「完整 ready」（standardized 与
   *      thumbnail 同时 ready）—— 有旧 ready 时按 DESIGN 不该回退显示旧图，
   *      但也不该再自动重跑：那属于「用户点了重做」的场景，不是崩溃恢复。
   *
   * 第 4 条刻意用「任意历史版本」，而不是「最新版本」：本函数只负责找出
   * 「一次都没成功过、且被判死的任务」；历史上有过成品说明这条链路本身
   * 是通的，剩下的只是这一次失败，交给用户决定。
   *
   * SQL 只做 SELECT：回收与新建版本必须发生在 startStandardize 的预约事务里
   * （否则两次事务之间再崩溃一次，就永远扫不到这条记录了）。
   *
   * @param {{ limit?: number }} [options] 候选上限
   * @returns {Promise<string[]>} capture id，按 created_at / id 升序
   */
  async listStaleRecoveryCandidates({ limit = 100 } = {}) {
    const safeLimit = clampLimit(limit)
    const timeoutMs = this.staleTimeoutMs()
    try {
      const result = await this.pool.query(
        `select c.id
           from ${this.schema}.captures c
           cross join lateral (
             select pt.id, pt.version
               from ${this.schema}.page_transforms pt
              where pt.source_capture_id = c.id
              order by pt.version desc, pt.created_at desc
              limit 1
           ) latest
          where c.status = 'registered'
            and c.page_id is not null
            and exists (
              select 1
                from ${this.schema}.image_assets stale
               where stale.transform_id = latest.id
                 and stale.status = 'generating'
                 and stale.updated_at < now() - ($1::bigint * interval '1 millisecond')
            )
            and not exists (
              select 1
                from ${this.schema}.image_assets active
               where active.transform_id = latest.id
                 and active.status = 'generating'
                 and active.updated_at >= now() - ($1::bigint * interval '1 millisecond')
            )
            and not exists (
              select 1
                from ${this.schema}.page_transforms old
                join ${this.schema}.image_assets standardized
                  on standardized.transform_id = old.id
                 and standardized.kind = 'standardized'
                 and standardized.status = 'ready'
                join ${this.schema}.image_assets thumbnail
                  on thumbnail.transform_id = old.id
                 and thumbnail.kind = 'thumbnail'
                 and thumbnail.status = 'ready'
               where old.source_capture_id = c.id
            )
          order by c.created_at asc, c.id asc
          limit $2`,
        [timeoutMs, safeLimit],
      )
      return result.rows.map((row) => row.id)
    } catch (error) {
      throw this.translateDatabaseError(error, '扫描陈旧标准化任务')
    }
  }

  /**
   * GET /wrongbook/transforms：版本历史摘要（不含完整 operations）。
   *
   * @param {{ captureId: string, limit?: number }} input 参数
   * @returns {Promise<{items: object[]}>} 历史
   */
  async listTransforms({ captureId, limit } = {}) {
    const id = requireUuid(captureId, 'capture_id')
    const safeLimit = clampLimit(limit)
    // 先确认 Capture 存在：不存在的 id 与「存在但没版本」对 UI 是两件事
    await this.fetchCaptureRow(this.pool, id)

    const result = await this.pool.query(
      `select t.id, t.page_id, t.version, t.created_at,
              t.operations_json -> 'quality'      as quality,
              t.operations_json -> 'rotation'     as rotation,
              t.operations_json -> 'output'       as output,
              (select a.status from ${this.schema}.image_assets a where a.transform_id = t.id and a.kind = 'standardized') as standardized_status,
              (select a.status from ${this.schema}.image_assets a where a.transform_id = t.id and a.kind = 'thumbnail')    as thumbnail_status
         from ${this.schema}.page_transforms t
        where t.source_capture_id = $1
        order by t.version desc, t.created_at desc
        limit $2`,
      [id, safeLimit],
    )

    return {
      items: result.rows.map((row) => ({
        id: row.id,
        pageId: row.page_id,
        version: row.version,
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
        quality: row.quality ?? null,
        rotation: row.rotation ?? null,
        output: row.output ?? null,
        assets: {
          standardized: row.standardized_status ?? null,
          thumbnail: row.thumbnail_status ?? null,
        },
      })),
    }
  }

  /**
   * 构建原件的展示 URL（与 ImportService.presentCapture 同一口径）。
   *
   * @param {string} relativePath captures.original_path
   * @returns {string} 路由相对地址
   */
  originalUrl(relativePath) {
    const segments = String(relativePath ?? '').split('/')
    return `/wrongbook/originals/${segments.map(encodeURIComponent).join('/')}`
  }

  // ---- 主流程：触发一次标准化 --------------------------------------------

  /**
   * POST /wrongbook/standardize：触发（或复用）一次标准化。
   *
   * @param {{ captureId: string, mode?: string, force?: boolean }} input 参数
   * @param {{ runTask?: Function }} [overrides] 测试注入点（生产不用）
   * @returns {Promise<{reused: boolean, job: object}>} 任务描述
   */
  async startStandardize({ captureId, mode, force } = {}, overrides = {}) {
    const id = requireUuid(captureId, 'capture_id')
    if (mode !== undefined && mode !== null && mode !== 'auto') {
      // 本切片只有 auto：manual（人工四角）是 6C。提前拒绝比静默忽略安全。
      throw new StandardizeError('INVALID_BODY', `不支持的 mode：${mode}（本切片只支持 auto）`)
    }

    // ---- 预约：短事务，只做「判定 + 插行」，不跑 Python ----
    const reservation = await this.withTransaction(async (client) => {
      // 先锁 Capture：这是「同 Capture 只能有一个活跃任务」的**数据库级**保证。
      // 两个并发请求会在这里串行化，第二个提交后再查一定看得见 first 的
      // generating 行 —— 不依赖任何进程内 Set。
      const capture = await this.fetchCaptureRow(client, id, { forUpdate: true })
      if (capture.status !== 'registered') {
        throw new StandardizeError('CAPTURE_NOT_READY', '这张照片尚未完成归档，不能标准化')
      }
      if (capture.page_id === null) {
        // Option A 之后不应出现；真出现了说明历史数据没补页，宁可明确报错，
        // 也不要在这里偷偷建页（那会把归组语义塞进标准化服务）。
        throw new StandardizeError('CAPTURE_NOT_READY', '这张照片尚未归入任何页面，不能标准化')
      }

      const existing = await this.fetchLatestTransform(client, id)
      const existingAssets = existing === null ? [] : await this.fetchAssetsForTransform(client, existing.id)

      // 已 ready 且非 force → 复用，不重复处理
      if (existing !== null && this.isTransformReady(existingAssets) && force !== true) {
        return { reuse: true, transform: existing, assets: existingAssets, capture }
      }
      if (this.hasActiveJob(existingAssets)) {
        throw new StandardizeError(
          'STANDARDIZATION_BUSY',
          '这张照片正在标准化中，请稍候',
          409,
          true,
          { transformId: existing.id, version: existing.version },
        )
      }
      // 陈旧 generating（Host 在 Python 执行期间崩溃留下的死行）。
      //
      // 非 force：**仍然报 BUSY** —— 我们不替用户做破坏性决定，也不做后台
      // 自动重跑（那是 6B 的启动清扫）。
      // force：先按状态机把这些行合法收尾成 failed，再继续分配新版本。
      // 只改状态与 last_error，**不删任何文件**、不碰旧 ready 版本。
      if (existing !== null && this.hasStaleGenerating(existingAssets)) {
        if (force !== true) {
          throw new StandardizeError(
            'STANDARDIZATION_BUSY',
            '上一次标准化可能异常中断（已超过任务超时），可强制重做（force=true）恢复',
            409,
            true,
            { transformId: existing.id, version: existing.version, stale: true },
          )
        }
        await this.recoverStaleGenerating(client, existingAssets)
      }

      // 页内版本号必须原子分配。同一 Page 可能有多张 Capture（6B 的合并之后），
      // 两个不同 Capture 同时重做会同时算到 max+1 —— 用事务级 advisory lock
      // 把「按 page_id 分配版本」串行化，唯一约束 (page_id, version) 是第二道。
      await client.query('select pg_advisory_xact_lock(hashtext($1))', [`wrongbook:page:${capture.page_id}`])

      const versionResult = await client.query(
        `select coalesce(max(version), 0) + 1 as next_version
           from ${this.schema}.page_transforms
          where page_id = $1`,
        [capture.page_id],
      )
      const version = Number(versionResult.rows[0].next_version)

      // 预留时的 operations_json 只放「进行中」需要的字段：它是 jsonb NOT NULL，
      // 但完整诊断要等 Python 跑完才知道。带 status='generating' 让「进行中」
      // 与「已完成」在数据层就可区分，而不是靠 asset 状态反推。
      const provisional = {
        schema_version: 1,
        algorithm: 'lab-a-ransac-v1',
        source: {
          capture_id: id,
          origW: capture.width,
          origH: capture.height,
          coordinate_space: 'exif-applied-original-pixels',
          exif_orientation: null,
        },
        input: { mode: 'auto', quad: null },
        generation: {
          status: 'generating',
          started_at: new Date().toISOString(),
          requested_by: 'api',
          force: force === true,
        },
      }

      const transformResult = await client.query(
        `insert into ${this.schema}.page_transforms (page_id, source_capture_id, version, operations_json)
         values ($1, $2, $3, $4::jsonb)
         returning id, page_id, source_capture_id, version, created_at`,
        [capture.page_id, id, version, JSON.stringify(provisional)],
      )
      const transform = transformResult.rows[0]

      // 两个 asset 同事务插入 generating：保证「有 transform 就一定有两条
      // 待生成记录」，发布阶段才能用一条 UPDATE 一起推到 ready。
      const assets = []
      for (const kind of ASSET_KINDS) {
        const assetResult = await client.query(
          `insert into ${this.schema}.image_assets (capture_id, transform_id, kind, status, version)
           values ($1, $2, $3, 'generating', $4)
           returning id, capture_id, transform_id, kind, status, storage_path, media_type,
                     byte_size, width, height, sha256, version, last_error, created_at, updated_at`,
          [id, transform.id, kind, transform.version],
        )
        assets.push(assetResult.rows[0])
      }

      return { reuse: false, transform, assets, capture }
    })

    if (reservation.reuse) {
      return {
        reused: true,
        job: {
          captureId: id,
          transformId: reservation.transform.id,
          version: reservation.transform.version,
          status: 'ready',
        },
      }
    }

    // ---- 事务外：真干活 ----
    try {
      const job = await this.executeJob(reservation, overrides)
      return { reused: false, job }
    } catch (error) {
      // executeJob 自己已经把 asset 写成 failed；这里只做错误翻译，
      // 保证路由层拿到的是带 status 的业务错误。
      throw this.translateJobError(error)
    }
  }

  /**
   * 把任务错误翻译成 StandardizeError。
   *
   * @param {any} error 原始错误
   * @returns {Error} 可抛出的错误
   */
  translateJobError(error) {
    if (error instanceof ImportError) return error
    if (error instanceof PythonTaskError) {
      const code = STANDARDIZE_ERROR_TABLE[error.code] === undefined ? 'PROCESS_FAILED' : error.code
      return new StandardizeError(code, error.message)
    }
    if (error instanceof ArchiveError) {
      return new StandardizeError('PROCESS_FAILED', '无法读取归档原件（可能已被移动或删除）')
    }
    return this.translateDatabaseError(error, '标准化任务')
  }

  /**
   * 执行一次已预约的标准化任务（事务外）。
   *
   * 顺序刻意是「**先全部校验 → 再全部发布 → 最后一次性写库**」：
   *   · 任何一步失败都不会留下「一张 ready 一张 failed」的半完成版本；
   *   · 文件发布在写库之前，所以数据库里出现 ready 时文件一定已经就位。
   *
   * @param {{transform: any, assets: any[], capture: any}} reservation 预约结果
   * @param {{runTask?: Function}} overrides 测试注入点
   * @returns {Promise<object>} job 描述
   */
  async executeJob(reservation, overrides = {}) {
    const { transform, assets, capture } = reservation
    const startedAt = Date.now()
    const jobId = randomUUID()
    const byKind = Object.fromEntries(assets.map((asset) => [asset.kind, asset]))

    /**
     * 本次任务的临时目录。
     *
     * 在 try **内部**才能赋值：canonicalProcessedRoot() 会 mkdir/realpath，
     * 那是会失败的外部调用。若在 try 之前就 await，它一失败就绕过了统一
     * 失败收尾，asset 会永久停在 'generating'，这张 Capture 之后**永远**
     * 报 STANDARDIZATION_BUSY。
     */
    let tmpDir = null

    try {
      // ---- 1. 解析原件绝对路径（越界防护 + 必须存在）----
      let originalPath
      try {
        originalPath = await this.originals.resolveOriginal(capture.original_path, { mustExist: true })
      } catch (error) {
        throw new StandardizeError('CAPTURE_NOT_FOUND', '归档原件不存在或不可读', 404, false)
      }

      // ---- 2. 原件快照（处理前后必须完全一致）----
      const before = await snapshotFile(originalPath)

      // ---- 3. 建临时目录并跑 Python ----
      // 用**规范化后的**根拼：processedRoot 自身可能是符号链接，而
      // inspectOutputs 拿 realpath 去比对，基准不一致会把合法输出判成越界。
      tmpDir = path.join(await this.canonicalProcessedRoot(), TMP_DIR_NAME, jobId)
      await mkdir(tmpDir, { recursive: true })
      const task = {
        source_path: originalPath,
        work_dir: tmpDir,
        capture_id: capture.id,
        standardized_max_edge: this.standardizeMaxEdge,
        thumbnail_max_edge: this.thumbnailMaxEdge,
        jpeg_quality: this.jpegQuality,
        algorithm: 'lab-a-ransac-v1',
      }
      const runTask = overrides.runTask ?? runStandardizeTask
      let pythonResult
      try {
        pythonResult = await runTask({
          pythonPath: this.pythonPath,
          scriptPath: this.scriptPath,
          task,
          timeoutMs: this.timeoutMs,
          maxOutputBytes: this.pythonMaxOutputBytes,
          standardizeMaxEdge: this.standardizeMaxEdge,
          thumbnailMaxEdge: this.thumbnailMaxEdge,
        })
      } catch (error) {
        if (error instanceof PythonTaskError) {
          // 技术失败：asset failed + 错误码；transform 保留诊断（记录失败原因）
          await this.markJobFailed(transform, byKind, error.code, this.jobFailureReason(error))
          throw error
        }
        throw error
      }

      // ---- 4. 复核输出文件（尺寸/媒体类型/SHA-256 都来自真实解码）----
      const outputs = await this.inspectOutputs(pythonResult.outputs, tmpDir)

      // ---- 5. 原件未被改动 ----
      const after = await snapshotFile(originalPath)
      if (before.sha256 !== after.sha256 || before.byteSize !== after.byteSize || before.mtimeMs !== after.mtimeMs) {
        // 这不是「任务失败」而是严重的系统问题：有人改了原件。
        // 绝不发布派生图（否则派生图与原件的关系就不可追溯了）。
        await this.markJobFailed(transform, byKind, 'OUTPUT_INVALID', '原件在处理过程中被改动')
        throw new StandardizeError('PROCESS_FAILED', '原件在处理过程中被改动，已中止')
      }

      // ---- 6. 判定 ready / needs_review ----
      const operations = this.buildOperations(pythonResult.operations, capture, jobId, startedAt)
      const decision = operations.quality?.decision === 'ready' ? 'ready' : 'needs_review'

      if (decision !== 'ready') {
        // 低置信度：**绝不写 ready**。两张图都生成了也不发布成可用资产。
        // 诊断保留在 transform.operations_json 里（含 reason_codes 与四角），
        // 6C 的人工四角编辑器会从这里预填。
        const reasons = Array.isArray(operations.quality?.reason_codes)
          ? operations.quality.reason_codes.join(',')
          : 'UNKNOWN'
        await this.markJobNeedsReview(transform, byKind, operations, reasons)
        throw new StandardizeError(
          'NEEDS_REVIEW',
          '检测置信度不足，需要人工确认四角',
          409,
          false,
          { reasonCodes: operations.quality?.reason_codes ?? [], transformId: transform.id, version: transform.version },
        )
      }

      // ---- 7. 发布：两个文件都到位后才写库 ----
      const published = await this.publishOutputs(outputs, transform, capture)

      // ---- 8. 一个事务里把两个 asset 一起推到 ready ----
      const readyAssets = await this.withTransaction(async (client) => {
        const updated = []
        for (const kind of ASSET_KINDS) {
          const info = published[kind]
          const asset = byKind[kind]
          const result = await client.query(
            `update ${this.schema}.image_assets
                set status = 'ready',
                    storage_path = $2,
                    media_type = $3,
                    byte_size = $4,
                    width = $5,
                    height = $6,
                    sha256 = $7,
                    last_error = NULL
              where id = $1
                and status = 'generating'
            returning id, capture_id, transform_id, kind, status, storage_path, media_type,
                      byte_size, width, height, sha256, version, last_error, created_at, updated_at`,
            [
              asset.id,
              info.storagePath,
              info.mediaType,
              info.byteSize,
              info.width,
              info.height,
              info.digest,
            ],
          )
          if (result.rowCount === 0) {
            // 期间被别的进程改成 failed（例如超时清理）：这是并发冲突，
            // 整个事务回滚，绝不留下「一张 ready 一张 generating」。
            throw new StandardizeError('PROCESS_FAILED', '派生图状态已被其他任务改变，请重试')
          }
          updated.push(result.rows[0] ?? { ...asset, status: 'ready' })
        }

        // transform 的诊断也一起写（与 asset 状态同一事务，保证一致）
        await client.query(
          `update ${this.schema}.page_transforms
              set operations_json = $2::jsonb
            where id = $1`,
          [transform.id, JSON.stringify(operations)],
        )
        return updated
      })

      // 发布成功、库已提交：临时目录现在可以清了（里面只剩同一份图的副本）。
      // 只删**本任务自己的** <jobId> 目录，绝不碰 .wrongbook-tmp 本身或别的
      // 任务目录（那里同时可能有其他请求正在用的文件）。
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
      tmpDir = null

      return {
        captureId: capture.id,
        transformId: transform.id,
        version: transform.version,
        status: 'ready',
        assets: readyAssets.map((row) => this.presentAsset(row)),
        quality: operations.quality,
        elapsedMs: Date.now() - startedAt,
      }
    } catch (error) {
      // needs_review：状态已由 markJobNeedsReview 写好，文件留在临时目录供
      // 6C 的诊断与人工四角使用（planner 明确允许），所以这里不做清理。
      if (error instanceof StandardizeError && error.code === 'NEEDS_REVIEW') throw error

      // 其余任何失败都必须把 asset 收尾成 failed。
      //
      // 为什么**不能**只处理 PROCESS_FAILED：发布冲突（PUBLISH_CONFLICT）、
      // 写盘失败（STORAGE_WRITE_FAILED）、数据库异常都会走到这里。只要有一条
      // asset 停在 'generating'，这张 Capture 就会被 hasActiveJob() 判成
      // 「有活跃任务」，之后**永远**返回 STANDARDIZATION_BUSY —— 一次磁盘
      // 抖动会把这张照片永久锁死。markJobFailed 带 `status='generating'`
      // 条件，对已 ready 的版本是 no-op，所以无条件调用是安全的。
      const code =
        error instanceof PythonTaskError
          ? error.code
          : error instanceof StandardizeError
            ? error.code
            : 'PROCESS_FAILED'
      await this.markJobFailed(transform, byKind, code, this.jobFailureReason(error)).catch(() => {})

      // 清理本任务的临时目录：失败时里面只有半成品，留着只会让
      // .wrongbook-tmp 无限增长（诊断信息已进 operations_json / last_error）。
      // tmpDir 为 null 说明失败发生在确定临时目录之前，没有东西可清。
      if (tmpDir !== null) await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
      throw error
    }
  }

  /**
   * 生成面向用户/日志的失败原因（**不含绝对路径**）。
   *
   * @param {any} error 失败原因
   * @returns {string} 一行原因
   */
  jobFailureReason(error) {
    if (error instanceof PythonTaskError) {
      const detail = error.pythonCode ?? error.code
      return `${detail}`
    }
    if (error instanceof ImportError) return error.code
    return 'PROCESS_FAILED'
  }

  /**
   * 把 Python 的 operations 补上本层才知道的信息（jobId、耗时、generation 状态）。
   *
   * **不改** Python 给出的四角/矩阵/质量，只在旁边追加，保持「算法输出的
   * 单一真源在 Python」这条边界。
   *
   * @param {object} operations Python 返回的 operations
   * @param {any} capture captures 行
   * @param {string} jobId 本次任务 id
   * @param {number} startedAt 开始时刻（Date.now）
   * @returns {object} 完整 operations
   */
  buildOperations(operations, capture, jobId, startedAt) {
    return {
      ...operations,
      source: {
        ...(operations.source ?? {}),
        capture_id: capture.id,
      },
      generation: {
        status: 'completed',
        job_id: jobId,
        started_at: new Date(startedAt).toISOString(),
        elapsed_ms: Date.now() - startedAt,
        requested_by: 'api',
      },
    }
  }

  /**
   * 复核 Python 写出的两个文件。
   *
   * 为什么必须回读真实文件：Python 可以在 JSON 里写任何尺寸，而 asset 的
   * width/height/media_type 是图库与查看器的直接依据。这里用 identify 读
   * 真实字节，并用 SHA-256 + stat 交叉核对字节数。
   *
   * @param {object} outputs Python 的 outputs
   * @param {string} tmpDir 临时目录（输出必须在这里面）
   * @returns {Promise<object>} kind → {absolutePath, byteSize, width, height, mediaType, digest}
   */
  async inspectOutputs(outputs, tmpDir) {
    const resolved = {}
    const canonicalTmp = await realpath(tmpDir)
    for (const kind of ASSET_KINDS) {
      const entry = outputs?.[kind]
      if (entry === null || typeof entry !== 'object') {
        throw new StandardizeError('OUTPUT_INVALID', `缺少派生图：${kind}`)
      }
      const declared = path.resolve(entry.path)
      // Python 必须把文件写在 work_dir 内：不接受它往别处写（哪怕路径合法）
      if (declared !== canonicalTmp && !declared.startsWith(canonicalTmp + path.sep)) {
        throw new StandardizeError('OUTPUT_INVALID', '派生图写出到了临时目录之外')
      }
      // 再按 **真实路径** 复核一次：stat 会跟随符号链接，如果 work_dir 里被放了
      // 一个指向 processed_root 之外的链接，只查词法路径就会把它放过去，
      // 随后 rename 会把外部文件搬进派生目录（等于改写插件目录之外的东西）。
      const absolute = await realpath(declared).catch(() => null)
      if (absolute === null || (absolute !== canonicalTmp && !absolute.startsWith(canonicalTmp + path.sep))) {
        throw new StandardizeError('OUTPUT_INVALID', '派生图路径越界（符号链接指向临时目录之外）')
      }
      const info = await stat(absolute).catch(() => null)
      if (info === null || !info.isFile() || info.size === 0) {
        throw new StandardizeError('OUTPUT_INVALID', '派生图文件缺失或为空')
      }
      let probe
      try {
        probe = await probeImage(absolute, { timeoutMs: this.identifyTimeoutMs })
      } catch {
        throw new StandardizeError('OUTPUT_INVALID', '派生图无法被解码为受支持的图片')
      }
      if (probe.mediaType !== 'image/jpeg') {
        throw new StandardizeError('OUTPUT_INVALID', '派生图必须是 JPEG')
      }
      if (Number(entry.width) !== probe.width || Number(entry.height) !== probe.height) {
        throw new StandardizeError('OUTPUT_INVALID', '派生图声明尺寸与真实解码不一致')
      }
      const digest = await hashFile(absolute)
      resolved[kind] = {
        absolutePath: absolute,
        byteSize: info.size,
        width: probe.width,
        height: probe.height,
        mediaType: probe.mediaType,
        digest,
      }
    }

    // 缩略图必须真的更小（否则「缩略图」名不副实，UI 排序/带宽假设会错）
    const standardLong = Math.max(resolved.standardized.width, resolved.standardized.height)
    const thumbLong = Math.max(resolved.thumbnail.width, resolved.thumbnail.height)
    if (thumbLong > standardLong) {
      throw new StandardizeError('OUTPUT_INVALID', '缩略图长边大于标准化图')
    }
    return resolved
  }

  /**
   * 把两个临时文件原子发布到 processed_root 下的最终路径。
   *
   * 「同文件系统 rename」是唯一的原子发布手段：临时目录与目标都在
   * processed_root 内，因此不会跨设备退化成「复制+删除」。
   * 发布前**目标必须不存在**（存在就报错，绝不覆盖）——这是「旧文件不删」
   * 能成立的前提：新版本永远用新 transformId，路径不可能撞。
   *
   * @param {object} outputs inspectOutputs 的结果
   * @param {any} transform page_transforms 行
   * @param {any} capture captures 行
   * @returns {Promise<object>} kind → {storagePath, ...}
   */
  async publishOutputs(outputs, transform, capture) {
    const root = await this.canonicalProcessedRoot()
    const published = {}
    const created = []

    try {
      for (const kind of ASSET_KINDS) {
        const source = outputs[kind]
        const storagePath = buildAssetRelativePath(kind, capture.id, transform.id)
        const destination = path.resolve(root, storagePath)
        if (destination !== root && !destination.startsWith(root + path.sep)) {
          throw new StandardizeError('PUBLISH_CONFLICT', '派生图发布路径越界')
        }
        const directory = path.dirname(destination)
        await mkdir(directory, { recursive: true })

        // mkdir 之后复核：子目录可能是本次刚建的，也可能是已存在的；
        // 两种都必须真实落在根内（防派生目录里有人放了逃逸的符号链接）。
        const canonicalDir = await realpath(directory).catch(() => null)
        if (canonicalDir === null || (canonicalDir !== root && !canonicalDir.startsWith(root + path.sep))) {
          throw new StandardizeError('PUBLISH_CONFLICT', '派生图目标目录越界')
        }

        // 发布前确认目标不存在（rename 会静默覆盖已存在的文件）
        const exists = await stat(destination).then(() => true).catch((error) => {
          if (error.code === 'ENOENT') return false
          throw new StandardizeError('PUBLISH_CONFLICT', '无法确认派生图目标状态')
        })
        if (exists) {
          throw new StandardizeError('PUBLISH_CONFLICT', '派生图目标已存在，拒绝覆盖')
        }

        try {
          await rename(source.absolutePath, destination)
        } catch {
          throw new StandardizeError('STORAGE_WRITE_FAILED', '发布派生图失败')
        }
        created.push(destination)
        published[kind] = { ...source, storagePath, absolutePath: destination }
      }
      return published
    } catch (error) {
      // 回滚本次已发布的文件：**只删本任务刚创建的**（路径含本 transformId，
      // 不可能指向旧版本），绝不触碰任何已存在的历史文件。
      for (const target of created) {
        await unlink(target).catch(() => {})
      }
      throw error
    }
  }

  /**
   * 把**陈旧** generating 收尾成 failed（`STALE_GENERATING_RECOVERED`）。
   *
   * 只在 force=true 的预约事务内调用（见 startStandardize）。语义边界：
   *   · 只动 status='generating' 且 `updated_at` 已超过任务超时的行 ——
   *     条件写进 SQL 而不是只靠上层判断，避免「判断时陈旧、更新时已被别人
   *     推进」的竞态把一条仍在跑的记录误杀；
   *   · 只写 status / last_error，不动 storage_path 等列，**不删文件**；
   *   · 旧 ready 版本完全不受影响（它们不在 generating 状态）。
   *
   * 状态机合法性：generating → failed 是 DDL 允许的唯一回退方向
   * （ready 是终态）。
   *
   * @param {any} client 事务 client（与插新版本同一事务，失败则一起回滚）
   * @param {any[]} assets 上一版本的 asset 行
   * @returns {Promise<number>} 实际收尾的行数
   */
  async recoverStaleGenerating(client, assets) {
    const ids = (Array.isArray(assets) ? assets : [])
      .filter((asset) => asset.status === 'generating')
      .map((asset) => asset.id)
      .filter((id) => typeof id === 'string')
    if (ids.length === 0) return 0
    const timeoutMs = this.staleTimeoutMs()
    const result = await client.query(
      `update ${this.schema}.image_assets
          set status = 'failed', last_error = $2
        where id = any($1::uuid[])
          and status = 'generating'
          and updated_at < now() - ($3::bigint * interval '1 millisecond')`,
      [ids, 'STALE_GENERATING_RECOVERED: 上次标准化异常中断（超过任务超时未完成）', timeoutMs],
    )
    const recovered = Number(result?.rowCount ?? 0)
    if (recovered > 0) {
      this.log?.warn(
        '回收陈旧 generating：%d 条（阈值 %dms，transform 版本已作废）',
        recovered,
        timeoutMs,
      )
    }
    return recovered
  }

  /**
   * 把两个 asset 标成 failed（技术失败或低置信度）。
   *
   * 两条硬规则：
   *   · `where status = 'generating'`：ready 是终态，绝不能把它改回 failed；
   *   · 合并成一条 SQL：避免「第一张改成 failed、第二张改的时候崩了」。
   *
   * @param {any} transform page_transforms 行
   * @param {Record<string, any>} byKind kind → asset 行
   * @param {string} code 错误码
   * @param {string} reason 失败原因（写进 last_error 的前缀之后）
   * @returns {Promise<void>}
   */
  async markJobFailed(transform, byKind, code, reason) {
    const detail = `${code}: ${reason}`.slice(0, 300)
    const ids = ASSET_KINDS.map((kind) => byKind[kind]?.id).filter((id) => typeof id === 'string')
    if (ids.length === 0) return
    try {
      await this.pool.query(
        `update ${this.schema}.image_assets
            set status = 'failed', last_error = $2
          where id = any($1::uuid[])
            and status = 'generating'`,
        [ids, detail],
      )
    } catch (error) {
      this.log?.warn('标记标准化失败状态出错（transform %s）：%s', transform.id, error?.message ?? String(error))
    }
  }

  /**
   * 低置信度：asset 标 failed 且 last_error 用 `NEEDS_REVIEW:<原因>` 前缀。
   *
   * 为什么前缀要统一：6B 的图库回退逻辑与 6C 的待复核队列都按这个前缀筛选。
   * 没有前缀就无法把「技术失败」与「需要人看」分开。
   *
   * @param {any} transform page_transforms 行
   * @param {Record<string, any>} byKind kind → asset 行
   * @param {object} operations 完整诊断
   * @param {string} reasons 逗号分隔的 reason_codes
   * @returns {Promise<void>}
   */
  async markJobNeedsReview(transform, byKind, operations, reasons) {
    const detail = `NEEDS_REVIEW:${reasons}`.slice(0, 300)
    const ids = ASSET_KINDS.map((kind) => byKind[kind]?.id).filter((id) => typeof id === 'string')
    if (ids.length === 0) return
    try {
      await this.withTransaction(async (client) => {
        await client.query(
          `update ${this.schema}.image_assets
              set status = 'failed', last_error = $2
            where id = any($1::uuid[])
              and status = 'generating'`,
          [ids, detail],
        )
        // transform 里保留完整诊断（含四角与矩阵）：6C 的人工四角编辑器
        // 从这里预填，所以哪怕 asset 是 failed 也必须留着。
        await client.query(
          `update ${this.schema}.page_transforms
              set operations_json = $2::jsonb
            where id = $1`,
          [transform.id, JSON.stringify(operations)],
        )
      })
    } catch (error) {
      this.log?.warn('记录待复核状态出错（transform %s）：%s', transform.id, error?.message ?? String(error))
    }
  }

  // ---- 读取派生图 --------------------------------------------------------

  /**
   * GET /wrongbook/assets：按 asset_id 读一张**已 ready 的**派生图。
   *
   * 三道闸门（缺一不可）：
   *   1. 按 id 查库 → 不存在 404；
   *   2. kind 必须是 standardized / thumbnail，status 必须 ready → 否则 409；
   *   3. storage_path 走 lexical + realpath containment → 越界 404。
   * 响应只给媒体类型/长度/流，**绝不**回传路径。
   *
   * @param {string} assetId image_assets.id
   * @returns {Promise<{mediaType: string, size: number, stream: import('node:stream').Readable}>}
   */
  async openAssetForRead(assetId) {
    const id = requireUuid(assetId, 'asset_id')
    const result = await this.pool.query(
      `select id, kind, status, storage_path, media_type, byte_size
         from ${this.schema}.image_assets
        where id = $1`,
      [id],
    )
    if (result.rowCount === 0) {
      throw new StandardizeError('ASSET_NOT_FOUND', '派生图不存在')
    }
    const row = result.rows[0]
    // 非派生类型（未来若加入其它 kind）一律按不存在处理，避免泄露表结构
    if (!ASSET_KINDS.includes(row.kind)) {
      throw new StandardizeError('ASSET_NOT_FOUND', '派生图不存在')
    }
    if (row.status !== 'ready') {
      throw new StandardizeError('ASSET_NOT_READY', '派生图尚未生成完成')
    }
    if (typeof row.storage_path !== 'string' || row.storage_path === '') {
      // ready 一定有 storage_path（数据库 CHECK 保证）；走到这里说明数据被改坏
      throw new StandardizeError('ASSET_NOT_FOUND', '派生图记录不完整')
    }

    const absolute = await this.resolveProcessedPath(row.storage_path, { mustExist: true })
    const info = await stat(absolute)
    if (!info.isFile()) {
      throw new StandardizeError('ASSET_NOT_FOUND', '派生图不是普通文件')
    }
    return {
      mediaType: row.media_type ?? 'image/jpeg',
      size: info.size,
      stream: createReadStream(absolute),
    }
  }
}

/**
 * 读一个文件的 SHA-256 / 字节数 / mtime，用于「原件未被改动」的核验。
 *
 * @param {string} absolutePath 文件绝对路径
 * @returns {Promise<{sha256: string, byteSize: number, mtimeMs: number}>} 快照
 */
async function snapshotFile(absolutePath) {
  const info = await stat(absolutePath)
  // 用流式哈希而不是 readFile：原件是 12 MP 手机照片（数 MB），整读进内存
  // 只是省一次系统调用，换来的是「峰值内存随并发任务线性上涨」。
  const digest = await hashFile(absolutePath)
  return {
    sha256: digest.toString('hex'),
    byteSize: info.size,
    mtimeMs: info.mtimeMs,
  }
}

/**
 * 流式计算文件 SHA-256（用于复核派生图，避免把大文件整读进内存）。
 *
 * @param {string} absolutePath 文件绝对路径
 * @returns {Promise<Buffer>} 32 字节摘要
 */
async function hashFile(absolutePath) {
  const hasher = createHash('sha256')
  const stream = createReadStream(absolutePath)
  await new Promise((resolve, reject) => {
    stream.on('data', (chunk) => hasher.update(chunk))
    stream.on('error', reject)
    stream.on('end', resolve)
  })
  return hasher.digest()
}
