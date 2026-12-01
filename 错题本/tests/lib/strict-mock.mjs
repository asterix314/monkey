// 严格 mock 数据库 —— 供批量 / 并发 / 恢复三个新测试共用。
//
// 设计原则与 verify_e2e_mock.mjs 一致（那边是内联版，不动它）：
//  1. mock 必须复刻真实数据库里**对实现行为有约束**的部分，而不是配合实现：
//       · uq_captures_sha256 → 同哈希让 ON CONFLICT 影响 0 行
//       · chk_captures_relative_path / chk_captures_original_filename
//       · 状态机 reserved→copied→registered，禁止回退
//       · chk_captures_registered_complete
//       · WHERE status=… 幂等保护 → 条件不匹配返回 rowCount 0
//  2. 未预期的 SQL 一律抛错，不静默返回空 rows（否则实现改 SQL 后会静默走错分支）。
//  3. 可以按需注入故障（faults），用来构造「复制成功但数据库未提交」这类中断现场。
//
// 为什么单独成模块：这三个测试都需要同一份约束语义。三份拷贝一旦漂移，
// 「测试通过」就只证明三份 mock 各自与自己的断言一致。

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** 插件目录：所有测试都以相对本文件的位置定位，绝不写死绝对路径。 */
export const PLUGIN = path.resolve(HERE, '../../plugin/wrongbook')

// 相对路径规则只有一份真源：直接用归档存储层的实现，不在测试里再抄一遍。
// 抄一份的后果是两边规则漂移 —— 那时「mock 放行」而「真实数据库拒绝」，
// 测试反而给出虚假信心。
import { isSafeRelativePath } from '../../plugin/wrongbook/archive-store.js'
export { isSafeRelativePath }

// 与 sql/002_seed_v1.sql 保持一致（directory_name 与 display_name 显式不同，
// 这样才能验证「分类名来自路径 join」而不是从显示名反推）
export const SUBJECTS = {
  math: { id: 's-math', code: 'math', display_name: '数学', directory_name: '数学' },
  chinese: { id: 's-chinese', code: 'chinese', display_name: '语文', directory_name: '语文' },
  english: { id: 's-english', code: 'english', display_name: '英语', directory_name: '英语' },
  other: { id: 's-other', code: 'other', display_name: '其他', directory_name: '其他' },
  unclassified: { id: 's-unclassified', code: 'unclassified', display_name: '未分类', directory_name: '未分类' },
}
export const TERMS = {
  g1t1: { id: 't-g1t1', code: 'g1t1', display_name: '一年级上学期', directory_name: '一年级上' },
  g1t2: { id: 't-g1t2', code: 'g1t2', display_name: '一年级下学期', directory_name: '一年级下' },
  unclassified: { id: 't-unclassified', code: 'unclassified', display_name: '未分类', directory_name: '未分类' },
}
const SUBJECT_BY_DIR = new Map(Object.values(SUBJECTS).map((row) => [row.directory_name, row]))
const TERM_BY_DIR = new Map(Object.values(TERMS).map((row) => [row.directory_name, row]))

/** 故意写坏的相对路径必须被拒：规则真源在 archive-store.js（见文件头 re-export 说明）。 */

export const sha256hex = (buffer) => createHash('sha256').update(buffer).digest('hex')
export const toHex = (buffer) => (Buffer.isBuffer(buffer) ? buffer.toString('hex') : String(buffer))

/** 造一个带 pg 风格 code 的错误。 */
export function pgError(code, constraint, message = 'mock 数据库拒绝该语句') {
  const error = new Error(message)
  error.code = code
  if (constraint !== undefined) error.constraint = constraint
  return error
}

/** 列出归档根下所有文件（不含 staging 目录）。 */
export function listArchiveFiles(root) {
  const found = []
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.wrongbook-tmp') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else found.push(path.relative(root, full))
    }
  }
  walk(root)
  return found.sort()
}

/**
 * 造几张真实可被 identify 读出的 PNG（全部写在临时目录内，不写版本库）。
 *
 * @param {string} dir 临时目录
 * @param {{width: number, height: number, color?: string}[]} specs 每张的规格
 * @returns {{buffer: Buffer, sha256: string}[]} 字节与摘要
 */
export function makePngs(dir, specs) {
  return specs.map((spec, index) => {
    const target = path.join(dir, `fixture-${index}-${spec.width}x${spec.height}.png`)
    execFileSync('convert', [
      '-size', `${spec.width}x${spec.height}`, `xc:${spec.color ?? 'white'}`, target,
    ], { stdio: 'pipe' })
    const buffer = readFileSync(target)
    return { buffer, sha256: sha256hex(buffer), name: path.basename(target), path: target }
  })
}

/**
 * 事务支撑（Option A：登记时必须在同一事务里建 Document + Page）。
 *
 * 抽成工厂函数是为了让 **strict-mock 与 verify_e2e_mock 的内联 mock 共用同一份**
 * 事务语义。两份拷贝一旦漂移，「测试通过」就只证明两份 mock 各自与自己的断言
 * 一致 —— 这正是 AGENTS.md §2.4 反复强调的反模式。
 *
 * 复刻的东西（每条都对应一条真实约束或一条真实语义）：
 *   · documents / pages 两张表与它们的外键（subject/term/document 必须存在）
 *   · fk_pages_preferred_capture_id：首选 Capture 必须属于本页
 *   · trig_captures_status_transition 的「只允许向前」
 *   · trig_pages_status_transition（INSERT 版）：organized 必须有首选 + ready asset
 *   · BEGIN/COMMIT/ROLLBACK：回滚丢弃本次事务的全部写入
 *   · FOR UPDATE 行锁：同一 capture 的事务串行化
 * 不实现：SQL 解析、索引、隔离级别、真正的并发调度。
 *
 * @param {{
 *   rows: Map<string, any>,
 *   documents: Map<string, any>,
 *   pages: Map<string, any>,
 *   faults: object,
 *   readCapture: (id: string) => any,
 * }} context 共享状态与 by-id 读取器
 * @returns {{connect: Function, openConnections: () => number, leakedTransactions: () => number}} 事务接口
 */
export function createTransactionSupport({ rows, documents, pages, faults, readCapture, log }) {
  /** captureId -> Promise 链尾（FOR UPDATE 的串行化点） */
  const captureLocks = new Map()
  /** 借出未归还的连接数 / 漏收尾的事务数（测试断言终态为 0） */
  let openConnections = 0
  let leakedTransactions = 0

  /** 按 directory_name 反查科目/学期 id（恢复分支用）。 */
  function classificationByPath(params) {
    const subject = SUBJECT_BY_DIR.get(params[0])
    const term = TERM_BY_DIR.get(params[1])
    return {
      rows: [{
        subject_id: subject !== undefined && subject.enabled !== false ? subject.id : null,
        term_id: term === undefined ? null : term.id,
      }],
      rowCount: 1,
    }
  }

  /** 取一个 capture 的行锁（同一 capture 的事务串行化，模拟 FOR UPDATE）。 */
  async function acquireCaptureLock(captureId) {
    const previous = captureLocks.get(captureId) ?? Promise.resolve()
    let release
    const held = new Promise((resolve) => {
      release = resolve
    })
    captureLocks.set(captureId, previous.then(() => held))
    await previous
    return release
  }

  /**
   * 一个事务的视图。
   *
   * 写操作先落 overlay，COMMIT 时合并、ROLLBACK 时丢弃 —— 这正是
   * 「登记失败不留孤儿 Document/Page」能够被测试的前提。
   */
  function createTransaction() {
    const overlay = { captures: new Map(), documents: new Map(), pages: new Map() }
    /** 本次事务持有的锁释放函数 */
    const releases = []
    let finished = false
    let nextDocId = 1
    let nextPageId = 1

    /**
     * 事务内读 capture：先看 overlay 再看已提交状态。
     *
     * 必须看 overlay，否则「同一事务里刚写的 page_id」对后续语句不可见 ——
     * 那样 fk_pages_preferred_capture_id 会误报「首选不属于本页」，把一条
     * 完全正确的登记语句判成失败。
     */
    function readCaptureInTx(id) {
      return overlay.captures.get(id) ?? readCapture(id)
    }

    function writeCapture(id, patch) {
      const current = readCaptureInTx(id)
      if (current === undefined) return null
      const next = { ...current, ...patch }
      overlay.captures.set(id, next)
      return next
    }

    const client = {
      get finished() {
        return finished
      },
      async query(sql, params = []) {
        const text = String(sql).replace(/\s+/g, ' ').trim()
        // 事务内语句也要进同一个审计日志：测试断言「实现发了哪些 SQL」
        // （例如「写 page_id 时是否带乐观条件」）靠的就是它。
        log?.push({ sql: text, params })

        if (/^begin$/i.test(text)) return { rows: [], rowCount: 0, command: 'BEGIN' }
        if (/^commit$/i.test(text)) {
          if (finished) return { rows: [], rowCount: 0, command: 'COMMIT' }
          finished = true
          // captures 的键是 **sha256hex**（uq_captures_sha256 的仲裁点），
          // 而 overlay 的键是 capture id。直接 set(key, value) 会插入一条以
          // id 为键的**重复行**，此后按 id 查到的可能是提交前的旧副本 ——
          // 「page_id 没写进去」这类假失败就是这么来的。所以按 id 找回原键。
          for (const [id, value] of overlay.captures) {
            const existingKey = [...rows.entries()].find(([, row]) => row.id === id)?.[0]
            rows.set(existingKey ?? id, value)
          }
          for (const [key, value] of overlay.documents) documents.set(key, value)
          for (const [key, value] of overlay.pages) pages.set(key, value)
          for (const release of releases) release()
          return { rows: [], rowCount: 0, command: 'COMMIT' }
        }
        if (/^rollback$/i.test(text)) {
          if (finished) return { rows: [], rowCount: 0, command: 'ROLLBACK' }
          finished = true
          overlay.captures.clear()
          overlay.documents.clear()
          overlay.pages.clear()
          for (const release of releases) release()
          return { rows: [], rowCount: 0, command: 'ROLLBACK' }
        }

        // ---- 锁 Capture 并读它当前状态 ----
        if (/^select id, status, page_id from app\.captures where id = \$1( for update)?$/i.test(text)) {
          const id = params[0]
          if (/for update/i.test(text)) {
            releases.push(await acquireCaptureLock(id))
          }
          const row = readCaptureInTx(id)
          return row === undefined
            ? { rows: [], rowCount: 0 }
            : { rows: [{ id: row.id, status: row.status, page_id: row.page_id }], rowCount: 1 }
        }

        // ---- 按路径反查分类 ----
        if (/^select \(select id from app\.subjects/i.test(text)) {
          return classificationByPath(params)
        }

        // ---- INSERT documents ----
        if (/^insert into app\.documents/i.test(text)) {
          if (faults.failDocumentInsert === true) {
            throw pgError('23503', 'fk_documents_subject_id', 'mock：注入的 document 插入失败')
          }
          const subject = Object.values(SUBJECTS).find((row) => row.id === params[0])
          const term = Object.values(TERMS).find((row) => row.id === params[1])
          if (subject === undefined) {
            throw pgError('23503', 'fk_documents_subject_id', `subject ${params[0]} 不存在`)
          }
          if (term === undefined) {
            throw pgError('23503', 'fk_documents_term_id', `term ${params[1]} 不存在`)
          }
          const id = `doc-${nextDocId++}`
          overlay.documents.set(id, {
            id,
            subject_id: params[0],
            term_id: params[1],
            source_type: 'other',
            created_at: new Date(),
          })
          return { rows: [{ id }], rowCount: 1 }
        }

        // ---- INSERT pages ----
        if (/^insert into app\.pages/i.test(text)) {
          if (faults.failPageInsert === true) {
            throw pgError('23503', 'fk_pages_document_id', 'mock：注入的 page 插入失败')
          }
          const statusMatch = /values \(\$1, '([a-z]+)'\)/i.exec(text)
          const status = statusMatch === null ? 'pending' : statusMatch[1]
          const documentId = params[0]
          if (!overlay.documents.has(documentId) && !documents.has(documentId)) {
            throw pgError('23503', 'fk_pages_document_id', `document ${documentId} 不存在`)
          }
          if (status === 'organized') {
            // trig_pages_status_transition（INSERT 版）：organized 必须有首选 + ready asset
            throw pgError('P0001', 'trig_pages_status_transition', 'page cannot be organized without a preferred capture')
          }
          const id = `page-${nextPageId++}`
          overlay.pages.set(id, {
            id,
            document_id: documentId,
            page_number: null,
            preferred_capture_id: null,
            status,
            notes: null,
            created_at: new Date(),
          })
          return { rows: [{ id }], rowCount: 1 }
        }

        // ---- UPDATE captures（page_id / status / last_error）----
        if (/^update app\.captures/i.test(text)) {
          const whereIndex = text.search(/\bwhere\b/i)
          const setPart = text.slice(0, whereIndex)
          const wherePart = text.slice(whereIndex)
          const idMatch = /where id = \$1/i.exec(wherePart)
          if (idMatch === null) {
            throw new Error(`mock：事务内 UPDATE captures 只支持 where id = $1 → ${text.slice(0, 120)}`)
          }
          const id = params[0]
          const row = readCaptureInTx(id)
          if (row === undefined) return { rows: [], rowCount: 0 }

          // WHERE 条件按**实现实际写了什么**判定，不替它补条件
          const literalStatus = /status = '([a-z]+)'/i.exec(wherePart)
          if (literalStatus !== null && row.status !== literalStatus[1]) {
            return { rows: [], rowCount: 0 }
          }
          // 支持 `status in ('a','b')`：实现把 status 与 page_id 合成一条 UPDATE
          // 时用的是 IN 列表，mock 必须如实按列表判定。
          const statusIn = /status in \(([^)]*)\)/i.exec(wherePart)
          if (statusIn !== null) {
            const allowed = statusIn[1].split(',').map((part) => part.trim().replace(/^'|'$/g, ''))
            if (!allowed.includes(row.status)) return { rows: [], rowCount: 0 }
          }
          if (/page_id is null/i.test(wherePart) && row.page_id !== null) {
            return { rows: [], rowCount: 0 }
          }

          // 解析 SET 子句：只接受已知列，未知列报错（不静默吞掉）
          const assignments = []
          for (const chunk of setPart.replace(/^\s*update app\.captures\s+set\s+/i, '').split(',')) {
            const part = chunk.trim()
            if (part === '') continue
            const literal = part.match(/^(status|last_error)\s*=\s*'([^']*)'$/i)
            if (literal !== null) {
              assignments.push({ column: literal[1].toLowerCase(), value: literal[2] })
              continue
            }
            const nullValue = part.match(/^(last_error|page_id)\s*=\s*null$/i)
            if (nullValue !== null) {
              assignments.push({ column: nullValue[1].toLowerCase(), value: null })
              continue
            }
            const bound = part.match(/^(page_id|status|last_error)\s*=\s*\$(\d+)$/i)
            if (bound !== null) {
              assignments.push({ column: bound[1].toLowerCase(), value: params[Number(bound[2]) - 1] })
              continue
            }
            throw new Error(`mock：事务内 UPDATE captures 不认识的赋值 "${part}" → ${text.slice(0, 160)}`)
          }

          const patch = {}
          for (const { column, value } of assignments) patch[column] = value

          const nextStatus = patch.status ?? row.status
          if (nextStatus !== row.status) {
            const allowed =
              (row.status === 'reserved' && (nextStatus === 'copied' || nextStatus === 'registered')) ||
              (row.status === 'copied' && nextStatus === 'registered') ||
              // 同状态更新（registered → registered）是允许的：Option A 的
              // 「旧版 registered+NULL 补挂页」正是靠它
              (row.status === 'registered' && nextStatus === 'registered')
            if (!allowed) {
              throw pgError('P0001', 'trig_captures_status_transition', `illegal capture status transition: ${row.status} -> ${nextStatus}`)
            }
          }
          if (nextStatus === 'registered') {
            const complete =
              typeof (patch.media_type ?? row.media_type) === 'string' &&
              /^image\//.test(patch.media_type ?? row.media_type) &&
              Number(patch.byte_size ?? row.byte_size) > 0 &&
              Number(patch.width ?? row.width) > 0 &&
              Number(patch.height ?? row.height) > 0
            if (!complete) {
              throw pgError('23514', 'chk_captures_registered_complete', 'registered 必须带完整媒体信息')
            }
          }
          writeCapture(id, patch)
          return { rows: [{ ...(overlay.captures.get(id) ?? row) }], rowCount: 1, command: 'UPDATE' }
        }

        // ---- UPDATE pages（只允许 preferred_capture_id / notes / page_number）----
        if (/^update app\.pages/i.test(text)) {
          const whereIndex = text.search(/\bwhere\b/i)
          const setPart = text.slice(0, whereIndex)
          const wherePart = text.slice(whereIndex)
          const idMatch = /where id = \$(\d+)/i.exec(wherePart)
          if (idMatch === null) {
            throw new Error(`mock：事务内 UPDATE pages 缺少 where id → ${text.slice(0, 120)}`)
          }
          const pageId = params[Number(idMatch[1]) - 1]
          const page = overlay.pages.get(pageId) ?? pages.get(pageId)
          if (page === undefined) return { rows: [], rowCount: 0 }

          const assignments = []
          for (const chunk of setPart.replace(/^\s*update app\.pages\s+set\s+/i, '').split(',')) {
            const part = chunk.trim()
            if (part === '') continue
            const bound = part.match(/^(preferred_capture_id|status|notes|page_number)\s*=\s*\$(\d+)$/i)
            if (bound === null) {
              throw new Error(`mock：事务内 UPDATE pages 不认识的赋值 "${part}" → ${text.slice(0, 160)}`)
            }
            assignments.push({ column: bound[1].toLowerCase(), value: params[Number(bound[2]) - 1] })
          }
          const patch = {}
          for (const { column, value } of assignments) {
            // status 不在白名单：本步 Page 只能是 pending，写 status 就是越界
            if (column === 'status') {
              throw new Error('mock：本步不允许 UPDATE pages.status（Page 状态由第 7 步驱动）')
            }
            patch[column] = value
          }

          // fk_pages_preferred_capture_id：(preferred_capture_id, id) → captures(id, page_id)
          if (patch.preferred_capture_id !== undefined && patch.preferred_capture_id !== null) {
            const capture = readCaptureInTx(patch.preferred_capture_id)
            if (capture === undefined) {
              throw pgError('23503', 'fk_pages_preferred_capture_id', 'preferred capture 不存在')
            }
            if (capture.page_id !== pageId) {
              throw pgError('23503', 'fk_pages_preferred_capture_id', 'preferred capture 不属于本页')
            }
          }

          overlay.pages.set(pageId, { ...page, ...patch })
          return { rows: [{ ...(overlay.pages.get(pageId)) }], rowCount: 1, command: 'UPDATE' }
        }

        throw new Error(`mock：事务内收到未预期的 SQL → ${text.slice(0, 160)}`)
      },
      release() {
        openConnections -= 1
        if (!finished) {
          // 漏 COMMIT/ROLLBACK：overlay 的写入本来就会丢，但这是实现的缺陷，
          // 必须让测试看得见（本方法在 release 时补一次回滚并计数）
          leakedTransactions += 1
          finished = true
          overlay.captures.clear()
          overlay.documents.clear()
          overlay.pages.clear()
          for (const release of releases) release()
        }
      },
    }
    return client
  }

  return {
    async connect() {
      openConnections += 1
      return createTransaction()
    },
    openConnections: () => openConnections,
    leakedTransactions: () => leakedTransactions,
  }
}

/**
 * 创建严格 mock。
 *
 * @param {{seed?: object[], faults?: object}} [options]
 * @returns {object} 可直接当 pool 用的对象
 */
export function createStrictMock({ seed = [], faults = {} } = {}) {
  const rows = new Map() // sha256hex -> row
  const log = []
  /** 供测试断言的内部计数：INSERT 尝试次数 / 拿到 RETURNING 的次数。 */
  const stats = { insertAttempts: 0, insertWins: 0 }
  let nextId = 1

  // ---------------------------------------------------------------------
  // Option A（第 6 步）：登记现在必须在同一事务里建 Document + Page。
  // ---------------------------------------------------------------------
  // 因此 mock 必须有 transactions。这里的原则与 elsewhere 一致：**复刻约束，
  // 不复刻全部 PostgreSQL**，且任何未预期的 SQL 一律抛错（不静默放行）。
  //
  // 复刻的东西：
  //   · documents / pages 两张表与它们的外键（subject/term/document 必须存在）
  //   · fk_pages_preferred_capture_id：首选 Capture 必须属于本页
  //   · trig_captures_status_transition 的 copied→registered
  //   · BEGIN/COMMIT/ROLLBACK：回滚丢弃本次事务的全部写入
  //   · 行锁：同一 capture 的事务串行化（FOR UPDATE）
  // 不复刻：SQL 解析、隔离级别、真正的并发调度。
  const documents = new Map()
  const pages = new Map()

  /**
   * 按 **id** 读一个 capture。
   *
   * `rows` 的键是 sha256hex（uq_captures_sha256 的仲裁点），而事务里的
   * `where id = $1` 是按 id 查。用 rows.get(id) 会永远 miss，把「锁不到
   * Capture」误报成「记录不存在」，掩盖真实缺陷。
   */
  const readCapture = (id) => [...rows.values()].find((row) => row.id === id)

  // 事务支撑（BEGIN/COMMIT/ROLLBACK、行锁、documents/pages 表与外键）。
  // 与 verify_e2e_mock 的内联 mock 共用同一份实现，避免两份拷贝漂移。
  const transactions = createTransactionSupport({ rows, documents, pages, faults, readCapture, log })

  for (const entry of seed) {
    const key = toHex(entry.sha256)
    rows.set(key, {
      id: `cap-${nextId++}`,
      page_id: null,
      status: 'reserved',
      media_type: null,
      byte_size: null,
      width: null,
      height: null,
      last_error: null,
      created_at: new Date(),
      source_metadata_json: {},
      ...entry,
      sha256hex: key,
    })
  }

  /**
   * captureSelect 的投影：分类名由 original_path 前两段 join 出来（左连接语义）。
   *
   * 标准化列一律投影成 NULL（= standardization.status 'none'）：这个 mock 只
   * 模拟导入状态机，**没有** page_transforms / image_assets 两张表，因此它
   * 没有任何依据声称某张照片「已标准化」。这里刻意不用「全部 ready」的默认值
   * ——那会让「封面跨 Capture 串图」这类缺陷在测试里隐形（所有 Capture 都
   * 有自己的 ready 图，串了也看不出来）。
   */
  function project(row) {
    const [subjectDir, termDir] = String(row.original_path).split('/')
    const subject = SUBJECT_BY_DIR.get(subjectDir)
    const term = TERM_BY_DIR.get(termDir)
    return {
      id: row.id,
      sha256: row.sha256hex,
      original_path: row.original_path,
      original_filename: row.original_filename,
      media_type: row.media_type,
      byte_size: row.byte_size,
      width: row.width,
      height: row.height,
      status: row.status,
      page_id: row.page_id,
      last_error: row.last_error,
      created_at: row.created_at,
      subject_code: subject ? subject.code : null,
      subject_display_name: subject ? subject.display_name : null,
      term_code: term ? term.code : null,
      term_display_name: term ? term.display_name : null,
      transform_id: null,
      transform_version: null,
      standardization_status: null,
      standardization_last_error: null,
      standardized_asset: null,
      thumbnail_asset: null,
    }
  }

  function insertRow(sql, params) {
    // 唯一并发仲裁点上必须带 ON CONFLICT：没有它就不是原子预留（DESIGN §10.2）。
    // 「先 SELECT 再 INSERT」在这个 mock 下会立刻炸，这正是并发测试要证明的事。
    if (!/on conflict \(sha256\) do nothing/i.test(sql)) {
      throw new Error(`mock：预留语句必须带 ON CONFLICT (sha256) DO NOTHING → ${sql.slice(0, 120)}`)
    }
    stats.insertAttempts += 1

    const digest = params[0]
    if (!Buffer.isBuffer(digest) || digest.length !== 32) {
      throw pgError('23514', 'chk_captures_sha256_length', 'sha256 必须是 32 字节')
    }
    const key = digest.toString('hex')
    const relativePath = params[1]
    const filename = params[2]
    const rawMetadata = params[3]

    if (!isSafeRelativePath(relativePath)) {
      throw pgError('23514', 'chk_captures_relative_path', `original_path 不安全：${relativePath}`)
    }
    if (
      typeof filename !== 'string' ||
      filename === '' ||
      filename !== filename.trim() ||
      /[/\\]/.test(filename) ||
      filename === '.' ||
      filename === '..'
    ) {
      throw pgError('23514', 'chk_captures_original_filename', `original_filename 不合法：${filename}`)
    }
    let metadata
    try {
      metadata = JSON.parse(String(rawMetadata))
    } catch {
      throw pgError('23514', 'chk_captures_source_metadata_object', 'source_metadata_json 不是合法 JSON')
    }
    if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) {
      throw pgError('23514', 'chk_captures_source_metadata_object', 'source_metadata_json 必须是对象')
    }

    // 已存在同哈希 → ON CONFLICT DO NOTHING 的真实效果：影响 0 行、不落字节
    if (rows.has(key)) return { rows: [], rowCount: 0, command: 'INSERT' }
    for (const existing of rows.values()) {
      if (existing.original_path === relativePath) {
        throw pgError('23505', 'uq_captures_original_path', `original_path 已被占用：${relativePath}`)
      }
    }

    const row = {
      id: `cap-${nextId++}`,
      page_id: null,
      status: 'reserved',
      media_type: null,
      byte_size: null,
      width: null,
      height: null,
      last_error: null,
      created_at: new Date(),
      source_metadata_json: metadata,
      sha256hex: key,
      sha256: digest,
      original_path: relativePath,
      original_filename: filename,
    }
    rows.set(key, row)
    stats.insertWins += 1
    return {
      rows: [{ id: row.id, status: row.status, original_path: row.original_path }],
      rowCount: 1,
      command: 'INSERT',
    }
  }

  function updateRow(sql, params) {
    const whereIndex = sql.search(/\bwhere\b/i)
    if (whereIndex < 0) throw new Error(`mock：拒绝没有 WHERE 的 UPDATE → ${sql.slice(0, 120)}`)
    const setPart = sql.slice(0, whereIndex)
    const wherePart = sql.slice(whereIndex)

    if (!/where id = \$1/i.test(wherePart)) {
      throw new Error(`mock：UPDATE 只支持 where id = $1 → ${wherePart.slice(0, 120)}`)
    }

    const row = [...rows.values()].find((candidate) => candidate.id === params[0])
    if (row === undefined) return { rows: [], rowCount: 0, command: 'UPDATE' }

    // WHERE status=… 是幂等保护：条件不匹配时真实数据库影响 0 行。
    // 实现一旦漏掉这个条件，这里就会「意外成功」。
    const literalStatus = /status = '([a-z]+)'/i.exec(wherePart)
    const boundStatus = /status = \$(\d+)/i.exec(wherePart)
    const requiredStatus =
      literalStatus !== null
        ? literalStatus[1]
        : boundStatus !== null
          ? params[Number(boundStatus[1]) - 1]
          : null
    if (requiredStatus !== null && row.status !== requiredStatus) {
      return { rows: [], rowCount: 0, command: 'UPDATE' }
    }

    const next = { ...row }
    if (/set status = 'copied'/i.test(setPart)) {
      // 故障注入：模拟「归档文件已经 publish，但 markCopied 这次调用没成功」
      if (faults.failMarkCopied === true) {
        throw pgError('57P01', undefined, 'terminating connection due to administrator command')
      }
      next.status = 'copied'
      next.media_type = params[1]
      next.byte_size = params[2]
      next.width = params[3]
      next.height = params[4]
      next.last_error = null
    } else if (/set status = 'registered'/i.test(setPart)) {
      next.status = 'registered'
      // 真实 SQL 里 registered 这一步同时清 last_error（见 import-service.js 的
      // markRegistered 注释）。mock 必须照做，否则「并发输家留下脏 last_error」
      // 这个真实缺陷在测试里永远看不见。
      if (/last_error = null/i.test(setPart)) next.last_error = null
    } else if (/set last_error = \$2/i.test(setPart)) {
      next.last_error = params[1]
    } else {
      throw new Error(`mock：不认识的 UPDATE → ${setPart.slice(0, 120)}`)
    }

    if (next.status !== row.status) {
      const allowed =
        (row.status === 'reserved' && (next.status === 'copied' || next.status === 'registered')) ||
        (row.status === 'copied' && next.status === 'registered')
      if (!allowed) {
        throw pgError('P0001', 'trig_captures_status_transition', `illegal capture status transition: ${row.status} -> ${next.status}`)
      }
    }
    if (next.status === 'registered') {
      const complete =
        typeof next.media_type === 'string' &&
        /^image\//.test(next.media_type) &&
        Number(next.byte_size) > 0 &&
        Number(next.width) > 0 &&
        Number(next.height) > 0
      if (!complete) {
        throw pgError('23514', 'chk_captures_registered_complete', 'registered 必须带完整媒体信息')
      }
    }

    Object.assign(row, next)
    return { rows: [{ ...row }], rowCount: 1, command: 'UPDATE' }
  }

  return {
    rows,
    documents,
    pages,
    log,
    stats,
    /** 运行期切换故障（同一 mock 先失败再恢复，用来验证中断恢复）。 */
    faults,
    /** 借出未归还的连接数（终态必须为 0）。 */
    get openConnections() {
      return transactions.openConnections()
    },
    /** 未显式收尾的事务数（终态必须为 0，用来抓实现漏 COMMIT/ROLLBACK）。 */
    get leakedTransactions() {
      return transactions.leakedTransactions()
    },
    /** 借一条事务连接（与 pg 的 pool.connect 同形）。 */
    connect: transactions.connect,
    async query(sql, params = []) {
      const normalized = String(sql).replace(/\s+/g, ' ').trim()
      log.push({ sql: normalized, params })

      if (/^select \(select id from app\.subjects/i.test(normalized)) {
        // 恢复分支在事务外按路径反查分类，与事务内同一份实现
        const subject = SUBJECT_BY_DIR.get(params[0])
        const term = TERM_BY_DIR.get(params[1])
        return {
          rows: [{
            subject_id: subject !== undefined && subject.enabled !== false ? subject.id : null,
            term_id: term === undefined ? null : term.id,
          }],
          rowCount: 1,
        }
      }
      if (/from app\.subjects/i.test(normalized) && /where code = \$1/i.test(normalized)) {
        const row = SUBJECTS[params[0]]
        return row ? { rows: [{ ...row }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (/from app\.terms/i.test(normalized) && /where code = \$1/i.test(normalized)) {
        const row = TERMS[params[0]]
        return row ? { rows: [{ ...row }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (/^insert into app\.captures/i.test(normalized)) {
        return insertRow(normalized, params)
      }
      if (/^select \* from app\.captures where sha256 = \$1/i.test(normalized)) {
        const row = rows.get(toHex(params[0]))
        return row ? { rows: [{ ...row }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (/split_part\(c\.original_path/i.test(normalized) && /where c\.id = \$1/i.test(normalized)) {
        const row = [...rows.values()].find((candidate) => candidate.id === params[0])
        return row ? { rows: [project(row)], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (/split_part\(c\.original_path/i.test(normalized) && /order by c\.created_at desc/i.test(normalized)) {
        const limit = Number(params[0])
        const sorted = [...rows.values()].sort((a, b) => b.created_at - a.created_at)
        const limited = Number.isInteger(limit) && limit > 0 ? sorted.slice(0, limit) : sorted
        return { rows: limited.map(project), rowCount: limited.length }
      }
      if (/^update app\.captures/i.test(normalized)) {
        return updateRow(normalized, params)
      }

      throw new Error(`mock：收到未预期的 SQL → ${normalized.slice(0, 160)}`)
    },
  }
}

/** 极简断言出口，三个测试脚本共用同一套输出格式。 */
export function createReporter() {
  const results = []
  function check(name, ok, detail = '') {
    results.push({ name, ok, detail })
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ← ${detail}`}`)
  }
  function finish() {
    const failed = results.filter((entry) => !entry.ok)
    console.log(`\n${results.length - failed.length}/${results.length} 通过`)
    return failed.length === 0
  }
  return { check, finish, results }
}

/** 临时目录工厂：调用方必须在 finally 里清理。 */
export function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix))
}
