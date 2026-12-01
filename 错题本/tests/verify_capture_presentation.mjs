// 第 6B · Capture 展示字段验证（standardization / displayImage）
//
// 覆盖范围（规划 E3 的 17 条）
// ------------------------------------------------------------
//  · 五态精确：none / generating / ready / failed / needs_review
//  · 只有「最新版本的 standardized 与 thumbnail 都 ready」才算 ready
//  · **最新版本 failed/needs_review 时绝不回退旧 ready**（assets 必须为 null）
//  · URL 只暴露 `/wrongbook/assets?asset_id=...`，响应里不含 storage_path /
//    processed_root / 任何绝对路径
//  · 同 Page 两张 Capture 各拿自己的最新版本（不串图）
//  · 封面只用该 Page 首选 Capture 的派生图（同页另一张 ready 也不算数）
//  · preferred 为 NULL 时回退最早 Capture，派生图仍只来自那张
//  · listCaptures / listPages / getPage 返回同一 Capture 时形状深度一致
//  · listPages 只增加固定的批量查询（无 per-page N+1）
//  · 全部 SQL 不 UPDATE pages、不写 organized
//
// 做法：直接对**真实 PostgreSQL** 跑，全部夹具在一个事务里，结束 ROLLBACK。
// 这是唯一能验证「SQL 的状态推导是否与实现一致」的方式——用 JS 重写一遍
// 状态推导再断言，只能证明两段 JS 互相一致，证明不了 SQL 本身。

import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createReporter } from './lib/strict-mock.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '../plugin/wrongbook')

const { check, finish } = createReporter()

const { ImportService } = await import(path.join(PLUGIN, 'import-service.js'))
const { PageService } = await import(path.join(PLUGIN, 'page-service.js'))

const TIMEOUT_MS = 1000
const SCHEMA = 'app'

// subject / term 的真实 seed id（README 已核实）
const SUBJECT_MATH = '01a21873-5ac2-74d1-b490-e8c73fee5436'
const TERM_G1T1 = '01a2183d-2e8e-78e8-bae0-e7c58ad3a7c9'

async function openFixture() {
  const pgModule = await import(path.join(PLUGIN, 'node_modules/pg/lib/index.js'))
  const pg = pgModule.default ?? pgModule
  const pool = new pg.Pool({
    host: '/var/run/postgresql',
    database: 'wrongbook',
    user: 'zch',
    max: 1,
    options: `-c search_path=${SCHEMA},public`,
  })
  const client = await pool.connect()
  await client.query('BEGIN')
  return {
    pool,
    client,
    // 单连接池：服务里的 pool.query 必须落到这条事务连接上，否则会等连接等死
    runner: { query: (...args) => client.query(...args) },
    async close() {
      try {
        await client.query('ROLLBACK')
      } catch {
        /* 回滚失败也要归还连接 */
      }
      client.release()
      await pool.end()
    },
  }
}

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

function makeFixture(client) {
  let counter = 0
  const nextUuid = () => {
    counter += 1
    return `00000000-0000-4000-c000-${String(counter).padStart(12, '0')}`
  }
  const created = { captures: [], pages: [], documents: [] }

  async function createPage({ preferredCaptureId = null } = {}) {
    const doc = await client.query(
      `insert into app.documents (subject_id, term_id, source_type) values ($1, $2, 'other') returning id`,
      [SUBJECT_MATH, TERM_G1T1],
    )
    const page = await client.query(
      `insert into app.pages (document_id, status, preferred_capture_id) values ($1, 'pending', $2) returning id`,
      [doc.rows[0].id, preferredCaptureId],
    )
    created.documents.push(doc.rows[0].id)
    created.pages.push(page.rows[0].id)
    return page.rows[0].id
  }

  async function createCapture({ pageId = null, createdAt = null, filename = null } = {}) {
    const id = nextUuid()
    const digest = Buffer.alloc(32)
    digest.writeUInt32BE(counter, 0)
    const name = filename ?? `IMG_${counter}.jpg`
    const params = [id, pageId, digest, `数学/一年级上/${id}.jpg`, name, 'image/jpeg', 1000, 3072, 4096]
    if (createdAt !== null) params.push(createdAt)
    await client.query(
      `insert into app.captures
         (id, page_id, sha256, original_path, original_filename, media_type, byte_size, width, height, status, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'registered', ${createdAt === null ? 'now()' : '$10::timestamptz'})`,
      params,
    )
    created.captures.push(id)
    return id
  }

  /**
   * 造一个版本 + 两个 asset。
   *
   * @param {{captureId: string, pageId: string, version: number, standardized: {status: string, ageMs?: number, lastError?: string|null}, thumbnail: {status: string, ageMs?: number, lastError?: string|null}}} options
   */
  async function createVersion({ captureId, pageId, version, standardized, thumbnail }) {
    const transformId = nextUuid()
    await client.query(
      `insert into app.page_transforms (id, page_id, source_capture_id, version, operations_json)
       values ($1, $2, $3, $4, '{}'::jsonb)`,
      [transformId, pageId, captureId, version],
    )
    const ids = {}
    for (const [kind, spec] of [['standardized', standardized], ['thumbnail', thumbnail]]) {
      const assetId = nextUuid()
      const ready = spec.status === 'ready'
      await client.query(
        `insert into app.image_assets
           (id, capture_id, transform_id, kind, status, storage_path, media_type, byte_size,
            width, height, sha256, version, last_error, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
                 now() - ($14::bigint * interval '1 millisecond'))`,
        [
          assetId,
          captureId,
          transformId,
          kind,
          spec.status,
          ready ? `standardized/${captureId}/${transformId}/${kind}.jpg` : null,
          ready ? 'image/jpeg' : null,
          ready ? 1000 : null,
          // width/height 刻意用**不同**数字：断言才能分出「拿的是哪条 asset」
          ready ? (kind === 'standardized' ? 1111 : 222) : null,
          ready ? (kind === 'standardized' ? 3333 : 444) : null,
          ready ? Buffer.alloc(32, 7) : null,
          version,
          spec.lastError ?? null,
          spec.ageMs ?? 0,
        ],
      )
      ids[kind] = assetId
    }
    return { transformId, ...ids }
  }

  async function reset() {
    await client.query('delete from app.image_assets where capture_id = any($1::uuid[])', [created.captures])
    await client.query('delete from app.page_transforms where source_capture_id = any($1::uuid[])', [
      created.captures,
    ])
    // 必须先断掉 pages.preferred_capture_id 的复合外键：它指向 (captures.id, captures.page_id)，
    // 所以「清空 page_id」与「清空 preferred」只有先清 preferred 才不会被外键挡住。
    await client.query('update app.pages set preferred_capture_id = null where id = any($1::uuid[])', [
      created.pages,
    ])
    await client.query('update app.captures set page_id = null where id = any($1::uuid[])', [created.captures])
    await client.query('delete from app.captures where id = any($1::uuid[])', [created.captures])
    await client.query('delete from app.pages where id = any($1::uuid[])', [created.pages])
    await client.query('delete from app.documents where id = any($1::uuid[])', [created.documents])
    created.captures.length = 0
    created.pages.length = 0
    created.documents.length = 0
  }

  return { createPage, createCapture, createVersion, reset, created }
}

// ---------------------------------------------------------------------------
// SQL 契约（不依赖数据库）
// ---------------------------------------------------------------------------

{
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(path.join(PLUGIN, 'import-service.js'), 'utf8')
  const template = (source.match(/const CAPTURE_SELECT_TEMPLATE = `([\s\S]*?)`\n/) ?? ['', ''])[1]
  const normalized = template.replace(/\$\{this\.schema\}|\{SCHEMA\}/g, 'app').replace(/\s+/g, ' ').trim()

  check('captureSelect 使用 left join lateral 取每张 Capture 的最新版本', /left join lateral/i.test(normalized), normalized.slice(0, 160))
  check(
    'captureSelect 的 lateral 子查询限定 latest.source_capture_id = c.id（不跨 Capture）',
    /where latest\.source_capture_id = c\.id/i.test(normalized),
    normalized.slice(0, 400),
  )
  check('captureSelect 的 lateral 子查询按 version desc 取 limit 1', /order by latest\.version desc/i.test(normalized) && /limit 1/i.test(normalized), normalized.slice(-200))
  check(
    'captureSelect 的状态推导用 {STALE_TIMEOUT_MS} 占位（与服务的 staleTimeoutMs 同源）',
    /\{STALE_TIMEOUT_MS\}/.test(template),
    template.includes('STALE_TIMEOUT_MS') ? 'yes' : 'no',
  )
  check(
    'captureSelect **不**投影 storage_path / processed_root',
    !/storage_path/i.test(normalized) && !/processed_root/i.test(normalized),
    normalized.slice(0, 200),
  )
  check('captureSelect 里没有 pages.status / organized 字面量', !/pages/i.test(normalized) && !/organized/i.test(normalized), normalized.slice(0, 200))
}

// ---------------------------------------------------------------------------
// 真实 PostgreSQL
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
  const importService = new ImportService({
    pool: fixture.runner,
    schema: SCHEMA,
    originalsRoot: '/tmp/wb-present-originals',
    uploadMaxBytes: 33554432,
    identifyTimeoutMs: 1000,
    standardizeTimeoutMs: TIMEOUT_MS,
    log: { warn() {}, info() {} },
  })
  const pageService = new PageService({
    pool: fixture.runner,
    schema: SCHEMA,
    importService,
    log: { warn() {}, info() {} },
  })
  const helper = makeFixture(fixture.client)

  /** 取一张 Capture 的展示形状。 */
  async function presentOf(captureId) {
    const row = await importService.fetchById(captureId)
    return importService.presentCapture(row)
  }

  try {
    // ---- 1. 无 transform ----
    {
      const pageId = await helper.createPage()
      const captureId = await helper.createCapture({ pageId })
      const capture = await presentOf(captureId)
      check('无 transform → standardization.status=none', capture.standardization.status === 'none', capture.standardization.status)
      check('无 transform → transformId/version 均为 null', capture.standardization.transformId === null && capture.standardization.version === null, JSON.stringify(capture.standardization))
      check('无 transform → 两个 asset 均 null', capture.standardization.assets.standardized === null && capture.standardization.assets.thumbnail === null, JSON.stringify(capture.standardization.assets))
      check('无 transform → displayImage 用原件', capture.displayImage.source === 'original' && capture.displayImage.url === capture.originalUrl, JSON.stringify(capture.displayImage))
      await helper.reset()
    }

    // ---- 2. 活跃 generating ----
    {
      const pageId = await helper.createPage()
      const captureId = await helper.createCapture({ pageId })
      await helper.createVersion({
        captureId,
        pageId,
        version: 1,
        standardized: { status: 'generating', ageMs: 0 },
        thumbnail: { status: 'generating', ageMs: 0 },
      })
      const capture = await presentOf(captureId)
      check('活跃 generating → status=generating', capture.standardization.status === 'generating', capture.standardization.status)
      check('活跃 generating → displayImage 用原件', capture.displayImage.source === 'original', capture.displayImage.source)
      check('活跃 generating → transformId/version 有值', capture.standardization.transformId !== null && capture.standardization.version === 1, JSON.stringify([capture.standardization.transformId, capture.standardization.version]))
      await helper.reset()
    }

    // ---- 3. 陈旧 generating ----
    {
      const pageId = await helper.createPage()
      const captureId = await helper.createCapture({ pageId })
      await helper.createVersion({
        captureId,
        pageId,
        version: 1,
        standardized: { status: 'generating', ageMs: TIMEOUT_MS * 10 },
        thumbnail: { status: 'generating', ageMs: TIMEOUT_MS * 10 },
      })
      const capture = await presentOf(captureId)
      check('陈旧 generating → status=failed（不永久显示生成中）', capture.standardization.status === 'failed', capture.standardization.status)
      check('陈旧 generating → displayImage 用原件', capture.displayImage.source === 'original', capture.displayImage.source)
      await helper.reset()
    }

    // ---- 4/5. 最新两个 ready ----
    {
      const pageId = await helper.createPage()
      const captureId = await helper.createCapture({ pageId })
      const ids = await helper.createVersion({
        captureId,
        pageId,
        version: 1,
        standardized: { status: 'ready' },
        thumbnail: { status: 'ready' },
      })
      const capture = await presentOf(captureId)
      check('两个 ready → status=ready', capture.standardization.status === 'ready', capture.standardization.status)
      check(
        '两个 ready → 两个 URL 都是 /wrongbook/assets?asset_id=...',
        capture.standardization.assets.standardized?.url === `/wrongbook/assets?asset_id=${encodeURIComponent(ids.standardized)}` &&
          capture.standardization.assets.thumbnail?.url === `/wrongbook/assets?asset_id=${encodeURIComponent(ids.thumbnail)}`,
        JSON.stringify(capture.standardization.assets),
      )
      check('两个 ready → displayImage 用标准化大图 + 缩略图', capture.displayImage.source === 'standardized' && capture.displayImage.url === capture.standardization.assets.standardized.url && capture.displayImage.thumbnailUrl === capture.standardization.assets.thumbnail.url, JSON.stringify(capture.displayImage))
      check('两个 ready → displayImage 的宽高来自 standardized asset', capture.displayImage.width === 1111 && capture.displayImage.height === 3333, JSON.stringify([capture.displayImage.width, capture.displayImage.height]))

      const serialized = JSON.stringify(capture)
      check(
        'ready 响应里不含 storage_path / processed_root / 绝对路径',
        !serialized.includes('storage_path') &&
          !serialized.includes('storagePath') &&
          !serialized.includes('processed_root') &&
          !serialized.includes('standardized/') &&
          !serialized.includes('/tmp/') &&
          !serialized.includes('/home/') &&
          !serialized.includes('/mnt/'),
        serialized.slice(0, 200),
      )
      await helper.reset()
    }

    // ---- 6. 最新普通 failed ----
    {
      const pageId = await helper.createPage()
      const captureId = await helper.createCapture({ pageId })
      await helper.createVersion({
        captureId,
        pageId,
        version: 1,
        standardized: { status: 'failed', lastError: 'PROCESS_FAILED: 处理失败', ageMs: TIMEOUT_MS * 10 },
        thumbnail: { status: 'failed', lastError: 'PROCESS_FAILED: 处理失败', ageMs: TIMEOUT_MS * 10 },
      })
      const capture = await presentOf(captureId)
      check('最新普通 failed → status=failed', capture.standardization.status === 'failed', capture.standardization.status)
      check('最新普通 failed → assets 均为 null', capture.standardization.assets.standardized === null && capture.standardization.assets.thumbnail === null, JSON.stringify(capture.standardization.assets))
      check('最新普通 failed → displayImage 用原件', capture.displayImage.source === 'original', capture.displayImage.source)
      check('最新普通 failed → lastError 透出（不含绝对路径）', typeof capture.standardization.lastError === 'string' && !capture.standardization.lastError.includes('/'), String(capture.standardization.lastError))
      await helper.reset()
    }

    // ---- 7. 最新 needs_review ----
    {
      const pageId = await helper.createPage()
      const captureId = await helper.createCapture({ pageId })
      await helper.createVersion({
        captureId,
        pageId,
        version: 1,
        standardized: { status: 'failed', lastError: 'NEEDS_REVIEW:LOW_CONFIDENCE', ageMs: TIMEOUT_MS * 10 },
        thumbnail: { status: 'failed', lastError: 'NEEDS_REVIEW:LOW_CONFIDENCE', ageMs: TIMEOUT_MS * 10 },
      })
      const capture = await presentOf(captureId)
      check('最新 NEEDS_REVIEW → status=needs_review', capture.standardization.status === 'needs_review', capture.standardization.status)
      check('最新 NEEDS_REVIEW → displayImage 用原件', capture.displayImage.source === 'original', capture.displayImage.source)
      check('最新 NEEDS_REVIEW → lastError 以 NEEDS_REVIEW: 开头', String(capture.standardization.lastError).startsWith('NEEDS_REVIEW:'), String(capture.standardization.lastError))
      await helper.reset()
    }

    // ---- 8. 旧 ready + 最新 failed：绝不回退 ----
    {
      const pageId = await helper.createPage()
      const captureId = await helper.createCapture({ pageId })
      const oldIds = await helper.createVersion({
        captureId,
        pageId,
        version: 1,
        standardized: { status: 'ready' },
        thumbnail: { status: 'ready' },
      })
      const newIds = await helper.createVersion({
        captureId,
        pageId,
        version: 2,
        standardized: { status: 'failed', lastError: 'PROCESS_FAILED: 处理失败' },
        thumbnail: { status: 'failed', lastError: 'PROCESS_FAILED: 处理失败' },
      })
      const capture = await presentOf(captureId)
      check('旧 ready + 最新 failed → assets 全为 null', capture.standardization.assets.standardized === null && capture.standardization.assets.thumbnail === null, JSON.stringify(capture.standardization.assets))
      check('旧 ready + 最新 failed → displayImage 用原件', capture.displayImage.source === 'original', capture.displayImage.source)
      const serialized = JSON.stringify(capture)
      check(
        '旧 ready + 最新 failed → 响应里**完全不含**旧 ready 的三个 id',
        !serialized.includes(oldIds.standardized) && !serialized.includes(oldIds.thumbnail) && !serialized.includes(oldIds.transformId),
        serialized.slice(0, 300),
      )
      check('旧 ready + 最新 failed → transformId 指向最新版本', capture.standardization.transformId === newIds.transformId && capture.standardization.version === 2, JSON.stringify([capture.standardization.transformId, capture.standardization.version]))
      await helper.reset()
    }

    // ---- 9. 旧 ready + 最新 needs_review：同样不回退 ----
    {
      const pageId = await helper.createPage()
      const captureId = await helper.createCapture({ pageId })
      const oldIds = await helper.createVersion({
        captureId,
        pageId,
        version: 1,
        standardized: { status: 'ready' },
        thumbnail: { status: 'ready' },
      })
      await helper.createVersion({
        captureId,
        pageId,
        version: 2,
        standardized: { status: 'failed', lastError: 'NEEDS_REVIEW:ORIENTATION_UNCERTAIN' },
        thumbnail: { status: 'failed', lastError: 'NEEDS_REVIEW:ORIENTATION_UNCERTAIN' },
      })
      const capture = await presentOf(captureId)
      check('旧 ready + 最新 needs_review → status=needs_review', capture.standardization.status === 'needs_review', capture.standardization.status)
      check('旧 ready + 最新 needs_review → assets 全为 null', capture.standardization.assets.standardized === null, JSON.stringify(capture.standardization.assets))
      check(
        '旧 ready + 最新 needs_review → 响应里不含旧 ready asset id',
        !JSON.stringify(capture).includes(oldIds.standardized),
        JSON.stringify(capture.standardization.assets),
      )
      await helper.reset()
    }

    // ---- 10. 一个 ready 一个 failed：不是 ready ----
    {
      const pageId = await helper.createPage()
      const captureId = await helper.createCapture({ pageId })
      await helper.createVersion({
        captureId,
        pageId,
        version: 1,
        standardized: { status: 'ready' },
        thumbnail: { status: 'failed', lastError: 'PROCESS_FAILED: 缩略图失败' },
      })
      const capture = await presentOf(captureId)
      check('一个 ready 一个 failed → status 不是 ready', capture.standardization.status !== 'ready', capture.standardization.status)
      check('一个 ready 一个 failed → assets 全为 null（半成品不算成品）', capture.standardization.assets.standardized === null && capture.standardization.assets.thumbnail === null, JSON.stringify(capture.standardization.assets))
      check('一个 ready 一个 failed → displayImage 用原件', capture.displayImage.source === 'original', capture.displayImage.source)
      await helper.reset()
    }

    // ---- 11. 缺一个 asset（只有 standardized 一行）----
    {
      const pageId = await helper.createPage()
      const captureId = await helper.createCapture({ pageId })
      const transformId = helper.created.captures.length // 占位，下面显式建
      void transformId
      const versionIds = await helper.createVersion({
        captureId,
        pageId,
        version: 1,
        standardized: { status: 'ready' },
        thumbnail: { status: 'ready' },
      })
      // 删掉 thumbnail 行，模拟「记录不完整」
      await fixture.client.query('delete from app.image_assets where id = $1', [versionIds.thumbnail])
      const capture = await presentOf(captureId)
      check('缺 thumbnail asset → status 不是 ready', capture.standardization.status !== 'ready', capture.standardization.status)
      check('缺 thumbnail asset → displayImage 用原件', capture.displayImage.source === 'original', capture.displayImage.source)
      await helper.reset()
    }

    // ---- 12. 同 Page 两张 Capture 各拿自己的最新版本 ----
    {
      const pageId = await helper.createPage()
      const capA = await helper.createCapture({ pageId })
      const capB = await helper.createCapture({ pageId })
      const idsA = await helper.createVersion({
        captureId: capA,
        pageId,
        version: 1,
        standardized: { status: 'ready' },
        thumbnail: { status: 'ready' },
      })
      const idsB = await helper.createVersion({
        captureId: capB,
        pageId,
        version: 2,
        standardized: { status: 'ready' },
        thumbnail: { status: 'ready' },
      })
      const a = await presentOf(capA)
      const b = await presentOf(capB)
      check(
        '同 Page 两张 Capture 各拿自己的 transform',
        a.standardization.transformId === idsA.transformId && b.standardization.transformId === idsB.transformId,
        JSON.stringify([a.standardization.transformId, b.standardization.transformId]),
      )
      check(
        'A 的响应里不含 B 的 asset id（不串图）',
        !JSON.stringify(a).includes(idsB.standardized) && !JSON.stringify(a).includes(idsB.thumbnail),
        JSON.stringify(a.standardization.assets),
      )
      check(
        'B 的响应里不含 A 的 asset id（不串图）',
        !JSON.stringify(b).includes(idsA.standardized) && !JSON.stringify(b).includes(idsA.thumbnail),
        JSON.stringify(b.standardization.assets),
      )
      await helper.reset()
    }

    // ---- 13. 首选 A（failed）、同页 B ready：封面显示 A 原件 ----
    {
      const pageId0 = await helper.createPage()
      const capA = await helper.createCapture({ pageId: pageId0 })
      const capB = await helper.createCapture({ pageId: pageId0 })
      await helper.createVersion({
        captureId: capA,
        pageId: pageId0,
        version: 1,
        standardized: { status: 'failed', lastError: 'PROCESS_FAILED: A 失败' },
        thumbnail: { status: 'failed', lastError: 'PROCESS_FAILED: A 失败' },
      })
      const idsB = await helper.createVersion({
        captureId: capB,
        pageId: pageId0,
        version: 2,
        standardized: { status: 'ready' },
        thumbnail: { status: 'ready' },
      })
      await fixture.client.query('update app.pages set preferred_capture_id = $1 where id = $2', [capA, pageId0])

      const detail = await pageService.getPage(pageId0)
      check(
        '首选 A failed、同页 B ready → 封面是 A（不是 B）',
        detail.page.preferredCapture?.id === capA,
        JSON.stringify(detail.page.preferredCapture?.id),
      )
      check(
        '首选 A failed → 封面 displayImage 用 A 的原件',
        detail.page.preferredCapture?.displayImage.source === 'original' &&
          detail.page.preferredCapture?.displayImage.url === detail.page.preferredCapture?.originalUrl,
        JSON.stringify(detail.page.preferredCapture?.displayImage),
      )
      check(
        '封面响应里不含 B 的 ready asset id（绝不跨 Capture 串图）',
        !JSON.stringify(detail.page).includes(idsB.standardized),
        JSON.stringify(detail.page.preferredCapture?.standardization),
      )
      check('displayCaptureSource=preferred（首选就是 A）', detail.page.displayCaptureSource === 'preferred', detail.page.displayCaptureSource)
      await helper.reset()
    }

    // ---- 14. preferred 为 NULL → 回退最早 Capture，派生图仍只来自那张 ----
    {
      const pageId = await helper.createPage()
      const first = await helper.createCapture({ pageId, createdAt: '2026-02-01T00:00:00Z' })
      const second = await helper.createCapture({ pageId, createdAt: '2026-02-02T00:00:00Z' })
      const idsFirst = await helper.createVersion({
        captureId: first,
        pageId,
        version: 1,
        standardized: { status: 'ready' },
        thumbnail: { status: 'ready' },
      })
      const idsSecond = await helper.createVersion({
        captureId: second,
        pageId,
        version: 2,
        standardized: { status: 'ready' },
        thumbnail: { status: 'ready' },
      })
      // preferred 保持 NULL
      const detail = await pageService.getPage(pageId)
      check('preferred 为 NULL → 回退最早 Capture', detail.page.preferredCapture?.id === first, JSON.stringify(detail.page.preferredCapture?.id))
      check('preferred 为 NULL → displayCaptureSource=fallback', detail.page.displayCaptureSource === 'fallback', detail.page.displayCaptureSource)
      check(
        'preferred 为 NULL → 派生图只来自最早那张',
        detail.page.preferredCapture?.displayImage.url === `/wrongbook/assets?asset_id=${encodeURIComponent(idsFirst.standardized)}`,
        JSON.stringify(detail.page.preferredCapture?.displayImage),
      )
      check(
        'preferred 为 NULL → 封面不含另一张的 asset id',
        !JSON.stringify(detail.page).includes(idsSecond.standardized),
        JSON.stringify(detail.page.preferredCapture?.standardization),
      )
      await helper.reset()
    }

    // ---- 15. listCaptures / listPages / getPage 形状一致 ----
    {
      const pageId = await helper.createPage()
      const captureId = await helper.createCapture({ pageId })
      await helper.createVersion({
        captureId,
        pageId,
        version: 1,
        standardized: { status: 'ready' },
        thumbnail: { status: 'ready' },
      })

      const fromFetch = await presentOf(captureId)
      const { items: captures } = await importService.listCaptures({ limit: 200 })
      const fromList = captures.find((item) => item.id === captureId)
      const { items: pages } = await pageService.listPages({ limit: 200 })
      const card = pages.find((item) => item.page.id === pageId)
      const detail = await pageService.getPage(pageId)
      const fromDetail = detail.captures.find((item) => item.id === captureId)

      check('listCaptures 能找到这张 Capture', fromList !== undefined)
      check(
        'listCaptures / fetchById / getPage 的 standardization 深度一致',
        JSON.stringify(fromList?.standardization) === JSON.stringify(fromFetch?.standardization) &&
          JSON.stringify(fromDetail?.standardization) === JSON.stringify(fromFetch?.standardization),
        JSON.stringify([fromList?.standardization?.status, fromDetail?.standardization?.status]),
      )
      check(
        'listCaptures / fetchById / getPage 的 displayImage 深度一致',
        JSON.stringify(fromList?.displayImage) === JSON.stringify(fromFetch?.displayImage) &&
          JSON.stringify(fromDetail?.displayImage) === JSON.stringify(fromFetch?.displayImage),
        JSON.stringify([fromList?.displayImage?.source, fromDetail?.displayImage?.source]),
      )
      check(
        'listPages 的封面 displayImage 与 getPage 一致',
        JSON.stringify(card?.preferredCapture?.displayImage) === JSON.stringify(detail.page.preferredCapture?.displayImage),
        JSON.stringify([card?.preferredCapture?.displayImage, detail.page.preferredCapture?.displayImage]),
      )
      await helper.reset()
    }

    // ---- 16. listPages 只增加固定的批量查询 ----
    {
      // 造 3 个 Page，每页 1 张 Capture
      const pageIds = []
      for (let i = 0; i < 3; i += 1) {
        const pageId = await helper.createPage()
        pageIds.push(pageId)
        const captureId = await helper.createCapture({ pageId })
        await helper.createVersion({
          captureId,
          pageId,
          version: 1,
          standardized: { status: 'ready' },
          thumbnail: { status: 'ready' },
        })
      }
      let queries = 0
      const countingRunner = {
        async query(...args) {
          queries += 1
          return fixture.client.query(...args)
        },
      }
      const countingPageService = new PageService({
        pool: countingRunner,
        schema: SCHEMA,
        importService: new ImportService({
          pool: countingRunner,
          schema: SCHEMA,
          originalsRoot: '/tmp/wb-present-originals',
          uploadMaxBytes: 33554432,
          identifyTimeoutMs: 1000,
          standardizeTimeoutMs: TIMEOUT_MS,
          log: { warn() {}, info() {} },
        }),
        log: { warn() {}, info() {} },
      })
      await countingPageService.listPages({ limit: 50 })
      check(
        'listPages 只发固定条数的查询（Page 列表 + 批量 Capture），不随页数增长',
        queries <= 3,
        `queries=${queries}`,
      )
      await helper.reset()
    }

    // ---- 17. 全部 SQL 不 UPDATE pages、不写 organized ----
    {
      const pageId = await helper.createPage()
      const captureId = await helper.createCapture({ pageId })
      await helper.createVersion({
        captureId,
        pageId,
        version: 1,
        standardized: { status: 'ready' },
        thumbnail: { status: 'ready' },
      })
      const statements = []
      const recordingRunner = {
        async query(...args) {
          statements.push(String(args[0]).replace(/\s+/g, ' ').trim())
          return fixture.client.query(...args)
        },
      }
      const recordingImport = new ImportService({
        pool: recordingRunner,
        schema: SCHEMA,
        originalsRoot: '/tmp/wb-present-originals',
        uploadMaxBytes: 33554432,
        identifyTimeoutMs: 1000,
        standardizeTimeoutMs: TIMEOUT_MS,
        log: { warn() {}, info() {} },
      })
      const recordingPages = new PageService({
        pool: recordingRunner,
        schema: SCHEMA,
        importService: recordingImport,
        log: { warn() {}, info() {} },
      })
      await recordingImport.fetchById(captureId)
      await recordingImport.listCaptures({ limit: 20 })
      await recordingPages.listPages({ limit: 20 })
      await recordingPages.getPage(pageId)
      check(
        '展示路径的 SQL 全是 SELECT（没有 UPDATE pages）',
        statements.every((sql) => /^select/i.test(sql)),
        JSON.stringify(statements.map((sql) => sql.slice(0, 40))),
      )
      check(
        '展示路径的 SQL 不出现 organized 字面量',
        statements.every((sql) => !/organized/i.test(sql)),
        JSON.stringify(statements.filter((sql) => /organized/i.test(sql))),
      )
      check(
        '展示路径不产生 per-Capture 的独立查询（fetchById 只有一次）',
        statements.length <= 6,
        `statements=${statements.length}`,
      )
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
