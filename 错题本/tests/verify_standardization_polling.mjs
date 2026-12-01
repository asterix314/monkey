// 第 6B · 页面级标准化轮询验证（决定①）
//
// 覆盖范围（规划 E7 的 17 条）
// ------------------------------------------------------------
//  · 只有「有 generating」或「刚导入的短暂等待」才创建定时器
//  · 连续 render 不重复创建；多个卡片仍只有一个页面级 timer
//  · tick 只请求 /captures、/pages 和**已展开**页面的 /pages/detail
//  · 10 张 Capture 也不产生任何 /standardize 请求，全程没有 POST
//  · 上一轮未 resolve 时不启动下一轮（无重叠）
//  · generating 全部消失后不再安排下一轮
//  · none 且无导入等待不会永久轮询；刚导入的等待上限是 5 轮
//  · dispose 清 timer；卸载后不再 setState
//  · 老响应后到时不能覆盖新一轮数据（序号防护）
//  · 后台失败保留旧图与旧详情（不清 null）
//  · 手动刷新可重新启动轮询
//
// 做法：在 VM 里加载**真实的 client.js**，用会记录 effect / 持久化 ref 的
// React 替身渲染主组件，再手动执行「轮询协调 effect」并驱动假定时器。
// 这样测的是页面级协调器的真实行为，而不是把逻辑在测试里再写一遍。

import { readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT = path.resolve(HERE, '../plugin/wrongbook/client.js')

/**
 * 主组件 useState 的声明顺序（与 client.js 里 WrongbookPage 一致）。
 *
 * 独立再写一份而不从别的测试导入：两个测试各自加载一份 client.js，
 * 共享清单会让「清单与实现不一致」只有一处能发现。
 */
const MAIN_STATE_NAMES = [
  'health', 'healthError', 'loadingHealth',
  'dict', 'dictError', 'loadingDict',
  'subjectCode', 'termCode', 'importing',
  'importStatus', 'importResult',
  'selected', 'batchProgress', 'batchResults', 'batchNotice',
  'captures', 'capturesError', 'loadingCaptures',
  'pendingItems', 'pendingError', 'loadingPending',
  'pendingCaptureId',
  'candidateItems', 'candidateError', 'loadingCandidates',
  'galleryItems', 'galleryError', 'loadingGallery',
  'filterSubject', 'filterTerm', 'filterKeyword', 'pageQuery',
  'selectedPageId',
  'groupBusy', 'groupNotice',
  'expandedPageIds', 'pageDetails', 'pageDetailErrors',
  'viewer', 'pollNotice', 'awaitingStandardization',
  'viewerComponent', 'pageDetailLoading', 'tickSeq',
  'imageUtilsVersion',
]

const SLOT = Object.fromEntries(MAIN_STATE_NAMES.map((name, index) => [name, index]))

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ← ${detail}`}`)
}

// ---------------------------------------------------------------------------
// React 替身
// ---------------------------------------------------------------------------

/**
 * 极简 React。
 *
 * 三个刻意的偏离，都写在明处（它们只影响测试写法，不影响被测组件）：
 *  1. useState 用**独立**游标，所以下标恰好等于「第几个 useState」，
 *     可以直接用名字表定位（真实 React 里所有 hook 共享一条链表，下标会
 *     被 useRef/useCallback 穿插打断）；
 *  2. useRef 也按自己的游标持久化 —— 每次渲染返回**同一个对象**。
 *     若每次新建，`pollControllerRef.current` 每轮渲染就被重置，控制器
 *     永远拿不到自己的定时器，「无重叠轮询」与「dispose」会全部失效，
 *     而测试却看不出来；
 *  3. useEffect 按调用顺序收集，不用游标做下标（那会留下空洞）。
 */
function createFakeReact() {
  const states = []
  const setters = []
  const refs = []
  const refOrder = []
  const effectList = []
  let stateCursor = 0
  let otherCursor = 0
  return {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    Fragment: Symbol('Fragment'),
    useState(initial) {
      const index = stateCursor++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      if (!(index in setters)) {
        setters[index] = (next) => {
          states[index] = typeof next === 'function' ? next(states[index]) : next
        }
      }
      return [states[index], setters[index]]
    },
    useRef(initial) {
      const index = otherCursor++
      if (!(index in refs)) {
        refs[index] = { current: initial }
        refOrder.push(index)
      }
      return refs[index]
    },
    useEffect(fn, deps) {
      otherCursor += 1
      effectList.push({ fn, deps })
    },
    useCallback(fn) {
      otherCursor += 1
      return fn
    },
    __begin() {
      stateCursor = 0
      otherCursor = 0
      // 每轮渲染前清掉上一轮的 effect：真实 React 只会重跑**本轮声明**的
      // effect。不清的话 `find(...)` 会抓到上一轮的旧闭包（例如上一轮
      // shouldPoll=true、这一轮已经变 false），断言就会对着过期数据下结论。
      effectList.length = 0
    },
    __reset() {
      states.length = 0
      setters.length = 0
      refs.length = 0
      refOrder.length = 0
      effectList.length = 0
      stateCursor = 0
      otherCursor = 0
    },
    __effects() {
      return effectList.slice()
    },
    __states() {
      return states.slice()
    },
    __setState(index, value) {
      states[index] = value
    },
    __setStatesByName(overrides) {
      for (const [name, value] of Object.entries(overrides)) {
        const index = SLOT[name]
        if (index === undefined) throw new Error(`未知槽位名：${name}`)
        states[index] = value
      }
    },
    __refByOrder(position) {
      return refs[refOrder[position]]
    },
    /**
     * 本次渲染里 useState 被调用了几次。
     *
     * 与 verify_batch_ui 的第 10 节同一手法：槽位清单是**手工维护**的第二份
     * 定义，实现里加/删一个 state 时它不会自己更新。少了这个交叉检查，
     * 漏改清单只会让 `__setStatesByName` 把值写进错位的槽，然后静默按错误
     * 前提断言（不会报错）。
     */
    __stateCount() {
      return stateCursor
    },
  }
}

// ---------------------------------------------------------------------------
// 假定时器
// ---------------------------------------------------------------------------

function createFakeTimers() {
  const pending = []
  let seq = 0
  return {
    setTimeout(fn, ms) {
      seq += 1
      const handle = { id: seq, fn, ms, cancelled: false }
      pending.push(handle)
      return handle
    },
    clearTimeout(handle) {
      if (handle !== null && handle !== undefined) handle.cancelled = true
      const index = pending.indexOf(handle)
      if (index >= 0) pending.splice(index, 1)
    },
    pending() {
      return pending.filter((handle) => !handle.cancelled)
    },
    async fireNext() {
      const handle = pending.shift()
      if (handle === undefined) return false
      handle.fn()
      await flush()
      return true
    },
    clear() {
      pending.length = 0
    },
  }
}

const flush = async () => {
  for (let i = 0; i < 15; i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

// ---------------------------------------------------------------------------
// fetch 替身
// ---------------------------------------------------------------------------

function makeCapture(index, status) {
  return {
    id: `cap-${index}`,
    pageId: 'page-1',
    originalUrl: `/wrongbook/originals/${index}.jpg`,
    originalFilename: `${index}.jpg`,
    width: 100,
    height: 100,
    status: 'registered',
    standardization: { status, transformId: null, version: null, lastError: null, assets: { standardized: null, thumbnail: null } },
    displayImage: { source: 'original', url: `/wrongbook/originals/${index}.jpg`, thumbnailUrl: `/wrongbook/originals/${index}.jpg`, width: 100, height: 100 },
  }
}

/**
 * 造一个可观测、可挂起的 fetch 替身。
 *
 * @param {{generatingCount?: number}} [options] 图库里有多少张 generating
 */
function createFetchStub({ generatingCount = 0 } = {}) {
  const stat = {
    urls: [],
    posts: [],
    inFlight: 0,
    maxInFlight: 0,
    /** 按到达顺序的挂起请求（hold=true 时才有） */
    held: [],
  }
  const stub = async function fetching(url, init) {
    const target = String(url)
    const method = (init && init.method) || 'GET'
    stat.urls.push(target)
    if (method === 'POST') stat.posts.push(target)
    stat.inFlight += 1
    stat.maxInFlight = Math.max(stat.maxInFlight, stat.inFlight)

    const body = (() => {
      if (target.includes('/pages/detail')) {
        return { ok: true, page: { id: 'page-1' }, preferredCaptureId: null, captures: [] }
      }
      if (target.includes('/pages')) return { ok: true, items: [] }
      if (target.includes('/captures')) {
        const items = []
        for (let i = 0; i < 10; i += 1) items.push(makeCapture(i, i < generatingCount ? 'generating' : 'ready'))
        return { ok: true, items }
      }
      if (target.includes('/dictionaries')) {
        return { ok: true, subjects: [{ code: 'math', display_name: '数学' }], terms: [{ code: 'g1t1', display_name: '一年级上' }] }
      }
      return { ok: true }
    })()

    if (stub.hold) {
      const response = await new Promise((resolve) => {
        stat.held.push({ target, resolve })
      })
      stat.inFlight -= 1
      return response
    }

    await Promise.resolve()
    stat.inFlight -= 1
    return { ok: true, status: 200, json: async () => body }
  }
  stub.stat = stat
  stub.hold = false
  /** 放行全部挂起请求（可选：把某个改成失败）。 */
  stub.releaseAll = ({ fail = false } = {}) => {
    const held = stat.held.splice(0)
    for (const entry of held) {
      if (fail) {
        entry.resolve({ ok: false, status: 500, statusText: 'Server Error', json: async () => ({ ok: false, error: { code: 'X', message: '后端炸了' } }) })
      } else {
        entry.resolve({ ok: true, status: 200, json: async () => ({ ok: true, items: [], page: { id: 'page-1' }, preferredCaptureId: null, captures: [] }) })
      }
    }
    return held.length
  }
  return stub
}

// ---------------------------------------------------------------------------
// 加载 client.js
// ---------------------------------------------------------------------------

const React = createFakeReact()
const timers = createFakeTimers()
const dom = {
  activeElement: null,
  querySelector: () => null,
  addEventListener() {},
  removeEventListener() {},
}

let plugin = null
const sandbox = {
  require: Object.assign(
    (name) => (name === 'react' ? React : {}),
    {
      // 轮询测试不加载图片工具/查看器 chunk：给一个必定失败的替身。
      // 实现里所有 chunk 失败都必须降级到兜底实现 —— 这本身也是要验证的行为。
      async: async (name) => {
        throw new Error(`polling 测试不加载 chunk：${name}`)
      },
    },
  ),
  window: {
    __ModuleLoader__: {
      load: ({ factory }) => {
        plugin = factory(sandbox.require)
      },
    },
    addEventListener() {},
    removeEventListener() {},
  },
  document: dom,
  fetch: async () => ({ ok: true, json: async () => ({ items: [] }) }),
  AbortController,
  URLSearchParams,
  setTimeout: (fn, ms) => timers.setTimeout(fn, ms),
  clearTimeout: (handle) => timers.clearTimeout(handle),
}
vm.createContext(sandbox)
vm.runInContext(readFileSync(CLIENT, 'utf8'), sandbox, { filename: 'client.js' })

let MainComponent = null
plugin.apply({
  slots: {
    inject: (name, fn) => fn(),
    register: (options, component) => {
      if (options.name === 'main') MainComponent = component
      return () => {}
    },
  },
})

check('client.js 加载并注册主组件', typeof MainComponent === 'function')

// ---------------------------------------------------------------------------
// 18. 槽位清单与实现声明的数量一致（防「清单漏改但测试静默按错槽断言」）
// ---------------------------------------------------------------------------

{
  // 放在所有用例**之前**：清单一漏改，后面的按名取槽位会抛「未知槽位名」，
  // 那是一个不解释原因的崩溃；先跑这条，失败原因会直接打印出来。
  React.__reset()
  React.__setStatesByName({ captures: [makeCapture(0, 'ready')] })
  render()
  const declared = React.__stateCount()
  check(
    'state 槽位清单与实现声明的数量一致',
    declared === MAIN_STATE_NAMES.length,
    `declared=${declared} list=${MAIN_STATE_NAMES.length}`,
  )
  check(
    '槽位名不重复（重复会让按名取槽位产生歧义）',
    new Set(MAIN_STATE_NAMES).size === MAIN_STATE_NAMES.length,
    JSON.stringify(MAIN_STATE_NAMES.filter((name, index) => MAIN_STATE_NAMES.indexOf(name) !== index)),
  )
  check(
    '轮询本身依赖的 3 个槽位都在清单里',
    ['pollNotice', 'awaitingStandardization', 'tickSeq'].every((name) => name in SLOT),
    JSON.stringify(MAIN_STATE_NAMES.filter((name) => ['pollNotice', 'awaitingStandardization', 'tickSeq'].includes(name))),
  )
}

// ---------------------------------------------------------------------------
// 渲染与 effect 定位
// ---------------------------------------------------------------------------

/** 渲染一次，返回元素树与**本次**声明顺序的 effects。 */
function render() {
  React.__begin()
  const tree = MainComponent()
  // 必须立刻快照：下一次 __begin() 会清空 effectList
  return { tree, effects: React.__effects() }
}

/**
 * 找轮询协调 effect。
 *
 * 形状：deps 恰好 [boolean, function]（shouldPoll + pollTick）。
 * 用形状识别而不是「第 N 个」—— 加/删 effect 时序号会漂移，形状是语义特征。
 */
function findPollEffect(effects) {
  return effects.find(
    (entry) =>
      Array.isArray(entry.deps) &&
      entry.deps.length === 2 &&
      typeof entry.deps[0] === 'boolean' &&
      typeof entry.deps[1] === 'function',
  )
}

/**
 * 找卸载 cleanup effect。
 *
 * 必须取**最后一个** deps=[] 的 effect：打开时的「记住来源焦点」effect 也是
 * deps=[]，取第一个会拿到它（它的 cleanup 只恢复焦点，不清定时器）。
 */
function findUnmountEffect(effects) {
  return effects
    .filter((entry) => Array.isArray(entry.deps) && entry.deps.length === 0 && typeof entry.fn === 'function')
    .at(-1)
}

/**
 * 准备一个渲染上下文：重置组件、按名设置 state、渲染、返回 poll effect 与 cleanup。
 *
 * @param {object} overrides 按槽位名设置的 state
 * @param {{keepState?: boolean}} [options] keepState=true 时不重置（模拟同一组件再渲染）
 */
function setup(overrides = {}, { keepState = false } = {}) {
  if (!keepState) {
    React.__reset()
    timers.clear()
  }
  React.__setStatesByName(overrides)
  const { tree, effects } = render()
  return {
    tree,
    effects,
    poll: findPollEffect(effects),
    unmount: findUnmountEffect(effects),
  }
}

// ---------------------------------------------------------------------------
// 1~2. 无活动任务不建 timer；有 generating 只建一个 2000ms timer
// ---------------------------------------------------------------------------

{
  const stub = createFetchStub({ generatingCount: 0 })
  sandbox.fetch = stub
  const { poll } = setup({ captures: [makeCapture(0, 'ready')] })
  check('找到轮询协调 effect（deps = [shouldPoll, tick]）', poll !== undefined, JSON.stringify(React.__effects().map((e) => e.deps?.length)))
  check('无 generating 且无导入等待时 shouldPoll=false', poll?.deps[0] === false, String(poll?.deps[0]))
  timers.clear()
  poll.fn()
  check('shouldPoll=false 时不创建 timer（无活动任务即停止）', timers.pending().length === 0, `pending=${timers.pending().length}`)
}

{
  const stub = createFetchStub({ generatingCount: 3 })
  sandbox.fetch = stub
  const { poll } = setup({ captures: [makeCapture(0, 'generating')] })
  check('有 generating 时 shouldPoll=true', poll?.deps[0] === true, String(poll?.deps[0]))
  timers.clear()
  poll.fn()
  const pending = timers.pending()
  check('有 generating 时创建一个 timer', pending.length === 1, `pending=${pending.length}`)
  check('timer 延迟是 2000ms（决定①）', pending[0]?.ms === 2000, String(pending[0]?.ms))

  // 连续 render（不重置 state）→ 不应再创建第二个
  const again = setup({ captures: [makeCapture(0, 'generating')] }, { keepState: true })
  again.poll.fn()
  check('连续 render 不重复创建 timer', timers.pending().length === 1, `pending=${timers.pending().length}`)
}

// ---------------------------------------------------------------------------
// 4~8. tick 的请求集合
// ---------------------------------------------------------------------------

{
  const stub = createFetchStub({ generatingCount: 1 })
  sandbox.fetch = stub
  const { poll } = setup({
    captures: [makeCapture(0, 'generating')],
    expandedPageIds: ['page-1'],
    pageDetails: { 'page-1': { page: { id: 'page-1' }, captures: [] } },
  })
  stub.stat.urls.length = 0
  stub.stat.posts.length = 0
  stub.stat.maxInFlight = 0
  timers.clear()
  poll.fn()
  await timers.fireNext()
  await flush()

  const requested = stub.stat.urls
  check('tick 请求了 /captures', requested.some((url) => url.includes('/captures')), JSON.stringify(requested))
  check('tick 请求了 /pages（图库列表）', requested.some((url) => /\/pages(\?|$)/.test(url)), JSON.stringify(requested))
  check('tick 请求了已展开页面的 /pages/detail', requested.some((url) => url.includes('/pages/detail')), JSON.stringify(requested))
  check('10 张 Capture 也不产生任何 /standardize 请求', !requested.some((url) => url.includes('/standardize')), JSON.stringify(requested.filter((url) => url.includes('/standardize'))))
  check('整个轮询过程没有 POST', stub.stat.posts.length === 0, JSON.stringify(stub.stat.posts))
  check('单轮请求数固定（captures + pages + 1 detail = 3），不随 Capture 数增长', requested.length === 3, `(${requested.length}) ${JSON.stringify(requested)}`)
}

{
  const stub = createFetchStub({ generatingCount: 1 })
  sandbox.fetch = stub
  const { poll } = setup({ captures: [makeCapture(0, 'generating')], expandedPageIds: [], pageDetails: {} })
  stub.stat.urls.length = 0
  timers.clear()
  poll.fn()
  await timers.fireNext()
  await flush()
  check('没有展开任何页面时 tick 不请求 /pages/detail', !stub.stat.urls.some((url) => url.includes('/pages/detail')), JSON.stringify(stub.stat.urls))
}

{
  const stub = createFetchStub({ generatingCount: 1 })
  sandbox.fetch = stub
  const { poll } = setup({
    captures: [makeCapture(0, 'generating')],
    expandedPageIds: ['page-1', 'page-2'],
    pageDetails: { 'page-1': { page: { id: 'page-1' }, captures: [] }, 'page-2': { page: { id: 'page-2' }, captures: [] } },
  })
  stub.stat.urls.length = 0
  timers.clear()
  poll.fn()
  await timers.fireNext()
  await flush()
  const details = stub.stat.urls.filter((url) => url.includes('/pages/detail'))
  check('两个展开页面的 detail 都被刷新', details.length === 2, JSON.stringify(details))
  check(
    '两个 detail 各请求一次对应 page_id',
    details.some((url) => url.includes('page-1')) && details.some((url) => url.includes('page-2')),
    JSON.stringify(details),
  )
}

// ---------------------------------------------------------------------------
// 9. 上一轮未 resolve 时不启动下一轮
// ---------------------------------------------------------------------------

{
  const stub = createFetchStub({ generatingCount: 1 })
  stub.hold = true
  sandbox.fetch = stub
  const { poll } = setup({ captures: [makeCapture(0, 'generating')], expandedPageIds: [], pageDetails: {} })
  stub.stat.urls.length = 0
  timers.clear()
  poll.fn()
  // 触发 tick，但请求被挂住
  const handle = timers.pending()[0]
  timers.clear()
  handle.fn()
  await flush()

  check('（前置）第一轮 tick 已发出请求且尚未结束', stub.stat.urls.length >= 1 && timers.pending().length === 0, `urls=${stub.stat.urls.length} pending=${timers.pending().length}`)

  // tick 是**顺序**执行的：放行一个请求后才会发下一个，所以要循环放行。
  // 只放一次就断言会看到 pending=0（tick 还卡在第二个请求上）——
  // 这正是「顺序执行」的证据，不是缺陷。
  for (let i = 0; i < 10 && (stub.stat.held.length > 0 || timers.pending().length === 0); i += 1) {
    stub.releaseAll()
    await flush()
  }
  check('第一轮结束后才安排下一轮（无重叠轮询）', timers.pending().length === 1, `pending=${timers.pending().length}`)
  check('轮询过程中同时在途请求数不超过 1（顺序执行）', stub.stat.maxInFlight <= 1, `maxInFlight=${stub.stat.maxInFlight}`)
}

// ---------------------------------------------------------------------------
// 10~11. generating 消失后停止；none 不轮询
// ---------------------------------------------------------------------------

{
  const stub = createFetchStub({ generatingCount: 0 })
  sandbox.fetch = stub
  const { poll } = setup({ captures: [makeCapture(0, 'ready')] })
  timers.clear()
  poll.fn()
  check('所有 Capture 都是 ready 时不安排下一轮', timers.pending().length === 0, `pending=${timers.pending().length}`)
}

{
  const stub = createFetchStub({ generatingCount: 1 })
  sandbox.fetch = stub
  const first = setup({ captures: [makeCapture(0, 'generating')] })
  timers.clear()
  first.poll.fn()
  check('（前置）有 generating 时排了一个 timer', timers.pending().length === 1, `pending=${timers.pending().length}`)

  // 数据变 ready（同一组件，state 保留）→ 再渲染，request 应撤掉 timer
  const second = setup({ captures: [makeCapture(0, 'ready')] }, { keepState: true })
  second.poll.fn()
  check('generating 消失后再次 request 会撤掉 timer', timers.pending().length === 0, `pending=${timers.pending().length}`)
}

// ---------------------------------------------------------------------------
// 12. 导入等待上限 5 轮
// ---------------------------------------------------------------------------

{
  const stub = createFetchStub({ generatingCount: 0 })
  sandbox.fetch = stub
  const first = setup({ captures: [makeCapture(0, 'ready')], awaitingStandardization: { batchId: 1, emptyRounds: 0 } })
  check('刚导入的等待状态下 shouldPoll=true', first.poll?.deps[0] === true, String(first.poll?.deps[0]))
  timers.clear()
  first.poll.fn()
  check('刚导入时安排一轮（2000ms）', timers.pending().length === 1 && timers.pending()[0].ms === 2000, `pending=${timers.pending().length}`)

  // 模拟 5 轮空转。真实 React 的循环是：
  //   tick 完成 → setTickSeq → 重新渲染 → 「空轮转计数」effect 跑 → 再渲染
  //   → shouldPoll 变 false → 轮询 effect 跑 → stop() 撤掉定时器。
  // 测试里必须**完整**走这两步渲染，少一步就会看到「计数已满但 timer 还在」。
  let rounds = 0
  for (let i = 0; i < 8 && timers.pending().length > 0; i += 1) {
    await timers.fireNext()
    await flush()
    rounds += 1
    // 第一步：tickSeq 递增 + 计数 effect
    const countingPass = setup(
      { tickSeq: i + 1, awaitingStandardization: React.__states()[SLOT.awaitingStandardization] },
      { keepState: true },
    )
    const counting = countingPass.effects.find(
      (entry) => Array.isArray(entry.deps) && entry.deps.length === 3 && typeof entry.deps[0] === 'number',
    )
    if (counting !== undefined) counting.fn()
    // 第二步：再渲染一次，让 shouldPoll 用上新状态，并跑轮询 effect
    const after = setup({}, { keepState: true })
    if (after.poll !== undefined) after.poll.fn()
  }
  const awaitingAfter = React.__states()[SLOT.awaitingStandardization]
  check(
    '超过 5 次空轮询后停止等待（awaitingStandardization 归 null）',
    awaitingAfter === null,
    `rounds=${rounds} awaiting=${JSON.stringify(awaitingAfter)}`,
  )
  check(
    '停止等待后给出「可稍后刷新」的提示',
    React.__states()[SLOT.pollNotice] !== null &&
      String(React.__states()[SLOT.pollNotice]?.text).includes('稍后'),
    JSON.stringify(React.__states()[SLOT.pollNotice]),
  )
  check('达到上限后不再安排下一轮（none 不会被永久轮询）', timers.pending().length === 0, `pending=${timers.pending().length}`)
}

// ---------------------------------------------------------------------------
// 13. dispose 清 timer；卸载后不再安排
// ---------------------------------------------------------------------------

{
  const stub = createFetchStub({ generatingCount: 1 })
  sandbox.fetch = stub
  const { poll, unmount } = setup({ captures: [makeCapture(0, 'generating')] })
  timers.clear()
  poll.fn()
  check('（前置）有 timer 在等', timers.pending().length === 1, `pending=${timers.pending().length}`)
  check('找到卸载 cleanup effect（deps 为空数组）', unmount !== undefined)

  unmount.fn()()
  check('卸载后 timer 被清掉', timers.pending().length === 0, `pending=${timers.pending().length}`)

  // 再渲染并 request：dispose 已生效，不应再排
  const again = setup({ captures: [makeCapture(0, 'generating')] }, { keepState: true })
  timers.clear()
  again.poll.fn()
  check('卸载后不再安排新 timer', timers.pending().length === 0, `pending=${timers.pending().length}`)
}

// ---------------------------------------------------------------------------
// 14. 老响应后到不能覆盖新数据（序号防护）
// ---------------------------------------------------------------------------

{
  const source = readFileSync(CLIENT, 'utf8')
  check(
    'loadCaptures 有请求序号防护（旧响应不覆盖新数据）',
    /capturesSeqRef\.current \+= 1/.test(source) && /seq !== capturesSeqRef\.current/.test(source),
    '未找到 capturesSeqRef 防护',
  )
  check('loadGallery 有请求序号防护', /gallerySeqRef\.current \+= 1/.test(source) && /seq !== gallerySeqRef\.current/.test(source))
  check('loadDetail 按 pageId 分别记序号（A 页慢响应不覆盖 B 页）', /detailSeqRef\.current/.test(source) && /seqs\[pageId\] !== nextSeq/.test(source))
  check(
    '所有 loader 在 setState 前检查 mountedRef',
    (source.match(/mountedRef\.current/g) ?? []).length >= 6,
    String((source.match(/mountedRef\.current/g) ?? []).length),
  )
}

// ---------------------------------------------------------------------------
// 15. 后台失败保留旧数据
// ---------------------------------------------------------------------------

{
  const source = readFileSync(CLIENT, 'utf8')
  // 只截到「background 分支的 if 体」结束（匹配大括号配对太脆，用固定窗口 + 断言）
  const start = source.indexOf('if (background) {')
  const window = source.slice(start, start + 420)
  check(
    '后台失败写非阻塞提示（setPollNotice）',
    /setPollNotice/.test(window),
    window.slice(0, 200),
  )
  check(
    '后台失败不清空 captures（setCaptures(null) 只出现在非后台分支）',
    (() => {
      const backgroundStart = source.indexOf('if (background) {')
      const elseStart = source.indexOf('} else {', backgroundStart)
      const backgroundBody = source.slice(backgroundStart, elseStart)
      return !/setCaptures\(null\)/.test(backgroundBody)
    })(),
    'background 分支里出现了 setCaptures(null)',
  )
  check('存在 pollNotice 的渲染位置（可关闭提示）', /pollNotice !== null && h\('div'/.test(source), '未找到提示渲染')
  check(
    '后台失败不清空详情（不以错误覆盖 pageDetails）',
    (() => {
      const detailStart = source.indexOf('const loadDetail = React.useCallback')
      const detailBody = source.slice(detailStart, detailStart + 2600)
      return /setPollNotice/.test(detailBody) && !/setPageDetails\(\(current\) => \(\{ \.\.\.current, \[pageId\]: null \}\)\)/.test(detailBody)
    })(),
  )
}

{
  // 行为验证：后台刷新成功后 captures 被更新（正向路径）
  const stub = createFetchStub({ generatingCount: 0 })
  sandbox.fetch = stub
  const { poll } = setup({ captures: null, expandedPageIds: [], pageDetails: {} })
  timers.clear()
  poll.fn()
  check('（前置）无 generating 时不排 timer，改由手动刷新驱动', timers.pending().length === 0)

  // 有 generating → 排一轮 → 跑完 → captures 被填上 10 条
  sandbox.fetch = createFetchStub({ generatingCount: 1 })
  const withGenerating = setup({ captures: [makeCapture(0, 'generating')] }, { keepState: true })
  timers.clear()
  withGenerating.poll.fn()
  await timers.fireNext()
  await flush()
  const capturesNow = React.__states()[SLOT.captures]
  check('后台 tick 成功后 captures 被更新为服务端数据', Array.isArray(capturesNow) && capturesNow.length === 10, `(${capturesNow === null ? 'null' : capturesNow.length})`)
}

// ---------------------------------------------------------------------------
// 16~17. 手动刷新可重启轮询；多卡片仍只有一个 timer
// ---------------------------------------------------------------------------

{
  const stub = createFetchStub({ generatingCount: 0 })
  sandbox.fetch = stub
  const first = setup({ captures: [makeCapture(0, 'ready')] })
  timers.clear()
  first.poll.fn()
  check('（前置）无 generating 时不排 timer', timers.pending().length === 0)

  // 手动刷新拿到 generating 数据 → 再渲染 → 重新开始
  const second = setup({ captures: [makeCapture(0, 'generating')] }, { keepState: true })
  timers.clear()
  second.poll.fn()
  check('状态变回 generating 后重新开始轮询（手动刷新可重启）', timers.pending().length === 1, `pending=${timers.pending().length}`)
}

{
  const stub = createFetchStub({ generatingCount: 10 })
  sandbox.fetch = stub
  const captures = []
  for (let i = 0; i < 10; i += 1) captures.push(makeCapture(i, 'generating'))
  const { poll } = setup({ captures })
  timers.clear()
  poll.fn()
  check('同时有 10 张 generating 卡片仍只有一个页面级 timer', timers.pending().length === 1, `pending=${timers.pending().length}`)
}

const failed = results.filter((entry) => !entry.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length === 0 ? 0 : 1)
