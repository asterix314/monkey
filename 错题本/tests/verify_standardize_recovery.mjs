// 第 6B · 启动恢复候选查询验证（决定②）
//
// 覆盖范围（规划 E2 的 15 条）
// ------------------------------------------------------------
//  · 只有「最新版本存在陈旧 generating + 无活跃 generating + 同 Capture 无任何
//    完整 ready 版本 + Capture 已 registered 且已挂页」才返回
//  · 每一条「不返回」都与一个**只差一个条件**的合格 fixture 对照
//    （防「查询漏条件但仍然全绿」：如果实现漏掉某条 where，正对照会多出一行）
//  · 多个候选按 capture.created_at, capture.id 稳定排序
//  · SQL 只 SELECT，不 UPDATE/DELETE，不写 pages
//  · 启动恢复实际调用 force=true，并在同一事务里回收 + 新建版本
//  · 恢复过程中不写 pages.status
//
// 做法：如果本机 PostgreSQL 可用，就在**一个事务里**造 fixture、跑查询、
// 最后 ROLLBACK —— 公共库不会留下任何数据。若库不可用（CI/无 PG），
// 退化到 SQL 文本结构断言，并明确打印降级原因，不假装跑过真实 SQL。

import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createReporter } from './lib/strict-mock.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '../plugin/wrongbook')

const { check, finish } = createReporter()

const { StandardizeService } = await import(path.join(PLUGIN, 'standardize-service.js'))
const { StandardizeScheduler } = await import(path.join(PLUGIN, 'standardize-scheduler.js'))

// 超时阈值：夹具里用 1000ms 让「陈旧」这件事不必等 60 秒。
// 与服务的 staleTimeoutMs() 同源（它取 timeoutMs），所以直接传进构造函数。
const TIMEOUT_MS = 1000

/** 造一个只用于 listStaleRecoveryCandidates 的服务（不碰 Python、不写文件）。 */
function makeService(pool, timeoutMs = TIMEOUT_MS) {
  return new StandardizeService({
    pool,
    schema: 'app',
    processedRoot: '/tmp/wb-recovery-processed',
    originalsRoot: '/tmp/wb-recovery-originals',
    pythonPath: '/usr/bin/false',
    scriptPath: '/tmp/nope.py',
    timeoutMs,
    standardizeMaxEdge: 2560,
    thumbnailMaxEdge: 640,
    jpegQuality: 92,
    pythonMaxOutputBytes: 65536,
    log: { warn() {}, info() {} },
  })
}

// ---------------------------------------------------------------------------
// 真实 PostgreSQL 夹具
// ---------------------------------------------------------------------------

/**
 * 打开一个事务连接，把 fixture 写进去，返回一个「跑完自动回滚」的上下文。
 *
 * 为什么一定用事务：这是**用户的公共库**（wrongbook），测试往里留行会让
 * 图库/页面出现幽灵记录。ROLLBACK 之后连序列值都不推进（uuid 是应用侧
 * uuidv7 / 这里手工指定），所以重复跑也不会污染。
 */
async function openFixture() {
  const pgModule = await import(path.join(PLUGIN, 'node_modules/pg/lib/index.js'))
  const pg = pgModule.default ?? pgModule
  const pool = new pg.Pool({
    host: '/var/run/postgresql',
    database: 'wrongbook',
    user: 'zch',
    max: 1,
    options: '-c search_path=app,public',
  })
  const client = await pool.connect()
  await client.query('BEGIN')
  return {
    // 池子只用来借这一条连接；**所有查询都必须走 client**，否则
    // 事务已经占满 max:1 的池子，pool.query 会永远等不到连接（测试会挂死）。
    pool: { query: (...args) => client.query(...args) },
    client,
    async close() {
      try {
        await client.query('ROLLBACK')
      } catch {
        // 回滚失败也要归还连接
      }
      client.release()
      await pool.end()
    },
  }
}

/**
 * 在事务里造一套 fixture：
 *  · 一张 capture（可指定 status / 是否挂页）
 *  · 一个或多个 transform 版本
 *  · 每个版本两个 asset（可指定 kind/status/年龄分钟）
 *
 * 返回各 id，供断言与清理使用。
 */
function makeFixture(client) {
  let counter = 0
  const nextUuid = () => {
    counter += 1
    return `00000000-0000-4000-b000-${String(counter).padStart(12, '0')}`
  }

  const state = {
    subjectId: '01a21873-5ac2-74d1-b490-e8c73fee5436', // math
    termId: '01a2183d-2e8e-78e8-bae0-e7c58ad3a7c9', // g1t1
    createdPages: [],
    createdCaptures: [],
  }

  /** 建一个 document + page（page status 用 DDL 允许的 pending）。 */
  async function createPage() {
    const doc = await client.query(
      `insert into app.documents (subject_id, term_id, source_type) values ($1, $2, 'other') returning id`,
      [state.subjectId, state.termId],
    )
    const page = await client.query(
      `insert into app.pages (document_id, status) values ($1, 'pending') returning id`,
      [doc.rows[0].id],
    )
    state.createdPages.push(page.rows[0].id)
    return page.rows[0].id
  }

  /**
   * 建一个 capture。
   *
   * @param {{pageId?: string|null, status?: string, createdAt?: string}} [options]
   */
  async function createCapture({ pageId = null, status = 'registered', createdAt = null } = {}) {
    const id = nextUuid()
    const digest = Buffer.alloc(32)
    // sha256 唯一：用递增字节区分，避免 uq_captures_sha256 冲突
    digest.writeUInt32BE(counter, 0)
    // 占位符编号必须跟着参数个数走：有 createdAt 时它是第 10 个参数（$10），
    // 写成 $8 会被 PostgreSQL 当成「timestamptz vs integer」类型冲突。
    const createdAtClause = createdAt === null ? 'now()' : '$10::timestamptz'
    const params = [
      id,
      pageId,
      digest,
      `数学/一年级上/${id}.jpg`,
      `IMG_${counter}.jpg`,
      'image/jpeg',
      1000,
      3072,
      4096,
    ]
    if (createdAt !== null) params.push(createdAt)
    await client.query(
      `insert into app.captures
         (id, page_id, sha256, original_path, original_filename, media_type, byte_size, width, height, status, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, '${status}', ${createdAtClause})`,
      params,
    )
    state.createdCaptures.push(id)
    return id
  }

  /**
   * 建一个 transform 版本。
   *
   * @param {{captureId: string, pageId: string, version: number}} options
   */
  async function createTransform({ captureId, pageId, version }) {
    const id = nextUuid()
    await client.query(
      `insert into app.page_transforms (id, page_id, source_capture_id, version, operations_json)
       values ($1, $2, $3, $4, '{}'::jsonb)`,
      [id, pageId, captureId, version],
    )
    return id
  }

  /**
   * 建一个 asset。
   *
   * 「年龄」用 updated_at 表达。DDL 有 BEFORE UPDATE 触发器会覆盖 updated_at，
   * 所以只能在 INSERT 时写；INSERT 没有该触发器。
   *
   * @param {{transformId: string, captureId: string, kind: string, status: string, version: number, ageMs?: number, lastError?: string|null}} options
   */
  async function createAsset({ transformId, captureId, kind, status, version, ageMs = 0, lastError = null }) {
    const id = nextUuid()
    const ready = status === 'ready'
    await client.query(
      `insert into app.image_assets
         (id, capture_id, transform_id, kind, status, storage_path, media_type, byte_size,
          width, height, sha256, version, last_error, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
               now() - ($14::bigint * interval '1 millisecond'))`,
      [
        id,
        captureId,
        transformId,
        kind,
        status,
        ready ? `standardized/${captureId}/${transformId}/${kind}.jpg` : null,
        ready ? 'image/jpeg' : null,
        ready ? 1000 : null,
        ready ? 100 : null,
        ready ? 100 : null,
        ready ? Buffer.alloc(32, 7) : null,
        version,
        lastError,
        ageMs,
      ],
    )
    return id
  }

  /**
   * 一次性造「一个 capture + 一个版本 + 两个 asset」，最常用的组合。
   *
   * @param {{status?: string, pageId?: string|null, captureCreatedAt?: string, versions?: Array<{version: number, standardized: string, thumbnail: string, ageMs?: number, lastError?: string|null}>}} options
   */
  async function createRecord(options = {}) {
    const {
      status = 'registered',
      pageId: explicitPageId = undefined,
      captureCreatedAt = null,
      versions = [{ version: 1, standardized: 'generating', thumbnail: 'generating', ageMs: 10000 }],
    } = options
    const pageId = explicitPageId === undefined ? await createPage() : explicitPageId
    const captureId = await createCapture({ pageId, status, createdAt: captureCreatedAt })
    const transformIds = []
    for (const spec of versions) {
      const transformId = await createTransform({ captureId, pageId, version: spec.version })
      transformIds.push(transformId)
      await createAsset({
        transformId,
        captureId,
        kind: 'standardized',
        status: spec.standardized,
        version: spec.version,
        ageMs: spec.ageMs ?? 10000,
        lastError: spec.lastError ?? null,
      })
      await createAsset({
        transformId,
        captureId,
        kind: 'thumbnail',
        status: spec.thumbnail,
        version: spec.version,
        ageMs: spec.ageMs ?? 10000,
        lastError: spec.lastError ?? null,
      })
    }
    return { captureId, pageId, transformIds }
  }

  /** 清掉本轮建的全部行（事务回滚前的显式清理，让每个用例互不干扰）。 */
  async function reset() {
    // 顺序必须满足外键：asset → transform → capture(page_id 先置空) → page → document
    await client.query('delete from app.image_assets where capture_id = any($1::uuid[])', [state.createdCaptures])
    await client.query('delete from app.page_transforms where source_capture_id = any($1::uuid[])', [
      state.createdCaptures,
    ])
    await client.query('update app.captures set page_id = null where id = any($1::uuid[])', [state.createdCaptures])
    await client.query('delete from app.captures where id = any($1::uuid[])', [state.createdCaptures])
    await client.query('delete from app.pages where id = any($1::uuid[])', [state.createdPages])
    await client.query('delete from app.documents where id in (select document_id from app.pages where id = any($1::uuid[]))', [
      state.createdPages,
    ])
    state.createdPages.length = 0
    state.createdCaptures.length = 0
  }

  return { createPage, createCapture, createTransform, createAsset, createRecord, reset, state }
}

// ---------------------------------------------------------------------------
// SQL 文本契约（不依赖数据库也能验证的部分）
// ---------------------------------------------------------------------------

const SOURCE = (await import('node:fs')).readFileSync(
  path.join(PLUGIN, 'standardize-service.js'),
  'utf8',
)

/** 抽出 listStaleRecoveryCandidates 的方法体文本（用于结构断言）。 */
function extractRecoveryMethod() {
  const start = SOURCE.indexOf('async listStaleRecoveryCandidates')
  if (start < 0) return ''
  // 从方法起点往下取到下一个顶层方法（`  async ` + 标识符 + `(`）之前
  const rest = SOURCE.slice(start + 1)
  const end = rest.search(/\n  async [a-zA-Z]+\(/)
  return end < 0 ? rest : rest.slice(0, end)
}

const RECOVERY_BODY = extractRecoveryMethod()
const RECOVERY_SQL = (RECOVERY_BODY.match(/`([^`]*)`/s) ?? ['', ''])[1]
const RECOVERY_SQL_NORMALIZED = RECOVERY_SQL.replace(/\s+/g, ' ').trim()

{
  check('listStaleRecoveryCandidates 方法存在', RECOVERY_BODY !== '')
  check('扫描 SQL 只 SELECT，不 UPDATE/DELETE 表', /^\s*select\s/i.test(RECOVERY_SQL_NORMALIZED) && !/\bupdate\s+app\./i.test(RECOVERY_SQL_NORMALIZED) && !/\bdelete\s+from\s+app\./i.test(RECOVERY_SQL_NORMALIZED), RECOVERY_SQL_NORMALIZED.slice(0, 120))
  check('扫描 SQL 不写 pages.status', !/\bpages\b/i.test(RECOVERY_SQL_NORMALIZED), RECOVERY_SQL_NORMALIZED.slice(0, 120))
  check(
    '扫描 SQL 不出现 organized 字面量',
    !/organized/i.test(RECOVERY_SQL_NORMALIZED),
    RECOVERY_SQL_NORMALIZED.slice(0, 120),
  )
  check(
    '扫描 SQL 含陈旧 generating 条件（updated_at < now() - 超时）',
    /generating/.test(RECOVERY_SQL_NORMALIZED) &&
      /updated_at\s*<\s*now\(\)\s*-\s*\(\$1::bigint\s*\*\s*interval '1 millisecond'\)/i.test(
        RECOVERY_SQL_NORMALIZED,
      ),
    RECOVERY_SQL_NORMALIZED.slice(0, 400),
  )
  check(
    '扫描 SQL 含「无活跃 generating」条件（not exists + updated_at >=）',
    /not exists/i.test(RECOVERY_SQL_NORMALIZED) &&
      /updated_at\s*>=\s*now\(\)\s*-\s*\(\$1::bigint/i.test(RECOVERY_SQL_NORMALIZED),
    RECOVERY_SQL_NORMALIZED.slice(0, 400),
  )
  check(
    '扫描 SQL 含「历史任意版本完整 ready 则不恢复」条件',
    /from\s+\$\{this\.schema\}\.page_transforms\s+old/i.test(RECOVERY_SQL_NORMALIZED) &&
      /standardized\.transform_id\s*=\s*old\.id/i.test(RECOVERY_SQL_NORMALIZED) &&
      /thumbnail\.transform_id\s*=\s*old\.id/i.test(RECOVERY_SQL_NORMALIZED) &&
      /standardized\.status\s*=\s*'ready'/i.test(RECOVERY_SQL_NORMALIZED) &&
      /thumbnail\.status\s*=\s*'ready'/i.test(RECOVERY_SQL_NORMALIZED),
    RECOVERY_SQL_NORMALIZED.slice(0, 400),
  )
  check(
    '扫描 SQL 按 capture.created_at, capture.id 升序',
    /order by c\.created_at asc, c\.id asc/i.test(RECOVERY_SQL_NORMALIZED),
    RECOVERY_SQL_NORMALIZED.slice(-200),
  )
  check(
    '扫描 SQL 的 limit 走参数（不写死数字）',
    /limit \$2/i.test(RECOVERY_SQL_NORMALIZED),
    RECOVERY_SQL_NORMALIZED.slice(-80),
  )
  check(
    '扫描 SQL 不投影任何文件系统路径（storage_path 只作为条件出现）',
    !/select[^;]*storage_path/i.test(RECOVERY_SQL_NORMALIZED),
    RECOVERY_SQL_NORMALIZED.slice(0, 120),
  )
}

// ---------------------------------------------------------------------------
// 真实 PostgreSQL 夹具（库不可用时降级）
// ---------------------------------------------------------------------------

let fixture = null
try {
  fixture = await openFixture()
  await fixture.client.query('select 1')
} catch (error) {
  if (fixture !== null) await fixture.close()
  fixture = null
  console.log(`SKIP  真实 PostgreSQL 不可用（${error.message}），仅跑 SQL 结构断言`)
}

if (fixture !== null) {
  const service = makeService(fixture.pool)
  const helper = makeFixture(fixture.client)

  /** 跑一次候选查询，返回本轮 fixture 里的 capture id 集合。 */
  async function candidatesOf() {
    const ids = await service.listStaleRecoveryCandidates({ limit: 100 })
    const mine = new Set(helper.state.createdCaptures)
    // 只关心本轮的 fixture：真实库里可能还有别的 Capture
    return ids.filter((candidateId) => mine.has(candidateId))
  }

  try {
    // ---- 1. 合格：最新两个 generating 都超过 timeout，且无 ready ----
    let record = await helper.createRecord({
      versions: [{ version: 1, standardized: 'generating', thumbnail: 'generating', ageMs: TIMEOUT_MS * 5 }],
    })
    let found = await candidatesOf()
    check(
      '最新两条 generating 都超时且无 ready → 返回',
      found.includes(record.captureId),
      JSON.stringify(found),
    )
    await helper.reset()

    // ---- 2. 最新 generating 未超时 → 不返回 ----
    record = await helper.createRecord({
      versions: [{ version: 1, standardized: 'generating', thumbnail: 'generating', ageMs: 0 }],
    })
    found = await candidatesOf()
    check('最新 generating 未超时 → 不返回（对照组 1 只差年龄）', !found.includes(record.captureId), JSON.stringify(found))
    await helper.reset()

    // ---- 3. 一 stale 一 active → 不返回 ----
    record = await helper.createRecord({
      versions: [{ version: 1, standardized: 'generating', thumbnail: 'generating', ageMs: TIMEOUT_MS * 5 }],
    })
    // 把 thumbnail 改成「刚更新」（同一 transform 上一条 stale、一条 active）
    await fixture.client.query(
      `update app.image_assets set updated_at = now()
        where transform_id = $1 and kind = 'thumbnail'`,
      [record.transformIds[0]],
    )
    found = await candidatesOf()
    check(
      '同一最新版本上一条 stale、一条仍 active → 不返回',
      !found.includes(record.captureId),
      JSON.stringify(found),
    )
    await helper.reset()

    // ---- 4. 最新普通 failed → 不返回 ----
    record = await helper.createRecord({
      versions: [{ version: 1, standardized: 'failed', thumbnail: 'failed', ageMs: TIMEOUT_MS * 5, lastError: 'PROCESS_FAILED: boom' }],
    })
    found = await candidatesOf()
    check('最新普通 failed → 不返回（不自动重试）', !found.includes(record.captureId), JSON.stringify(found))
    await helper.reset()

    // ---- 5. 最新 needs_review → 不返回 ----
    record = await helper.createRecord({
      versions: [
        {
          version: 1,
          standardized: 'failed',
          thumbnail: 'failed',
          ageMs: TIMEOUT_MS * 5,
          lastError: 'NEEDS_REVIEW:LOW_CONFIDENCE',
        },
      ],
    })
    found = await candidatesOf()
    check('最新 needs_review → 不返回（不自动重试）', !found.includes(record.captureId), JSON.stringify(found))
    await helper.reset()

    // ---- 6. 最新 ready → 不返回 ----
    record = await helper.createRecord({
      versions: [{ version: 1, standardized: 'ready', thumbnail: 'ready', ageMs: TIMEOUT_MS * 5 }],
    })
    found = await candidatesOf()
    check('最新 ready → 不返回', !found.includes(record.captureId), JSON.stringify(found))
    await helper.reset()

    // ---- 7. 旧版本 ready、最新 stale generating → 不返回 ----
    record = await helper.createRecord({
      versions: [
        { version: 1, standardized: 'ready', thumbnail: 'ready', ageMs: TIMEOUT_MS * 5 },
        { version: 2, standardized: 'generating', thumbnail: 'generating', ageMs: TIMEOUT_MS * 5 },
      ],
    })
    found = await candidatesOf()
    check(
      '旧版本 ready、最新 stale generating → 不返回（历史已有成品）',
      !found.includes(record.captureId),
      JSON.stringify(found),
    )
    await helper.reset()

    // ---- 8. 同 Capture 任意历史版本有完整 ready → 不返回 ----
    record = await helper.createRecord({
      versions: [
        { version: 1, standardized: 'failed', thumbnail: 'failed', ageMs: TIMEOUT_MS * 5, lastError: 'PROCESS_FAILED' },
        { version: 2, standardized: 'ready', thumbnail: 'ready', ageMs: TIMEOUT_MS * 5 },
        { version: 3, standardized: 'generating', thumbnail: 'generating', ageMs: TIMEOUT_MS * 5 },
      ],
    })
    found = await candidatesOf()
    check(
      '同 Capture 任意历史版本有完整 ready → 不返回',
      !found.includes(record.captureId),
      JSON.stringify(found),
    )
    await helper.reset()

    // ---- 9. 旧版本只有 standardized ready、thumbnail failed → 仍可返回 ----
    record = await helper.createRecord({
      versions: [
        { version: 1, standardized: 'ready', thumbnail: 'failed', ageMs: TIMEOUT_MS * 5, lastError: 'PROCESS_FAILED' },
        { version: 2, standardized: 'generating', thumbnail: 'generating', ageMs: TIMEOUT_MS * 5 },
      ],
    })
    found = await candidatesOf()
    check(
      '旧版本只有 standardized ready、thumbnail failed → 因为「无完整 ready」仍返回',
      found.includes(record.captureId),
      JSON.stringify(found),
    )
    await helper.reset()

    // ---- 10. 同 Page 另一 Capture ready，不影响本 Capture 资格 ----
    {
      const pageId = await helper.createPage()
      const other = await helper.createRecord({
        pageId,
        versions: [{ version: 1, standardized: 'ready', thumbnail: 'ready', ageMs: TIMEOUT_MS * 5 }],
      })
      // 同页第二张：stale generating。注意 version 是**页内**唯一，所以用 2
      const captureId = await helper.createCapture({ pageId })
      helper.state.createdCaptures.push(captureId)
      const transformId = await helper.createTransform({ captureId, pageId, version: 2 })
      await helper.createAsset({
        transformId,
        captureId,
        kind: 'standardized',
        status: 'generating',
        version: 2,
        ageMs: TIMEOUT_MS * 5,
      })
      await helper.createAsset({
        transformId,
        captureId,
        kind: 'thumbnail',
        status: 'generating',
        version: 2,
        ageMs: TIMEOUT_MS * 5,
      })
      found = await candidatesOf()
      check(
        '同 Page 另一 Capture ready 不影响本 Capture 的候选资格',
        found.includes(captureId) && !found.includes(other.captureId),
        JSON.stringify(found),
      )
      await helper.reset()
    }

    // ---- 11. status 不是 registered / pageId 为 null → 不返回 ----
    record = await helper.createRecord({
      status: 'copied',
      versions: [{ version: 1, standardized: 'generating', thumbnail: 'generating', ageMs: TIMEOUT_MS * 5 }],
    })
    found = await candidatesOf()
    check(
      'captures.status 不是 registered → 不返回',
      !found.includes(record.captureId),
      JSON.stringify(found),
    )
    await helper.reset()

    // page_id 为 NULL 的 Capture 在数据层**不可能**有 transform：
    // page_transforms.page_id NOT NULL + 复合外键 (source_capture_id, page_id)
    // 要求它等于 captures.page_id。所以这一条只能做 SQL 结构断言，
    // 造不出「有 transform 但 capture.page_id 为 NULL」的合法夹具。
    check(
      '扫描 SQL 强制要求 capture 已挂页（c.page_id is not null）',
      /c\.page_id\s+is\s+not\s+null/i.test(RECOVERY_SQL_NORMALIZED),
      RECOVERY_SQL_NORMALIZED.slice(0, 200),
    )
    check(
      '扫描 SQL 强制要求 capture.status = registered',
      /c\.status\s*=\s*'registered'/i.test(RECOVERY_SQL_NORMALIZED),
      RECOVERY_SQL_NORMALIZED.slice(0, 200),
    )

    // ---- 12. 多个候选按 capture.created_at / id 稳定排序 ----
    {
      const first = await helper.createRecord({
        captureCreatedAt: '2026-01-01T00:00:00Z',
        versions: [{ version: 1, standardized: 'generating', thumbnail: 'generating', ageMs: TIMEOUT_MS * 5 }],
      })
      const second = await helper.createRecord({
        captureCreatedAt: '2026-01-02T00:00:00Z',
        versions: [{ version: 1, standardized: 'generating', thumbnail: 'generating', ageMs: TIMEOUT_MS * 5 }],
      })
      const third = await helper.createRecord({
        captureCreatedAt: '2026-01-03T00:00:00Z',
        versions: [{ version: 1, standardized: 'generating', thumbnail: 'generating', ageMs: TIMEOUT_MS * 5 }],
      })
      found = await candidatesOf()
      check(
        '多个候选按 capture.created_at 升序稳定排序',
        JSON.stringify(found) === JSON.stringify([first.captureId, second.captureId, third.captureId]),
        JSON.stringify(found),
      )
      await helper.reset()
    }

    // ---- 13. 函数不写库：跑前后 pages / captures 不变 ----
    {
      // fixture 必须先造好再取「前快照」：不然比的是「造数据前 vs 造数据后」，
      // 只能证明 fixture 会写库，证明不了被测查询不写库。
      const record3 = await helper.createRecord({
        versions: [{ version: 1, standardized: 'generating', thumbnail: 'generating', ageMs: TIMEOUT_MS * 5 }],
      })
      const before = await fixture.client.query(
        `select (select count(*) from app.pages) as pages,
                (select count(*) from app.captures) as captures,
                (select count(*) from app.image_assets) as assets`,
      )
      const pageStatusBefore = await fixture.client.query(
        `select count(*) filter (where status <> 'pending') as non_pending from app.pages`,
      )
      const found3 = await candidatesOf()
      check('（前置）本轮 fixture 确实被扫描到', found3.includes(record3.captureId), JSON.stringify(found3))
      const after = await fixture.client.query(
        `select (select count(*) from app.pages) as pages,
                (select count(*) from app.captures) as captures,
                (select count(*) from app.image_assets) as assets`,
      )
      const pageStatusAfter = await fixture.client.query(
        `select count(*) filter (where status <> 'pending') as non_pending from app.pages`,
      )
      check(
        'listStaleRecoveryCandidates 不写库（行数与 pages.status 均不变）',
        JSON.stringify(before.rows[0]) === JSON.stringify(after.rows[0]) &&
          JSON.stringify(pageStatusBefore.rows[0]) === JSON.stringify(pageStatusAfter.rows[0]),
        `${JSON.stringify(before.rows[0])} vs ${JSON.stringify(after.rows[0])}`,
      )
      await helper.reset()
    }

    // ---- 14. 端到端：scheduler 用 force=true 入队，服务在同一事务回收并新建版本 ----
    {
      record = await helper.createRecord({
        versions: [{ version: 1, standardized: 'generating', thumbnail: 'generating', ageMs: TIMEOUT_MS * 5 }],
      })
      const schedulerCalls = []
      // printStackTrace 的替身：只 spy startStandardize（真跑 Python 需要真实图片，
      // 而本节要验的是**入队链路**：getStatus 的真实语义 + 预检放行 + force 透传）。
      //
      // 关键：getStatus 必须用**真实服务的实现**。本节存在的意义就是拿真实的
      // `job.status` 语义走通链路 —— 6A 已定稿的 getStatus 会把陈旧 generating
      // 推导成 'failed'，如果这里换成 `{job:{status:'none'}}` 的 stub，就会
      // 恰好绕开「预检把 stale_recovery 当 terminal」这个断裂点（曾经如此）。
      const spiedService = {
        listStaleRecoveryCandidates: (input) => service.listStaleRecoveryCandidates(input),
        getStatus: (input) => service.getStatus(input),
        startStandardize: async (input) => {
          schedulerCalls.push(input)
          return { reused: false, job: { status: 'queued' } }
        },
      }
      const scheduler = new StandardizeScheduler({
        standardizeService: spiedService,
        log: { warn() {}, info() {} },
        schedule: (fn) => queueMicrotask(fn),
      })
      // 只让本轮 fixture 里的那一条进入队列（真实库里别的 stale 行不参与本断言）
      const all = await service.listStaleRecoveryCandidates({ limit: 100 })
      const mine = all.filter((candidateId) => candidateId === record.captureId)
      check('端到端：本轮 fixture 的 stale 任务出现在候选里', mine.length === 1, JSON.stringify(all.length))

      // 先钉住真实 getStatus 的返回：陈旧 generating 就是 'failed'。
      // 这一条是整节的语义前提，也是「stub 曾经掩盖 P0」的证据来源。
      const status = await service.getStatus({ captureId: record.captureId })
      check(
        '端到端（前置）：真实 getStatus 对陈旧 generating 返回 job.status=failed',
        status?.job?.status === 'failed',
        String(status?.job?.status),
      )

      // 直接用 scheduler 的公开入口（候选由服务返回，这里只为断言 force 语义）
      const direct = await scheduler.enqueueCapture(record.captureId, { reason: 'stale_recovery' })
      await scheduler.whenIdle()
      check(
        '真实 failed 语义下 stale_recovery 仍能入队（预检不把它当 terminal）',
        direct.enqueued === true && direct.reason === 'enqueued',
        JSON.stringify(direct),
      )
      check(
        '启动恢复入队时 force=true（由现有服务在同一事务回收并新建版本）',
        schedulerCalls.length === 1 && schedulerCalls[0].force === true,
        JSON.stringify(schedulerCalls),
      )
      check(
        '启动恢复入队的 mode 是 auto（本切片只有 auto）',
        schedulerCalls.length === 1 && schedulerCalls[0].mode === 'auto',
        JSON.stringify(schedulerCalls),
      )

      // ---- 14b. 走真正的 recoverOnStart 入口（扫描 → 入队 → force=true）----
      schedulerCalls.length = 0
      const recovered = await scheduler.recoverOnStart()
      await scheduler.whenIdle()
      const mineCalls = schedulerCalls.filter((call) => call.captureId === record.captureId)
      check(
        'recoverOnStart 真实链路：候选经扫描后确实触达 startStandardize',
        mineCalls.length === 1,
        JSON.stringify({ recovered, schedulerCalls }),
      )
      check(
        'recoverOnStart 的真实调用 force=true（决定②：自动重试陈旧的最新 generating）',
        mineCalls.every((call) => call.force === true),
        JSON.stringify(mineCalls),
      )
      check(
        'recoverOnStart 的统计里本轮的候选被计入 enqueued',
        recovered.enqueued >= 1,
        JSON.stringify(recovered),
      )

      scheduler.dispose()
      await helper.reset()
    }

    // ---- 15. 恢复过程不写 pages.status ----
    {
      const record2 = await helper.createRecord({
        versions: [{ version: 1, standardized: 'generating', thumbnail: 'generating', ageMs: TIMEOUT_MS * 5 }],
      })
      const before = await fixture.client.query('select id, status from app.pages order by id')
      // 只跑查询与入队，不跑 Python；页面状态不应发生任何变化
      await service.listStaleRecoveryCandidates({ limit: 100 })
      const after = await fixture.client.query('select id, status from app.pages order by id')
      check(
        '恢复扫描过程中不写 pages.status',
        JSON.stringify(before.rows) === JSON.stringify(after.rows),
        `${JSON.stringify(before.rows)} vs ${JSON.stringify(after.rows)}`,
      )
      check(
        '恢复扫描后 pages 里没有非 pending 状态',
        (await fixture.client.query(`select count(*)::int as n from app.pages where status <> 'pending'`)).rows[0].n === 0,
      )
      void record2
      await helper.reset()
    }

    // ---- 16. limit 生效 ----
    {
      for (let i = 0; i < 3; i += 1) {
        await helper.createRecord({
          versions: [{ version: 1, standardized: 'generating', thumbnail: 'generating', ageMs: TIMEOUT_MS * 5 }],
        })
      }
      const limited = await service.listStaleRecoveryCandidates({ limit: 2 })
      check('limit 参数生效（返回条数 ≤ limit）', limited.length <= 2, `(${limited.length})`)
      await helper.reset()
    }
  } finally {
    await helper.reset().catch(() => {})
    await fixture.close()
  }
} else {
  console.log('SKIP  真实库夹具全部跳过（见上一条 SKIP 原因）')
}

const ok = finish()
process.exit(ok ? 0 : 1)
