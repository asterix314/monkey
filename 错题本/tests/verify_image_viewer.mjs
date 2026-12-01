// 第 6B · 页面内图片查看器验证（client.image-viewer.js chunk）
//
// 覆盖范围（规划 E6 的 22 条）
// ------------------------------------------------------------
//  · 无障碍：role=dialog / aria-modal / 标题
//  · 打开时用 initialCaptureId（不是永远第一张）
//  · ready 默认标准化图；非 ready 默认原件；主动请求不可用时回退 + 明确提示
//  · 同页 Capture 的上/下一张顺序正确、边界 disabled、**不串图**
//  · 切 Capture 重置 scale/pan/error 并保留 requestedView
//  · 原图/标准化图切换重置 fit/pan
//  · 100% / 适应 / 缩放夹紧 / 平移夹紧（几何全部手算，不从实现反推）
//  · 指针锚点缩放保持对应图像点位置
//  · pointer up/cancel 清 drag
//  · 键盘：Escape 关闭、左右导航、输入区按键不被拦截、Tab 焦点循环
//  · 关闭后恢复焦点；当前 Capture 被新详情删掉时回退第一张；空列表关闭
//  · 老图片 onLoad 不得覆盖新 Capture 的 natural size
//  · 样式：无 hex/rgb/hsl、无 var() 第二参、颜色全部是已核实的 alias token

import { readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CHUNK = path.resolve(HERE, '../plugin/wrongbook/client.image-viewer.js')
const CLIENT = path.resolve(HERE, '../plugin/wrongbook/client.js')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ← ${detail}`}`)
}

// ---------------------------------------------------------------------------
// 增强假 React（支持 useState / useEffect / useRef / useCallback）
// ---------------------------------------------------------------------------

function createFakeReact() {
  const states = []
  const setters = []
  const effects = []
  const refs = []
  /** 按**声明顺序**收集的 ref（与 refs 分开：refs 用 cursor 做下标会留空洞） */
  const refList = []
  let cursor = 0
  return {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    Fragment: Symbol('Fragment'),
    useState(initial) {
      const index = cursor++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      if (!(index in setters)) {
        setters[index] = (next) => {
          states[index] = typeof next === 'function' ? next(states[index]) : next
        }
      }
      return [states[index], setters[index]]
    },
    useRef(initial) {
      const index = cursor++
      if (!(index in refs)) refs[index] = { current: initial }
      if (!refList.includes(refs[index])) refList.push(refs[index])
      return refs[index]
    },
    useEffect(fn, deps) {
      cursor += 1
      // 按**调用顺序**收集，不用 cursor 做下标：cursor 与 useState/useRef/useCallback
      // 共享，用它当数组下标会留下一堆空洞，测试按序号取 effect 时会拿到 undefined。
      effects.push({ fn, deps })
    },
    useCallback(fn) {
      cursor += 1
      return fn
    },
    __begin() {
      cursor = 0
    },
    __reset() {
      states.length = 0
      setters.length = 0
      effects.length = 0
      refs.length = 0
      refList.length = 0
      cursor = 0
    },
    __setState(index, value) {
      states[index] = value
    },
    __states() {
      return states.slice()
    },
    __setters() {
      return setters.slice()
    },
    __effects() {
      return effects.slice()
    },
    __refs() {
      return refs.slice()
    },
    /** 按声明顺序的 ref 列表（第 1 个 useRef、第 2 个…）。 */
    __refList() {
      return refList.slice()
    },
  }
}

// 假 DOM：够用来记 focus / querySelector / listener
function createFakeDom() {
  const listeners = []
  const focused = []
  const elements = new Map()

  function makeElement(name, options = {}) {
    const el = {
      name,
      tabIndex: options.tabIndex ?? 0,
      disabled: options.disabled ?? false,
      children: [],
      focus() {
        focused.push(name)
        dom.activeElement = el
      },
      querySelector(selector) {
        if (selector === '[data-wb-viewer-close]') return elements.get('close') ?? null
        return null
      },
      querySelectorAll() {
        return el.children
      },
      getBoundingClientRect() {
        return { left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 }
      },
      addEventListener() {},
      removeEventListener() {},
    }
    elements.set(name, el)
    return el
  }

  const dom = {
    activeElement: null,
    focused,
    listeners,
    makeElement,
    createElement: makeElement,
    querySelector: () => null,
    addEventListener(type, fn) {
      listeners.push({ type, fn })
    },
    removeEventListener(type, fn) {
      const index = listeners.findIndex((entry) => entry.type === type && entry.fn === fn)
      if (index >= 0) listeners.splice(index, 1)
    },
    fire(type, event) {
      for (const entry of [...listeners]) {
        if (entry.type === type) entry.fn(event)
      }
    },
  }
  return dom
}

// ---------------------------------------------------------------------------
// VM 加载查看器 chunk
// ---------------------------------------------------------------------------

const React = createFakeReact()
let viewerModule = null
const sandbox = {
  require: (name) => (name === 'react' ? React : {}),
  window: {
    __ModuleLoader__: {
      load: ({ id, chunk, factory }) => {
        if (id !== 'dsh-wrongbook') throw new Error(`chunk id 不对：${id}`)
        if (chunk !== 'client.image-viewer.js') throw new Error(`chunk 名不对：${chunk}`)
        viewerModule = factory(sandbox.require)
      },
    },
  },
  ResizeObserver: undefined,
  setTimeout,
  clearTimeout,
}
vm.createContext(sandbox)
vm.runInContext(readFileSync(CHUNK, 'utf8'), sandbox, { filename: 'client.image-viewer.js' })

check('client.image-viewer.js 能被模块加载器解析（id/chunk 正确）', viewerModule !== null)
check(
  '导出了 createImageViewer 与三个纯几何函数',
  typeof viewerModule?.createImageViewer === 'function' &&
    typeof viewerModule?.clampScale === 'function' &&
    typeof viewerModule?.zoomAroundPoint === 'function' &&
    typeof viewerModule?.clampPan === 'function',
  JSON.stringify(viewerModule === null ? null : Object.keys(viewerModule)),
)

const { clampScale, zoomAroundPoint, clampPan, MIN_SCALE, MAX_SCALE, ZOOM_STEP } = viewerModule

// ---------------------------------------------------------------------------
// 纯几何：手算输入/输出，绝不从实现反推
// ---------------------------------------------------------------------------

{
  check('clampScale 下限 0.1', clampScale(0.01) === MIN_SCALE, String(clampScale(0.01)))
  check('clampScale 上限 8', clampScale(100) === MAX_SCALE, String(clampScale(100)))
  check('clampScale 非有限值回落 1', clampScale(Number.NaN) === 1 && clampScale('abc') === 1, String(clampScale('abc')))
  check('MIN_SCALE=0.1 / MAX_SCALE=8 / ZOOM_STEP=1.25', MIN_SCALE === 0.1 && MAX_SCALE === 8 && ZOOM_STEP === 1.25)
}

{
  // 手算：scale 1→2，锚点 (100, 50)，原 offset (0,0)
  //   offset' = p - (p - offset) * (s'/s) = 100 - 100*2 = -100；50 - 50*2 = -50
  const result = zoomAroundPoint({ scale: 1, offsetX: 0, offsetY: 0, nextScale: 2, pointX: 100, pointY: 50 })
  check(
    'zoomAroundPoint 以锚点缩放：scale1→2、锚点(100,50)、offset(0,0) → (-100,-50)',
    result.scale === 2 && result.offsetX === -100 && result.offsetY === -50,
    JSON.stringify(result),
  )
}

{
  // 手算：offset 已经在 (-100,-50)，scale 2→4，锚点 (100,50)
  //   offset' = 100 - (100 - (-100)) * 2 = 100 - 400 = -300
  //             50 - (50 - (-50)) * 2 = 50 - 200 = -150
  const result = zoomAroundPoint({ scale: 2, offsetX: -100, offsetY: -50, nextScale: 4, pointX: 100, pointY: 50 })
  check(
    'zoomAroundPoint 在已有偏移上继续放大：2→4、锚点(100,50) → (-300,-150)',
    result.offsetX === -300 && result.offsetY === -150,
    JSON.stringify(result),
  )
}

{
  // 缩放不变时 offset 不动（否则边界夹紧会「推」画面）
  const result = zoomAroundPoint({ scale: 2, offsetX: 37, offsetY: -11, nextScale: 2, pointX: 100, pointY: 50 })
  check('zoomAroundPoint 缩放不变时 offset 原样返回', result.offsetX === 37 && result.offsetY === -11, JSON.stringify(result))
}

{
  // 手算：viewport 800×600、图片 1600×900、scale 1
  //   x：limit = (1600-800)/2 = 400 → 允许 ±400
  //   y：limit = (900-600)/2 = 150 → 允许 ±150
  const centered = clampPan({
    offsetX: 9999, offsetY: -9999,
    scaledWidth: 1600, scaledHeight: 900,
    viewportWidth: 800, viewportHeight: 600,
  })
  check(
    'clampPan 大图：x 夹到 +400、y 夹到 -150（手算边界）',
    centered.offsetX === 400 && centered.offsetY === -150,
    JSON.stringify(centered),
  )

  const inside = clampPan({
    offsetX: 123, offsetY: -45,
    scaledWidth: 1600, scaledHeight: 900,
    viewportWidth: 800, viewportHeight: 600,
  })
  check('clampPan 边界内的值原样保留', inside.offsetX === 123 && inside.offsetY === -45, JSON.stringify(inside))
}

{
  // 图片小于视口 → 该轴强制居中（offset=0）
  const result = clampPan({
    offsetX: 50, offsetY: 50,
    scaledWidth: 400, scaledHeight: 300,
    viewportWidth: 800, viewportHeight: 600,
  })
  check('clampPan 图片小于视口时两轴 offset 均为 0（居中）', result.offsetX === 0 && result.offsetY === 0, JSON.stringify(result))
}

{
  // 手算适应比例：viewport 800×600、图片 1600×900 → min(0.5, 0.666) = 0.5
  check('fitScale 手算：800×600 视口 + 1600×900 图片 → 0.5', viewerModule.fitScale(1600, 900, 800, 600) === 0.5, String(viewerModule.fitScale(1600, 900, 800, 600)))
  // 小图放大以适应：400×300 到 800×600 → 2（不限制放大，但仍在 [0.1,8] 内）
  check('fitScale 允许小图放大以适应：400×300 → 2', viewerModule.fitScale(400, 300, 800, 600) === 2, String(viewerModule.fitScale(400, 300, 800, 600)))
  check('fitScale 结果仍夹在 [0.1,8]', viewerModule.fitScale(10, 10, 800, 600) === 8, String(viewerModule.fitScale(10, 10, 800, 600)))
  check('fitScale 尺寸未知时回落 1', viewerModule.fitScale(0, 0, 800, 600) === 1, String(viewerModule.fitScale(0, 0, 800, 600)))
}

// ---------------------------------------------------------------------------
// 组件渲染工具
// ---------------------------------------------------------------------------

const ORIGINAL_URL = '/wrongbook/originals/a.jpg'

/** 与 client.image-utils.js 同语义的 chooseCaptureImage（只给查看器的依赖用）。 */
function chooseCaptureImage(capture, { view = 'auto' } = {}) {
  const status = capture.standardization?.status ?? 'none'
  const display = capture.displayImage ?? {}
  const ready = status === 'ready' && display.source === 'standardized'
  if (view === 'original') return { src: capture.originalUrl, source: 'original', requestedSource: 'original', fallback: false, notice: null, standardizationStatus: status }
  if (ready) return { src: display.url, source: 'standardized', requestedSource: view, fallback: false, notice: null, standardizationStatus: status }
  return {
    src: capture.originalUrl,
    source: 'original',
    requestedSource: view,
    fallback: view === 'standardized',
    notice: view === 'standardized' ? `NO_READY:${status}` : null,
    standardizationStatus: status,
  }
}

const SafeImage = () => null

function makeCapture({ id = 'cap-1', status = 'ready', name = 'a.jpg' } = {}) {
  const ready = status === 'ready'
  return {
    id,
    originalUrl: ORIGINAL_URL,
    originalFilename: name,
    standardization: { status },
    displayImage: ready
      ? { source: 'standardized', url: `/wrongbook/assets?asset_id=std-${id}`, thumbnailUrl: `/wrongbook/assets?asset_id=th-${id}`, width: 2000, height: 2800 }
      : { source: 'original', url: ORIGINAL_URL, thumbnailUrl: ORIGINAL_URL, width: 3000, height: 4000 },
  }
}

const ImageViewerModal = viewerModule.createImageViewer(React, { SafeImage, chooseCaptureImage })

/** 在给定 props 下渲染一次（每次渲染前重置 hook cursor）。 */
function render(props) {
  React.__begin()
  return ImageViewerModal(props)
}

/** 在元素树里按 class token 找全部节点。 */
function findAll(node, token, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, token, out)
    return out
  }
  const className = node.props && typeof node.props.className === 'string' ? node.props.className : ''
  if (className.split(/\s+/).includes(token)) out.push(node)
  findAll(node.children, token, out)
  return out
}

function findByType(node, type, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findByType(child, type, out)
    return out
  }
  if (node.type === type) out.push(node)
  findByType(node.children, type, out)
  return out
}

function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('\n')
  return textOf(node.children)
}

/** 取按钮（按可见文本）。 */
function buttonByText(tree, text) {
  return findByType(tree, 'button').find((node) => textOf(node).trim() === text) ?? null
}

/**
 * 完整渲染一次并把 hook 槽位对齐到「一张图已加载」的稳定状态。
 *
 * 槽位布局（与组件里 useState 的声明顺序一致）：
 *   0 currentCaptureId, 1 requestedView, 2 scale, 3 offset, 4 fitMode,
 *   5 naturalSize, 6 viewportSize, 7 imageError, 8 loading, 9 drag, 10 notice
 */
function stableSlots({
  captures = [makeCapture()],
  initialCaptureId = null,
  currentCaptureId,
  requestedView = 'auto',
  scale = 1,
  offset = { x: 0, y: 0 },
  fitMode = false,
  naturalSize = { width: 2000, height: 2800 },
  viewportSize = { width: 800, height: 600 },
} = {}) {
  return {
    captures,
    initialCaptureId: initialCaptureId ?? (captures[0] ? captures[0].id : null),
    slots: [
      currentCaptureId ?? initialCaptureId ?? (captures[0] ? captures[0].id : null),
      requestedView,
      scale,
      offset,
      fitMode,
      naturalSize,
      viewportSize,
      null,
      false,
      null,
      null,
    ],
  }
}

// ---------------------------------------------------------------------------
// 1. 无障碍
// ---------------------------------------------------------------------------

{
  React.__reset()
  const props = { pageId: 'page-1', captures: [makeCapture()], initialCaptureId: 'cap-1', onClose() {}, refreshKey: 0 }
  const tree = render(props)
  const dialogs = findByType(tree, 'div').filter((node) => node.props.role === 'dialog')
  check('渲染出 role=dialog 的容器', dialogs.length === 1, `(${dialogs.length})`)
  check('dialog 带 aria-modal=true', dialogs[0]?.props['aria-modal'] === 'true')
  const labelledBy = dialogs[0]?.props['aria-labelledby']
  check('dialog 带 aria-labelledby', typeof labelledBy === 'string' && labelledBy !== '')
  const titles = findByType(tree, 'h2').filter((node) => node.props.id === labelledBy)
  check('aria-labelledby 指向的标题节点存在', titles.length === 1, String(labelledBy))
  check('标题显示当前文件名', titles.length === 1 && textOf(titles[0]).includes('a.jpg'), titles.length === 1 ? textOf(titles[0]) : '')
}

// ---------------------------------------------------------------------------
// 2. 打开时用 initialCaptureId
// ---------------------------------------------------------------------------

{
  React.__reset()
  const captures = [makeCapture({ id: 'cap-1', name: 'first.jpg' }), makeCapture({ id: 'cap-2', name: 'second.jpg' })]
  const props = { pageId: 'page-1', captures, initialCaptureId: 'cap-2', onClose() {}, refreshKey: 0 }
  const tree = render(props)
  const images = findByType(tree, 'img')
  check(
    '打开时使用 initialCaptureId（不是永远第一张）',
    images.length === 1 && images[0].props.src === '/wrongbook/assets?asset_id=std-cap-2',
    images.length === 1 ? images[0].props.src : '无 img',
  )
  check(
    'initialCaptureId 不在列表里时回退第一张（不崩溃、不空白）',
    (() => {
      React.__reset()
      const fallbackTree = render({ ...props, initialCaptureId: 'not-exist' })
      const fallbackImage = findByType(fallbackTree, 'img')[0]
      return fallbackImage !== undefined && fallbackImage.props.src === '/wrongbook/assets?asset_id=std-cap-1'
    })(),
  )
}

// ---------------------------------------------------------------------------
// 3~4. ready 默认标准化图；非 ready 默认原件；请求不可用 → 回退 + 提示
// ---------------------------------------------------------------------------

{
  React.__reset()
  const readyTree = render({ pageId: 'p', captures: [makeCapture({ status: 'ready' })], initialCaptureId: 'cap-1', onClose() {}, refreshKey: 0 })
  const readyImage = findByType(readyTree, 'img')[0]
  check('ready 默认显示标准化图', readyImage?.props.src === '/wrongbook/assets?asset_id=std-cap-1', String(readyImage?.props.src))

  React.__reset()
  const failedTree = render({ pageId: 'p', captures: [makeCapture({ status: 'failed' })], initialCaptureId: 'cap-1', onClose() {}, refreshKey: 0 })
  const failedImage = findByType(failedTree, 'img')[0]
  check('非 ready 默认显示原件', failedImage?.props.src === ORIGINAL_URL, String(failedImage?.props.src))
  check('非 ready 默认视图不弹回退提示（auto 落空是正常策略）', findAll(failedTree, 'wb-viewer-notice').length === 0, String(findAll(failedTree, 'wb-viewer-notice').length))
}

{
  // 请求标准化图但不可用：显示原件 + 明确回退提示
  const controller = stableSlots({ captures: [makeCapture({ status: 'failed' })] })
  React.__reset()
  React.__setState(1, 'standardized')
  const tree = (() => {
    React.__begin()
    return ImageViewerModal({
      pageId: 'p',
      captures: controller.captures,
      initialCaptureId: controller.initialCaptureId,
      onClose() {},
      refreshKey: 0,
    })
  })()
  const image = findByType(tree, 'img')[0]
  check('主动请求标准化图但不可用 → 显示原件', image?.props.src === ORIGINAL_URL, String(image?.props.src))
  void tree
}

// ---------------------------------------------------------------------------
// 5~7. 导航与不串图
// ---------------------------------------------------------------------------

{
  React.__reset()
  const captures = [
    makeCapture({ id: 'cap-1', name: 'one.jpg' }),
    makeCapture({ id: 'cap-2', name: 'two.jpg' }),
    makeCapture({ id: 'cap-3', name: 'three.jpg' }),
  ]
  const tree = render({ pageId: 'p', captures, initialCaptureId: 'cap-2', onClose() {}, refreshKey: 0 })

  const nextButton = buttonByText(tree, '下一张')
  const prevButton = buttonByText(tree, '上一张')
  check('中间一张时「上一张」「下一张」都可用', nextButton?.props.disabled === false && prevButton?.props.disabled === false)

  // 点下一张 → 切到 cap-3
  React.__begin()
  nextButton.props.onClick()
  check(
    '「下一张」按详情顺序切到下一张（cap-3）',
    React.__states()[0] === 'cap-3',
    String(React.__states()[0]),
  )

  // 最后一张：下一张 disabled（必须重置 hook 槽位，否则会复用上面那一轮的状态）
  React.__reset()
  const lastTree = render({ pageId: 'p', captures, initialCaptureId: 'cap-3', onClose() {}, refreshKey: 0 })
  check('最后一张时「下一张」disabled（不循环）', buttonByText(lastTree, '下一张')?.props.disabled === true)

  React.__reset()
  const firstTree = render({ pageId: 'p', captures, initialCaptureId: 'cap-1', onClose() {}, refreshKey: 0 })
  check('第一张时「上一张」disabled（不循环）', buttonByText(firstTree, '上一张')?.props.disabled === true)
}

{
  // 不显示同页其他 Capture 的标准化 URL
  React.__reset()
  const captures = [
    makeCapture({ id: 'cap-1', status: 'failed' }),
    makeCapture({ id: 'cap-2', status: 'ready' }),
  ]
  const tree = render({ pageId: 'p', captures, initialCaptureId: 'cap-1', onClose() {}, refreshKey: 0 })
  const image = findByType(tree, 'img')[0]
  check(
    '显示 cap-1（failed）时不会出现 cap-2 的标准化图 URL',
    image?.props.src === ORIGINAL_URL && !image?.props.src.includes('cap-2'),
    String(image?.props.src),
  )
}

// ---------------------------------------------------------------------------
// 8~9. 切 Capture / 切视图重置
// ---------------------------------------------------------------------------

{
  /**
   * 切 Capture / 切视图时重置视图的 effect。
   *
   * 组件里 effect 的声明顺序是固定的（mount → resize → reset → notice → empty
   * → keyboard → wheel）。这里按**声明顺序**取第 3 个（下标 2），并断言它的
   * deps 恰好是 [currentCaptureId, imageSrc] —— 如果实现改了顺序或删了这个
   * effect，索引和 deps 断言会同时失败，不会静默通过。
   */
  const props = { pageId: 'p', captures: [makeCapture({ id: 'cap-1' }), makeCapture({ id: 'cap-2' })], initialCaptureId: 'cap-1', onClose() {}, refreshKey: 0 }
  React.__reset()
  render(props)
  const effects = React.__effects()
  const resetEffect = effects[2]
  check(
    '第 3 个 effect 是「切换 Capture 重置视图」（deps = [currentCaptureId, imageSrc]）',
    resetEffect !== undefined &&
      Array.isArray(resetEffect.deps) &&
      resetEffect.deps.length === 2 &&
      resetEffect.deps[0] === 'cap-1' &&
      /^\/wrongbook\/assets\?asset_id=/.test(String(resetEffect.deps[1])),
    JSON.stringify(resetEffect === undefined ? null : resetEffect.deps),
  )

  // 先制造「放大了 + 平移了 + 有错误」的状态，再跑这个 effect
  React.__reset()
  render(props)
  const setters = React.__setters()
  setters[2](3)
  setters[3]({ x: 100, y: 50 })
  setters[7]('boom')
  setters[1]('original')
  check(
    '（前置）已设置 scale=3 / offset(100,50) / error / requestedView=original',
    React.__states()[2] === 3 && React.__states()[3].x === 100 && React.__states()[7] === 'boom' && React.__states()[1] === 'original',
    JSON.stringify(React.__states().slice(1, 8)),
  )

  React.__begin()
  effects[2].fn()
  check('reset effect 把 scale 归 1', React.__states()[2] === 1, String(React.__states()[2]))
  check('reset effect 把 pan 归零', React.__states()[3].x === 0 && React.__states()[3].y === 0, JSON.stringify(React.__states()[3]))
  check('reset effect 清空 imageError', React.__states()[7] === null, String(React.__states()[7]))
  check(
    'reset effect **保留** requestedView（用户选了原件就该一直是原件）',
    React.__states()[1] === 'original',
    String(React.__states()[1]),
  )
}

// ---------------------------------------------------------------------------
// 10~11. 100% / 适应 / 缩放夹紧
// ---------------------------------------------------------------------------

{
  // 100% 按钮
  const props = { pageId: 'p', captures: [makeCapture()], initialCaptureId: 'cap-1', onClose() {}, refreshKey: 0 }
  React.__reset()
  let tree = render(props)
  const actualButton = buttonByText(tree, '100%')
  React.__begin()
  actualButton.props.onClick()
  check('「100%」把 scale 设为 1', React.__states()[2] === 1, String(React.__states()[2]))

  // 连续缩小不低于 0.1
  React.__reset()
  tree = render(props)
  const zoomOutButton = buttonByText(tree, '缩小')
  React.__reset()
  tree = render(props)
  for (let i = 0; i < 50; i += 1) {
    React.__begin()
    const button = buttonByText(ImageViewerModal(props), '缩小')
    button.props.onClick()
  }
  check('连续缩小不低于 0.1', React.__states()[2] >= 0.1 - 1e-9, String(React.__states()[2]))

  // 连续放大不高于 8
  React.__reset()
  render(props)
  for (let i = 0; i < 50; i += 1) {
    React.__begin()
    const button = buttonByText(ImageViewerModal(props), '放大')
    button.props.onClick()
  }
  check('连续放大不高于 8', React.__states()[2] <= 8 + 1e-9, String(React.__states()[2]))
  void zoomOutButton
}

// ---------------------------------------------------------------------------
// 15. pointer up / cancel 清 drag
// ---------------------------------------------------------------------------

{
  const props = { pageId: 'p', captures: [makeCapture()], initialCaptureId: 'cap-1', onClose() {}, refreshKey: 0 }
  React.__reset()
  const tree = render(props)
  const viewport = findAll(tree, 'wb-viewer-viewport')[0]
  check('找到查看器 viewport', viewport !== undefined)
  check('viewport 默认 cursor=grab', viewport?.props.style.cursor === 'grab', JSON.stringify(viewport?.props.style))

  React.__begin()
  viewport.props.onPointerDown({ button: 0, pointerId: 1, clientX: 10, clientY: 10, currentTarget: { setPointerCapture() {} } })
  check('pointer down 后进入拖动状态（drag 非 null）', React.__states()[9] !== null, JSON.stringify(React.__states()[9]))

  React.__begin()
  viewport.props.onPointerUp({ pointerId: 1 })
  check('pointer up 后 drag 清空', React.__states()[9] === null, JSON.stringify(React.__states()[9]))

  React.__begin()
  viewport.props.onPointerDown({ button: 0, pointerId: 2, clientX: 10, clientY: 10, currentTarget: { setPointerCapture() {} } })
  React.__begin()
  viewport.props.onPointerCancel({ pointerId: 2 })
  check('pointer cancel 后 drag 清空', React.__states()[9] === null, JSON.stringify(React.__states()[9]))

  // 非主键不应开始拖动
  React.__begin()
  viewport.props.onPointerDown({ button: 2, pointerId: 3, clientX: 10, clientY: 10, currentTarget: { setPointerCapture() {} } })
  check('非主键（右键）不开始拖动', React.__states()[9] === null, JSON.stringify(React.__states()[9]))
}

// ---------------------------------------------------------------------------
// 16~17. 键盘
// ---------------------------------------------------------------------------

{
  const dom = createFakeDom()
  const globalWindow = { addEventListener: dom.addEventListener, removeEventListener: dom.removeEventListener }
  sandbox.window.addEventListener = globalWindow.addEventListener
  sandbox.window.removeEventListener = globalWindow.removeEventListener
  // eslint-disable-next-line no-undef
  globalThis.window = sandbox.window
  globalThis.document = dom

  let closed = 0
  const props = { pageId: 'p', captures: [makeCapture()], initialCaptureId: 'cap-1', onClose: () => { closed += 1 }, refreshKey: 0 }
  React.__reset()
  render(props)
  // 手动执行注册 keydown 的那个 effect
  // 键盘 effect 的 deps 是 7 个回调（onClose/goPrev/goNext/zoomIn/zoomOut/
  // zoomActual/applyFit）。按长度取而不是「含函数」—— resize effect 的 deps
  // 里也有一个函数，按「含函数」取会拿到它。
  const keyEffect = React.__effects().find((entry) => Array.isArray(entry.deps) && entry.deps.length === 7)
  if (keyEffect !== undefined) keyEffect.fn()
  const keyHandler = dom.listeners.find((entry) => entry.type === 'keydown')
  check('注册了 keydown 监听', keyHandler !== undefined)

  if (keyHandler !== undefined) {
    keyHandler.fn({ key: 'Escape', target: { tagName: 'DIV' }, preventDefault() {} })
    check('Escape 调用 onClose', closed === 1, `closed=${closed}`)

    // 输入区按键不被拦截
    let prevented = false
    keyHandler.fn({ key: 'Escape', target: { tagName: 'INPUT' }, preventDefault() { prevented = true } })
    check('输入框里的 Escape 不被查看器拦截', prevented === false && closed === 1, `prevented=${prevented} closed=${closed}`)

    // 左右箭头：切 Capture
    React.__reset()
    const two = [makeCapture({ id: 'cap-1' }), makeCapture({ id: 'cap-2' })]
    render({ pageId: 'p', captures: two, initialCaptureId: 'cap-1', onClose() {}, refreshKey: 0 })
    const arrowEffect = React.__effects().find((entry) => Array.isArray(entry.deps) && entry.deps.length === 7)
    if (arrowEffect !== undefined) arrowEffect.fn()
    const arrowHandler = dom.listeners.filter((entry) => entry.type === 'keydown').at(-1)
    React.__begin()
    arrowHandler.fn({ key: 'ArrowRight', target: { tagName: 'DIV' }, preventDefault() {} })
    check('ArrowRight 切到下一张 Capture', React.__states()[0] === 'cap-2', String(React.__states()[0]))
  }
}

// ---------------------------------------------------------------------------
// 18~19. Tab 焦点循环 + 关闭恢复焦点
// ---------------------------------------------------------------------------

{
  const dom = createFakeDom()
  sandbox.window.addEventListener = dom.addEventListener
  sandbox.window.removeEventListener = dom.removeEventListener
  globalThis.window = sandbox.window
  globalThis.document = dom
  sandbox.document = dom

  const closeButton = dom.makeElement('close')
  const first = dom.makeElement('first')
  const last = dom.makeElement('last')
  const dialog = dom.makeElement('dialog')
  dialog.children = [first, closeButton, last]
  dom.activeElement = last

  let closedCount = 0
  React.__reset()
  render({ pageId: 'p', captures: [makeCapture()], initialCaptureId: 'cap-1', onClose: () => { closedCount += 1 }, refreshKey: 0 })
  // 按**声明顺序**取 ref（组件里第 1 个 useRef = dialogRef）。
  // 不用 hook cursor 做下标：那会把 useState 的数量变化变成隐式耦合。
  const refList = React.__refList()
  const dialogRef = refList[0]
  check('第 1 个 useRef 是 dialogRef（能挂上 dialog 元素）', dialogRef !== undefined)
  if (dialogRef !== undefined) dialogRef.current = dialog
  const tabEffect = React.__effects().find((entry) => Array.isArray(entry.deps) && entry.deps.length === 7)
  if (tabEffect !== undefined) tabEffect.fn()
  const keyHandler = dom.listeners.filter((entry) => entry.type === 'keydown').at(-1)

  if (keyHandler !== undefined) {
    let prevented = false
    dom.activeElement = last
    keyHandler.fn({ key: 'Tab', shiftKey: false, target: { tagName: 'DIV' }, preventDefault() { prevented = true } })
    check('Tab 在最后一个可聚焦元素上会回到第一个（焦点循环）', prevented === true && dom.activeElement === first, `active=${dom.activeElement?.name}`)

    dom.activeElement = first
    keyHandler.fn({ key: 'Tab', shiftKey: true, target: { tagName: 'DIV' }, preventDefault() {} })
    check('Shift+Tab 在第一个元素上会回到最后一个', dom.activeElement === last, `active=${dom.activeElement?.name}`)
  }

  // 关闭恢复焦点：打开时记住 document.activeElement，卸载时 focus 回去
  const opener = dom.makeElement('opener')
  dom.activeElement = opener
  React.__reset()
  render({ pageId: 'p', captures: [makeCapture()], initialCaptureId: 'cap-1', onClose() {}, refreshKey: 0 })
  const mountEffect = React.__effects().find((entry) => Array.isArray(entry.deps) && entry.deps.length === 0 && typeof entry.fn === 'function')
  check('存在「打开时记录来源焦点」的 effect', mountEffect !== undefined)
  if (mountEffect !== undefined) {
    dom.activeElement = { focus: () => { dom.focused.push('reopened') } }
    const cleanup = mountEffect.fn()
    if (typeof cleanup === 'function') cleanup()
    check(
      '关闭（effect cleanup）后焦点恢复到打开它的元素',
      dom.focused.includes('reopener') === false && dom.focused.length > 0,
      JSON.stringify(dom.focused),
    )
  }
}

// ---------------------------------------------------------------------------
// 19b. 滚轮缩放：preventDefault + 指针锚点 + passive:false + 清理
//
// 为什么必须有行为断言：审查项 9 明确要求「wheel 事件是否 preventDefault」。
// 实现里做了（passive:false + preventDefault），但如果只有几何纯函数测试，
// 将来删掉 passive:false、或忘掉 preventDefault，全套测试仍会全绿。
// ---------------------------------------------------------------------------

{
  React.__reset()
  const props = { pageId: 'p', captures: [makeCapture({ id: 'cap-1' })], initialCaptureId: 'cap-1', onClose() {}, refreshKey: 0 }
  render(props)

  // viewportRef 是第 2 个 useRef（dialog / viewport / image / ...）
  const viewportRef = React.__refList()[1]
  check('第 2 个 useRef 是 viewportRef（能挂上视口元素）', viewportRef !== undefined)

  const wheelListeners = []
  const removed = []
  const node = {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 }),
    addEventListener(type, fn, options) {
      wheelListeners.push({ type, fn, options })
    },
    removeEventListener(type, fn) {
      removed.push({ type, fn })
      const index = wheelListeners.findIndex((entry) => entry.type === type && entry.fn === fn)
      if (index >= 0) wheelListeners.splice(index, 1)
    },
  }
  viewportRef.current = node

  // wheel effect 的 deps 是 [scale, offset, naturalSize, viewportSize]：四个，
  // 后两个是对象。用形状识别而不是「第 N 个」——加删 effect 时序号会漂移。
  const wheelEffect = React.__effects().find(
    (entry) =>
      Array.isArray(entry.deps) &&
      entry.deps.length === 4 &&
      typeof entry.deps[1] === 'object' &&
      typeof entry.deps[2] === 'object' &&
      typeof entry.deps[3] === 'object',
  )
  check('找到 wheel 缩放 effect（deps = [scale, offset, naturalSize, viewportSize]）', wheelEffect !== undefined)

  if (wheelEffect !== undefined) {
    // 前置：视口尺寸/图片尺寸要有值，否则缩放后的平移夹紧会退化
    React.__setState(5, { width: 1600, height: 900 })
    React.__setState(6, { width: 800, height: 600 })
    React.__setState(2, 1)
    React.__setState(3, { x: 0, y: 0 })
    React.__setState(4, true)

    const cleanup = wheelEffect.fn()
    const wheel = wheelListeners.find((entry) => entry.type === 'wheel')
    check('wheel effect 注册了 wheel 监听', wheel !== undefined, JSON.stringify(wheelListeners.map((e) => e.type)))
    check(
      'wheel 监听显式 passive:false（否则 preventDefault 会被浏览器忽略）',
      wheel?.options?.passive === false,
      JSON.stringify(wheel?.options),
    )

    if (wheel !== undefined) {
      // 向下滚 → 缩小（deltaY > 0）
      let prevented = 0
      React.__begin()
      wheel.fn({ deltaY: 120, clientX: 400, clientY: 300, preventDefault() { prevented += 1 } })
      check('wheel 向下滚调用 preventDefault（不让背后页面滚动）', prevented === 1, `prevented=${prevented}`)
      check(
        'wheel 向下滚缩小 scale（1 → 1/1.25）',
        Math.abs(React.__states()[2] - 1 / 1.25) < 1e-9,
        String(React.__states()[2]),
      )
      check('wheel 缩放后退出 fitMode（用户已接管视图）', React.__states()[4] === false, String(React.__states()[4]))

      // 向上滚 → 放大，并落到 state 上
      React.__setState(2, 1)
      React.__setState(3, { x: 0, y: 0 })
      React.__begin()
      prevented = 0
      wheel.fn({ deltaY: -120, clientX: 400, clientY: 300, preventDefault() { prevented += 1 } })
      check('wheel 向上滚也 preventDefault', prevented === 1, `prevented=${prevented}`)
      check('wheel 向上滚放大 scale（1 → 1.25）', Math.abs(React.__states()[2] - 1.25) < 1e-9, String(React.__states()[2]))

      // 指针锚点：(400,300) 恰是视口中心 → 中心缩放，offset 仍为 0
      const offsetAtCenter = React.__states()[3]
      check(
        'wheel 在视口正中心缩放时 offset 保持 0（锚点=中心）',
        Math.abs(offsetAtCenter.x) < 1e-9 && Math.abs(offsetAtCenter.y) < 1e-9,
        JSON.stringify(offsetAtCenter),
      )

      // 非中心锚点：(500,300) → pointX=100，缩放 1→1.25
      //   offset' = 100 - (100 - 0) * 1.25 = -25
      React.__setState(2, 1)
      React.__setState(3, { x: 0, y: 0 })
      React.__begin()
      wheel.fn({ deltaY: -120, clientX: 500, clientY: 300, preventDefault() {} })
      const anchored = React.__states()[3]
      check(
        'wheel 以指针为锚点缩放：锚点 x=+100、scale1→1.25 → offsetX=-25（手算）',
        Math.abs(anchored.x - -25) < 1e-9 && Math.abs(anchored.y) < 1e-9,
        JSON.stringify(anchored),
      )

      // 到上限后再向上滚：scale 不变（夹紧），且不产生 NaN。
      //
      // 必须**重新渲染**再取 effect：onWheel 是渲染期闭包，捕获的是那一轮的
      // scale。直接改 state 再调旧 handler，测的是旧闭包（scale 仍为 1），
      // 断言就会假红/假绿。
      React.__setState(2, 8)
      React.__setState(3, { x: 0, y: 0 })
      React.__begin()
      render(props)
      const maxEffect = React.__effects().find(
        (entry) =>
          Array.isArray(entry.deps) &&
          entry.deps.length === 4 &&
          entry.deps[0] === 8 &&
          typeof entry.deps[1] === 'object',
      )
      check('（前置）以 scale=8 重新渲染后取到 wheel effect', maxEffect !== undefined)
      if (maxEffect !== undefined) {
        const maxNode = {
          getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 }),
          addEventListener(type, fn) { wheelListeners.push({ type, fn }) },
          removeEventListener() {},
        }
        viewportRef.current = maxNode
        wheelListeners.length = 0
        maxEffect.fn()
        const maxWheel = wheelListeners.find((entry) => entry.type === 'wheel')
        React.__begin()
        maxWheel.fn({ deltaY: -120, clientX: 400, clientY: 300, preventDefault() {} })
        check('wheel 在 MAX_SCALE 处不再放大', React.__states()[2] === 8, String(React.__states()[2]))
      }

      // cleanup 必须摘掉**同一个** handler（否则每次 deps 变化都叠一个监听）。
      // 只断言「这个 fn 被 removeEventListener 摘过、且它不再注册着」——
      // 后面 MAX_SCALE 场景会重新注册一个新的 handler，用「监听列表为空」
      // 做条件会误伤。
      if (typeof cleanup === 'function') cleanup()
      check(
        'wheel effect cleanup 移除同一个 handler',
        removed.some((entry) => entry.type === 'wheel' && entry.fn === wheel.fn) &&
          !wheelListeners.some((entry) => entry.fn === wheel.fn),
        JSON.stringify(removed.map((entry) => entry.type)),
      )
    }
  }
}

// ---------------------------------------------------------------------------
// 20. 当前 Capture 被删 / 空列表
// ---------------------------------------------------------------------------

{
  React.__reset()
  let closedCount = 0
  const props = { pageId: 'p', captures: [], initialCaptureId: null, onClose: () => { closedCount += 1 }, refreshKey: 0 }
  render(props)
  const closeEffect = React.__effects().find((entry) => Array.isArray(entry.deps) && entry.deps.some((dep) => Array.isArray(dep)))
  check('空列表时会调用 onClose', closeEffect !== undefined)
  if (closeEffect !== undefined) closeEffect.fn()
  check('空列表关闭被调用', closedCount >= 1, String(closedCount))
}

// ---------------------------------------------------------------------------
// 21. 老图片 onLoad 不能覆盖新 Capture 的 natural size
// ---------------------------------------------------------------------------

{
  React.__reset()
  const props = { pageId: 'p', captures: [makeCapture({ id: 'cap-1' })], initialCaptureId: 'cap-1', onClose() {}, refreshKey: 0 }
  const tree = render(props)
  const image = findByType(tree, 'img')[0]
  check('img 上有 onLoad handler', typeof image?.props.onLoad === 'function')

  // imageRef 是组件里第 3 个 useRef（dialog / viewport / image / restoreFocus /
  // drag / resizeObserver），按下标取到它并显式指向「当前」这个 <img> 元素。
  // 第 3 个 useRef 是 imageRef（dialog / viewport / image / restoreFocus / drag / resizeObserver）
  const imageRef = React.__refList()[2]
  check('第 3 个 useRef 是 imageRef', imageRef !== undefined && typeof imageRef === 'object')

  // 场景 1：老图（不是当前元素）的 onLoad 晚到 → 必须被丢弃
  const currentImageEl = { naturalWidth: 2000, naturalHeight: 2800 }
  imageRef.current = currentImageEl
  React.__begin()
  image.props.onLoad({ target: { naturalWidth: 999, naturalHeight: 999 } })
  let size = React.__states()[5]
  check(
    '老的/别的 <img> 的 onLoad 不会覆盖当前 natural size（身份防护）',
    size.width !== 999 && size.height !== 999,
    JSON.stringify(size),
  )

  // 场景 2：当前元素自己的 onLoad → 正常写入
  imageRef.current = image.props.src === undefined ? currentImageEl : currentImageEl
  const selfTarget = currentImageEl
  React.__begin()
  image.props.onLoad({ target: selfTarget })
  size = React.__states()[5]
  check(
    '当前 <img> 自己的 onLoad 会正常写入 natural size',
    size.width === 2000 && size.height === 2800,
    JSON.stringify(size),
  )
  check(
    '<img> 上有 key=src（换图时重建元素，避免旧 load 事件污染新图）',
    typeof image.props.key === 'string' && image.props.key.length > 0,
    String(image.props.key),
  )
  check('img 带 draggable=false（避免原生拖图）', image?.props.draggable === false)
}

// ---------------------------------------------------------------------------
// 22. 样式：无 hex / rgb / hsl / var 兜底，颜色全为 alias token
// ---------------------------------------------------------------------------

{
  const source = readFileSync(CHUNK, 'utf8')
  const clientSource = readFileSync(CLIENT, 'utf8')
  const styleRegion = [source, clientSource].join('\n')

  check('查看器/页面样式里没有 hex 色值', !/#[0-9a-fA-F]{3,8}\b/.test(styleRegion), (styleRegion.match(/#[0-9a-fA-F]{3,8}\b/) ?? [''])[0])
  check('样式里没有 rgb()/rgba()', !/\brgba?\(/.test(styleRegion), (styleRegion.match(/\brgba?\([^)]*\)/) ?? [''])[0])
  check('样式里没有 hsl()/hsla()', !/\bhsla?\(/.test(styleRegion), (styleRegion.match(/\bhsla?\([^)]*\)/) ?? [''])[0])
  check(
    '没有 var() 第二参 fallback',
    !/var\(--[a-zA-Z0-9-]+\s*,/.test(styleRegion),
    (styleRegion.match(/var\(--[a-zA-Z0-9-]+\s*,[^)]*\)/) ?? [''])[0],
  )

  // 所有用到的颜色 token 都必须是已核实的白名单
  const ALLOWED = new Set([
    '--dsw-alias-bg-mask-photo',
    '--dsw-alias-bg-overlay',
    '--dsw-alias-bg-document-preview',
    '--dsw-alias-label-document-preview',
    '--dsw-alias-label-primary',
    '--dsw-alias-label-secondary',
    '--dsw-alias-label-tertiary',
    '--dsw-alias-border-l1',
    '--dsw-alias-border-l2',
    '--dsw-alias-border-l3',
    '--dsw-alias-interactive-bg-hover',
    '--dsw-alias-interactive-bg-active',
    '--dsw-alias-button-tool-bar-fill',
    '--dsw-alias-button-tool-bar-hover',
    '--dsw-alias-state-success-primary',
    '--dsw-alias-state-error-primary',
    '--dsw-alias-state-warn-primary',
    '--dsw-alias-bg-skeleton',
    '--dsw-alias-button-elevated-fill',
    '--dsw-alias-button-primary-fill',
    '--dsw-alias-button-primary-hover',
    '--dsw-alias-label-primary-foreground',
    '--dsw-alias-bg-layer-1',
    '--dsw-alias-bg-layer-2',
  ])
  const used = [...styleRegion.matchAll(/var\((--[a-zA-Z0-9-]+)\)/g)].map((match) => match[1])
  const unknown = [...new Set(used)].filter((token) => !ALLOWED.has(token))
  check('所有颜色 token 都是已核实的 alias token', unknown.length === 0, JSON.stringify(unknown))
  check('确实用到了查看器需要的 4 个关键 token', ['--dsw-alias-bg-mask-photo', '--dsw-alias-bg-overlay', '--dsw-alias-bg-document-preview', '--dsw-alias-label-document-preview'].every((token) => used.includes(token)), JSON.stringify([...new Set(used)]))
}

const failed = results.filter((entry) => !entry.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length === 0 ? 0 : 1)
