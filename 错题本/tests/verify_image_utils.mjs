// 第 6B · 前端图片工具验证（client.image-utils.js chunk）
//
// 覆盖范围（规划 E5 的 9 条）
// ------------------------------------------------------------
//  · chooseCaptureImage：auto/original/standardized 三种视图的正确落点
//  · 非 ready 时**必须**回原件；主动请求标准化图时 fallback=true 且提示明确
//  · failed / needs_review 的提示必须写「最新」，不得暗示可以使用旧 ready 版本
//  · standardizationBadge：五种状态的文案与 class 精确匹配，只有 generating active
//  · URL 只来自 Host 字段（工具函数不拼 storage_path、不接受 storage_path）
//  · SafeImage：src 变化重置 failed；加载失败显示可见错误
//
// 做法：用 VM + 极简 React 替身加载真实的 chunk 文件（不是重写一遍逻辑）。
// 这样断言的才是**要发布的那份代码**。

import { readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CHUNK = path.resolve(HERE, '../plugin/wrongbook/client.image-utils.js')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ← ${detail}`}`)
}

// ---------------------------------------------------------------------------
// 极简 React 替身 + VM 加载
// ---------------------------------------------------------------------------

function createFakeReact() {
  const slots = []
  let cursor = 0
  /** 记录 effect 的依赖数组，方便断言「src 变了要重置」。 */
  const effects = []
  return {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    Fragment: Symbol('Fragment'),
    useState(initial) {
      const index = cursor++
      if (slots.length <= index) slots[index] = typeof initial === 'function' ? initial() : initial
      return [
        slots[index],
        (next) => {
          slots[index] = typeof next === 'function' ? next(slots[index]) : next
        },
      ]
    },
    useRef(initial) {
      cursor += 1
      return { current: initial }
    },
    useEffect(fn, deps) {
      cursor += 1
      effects.push({ fn, deps })
    },
    useCallback(fn) {
      cursor += 1
      return fn
    },
    __reset() {
      slots.length = 0
      cursor = 0
      effects.length = 0
    },
    __setSlots(values) {
      slots.length = 0
      values.forEach((value, index) => {
        slots[index] = value
      })
      cursor = 0
    },
    __slots() {
      return slots.slice()
    },
    __effects() {
      return effects.slice()
    },
  }
}

const React = createFakeReact()
let utils = null
const sandbox = {
  require: (name) => (name === 'react' ? React : {}),
  window: {
    __ModuleLoader__: {
      load: ({ id, chunk, factory }) => {
        if (id !== 'dsh-wrongbook') throw new Error(`chunk id 不对：${id}`)
        if (chunk !== 'client.image-utils.js') throw new Error(`chunk 名不对：${chunk}`)
        utils = factory(sandbox.require)
      },
    },
  },
}
vm.createContext(sandbox)
vm.runInContext(readFileSync(CHUNK, 'utf8'), sandbox, { filename: 'client.image-utils.js' })

check('client.image-utils.js 能被模块加载器解析（id/chunk 正确）', utils !== null)
check(
  '导出了 chooseCaptureImage / standardizationBadge / createSafeImageComponent / 轮询控制器',
  typeof utils?.chooseCaptureImage === 'function' &&
    typeof utils?.standardizationBadge === 'function' &&
    typeof utils?.createSafeImageComponent === 'function' &&
    typeof utils?.createStandardizationPollingController === 'function',
  JSON.stringify(utils === null ? null : Object.keys(utils)),
)

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

/**
 * 造一个 Capture。
 *
 * 显式填写 displayImage / standardization，与 Host 的 presentCapture
 * 输出同形 —— 工具函数**只**读这两个字段，模型里也不应该出现 storage_path。
 */
function makeCapture({ status = 'ready', standardizedId = 'std-1', thumbnailId = 'thumb-1', source } = {}) {
  const ready = status === 'ready'
  const displaySource = source ?? (ready ? 'standardized' : 'original')
  return {
    id: 'cap-1',
    originalUrl: '/wrongbook/originals/数学/一年级上/a.jpg',
    originalFilename: 'a.jpg',
    width: 3072,
    height: 4096,
    standardization: {
      status,
      transformId: status === 'none' ? null : 'tr-1',
      version: status === 'none' ? null : 1,
      lastError: status === 'failed' ? 'PROCESS_FAILED: boom' : status === 'needs_review' ? 'NEEDS_REVIEW:X' : null,
      assets: ready
        ? {
          standardized: { id: standardizedId, url: `/wrongbook/assets?asset_id=${standardizedId}`, width: 2000, height: 2800 },
          thumbnail: { id: thumbnailId, url: `/wrongbook/assets?asset_id=${thumbnailId}`, width: 640, height: 896 },
        }
        : { standardized: null, thumbnail: null },
    },
    displayImage:
      displaySource === 'standardized'
        ? {
          source: 'standardized',
          url: `/wrongbook/assets?asset_id=${standardizedId}`,
          thumbnailUrl: `/wrongbook/assets?asset_id=${thumbnailId}`,
          width: 2000,
          height: 2800,
        }
        : {
          source: 'original',
          url: '/wrongbook/originals/数学/一年级上/a.jpg',
          thumbnailUrl: '/wrongbook/originals/数学/一年级上/a.jpg',
          width: 3072,
          height: 4096,
        },
  }
}

const ORIGINAL_URL = '/wrongbook/originals/数学/一年级上/a.jpg'

// ---------------------------------------------------------------------------
// 1~4：chooseCaptureImage
// ---------------------------------------------------------------------------

{
  const result = utils.chooseCaptureImage(makeCapture({ status: 'ready' }), { view: 'auto' })
  check('auto + ready → 选标准化图', result.source === 'standardized' && result.src === '/wrongbook/assets?asset_id=std-1', JSON.stringify(result))
  check('auto + ready → 不算 fallback、无提示', result.fallback === false && result.notice === null, JSON.stringify(result))
}

for (const status of ['none', 'generating', 'failed', 'needs_review']) {
  const result = utils.chooseCaptureImage(makeCapture({ status }), { view: 'auto' })
  check(
    `auto + ${status} → 选原件，fallback=false`,
    result.source === 'original' && result.src === ORIGINAL_URL && result.fallback === false,
    JSON.stringify(result),
  )
  check(`auto + ${status} → 不弹提示（auto 落空是正常策略）`, result.notice === null, JSON.stringify(result))
}

{
  const result = utils.chooseCaptureImage(makeCapture({ status: 'ready' }), { view: 'original' })
  check('original + ready → 强制原件（即使有标准化图）', result.source === 'original' && result.src === ORIGINAL_URL, JSON.stringify(result))
  check('original → requestedSource=original、fallback=false', result.requestedSource === 'original' && result.fallback === false, JSON.stringify(result))
}

for (const status of ['none', 'generating', 'failed', 'needs_review']) {
  const result = utils.chooseCaptureImage(makeCapture({ status }), { view: 'standardized' })
  check(
    `standardized + ${status} → 显示原件且 fallback=true`,
    result.source === 'original' && result.src === ORIGINAL_URL && result.fallback === true,
    JSON.stringify(result),
  )
  check(`standardized + ${status} → 有明确提示（不静默）`, typeof result.notice === 'string' && result.notice.length > 0, JSON.stringify(result))
}

{
  const ready = utils.chooseCaptureImage(makeCapture({ status: 'ready' }), { view: 'standardized' })
  check(
    'standardized + ready → 显示标准化图、fallback=false',
    ready.source === 'standardized' && ready.fallback === false,
    JSON.stringify(ready),
  )
}

// ---- 提示文案必须写「最新」，不得暗示使用旧 ready ----
{
  const failed = utils.chooseCaptureImage(makeCapture({ status: 'failed' }), { view: 'standardized' })
  check(
    'failed 的提示明确写「最新」且明确「不会回退旧版本」',
    failed.notice.includes('最新') && failed.notice.includes('不会回退'),
    String(failed.notice),
  )
  check(
    'failed 的提示不出现「旧版本可用」「已回退」这类暗示',
    !/回退(到|至|为)?旧版本可用/.test(failed.notice) && !failed.notice.includes('已回退'),
    String(failed.notice),
  )

  const review = utils.chooseCaptureImage(makeCapture({ status: 'needs_review' }), { view: 'standardized' })
  check('needs_review 的提示明确写「最新」', review.notice.includes('最新'), String(review.notice))
  check(
    'needs_review 的提示不暗示旧图可用',
    !review.notice.includes('旧版本') || review.notice.includes('不会回退'),
    String(review.notice),
  )

  const none = utils.chooseCaptureImage(makeCapture({ status: 'none' }), { view: 'standardized' })
  check('none 的提示说「尚未生成」', none.notice.includes('尚未生成'), String(none.notice))

  const generating = utils.chooseCaptureImage(makeCapture({ status: 'generating' }), { view: 'standardized' })
  check('generating 的提示说「正在生成」', generating.notice.includes('正在生成'), String(generating.notice))
}

// ---- 7. URL 只来自 Host 字段 ----
{
  // 即使在 capture 上额外挂一个 storage_path，工具函数也绝不能拼它
  const poisoned = makeCapture({ status: 'ready' })
  poisoned.storage_path = 'standardized/secret/path/standardized.jpg'
  poisoned.standardization.assets.standardized.storagePath = 'standardized/secret/path/standardized.jpg'
  const result = utils.chooseCaptureImage(poisoned, { view: 'auto' })
  check(
    '返回的 URL 只来自 Host 的 displayImage.url（不拼 storage_path）',
    result.src === '/wrongbook/assets?asset_id=std-1' && !result.src.includes('secret'),
    String(result.src),
  )

  const source = readFileSync(CHUNK, 'utf8')
  check(
    '工具模块里没有拼接 storage_path 的代码',
    !/storage_path/.test(source) && !/storagePath/.test(source),
    '源码里出现 storage_path',
  )
  check(
    '工具模块里没有把两个 URL 片段拼起来的实现（URL 一律取自 Host 字段）',
    !/\$\{.*originalUrl.*\}\//.test(source),
    '发现 URL 拼接',
  )
}

// ---------------------------------------------------------------------------
// 5~6：standardizationBadge
// ---------------------------------------------------------------------------

{
  const EXPECTED = {
    none: ['待处理', 'wb-badge wb-badge-pending', false],
    generating: ['标准化中', 'wb-badge wb-badge-active', true],
    ready: ['已标准化', 'wb-badge wb-badge-ok', false],
    failed: ['标准化失败·显示原件', 'wb-badge wb-badge-err', false],
    needs_review: ['待复核·显示原件', 'wb-badge wb-badge-warn', false],
  }
  for (const [status, [text, className, active]] of Object.entries(EXPECTED)) {
    const badge = utils.standardizationBadge(makeCapture({ status }))
    check(
      `badge ${status} → 文案/class/active 精确匹配`,
      badge.text === text && badge.className === className && badge.active === active,
      JSON.stringify(badge),
    )
  }
  const onlyGenerating = ['none', 'ready', 'failed', 'needs_review'].every(
    (status) => utils.standardizationBadge(makeCapture({ status })).active === false,
  )
  check('只有 generating 的 active=true', onlyGenerating && utils.standardizationBadge(makeCapture({ status: 'generating' })).active === true)
  const unknown = utils.standardizationBadge({ standardization: { status: 'weird' } })
  check(
    '未知状态落到「待处理」（绝不显示成已标准化）',
    unknown.text === '待处理' && unknown.className.includes('wb-badge-pending'),
    JSON.stringify(unknown),
  )
}

// ---------------------------------------------------------------------------
// 8~9：SafeImage
// ---------------------------------------------------------------------------

{
  const SafeImage = utils.createSafeImageComponent(React)

  // 初次渲染：正常显示 img
  React.__reset()
  React.__setSlots([false])
  React.__beginRender?.()
  const first = SafeImage({ src: '/wrongbook/originals/a.jpg', alt: 'a.jpg', className: 'wb-thumb' })
  check('SafeImage 正常时渲染 <img>', first.type === 'img' && first.props.src === '/wrongbook/originals/a.jpg', String(first.type))
  check('SafeImage 的 img 带 draggable=false（避免原生拖图抢事件）', first.props.draggable === false)

  // 依赖里有 src：URL 变化必须重置 failed
  const effects = React.__effects()
  check(
    'SafeImage 的 effect 依赖包含 src（URL 变了要重置 failed）',
    effects.some((entry) => Array.isArray(entry.deps) && entry.deps.length === 1 && entry.deps[0] === '/wrongbook/originals/a.jpg'),
    JSON.stringify(effects.map((entry) => entry.deps)),
  )

  // 失败态：显示可见错误 + 不留下无提示破图
  React.__reset()
  React.__setSlots([true])
  const failed = SafeImage({ src: '/wrongbook/originals/a.jpg', alt: 'a.jpg', className: 'wb-thumb' })
  check('SafeImage 失败时不再渲染 <img>', failed.type !== 'img', String(failed.type))
  const text = (function flatten(node) {
    if (node === null || node === undefined) return ''
    if (typeof node === 'string') return node
    if (Array.isArray(node)) return node.map(flatten).join('')
    return flatten(node.children)
  })(failed)
  check('SafeImage 失败时显示可见错误文案', text.includes('无法加载'), text)
  check(
    'SafeImage 失败时把原始 URL 附出来（便于核对）',
    text.includes('/wrongbook/originals/a.jpg'),
    text,
  )

  // errorTag='span' 时用 span 包裹（button 内的 phrasing content）
  React.__reset()
  React.__setSlots([true])
  const spanError = SafeImage({ src: '/x.jpg', errorTag: 'span' })
  check('SafeImage 支持 errorTag=span（button 内合法嵌套）', spanError.type === 'span', String(spanError.type))
}

// ---------------------------------------------------------------------------
// 轮询控制器（纯函数层面）
// ---------------------------------------------------------------------------

{
  const timers = []
  const cleared = []
  const controller = utils.createStandardizationPollingController({
    delayMs: 2000,
    setTimer: (fn, ms) => {
      const handle = { fn, ms }
      timers.push(handle)
      return handle
    },
    clearTimer: (handle) => {
      cleared.push(handle)
    },
    isActive: () => true,
    onTick: async () => {},
  })

  controller.request()
  check('控制器按 delayMs 安排定时器', timers.length === 1 && timers[0].ms === 2000, JSON.stringify(timers.map((t) => t.ms)))
  controller.request()
  check('连续 request 不重复安排定时器', timers.length === 1, `timers=${timers.length}`)
  check('pending() 报告有已排队的定时器', controller.pending() === true)

  controller.stop()
  check('stop 会清掉已排队的定时器', cleared.length === 1 && controller.pending() === false, JSON.stringify(cleared.length))

  controller.dispose()
  controller.request()
  check('dispose 后 request 不再安排定时器', timers.length === 1, `timers=${timers.length}`)
}

{
  // isActive=false 时不安排
  const timers = []
  const controller = utils.createStandardizationPollingController({
    delayMs: 2000,
    setTimer: (fn, ms) => {
      const handle = { fn, ms }
      timers.push(handle)
      return handle
    },
    clearTimer: () => {},
    isActive: () => false,
    onTick: async () => {},
  })
  controller.request()
  check('没有活动任务时不创建定时器', timers.length === 0, `timers=${timers.length}`)
}

const failed = results.filter((entry) => !entry.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length === 0 ? 0 : 1)
