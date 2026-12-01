// 第 6B · 后台标准化调度器验证
//
// 覆盖范围（规划 E1 的 21 条）
// ------------------------------------------------------------
//  · 串行：start 顺序严格 A→B→C；A 未完成时 B 的 start 调用次数必须为 0
//    （这条断言的**反反推**意义：把实现改成 Promise.all、或只串行「预约阶段」
//     都会让它立刻变红）
//  · 去重：同 ID 重复入队只启动一次；两个异步预检同时在途时也只入队一次
//  · 跳过：ready / 活跃 generating 不进执行队列
//  · 不自动重试：普通 failed、needs_review 都不入队
//  · 失败隔离：NEEDS_REVIEW / STANDARDIZATION_BUSY / PROCESS_FAILED 都不中断后续
//  · dispose：清空 waiting、拒绝新任务、不伪造 DB 状态、不调用 recoverStaleGenerating
//  · onStarted：每个真正执行的任务恰好一次；回调抛错不影响执行
//  · 启动恢复：按 SQL 返回顺序、force=true、不等待 Python、扫描失败不阻断
//  · whenIdle：waiting/active 全结束后 resolve；dispose 后也能结束等待
//
// 做法：用**完全不碰数据库、不跑 Python** 的记录型 StandardizeService 替身，
// 每个 startStandardize 返回一个可由测试手动 resolve/reject 的 Deferred。这样
// 「A 还没放行时 B 有没有启动」是一个可以精确断言的时刻，而不是靠 sleep 猜。

import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createReporter } from './lib/strict-mock.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '../plugin/wrongbook')

const { check, finish } = createReporter()
const { StandardizeScheduler } = await import(path.join(PLUGIN, 'standardize-scheduler.js'))

// ---------------------------------------------------------------------------
// 工具：可手动控制的 Deferred
// ---------------------------------------------------------------------------

/** 一个外部可 resolve/reject 的 Promise。 */
function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

/** 让出微任务队列（不依赖真实定时器，测试不会因此变慢或抖动）。 */
const flush = () => new Promise((resolve) => setImmediate(resolve))

/** 合法 UUID 形状的 id（服务层与调度器都按 UUID 对待，字符串 id 不利于排查）。 */
const id = (n) => `00000000-0000-4000-a000-${String(n).padStart(12, '0')}`

/**
 * 记录型 StandardizeService 替身。
 *
 * 关键行为：
 *  · `startStandardize` **不**立即结束：它返回一个 Deferred 的 promise，由测试
 *    决定何时放行。这就是「A 完成之前 B 不能启动」可被精确断言的原因。
 *  · `getStatus` 的返回值由 `statusFor` 决定，可按 captureId 精确指定。
 *  · 记录调用顺序、每次调用的 force、以及「同时在跑的 start 调用数」。
 */
function createServiceStub({ statusFor = () => 'none', candidates = [], scanError = null } = {}) {
  const calls = []
  const started = []
  const pending = []
  const state = { activeCalls: 0, maxActiveCalls: 0 }

  return {
    calls,
    started,
    pending,
    state,
    /** 放行第 n 个 startStandardize（按启动顺序）。 */
    release(index) {
      const entry = pending[index]
      if (entry === undefined) throw new Error(`没有第 ${index} 个待放行的任务`)
      entry.deferred.resolve({ reused: false, job: { status: 'ready' } })
      return entry.deferred.promise
    },
    /** 让第 n 个 startStandardize 以给定错误失败。 */
    fail(index, error) {
      const entry = pending[index]
      if (entry === undefined) throw new Error(`没有第 ${index} 个待放行的任务`)
      entry.deferred.reject(error)
      return entry.deferred.promise
    },
    async getStatus({ captureId }) {
      calls.push({ kind: 'getStatus', captureId })
      const status = statusFor(captureId)
      if (status === 'throw') throw new Error('预检故意失败')
      if (status === 'none') return { job: { status: 'none' } }
      return { job: { status } }
    },
    startStandardize(input) {
      calls.push({ kind: 'start', ...input })
      started.push(input)
      state.activeCalls += 1
      state.maxActiveCalls = Math.max(state.maxActiveCalls, state.activeCalls)
      const deferred = createDeferred()
      const entry = { input, deferred }
      pending.push(entry)
      return deferred.promise.finally(() => {
        state.activeCalls -= 1
      })
    },
    async listStaleRecoveryCandidates() {
      if (scanError !== null) throw scanError
      return candidates.slice()
    },
    /** 用于断言「dispose 不调用 recoverStaleGenerating」。 */
    recoverStaleGenerating() {
      throw new Error('调度器不应调用 recoverStaleGenerating')
    },
  }
}

/**
 * 造一个调度器。`schedule` 用同步执行（queueMicrotask 亦可），
 * 但由于 startStandardize 返回的 Deferred 控制着生命周期，同步调度
 * 不会让测试失去控制。
 */
function makeScheduler(service, options = {}) {
  return new StandardizeScheduler({
    standardizeService: service,
    log: { warn() {}, info() {} },
    schedule: (fn) => queueMicrotask(fn),
    ...options,
  })
}

// ---------------------------------------------------------------------------
// 1. 严格 FIFO 与「整个执行期单并发」
// ---------------------------------------------------------------------------

{
  const service = createServiceStub()
  const scheduler = makeScheduler(service)

  await scheduler.enqueueCapture(id(1))
  await scheduler.enqueueCapture(id(2))
  await scheduler.enqueueCapture(id(3))

  // 让微任务跑起来：只有 A 应该启动
  await flush()

  check(
    '连续入队 A/B/C 后，只有 A 真正启动（B/C 还在等待）',
    service.started.length === 1 && service.started[0].captureId === id(1),
    JSON.stringify(service.started.map((s) => s.captureId)),
  )

  // 反反推：A 未放行前，B 的 start 调用次数必须为 0。
  // 并发实现（Promise.all）或只串行预约的实现都会在这里就 > 1。
  check(
    'A 的 Promise 未 resolve 前，第 2 个任务的 start 调用次数为 0（整个执行期单并发）',
    service.started.length === 1,
    `started=${service.started.length}`,
  )
  check(
    '同时在跑的 startStandardize 调用数恒为 1',
    service.state.maxActiveCalls === 1,
    `maxActiveCalls=${service.state.maxActiveCalls}`,
  )

  service.release(0)
  await flush()
  check(
    'A 完成后才启动 B（顺序 A→B）',
    service.started.length === 2 && service.started[1].captureId === id(2),
    JSON.stringify(service.started.map((s) => s.captureId)),
  )

  service.release(1)
  await flush()
  service.release(2)
  await flush()
  await scheduler.whenIdle()

  check(
    '最终执行顺序严格 A→B→C',
    JSON.stringify(service.started.map((s) => s.captureId)) === JSON.stringify([id(1), id(2), id(3)]),
    JSON.stringify(service.started.map((s) => s.captureId)),
  )
  check(
    '全程 startStandardize 峰值并发为 1',
    service.state.maxActiveCalls === 1,
    `maxActiveCalls=${service.state.maxActiveCalls}`,
  )
  check(
    '每个任务都以 mode:auto 启动（本切片只有 auto）',
    service.started.every((s) => s.mode === 'auto'),
    JSON.stringify(service.started.map((s) => s.mode)),
  )
  check(
    '普通导入入队时 force=false',
    service.started.every((s) => s.force === false),
    JSON.stringify(service.started.map((s) => s.force)),
  )
}

// ---------------------------------------------------------------------------
// 2. 去重
// ---------------------------------------------------------------------------

{
  const service = createServiceStub()
  const scheduler = makeScheduler(service)

  const first = await scheduler.enqueueCapture(id(10))
  const second = await scheduler.enqueueCapture(id(10))
  await flush()

  check('首次入队返回 enqueued', first.reason === 'enqueued', JSON.stringify(first))
  check('同 ID 第二次入队返回 already_queued', second.reason === 'already_queued', JSON.stringify(second))
  check('同 ID 只启动一次', service.started.length === 1, `started=${service.started.length}`)

  service.release(0)
  await flush()
  await scheduler.whenIdle()

  // 任务已经完成、队列也空了：这时再入队应该能重新排上（去重只覆盖在途任务）
  const third = await scheduler.enqueueCapture(id(10))
  await flush()
  check(
    '任务完成后再入队同一 ID 会重新排队（去重只覆盖在途）',
    third.reason === 'enqueued' && service.started.length === 2,
    `${JSON.stringify(third)} started=${service.started.length}`,
  )
  service.release(1)
  await scheduler.whenIdle()
}

{
  // 两个异步预检同时在途：reservedCaptureIds 覆盖的就是这个窗口
  const service = createServiceStub()
  const scheduler = makeScheduler(service)

  const [a, b] = await Promise.all([
    scheduler.enqueueCapture(id(11)),
    scheduler.enqueueCapture(id(11)),
  ])
  await flush()

  const enqueuedCount = [a, b].filter((r) => r.reason === 'enqueued').length
  check(
    '两个异步预检同时在途时，同 ID 仍只入队一次',
    enqueuedCount === 1,
    JSON.stringify([a, b]),
  )
  check('并发预检下只启动一次', service.started.length === 1, `started=${service.started.length}`)
  service.release(0)
  await scheduler.whenIdle()
}

// ---------------------------------------------------------------------------
// 3. 预检跳过分支
// ---------------------------------------------------------------------------

{
  const service = createServiceStub({
    statusFor: (captureId) => {
      if (captureId === id(21)) return 'ready'
      if (captureId === id(22)) return 'generating'
      if (captureId === id(23)) return 'failed'
      if (captureId === id(24)) return 'needs_review'
      if (captureId === id(25)) return 'throw'
      return 'none'
    },
  })
  const scheduler = makeScheduler(service)

  const ready = await scheduler.enqueueCapture(id(21))
  const active = await scheduler.enqueueCapture(id(22))
  const failed = await scheduler.enqueueCapture(id(23))
  const needsReview = await scheduler.enqueueCapture(id(24))
  const precheckFailed = await scheduler.enqueueCapture(id(25))
  await flush()

  check('ready 不入队', ready.enqueued === false && ready.reason === 'ready', JSON.stringify(ready))
  check('活跃 generating 不入队', active.enqueued === false && active.reason === 'active', JSON.stringify(active))
  check('普通 failed 不自动重试', failed.enqueued === false && failed.reason === 'terminal', JSON.stringify(failed))
  check(
    'needs_review 不自动重试',
    needsReview.enqueued === false && needsReview.reason === 'terminal',
    JSON.stringify(needsReview),
  )
  check(
    '预检抛错返回 precheck_failed（不让导入失败）',
    precheckFailed.enqueued === false && precheckFailed.reason === 'precheck_failed',
    JSON.stringify(precheckFailed),
  )
  check('以上五种全部没有启动任务', service.started.length === 0, `started=${service.started.length}`)

  // 预检失败后同 ID 仍可再次入队（占位必须被清掉）
  const retry = await scheduler.enqueueCapture(id(25))
  await flush()
  check(
    '预检失败后同 ID 可以再次入队（reservation 已清除）',
    retry.reason === 'precheck_failed',
    JSON.stringify(retry),
  )
}

// ---------------------------------------------------------------------------
// 3b. 预检的 failed 不是一刀切：真实 getStatus 对陈旧 generating 返回 failed
//
// 这一节是**回归闸门**，防的是「预检把 stale_recovery 也当 terminal」：
// 6A 已定稿的 getStatus 会把「陈旧 generating」推导成 job.status='failed'
// （见 standardize-service.js 的 job.status 注释），而启动恢复的候选
// **恰好**就是这种记录。若预检在这里一刀切 terminal，recoverOnStart 扫到
// 的每一条候选都会被自己拒掉，决定②在真实语义下完全失效。
//
// 所以这里刻意用**真实服务会返回的形状**（failed）做 stub，而不是用
// 'none' 绕开断裂点。
// ---------------------------------------------------------------------------

{
  const service = createServiceStub({ statusFor: () => 'failed' })
  const scheduler = makeScheduler(service)

  // 普通导入：failed 仍是终态，绝不自动重试（决定②的后半句）
  const imported = await scheduler.enqueueCapture(id(41))
  await flush()
  check(
    '普通导入遇到 failed 仍是 terminal（不自动重试）',
    imported.enqueued === false && imported.reason === 'terminal',
    JSON.stringify(imported),
  )
  check('普通导入的 failed 不启动任何任务', service.started.length === 0, `started=${service.started.length}`)

  // 启动恢复：同一份 failed 必须放行，并带 force=true
  const recovered = await scheduler.enqueueCapture(id(42), { reason: 'stale_recovery' })
  await flush()
  check(
    'stale_recovery 遇到 failed 仍然入队（真实 getStatus 语义下决定②才成立）',
    recovered.enqueued === true && recovered.reason === 'enqueued',
    JSON.stringify(recovered),
  )
  check(
    'stale_recovery 放行后真的启动了 startStandardize',
    service.started.length === 1 && service.started[0].captureId === id(42),
    JSON.stringify(service.started.map((s) => s.captureId)),
  )
  check(
    'stale_recovery 的 startStandardize 带 force=true（走服务里的陈旧回收）',
    service.started.length === 1 && service.started[0].force === true,
    JSON.stringify(service.started.map((s) => s.force)),
  )

  service.release(0)
  await scheduler.whenIdle()
}

// ---------------------------------------------------------------------------
// 4. 失败隔离与「绝不自动重试」
// ---------------------------------------------------------------------------

{
  const service = createServiceStub()
  const scheduler = makeScheduler(service)

  await scheduler.enqueueCapture(id(31))
  await scheduler.enqueueCapture(id(32))
  await scheduler.enqueueCapture(id(33))
  await flush()

  // 第 1 个以 NEEDS_REVIEW 失败
  const needsReviewError = new Error('检测置信度不足，需要人工确认四角')
  needsReviewError.code = 'NEEDS_REVIEW'
  service.fail(0, needsReviewError)
  await flush()

  check(
    'NEEDS_REVIEW 失败后仍继续启动下一个',
    service.started.length === 2 && service.started[1].captureId === id(32),
    JSON.stringify(service.started.map((s) => s.captureId)),
  )

  // 第 2 个以 STANDARDIZATION_BUSY 失败
  const busyError = new Error('这张照片正在标准化中，请稍候')
  busyError.code = 'STANDARDIZATION_BUSY'
  service.fail(1, busyError)
  await flush()

  check(
    'STANDARDIZATION_BUSY 后仍继续启动下一个',
    service.started.length === 3 && service.started[2].captureId === id(33),
    JSON.stringify(service.started.map((s) => s.captureId)),
  )
  check(
    'STANDARDIZATION_BUSY 不会触发 force 重试（force 仍为 false）',
    service.started.every((s) => s.force === false),
    JSON.stringify(service.started.map((s) => s.force)),
  )

  // 第 3 个以普通技术错误失败
  const processError = new Error('处理失败')
  processError.code = 'PROCESS_FAILED'
  service.fail(2, processError)
  await scheduler.whenIdle()

  check(
    '普通 PROCESS_FAILED 不自动重试（start 总次数仍是 3）',
    service.started.length === 3,
    `started=${service.started.length}`,
  )
  check(
    '三种失败各只启动一次，没有重复调用',
    new Set(service.started.map((s) => s.captureId)).size === 3,
    JSON.stringify(service.started.map((s) => s.captureId)),
  )

  // CAPTURE_NOT_READY / CAPTURE_NOT_FOUND 也不影响后续队列
  await scheduler.enqueueCapture(id(34))
  await scheduler.enqueueCapture(id(35))
  await flush()
  const notReady = new Error('尚未完成归档')
  notReady.code = 'CAPTURE_NOT_READY'
  service.fail(3, notReady)
  await flush()
  check(
    'CAPTURE_NOT_READY 后仍继续（跳过，不影响后续队列）',
    service.started.length === 5,
    `started=${service.started.length}`,
  )
  service.release(4)
  await scheduler.whenIdle()
}

// ---------------------------------------------------------------------------
// 5. dispose
// ---------------------------------------------------------------------------

{
  const service = createServiceStub()
  const scheduler = makeScheduler(service)

  await scheduler.enqueueCapture(id(41))
  await scheduler.enqueueCapture(id(42))
  await flush()

  check('dispose 前 A 已启动、B 还在队列里', service.started.length === 1, `started=${service.started.length}`)

  scheduler.dispose()
  const after = await scheduler.enqueueCapture(id(43))
  check('dispose 后 enqueue 返回 disposed', after.enqueued === false && after.reason === 'disposed', JSON.stringify(after))

  // 放行正在执行的 A：它跑完后不应再启动 B
  service.release(0)
  await flush()
  check(
    'dispose 清空 waiting：尚未开始的 B 永不启动',
    service.started.length === 1,
    JSON.stringify(service.started.map((s) => s.captureId)),
  )

  // dispose 不主动标 failed、不调用 recoverStaleGenerating（stub 里它一被调用就抛）
  let threw = false
  try {
    await scheduler.whenIdle()
  } catch {
    threw = true
  }
  check('dispose 后 whenIdle 能正常结束（且没有调用 recoverStaleGenerating）', threw === false)
  check(
    'dispose 不伪造数据库状态：没有任何额外的 getStatus/start 调用',
    service.calls.filter((c) => c.kind === 'start').length === 1,
    JSON.stringify(service.calls.map((c) => c.kind)),
  )
}

// ---------------------------------------------------------------------------
// 6. onStarted
// ---------------------------------------------------------------------------

{
  const service = createServiceStub()
  const startedEvents = []
  let shouldThrow = true
  const scheduler = makeScheduler(service, {
    onStarted: (info) => {
      startedEvents.push(info)
      // 第一次抛错，验证「回调异常不影响执行」
      if (shouldThrow) {
        shouldThrow = false
        throw new Error('onStarted 故意抛错')
      }
    },
  })

  await scheduler.enqueueCapture(id(51))
  await scheduler.enqueueCapture(id(52))
  await flush()
  service.release(0)
  await flush()
  service.release(1)
  await scheduler.whenIdle()

  check(
    'onStarted 每个实际执行的任务恰好一次',
    startedEvents.length === 2,
    JSON.stringify(startedEvents),
  )
  check(
    'onStarted 带 captureId / reason / force 三个字段',
    startedEvents.every(
      (event) =>
        typeof event.captureId === 'string' &&
        typeof event.reason === 'string' &&
        typeof event.force === 'boolean',
    ),
    JSON.stringify(startedEvents),
  )
  check(
    'onStarted 抛错不影响执行（两个任务都启动了）',
    service.started.length === 2,
    `started=${service.started.length}`,
  )
  check(
    '普通导入的 onStarted reason=import、force=false',
    startedEvents.every((e) => e.reason === 'import' && e.force === false),
    JSON.stringify(startedEvents),
  )
}

// ---------------------------------------------------------------------------
// 7. 启动恢复
// ---------------------------------------------------------------------------

{
  const service = createServiceStub({ candidates: [id(61), id(62)] })
  const scheduler = makeScheduler(service)

  const result = await scheduler.recoverOnStart()
  await flush()

  check(
    '启动恢复按 SQL 返回顺序入队（第一个候选先启动）',
    service.started.length === 1 && service.started[0].captureId === id(61),
    JSON.stringify(service.started.map((s) => s.captureId)),
  )
  check(
    '启动恢复的 force=true（复用现有服务的回收语义）',
    service.started.every((s) => s.force === true),
    JSON.stringify(service.started.map((s) => s.force)),
  )
  check(
    'recoverOnStart 返回扫描/入队统计',
    result.scanned === 2 && result.enqueued === 2 && result.failed === 0,
    JSON.stringify(result),
  )
  // 「不等待 Python」的判据：recoverOnStart 已经返回，但第一个任务还没完成
  check(
    'recoverOnStart 不等待 Python（返回时任务仍在执行）',
    service.pending.length === 1 && service.state.activeCalls === 1,
    `pending=${service.pending.length} activeCalls=${service.state.activeCalls}`,
  )

  service.release(0)
  await flush()
  check(
    '第一个恢复任务完成后，第二个候选才启动（恢复也走同一 FIFO）',
    service.started.length === 2 && service.started[1].captureId === id(62),
    JSON.stringify(service.started.map((s) => s.captureId)),
  )

  service.release(0)
  await flush()
  service.release(1)
  await scheduler.whenIdle()
}

{
  // 扫描失败：只记日志、不抛出、不阻断启动
  const service = createServiceStub({ scanError: new Error('数据库暂时不可用') })
  const scheduler = makeScheduler(service)
  let result = null
  let threw = false
  try {
    result = await scheduler.recoverOnStart()
  } catch {
    threw = true
  }
  check('启动恢复扫描失败不会抛出（不阻断插件启动）', threw === false)
  check(
    '启动恢复扫描失败返回 failed 计数',
    result !== null && result.failed === 1 && result.enqueued === 0,
    JSON.stringify(result),
  )
  check('扫描失败时没有启动任何任务', service.started.length === 0, `started=${service.started.length}`)
}

{
  // 候选为空：不启动，也不报错
  const service = createServiceStub({ candidates: [] })
  const scheduler = makeScheduler(service)
  const result = await scheduler.recoverOnStart()
  check(
    '没有候选时 return {scanned:0,enqueued:0,failed:0}',
    result.scanned === 0 && result.enqueued === 0 && result.failed === 0,
    JSON.stringify(result),
  )
}

// ---------------------------------------------------------------------------
// 8. whenIdle
// ---------------------------------------------------------------------------

{
  const service = createServiceStub()
  const scheduler = makeScheduler(service)

  // 空队列时立刻 resolve
  let resolvedImmediately = false
  await scheduler.whenIdle().then(() => {
    resolvedImmediately = true
  })
  check('空队列时 whenIdle 立刻 resolve', resolvedImmediately)

  await scheduler.enqueueCapture(id(71))
  await flush()

  let resolved = false
  const waiting = scheduler.whenIdle().then(() => {
    resolved = true
  })
  await flush()
  check('有任务在跑时 whenIdle 尚未 resolve', resolved === false)

  service.release(0)
  await waiting
  check('任务结束后 whenIdle resolve', resolved === true)
}

{
  // dispose 后也能结束等待（否则受控关闭会永久挂住）
  const service = createServiceStub()
  const scheduler = makeScheduler(service)
  await scheduler.enqueueCapture(id(72))
  await flush()

  let resolved = false
  const waiting = scheduler.whenIdle().then(() => {
    resolved = true
  })
  await flush()
  scheduler.dispose()
  service.release(0)
  await waiting
  check('dispose 后 whenIdle 仍能 resolve', resolved === true)
}

// ---------------------------------------------------------------------------
// 9. 边界：非法入参
// ---------------------------------------------------------------------------

{
  const service = createServiceStub()
  const scheduler = makeScheduler(service)
  const empty = await scheduler.enqueueCapture('')
  const missing = await scheduler.enqueueCapture(undefined)
  check(
    '空 captureId 返回 precheck_failed（不进队列、不抛错）',
    empty.reason === 'precheck_failed' && missing.reason === 'precheck_failed',
    JSON.stringify([empty, missing]),
  )
  check('空 captureId 没有启动任务', service.started.length === 0, `started=${service.started.length}`)
}

// ---------------------------------------------------------------------------
// 10. 契约：调度器不持有业务状态
// ---------------------------------------------------------------------------

{
  const service = createServiceStub()
  const scheduler = makeScheduler(service)
  await scheduler.enqueueCapture(id(81))
  await flush()

  const ownKeys = Object.keys(scheduler)
  const forbidden = ['captures', 'transforms', 'assets', 'readyIds', 'failedIds', 'statusTable', 'history']
  check(
    '调度器不持有任何业务状态表（只有队列/在跑/占位/idle 等待者）',
    forbidden.every((key) => !ownKeys.includes(key)),
    JSON.stringify(ownKeys),
  )
  check(
    '等待队列里的任务只有 captureId/reason/force 三个字段',
    scheduler.waiting.length === 0 ||
      scheduler.waiting.every((task) => JSON.stringify(Object.keys(task).sort()) === JSON.stringify(['captureId', 'force', 'reason'])),
    JSON.stringify(scheduler.waiting),
  )
  service.release(0)
  await scheduler.whenIdle()
}

const ok = finish()
process.exit(ok ? 0 : 1)
