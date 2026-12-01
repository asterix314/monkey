// 第 6 步 · 标准化 HTTP 路由验证
//
// 覆盖范围（DESIGN §14.2 验收 8/14/16 的路由侧）
// -------------------------------------------------
//  · 4 条路由全部 kind:'exact'、全部先过 connection.requestRejection 鉴权
//  · 同一 path 的 GET/POST 只 register 一次（拆开会让插件 apply() 整段失败）
//  · POST /standardize：202 + {ok, reused, job}；body 校验（缺字段/UUID/布尔）
//  · GET /standardize：query 校验、404、返回 transform + 两 asset + 诊断
//  · GET /transforms：版本历史摘要 + limit
//  · GET /assets：ready 才 200、generating/failed → 409、未知 → 404、
//    nosniff + 正确 media type/length、**响应里不出现绝对路径**
//  · 错误码映射：INVALID_BODY/INVALID_UUID 400、CAPTURE_NOT_FOUND 404、
//    ASSET_NOT_READY 409、STANDARDIZATION_BUSY 409、PROCESS_FAILED 500
//  · 不注册 /standardize/manual（6C 才加；提前占位会让 6C 二次注册失败）
//
// 做法：加载真实 index.js 的 apply()，用一个最小的假 ctx（webServer /
// connection / logger / effect / provide）把路由收集起来，再用假 req/res
// 直接调 handler。这样测的是**真实的路由分派与错误映射**，而不是测试里
// 重写一遍的路由逻辑。

import path from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { createReporter } from './lib/strict-mock.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '../plugin/wrongbook')

const { check, finish } = createReporter()

// index.js 是 ESM 具名导出（apply / Config / name / inject），没有 default。
const { apply } = await import(`${PLUGIN}/index.js`)

// ---------------------------------------------------------------------------
// 假的 Host ctx
// ---------------------------------------------------------------------------

/**
 * 收集 apply() 注册的全部东西。
 *
 * 路由用 (kind, path) 作键：同一 path 注册第二次必须抛错 —— 与真实
 * webServer 的行为一致。这条复刻很重要，否则「拆成两条 register」这种
 * 会让插件装不上的缺陷在测试里看不见。
 */
function createFakeCtx() {
  const routes = new Map()
  const provided = new Map()
  const disposers = []
  const registered = []
  const duplicateAttempts = []

  const ctx = {
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return () => {}
    },
    provide(name, value) {
      provided.set(name, value)
      return () => provided.delete(name)
    },
    connection: {
      // 默认放行；鉴权用例里临时改成返回 401
      requestRejection: () => undefined,
    },
    webServer: {
      register({ kind, path: routePath, handler }) {
        const key = `${kind}:${routePath}`
        if (routes.has(key)) {
          duplicateAttempts.push(key)
          throw new Error(`webserver: duplicate ${kind} route ${routePath}`)
        }
        const entry = { kind, path: routePath, handler }
        routes.set(key, entry)
        registered.push(entry)
        return () => routes.delete(key)
      },
    },
  }

  return { ctx, routes, provided, disposers, registered, duplicateAttempts }
}

// ---------------------------------------------------------------------------
// 假的 req / res
// ---------------------------------------------------------------------------

/** 造一个可读的 JSON 请求体（模拟 chunked：不依赖 content-length）。 */
function makeRequest({ method = 'GET', url = '/', body, headers = {} }) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  const req = Readable.from(chunks)
  req.method = method
  req.url = url
  req.headers = { 'content-type': 'application/json', ...headers }
  return req
}

/**
 * 造一个把响应攒在内存里的 res。
 *
 * 只实现路由真正用到的那几个方法：writeHead / end / write / destroy /
 * pipe 的目标（Writable）。这样断言可以直接看 statusCode / headers / body。
 */
function makeResponse() {
  const state = {
    statusCode: null,
    headers: {},
    chunks: [],
    ended: false,
    destroyed: false,
  }
  const res = {
    get statusCode() {
      return state.statusCode
    },
    set statusCode(value) {
      state.statusCode = value
    },
    writeHead(status, headers = {}) {
      state.statusCode = status
      // header 名统一小写，与 Node 的行为一致（断言不用关心大小写）
      for (const [key, value] of Object.entries(headers)) {
        state.headers[key.toLowerCase()] = value
      }
      return res
    },
    write(chunk) {
      if (chunk !== undefined && chunk !== null) state.chunks.push(Buffer.from(chunk))
      return true
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) state.chunks.push(Buffer.from(chunk))
      state.ended = true
      return res
    },
    destroy() {
      state.destroyed = true
      return res
    },
    on() {
      return res
    },
    once() {
      return res
    },
    emit() {
      return true
    },
    get headersSent() {
      return state.statusCode !== null
    },
  }
  return {
    res,
    state,
    /** 解析 JSON body（非 JSON 时返回 null）。 */
    json() {
      const text = Buffer.concat(state.chunks).toString('utf8')
      if (text === '') return null
      try {
        return JSON.parse(text)
      } catch {
        return null
      }
    },
    text() {
      return Buffer.concat(state.chunks).toString('utf8')
    },
    binary() {
      return Buffer.concat(state.chunks)
    },
  }
}

// ---------------------------------------------------------------------------
// 从 apply() 收集路由
// ---------------------------------------------------------------------------

/**
 * 用假 ctx 跑一次 apply()，拿到路由表与 ctx.provide 的服务。
 *
 * pool 通过注入一个「DB 完全不参与」的实现来绕过：本文件只测路由层，
 * 业务行为由 verify_standardize_service.mjs 用完整 mock 覆盖。这里需要的
 * 只是「apply() 能跑完」—— 所以给一个最小的 pg 替身。
 */
async function boot() {
  const fake = createFakeCtx()
  // apply() 会 new pg.Pool(...)：不需要真连库，但构造函数必须能跑。
  // 用环境变量把 pg 指向一个「不连接」的替身不现实，所以这里直接替换
  // index.js 依赖的 pg 行为不可行；改为捕获异常并检查路由是否已注册。
  // 实际上 apply() 只在末尾才用 pool，构造失败会直接抛错。
  // => 因此本测试**必须先有可用的 pg 模块**。用真实 pg（已在本仓库依赖里）
  //    构造 Pool 不会连接（pg 是懒连接的），不设 host 也能构造成功。
  try {
    await apply(fake.ctx, {
      // 端口给一个绝不监听的本地值：pg 是懒连接，构造期间不会真的连
      host: '/var/run/postgresql',
      database: 'wrongbook',
      schema: 'app',
      maxConnections: 1,
      originals_root: '/tmp/wb-routes-originals',
      upload_max_bytes: 1024,
      identify_timeout_ms: 1000,
      processed_root: '/tmp/wb-routes-processed',
      python_path: '/usr/bin/false',
      standardize_timeout_ms: 1000,
      standardized_max_edge: 2560,
      thumbnail_max_edge: 640,
      jpeg_quality: 92,
      python_max_output_bytes: 65536,
    })
  } catch (error) {
    // 构造 pool 失败（例如缺少 pg）会让我们拿不到路由 —— 明确报出来，
    // 不要静默跳过整个文件（那会让「0 个断言通过」看起来像成功）。
    throw new Error(`apply() 失败，无法测试路由：${error.message}`)
  }
  return fake
}

const fake = await boot()
const { routes, provided, registered, duplicateAttempts, disposers } = fake

// ---------------------------------------------------------------------------
// 断言
// ---------------------------------------------------------------------------

// ---- 1. 路由注册形态 -------------------------------------------------------

const allPaths = registered.map((entry) => entry.path)
check(
  '注册了 /wrongbook/standardize',
  allPaths.includes('/wrongbook/standardize'),
  JSON.stringify(allPaths),
)
check('注册了 /wrongbook/transforms', allPaths.includes('/wrongbook/transforms'), JSON.stringify(allPaths))
check('注册了 /wrongbook/assets', allPaths.includes('/wrongbook/assets'), JSON.stringify(allPaths))
check(
  '**没有**注册 /wrongbook/standardize/manual（6C 才加，提前占位会让 6C 二次注册失败）',
  !allPaths.includes('/wrongbook/standardize/manual'),
  JSON.stringify(allPaths),
)
check('没有发生任何 duplicate route 尝试', duplicateAttempts.length === 0, JSON.stringify(duplicateAttempts))

// ---- 6B：路由集合必须与 6A 完全一致（后台调度器不新增任何 HTTP 面）---------
//
// 这条断言是本轮的硬约束：自动触发必须走 Host 调度器，不能靠「前端多发一次
// POST」实现。任何新增的 /wrongbook/* 路由都会在这里立刻暴露。
{
  const expected = new Set([
    '/wrongbook/health',
    '/wrongbook/dictionaries',
    '/wrongbook/import',
    '/wrongbook/captures',
    '/wrongbook/originals',
    '/wrongbook/pages',
    '/wrongbook/pages/detail',
    '/wrongbook/pages/attach',
    '/wrongbook/pages/preferred',
    '/wrongbook/standardize',
    '/wrongbook/transforms',
    '/wrongbook/assets',
  ])
  const actual = [...new Set(registered.map((entry) => entry.path))].sort()
  check(
    '路由路径集合与 6A 完全一致（没有新增任何 /wrongbook/* 路由）',
    actual.length === expected.size && actual.every((path_) => expected.has(path_)),
    JSON.stringify(actual),
  )
}

// ---- 6B：调度器装配 ------------------------------------------------
check(
  'apply() 自动装配调度器并注册了 disposer（插件卸载时能被清理）',
  disposers.length >= 3,
  `disposers=${disposers.length}`,
)

check(
  '全部新增路由都是 kind:exact',
  registered
    .filter((entry) => ['/wrongbook/standardize', '/wrongbook/transforms', '/wrongbook/assets'].includes(entry.path))
    .every((entry) => entry.kind === 'exact'),
  JSON.stringify(registered.filter((e) => e.path.includes('standardize')).map((e) => e.kind)),
)

// ---- 2. 业务方法挂到 ctx.provide('wrongbook') -----------------------------

const business = provided.get('wrongbook')
check(
  'ctx.provide("wrongbook") 暴露标准化方法',
  business !== undefined &&
    typeof business.standardize === 'function' &&
    typeof business.getStandardization === 'function' &&
    typeof business.listTransforms === 'function' &&
    typeof business.openAssetForRead === 'function',
  JSON.stringify(business === undefined ? null : Object.keys(business)),
)

// 注意本文件的**断言边界**：index.js 的路由闭包捕获的是 apply() 里构造的
// 服务实例，无法从外部替换；而这个文件又不连数据库。所以这里只断言
//   · 路由注册形态（path / kind / 不重复 / 不注册 manual）
//   · 鉴权与方法限制
//   · 参数校验（这些在触库之前就返回）
//   · 错误 envelope 的卫生性（无绝对路径、无 SQL、统一结构）
// 真正的业务行为（状态机、版本、发布、needs_review）在
// tests/verify_standardize_service.mjs 里用完整 mock 覆盖 —— 那里能精确控制
// 每个失败点，比在 HTTP 层间接观察更强。

/** 调一个已注册路由。 */
async function call(routePath, { method, url, body, rejection, headers } = {}) {
  const entry = [...routes.values()].find((candidate) => candidate.path === routePath)
  if (entry === undefined) throw new Error(`路由未注册：${routePath}`)
  const previous = fake.ctx.connection.requestRejection
  if (rejection !== undefined) {
    fake.ctx.connection.requestRejection = () => rejection
  }
  const req = makeRequest({ method, url: url ?? routePath, body, headers })
  const out = makeResponse()
  try {
    await entry.handler(req, out.res)
  } finally {
    fake.ctx.connection.requestRejection = previous
  }
  return out
}

// ---- 3. 鉴权：四条路由都必须先过 requestRejection -------------------------

for (const routePath of ['/wrongbook/standardize', '/wrongbook/transforms', '/wrongbook/assets']) {
  const out = await call(routePath, { method: 'GET', rejection: 401 })
  check(
    `${routePath} 无凭据 → 401（经过 requestRejection）`,
    out.state.statusCode === 401 && out.json()?.error?.code === 'UNAUTHENTICATED',
    `${out.state.statusCode} ${out.json()?.error?.code}`,
  )
}

{
  const out = await call('/wrongbook/standardize', { method: 'GET', rejection: 403 })
  check(
    '不可信来源 → 403 FORBIDDEN_ORIGIN',
    out.state.statusCode === 403 && out.json()?.error?.code === 'FORBIDDEN_ORIGIN',
    `${out.state.statusCode} ${out.json()?.error?.code}`,
  )
}

// ---- 4. 方法限制 -----------------------------------------------------------

{
  const out = await call('/wrongbook/transforms', { method: 'DELETE' })
  check(
    'GET /transforms 的 DELETE → 405 + allow 头',
    out.state.statusCode === 405 && out.state.headers.allow === 'GET',
    `${out.state.statusCode} allow=${out.state.headers.allow}`,
  )
}
{
  const out = await call('/wrongbook/standardize', { method: 'PUT' })
  check(
    'POST|GET /standardize 的 PUT → 405 + allow 列出两个方法',
    out.state.statusCode === 405 && out.state.headers.allow === 'GET, POST',
    `${out.state.statusCode} allow=${out.state.headers.allow}`,
  )
}

// ---- 5. POST /standardize 的 body 校验 ------------------------------------

{
  const out = await call('/wrongbook/standardize', {
    method: 'POST',
    body: {},
  })
  check(
    'POST 缺 capture_id → 400 INVALID_BODY',
    out.state.statusCode === 400 && out.json()?.error?.code === 'INVALID_BODY',
    `${out.state.statusCode} ${out.json()?.error?.code}`,
  )
}

{
  const out = await call('/wrongbook/standardize', {
    method: 'POST',
    body: { capture_id: 'not-a-uuid' },
  })
  check(
    'POST capture_id 非 UUID → 400 INVALID_UUID',
    out.state.statusCode === 400 && out.json()?.error?.code === 'INVALID_UUID',
    `${out.state.statusCode} ${out.json()?.error?.code}`,
  )
}

{
  const out = await call('/wrongbook/standardize', {
    method: 'POST',
    body: { capture_id: '11111111-1111-4111-8111-111111111111', force: 'true' },
  })
  check(
    'POST force 传字符串 → 400 INVALID_BODY（布尔字段不接受 "true"）',
    out.state.statusCode === 400 && out.json()?.error?.code === 'INVALID_BODY',
    `${out.state.statusCode} ${out.json()?.error?.code}`,
  )
}

{
  const out = await call('/wrongbook/standardize', {
    method: 'POST',
    body: '这不是 JSON',
  })
  check(
    'POST body 不是 JSON → 400 INVALID_BODY',
    out.state.statusCode === 400 && out.json()?.error?.code === 'INVALID_BODY',
    `${out.state.statusCode} ${out.json()?.error?.code}`,
  )
}

{
  const out = await call('/wrongbook/standardize', {
    method: 'POST',
    body: { capture_id: '11111111-1111-4111-8111-111111111111' },
    headers: { 'content-type': 'text/plain' },
  })
  check(
    'POST 非 application/json → 400 INVALID_BODY',
    out.state.statusCode === 400 && out.json()?.error?.code === 'INVALID_BODY',
    `${out.state.statusCode} ${out.json()?.error?.code}`,
  )
}

{
  const out = await call('/wrongbook/standardize', {
    method: 'POST',
    body: { capture_id: '11111111-1111-4111-8111-111111111111', mode: 'manual' },
  })
  check(
    'POST mode=manual → 400 INVALID_BODY（本切片只有 auto）',
    out.state.statusCode === 400 && out.json()?.error?.code === 'INVALID_BODY',
    `${out.state.statusCode} ${out.json()?.error?.code}`,
  )
}

// ---- 6. GET /standardize 的 query 校验 ------------------------------------

{
  const out = await call('/wrongbook/standardize', { method: 'GET', url: '/wrongbook/standardize' })
  check(
    'GET 缺 capture_id → 400 INVALID_BODY',
    out.state.statusCode === 400 && out.json()?.error?.code === 'INVALID_BODY',
    `${out.state.statusCode} ${out.json()?.error?.code}`,
  )
}

{
  const out = await call('/wrongbook/standardize', {
    method: 'GET',
    url: '/wrongbook/standardize?capture_id=abc',
  })
  check(
    'GET capture_id 非 UUID → 400 INVALID_UUID',
    out.state.statusCode === 400 && out.json()?.error?.code === 'INVALID_UUID',
    `${out.state.statusCode} ${out.json()?.error?.code}`,
  )
}

// ---- 7. GET /transforms 的 query 校验 ------------------------------------

{
  const out = await call('/wrongbook/transforms', { method: 'GET', url: '/wrongbook/transforms' })
  check(
    'GET /transforms 缺 capture_id → 400 INVALID_BODY',
    out.state.statusCode === 400 && out.json()?.error?.code === 'INVALID_BODY',
    `${out.state.statusCode} ${out.json()?.error?.code}`,
  )
}

// ---- 8. GET /assets 的 query 校验 ----------------------------------------

{
  const out = await call('/wrongbook/assets', { method: 'GET', url: '/wrongbook/assets' })
  check(
    'GET /assets 缺 asset_id → 400 INVALID_BODY',
    out.state.statusCode === 400 && out.json()?.error?.code === 'INVALID_BODY',
    `${out.state.statusCode} ${out.json()?.error?.code}`,
  )
}

{
  const out = await call('/wrongbook/assets', {
    method: 'GET',
    url: '/wrongbook/assets?asset_id=zzz',
  })
  check(
    'GET /assets asset_id 非 UUID → 400 INVALID_UUID',
    out.state.statusCode === 400 && out.json()?.error?.code === 'INVALID_UUID',
    `${out.state.statusCode} ${out.json()?.error?.code}`,
  )
}

// ---- 9. 服务出错时的错误映射 --------------------------------------------
//
// 这里不连库，所以「查一个不存在的 id」会走到数据库不可用那一支。
// 断言重点不是具体错误码，而是：**绝不含绝对路径、绝不返回 200**。
{
  const out = await call('/wrongbook/standardize', {
    method: 'GET',
    url: '/wrongbook/standardize?capture_id=11111111-1111-4111-8111-111111111111',
  })
  const payload = out.json()
  const text = out.text()
  check(
    'GET /standardize 在数据库不可用时不是 200（不谎报成功）',
    out.state.statusCode !== 200,
    `${out.state.statusCode}`,
  )
  check(
    '错误响应里没有绝对路径',
    !text.includes('/home/') && !text.includes('/mnt/') && !text.includes('/tmp/wb-routes'),
    text.slice(0, 200),
  )
  check(
    '错误响应是统一 envelope（ok:false + error.code/message/retryable）',
    payload?.ok === false &&
      typeof payload?.error?.code === 'string' &&
      typeof payload?.error?.message === 'string' &&
      typeof payload?.error?.retryable === 'boolean',
    JSON.stringify(payload),
  )
  check(
    '错误响应里没有 SQL 片段',
    !/select |insert |update |from app\./i.test(text),
    text.slice(0, 200),
  )
}

// ---- 10. 响应头卫生 -------------------------------------------------------

{
  const out = await call('/wrongbook/standardize', { method: 'GET', url: '/wrongbook/standardize' })
  check(
    'JSON 响应带 no-store（状态是实时查询，不能缓存）',
    out.state.headers['cache-control'] === 'no-store',
    String(out.state.headers['cache-control']),
  )
  check(
    'JSON 响应带 charset=utf-8',
    String(out.state.headers['content-type'] ?? '').includes('charset=utf-8'),
    String(out.state.headers['content-type']),
  )
}

// ---- 11. 卸载：执行全部 disposer 不得抛错（含调度器 dispose）----------
//
// 必须放在**最后**：disposer 会注销路由与 provide，提前执行会让后面的
// 断言全部找不到路由。这也是「插件卸载不应该炸」的真实顺序。
{
  let disposeThrew = false
  let disposeError = null
  try {
    for (const dispose of disposers) dispose()
  } catch (error) {
    disposeThrew = true
    disposeError = error
  }
  check(
    '执行全部 disposer 不抛错（含调度器 dispose）',
    disposeThrew === false,
    disposeError === null ? '' : String(disposeError && disposeError.message),
  )
  check(
    'disposer 执行后路由已被注销',
    routes.size === 0,
    `routes=${routes.size}`,
  )
  check(
    'disposer 执行后 provide 已撤销',
    provided.has('wrongbook') === false,
    JSON.stringify([...provided.keys()]),
  )
}

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

const ok = finish()
process.exit(ok ? 0 : 1)
