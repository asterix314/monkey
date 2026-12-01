// 错题本插件 · 页面内图片查看器（浏览器 chunk 模块）
//
// 为什么是**页内模态**而不是新窗口/新标签/Page 卡内联展开：
//  · 新窗口脱离主题与登录态，还要处理弹窗拦截；
//  · 卡内联展开会把卡片撑得极高，展开另一张时用户要重新滚动找位置；
//  · 模态只有一份状态，同一时刻只可能有一个查看器。
//
// 这个模块负责：
//  · 缩放（按钮 / 滚轮，以指针为锚点）、平移（拖动，带边界夹紧）、
//    适应窗口、100%、重置；
//  · 同 Page 内 Capture 的上/下导航（**不跨 Capture 串图**：每一张都用自己的
//    displayImage）；
//  · 原件 / 标准化图切换（不可用时显示原件并给出明确回退提示）；
//  · 焦点陷阱、Escape 关闭、关闭后焦点恢复。
//
// 明确**不做**（属于 6C）：四角编辑、旋转、裁剪、重做。「重置」在这里只重置
// **视图**（缩放与平移），不是重置 transform —— 这两个语义混在一起会让用户
// 以为点一下就把处理结果清掉了。
//
// 加载方式：`window.__ModuleLoader__.load({id, chunk, factory})`，
// 由 client.js 通过 `require.async('./client.image-viewer.js')` 在首次打开时加载。

window.__ModuleLoader__.load({
  id: 'dsh-wrongbook',
  chunk: 'client.image-viewer.js',
  factory(require) {
    const React = require('react')

    const MIN_SCALE = 0.1
    const MAX_SCALE = 8
    const ZOOM_STEP = 1.25

    /**
     * 把缩放值夹到 [MIN_SCALE, MAX_SCALE]。
     *
     * 非有限值（NaN / Infinity / 字符串）一律回落 1：宁可显示 100%，也不要
     * 让 transform: scale(NaN) 把整张图变成一个不可见的 0 尺寸元素。
     *
     * @param {number} value 期望的缩放
     * @returns {number} 合法缩放
     */
    function clampScale(value) {
      const numeric = Number(value)
      if (!Number.isFinite(numeric)) return 1
      return Math.min(MAX_SCALE, Math.max(MIN_SCALE, numeric))
    }

    /**
     * 以某个视口点为锚点缩放：该点下方对应的图像内容保持不动。
     *
     * 推导：图像以视口中心为原点、经过 translate(offset) 与 scale(s)。
     * 屏幕上某点 p 对应的图像坐标是 (p - center - offset) / s。
     * 缩放后要让同一图像坐标仍落在 p 上：
     *   offset' = p - center - ((p - center - offset) / s) * s'
     *
     * 这里传入的 pointX/pointY 已经是**相对视口中心**的坐标，offsetX/offsetY
     * 也是相对中心，所以公式化简成：
     *   offset' = point - (point - offset) * (s' / s)
     *
     * @param {{scale: number, offsetX: number, offsetY: number, nextScale: number, pointX: number, pointY: number}} input 参数
     * @returns {{scale: number, offsetX: number, offsetY: number}} 新视图
     */
    function zoomAroundPoint({ scale, offsetX, offsetY, nextScale, pointX, pointY }) {
      const current = clampScale(scale)
      const next = clampScale(nextScale)
      // 缩放没有实际变化时不要动 offset：否则边界夹紧会把画面「推」一下
      if (next === current) return { scale: current, offsetX, offsetY }
      const ratio = next / current
      return {
        scale: next,
        offsetX: pointX - (pointX - offsetX) * ratio,
        offsetY: pointY - (pointY - offsetY) * ratio,
      }
    }

    /**
     * 夹紧平移量，保证图片不会被拖出可视区域。
     *
     * 规则（与规划 §C5 一致）：
     *  · 缩放后图片在该轴上**小于**视口 → 该轴居中（offset 必须为 0）；
     *  · 大于视口 → offset 限制在 ±(scaledSize - viewportSize)/2，
     *    也就是「最多拖到边缘对齐」，不会露白过半张图。
     *
     * @param {{offsetX: number, offsetY: number, scaledWidth: number, scaledHeight: number, viewportWidth: number, viewportHeight: number}} input 参数
     * @returns {{offsetX: number, offsetY: number}} 夹紧后的偏移
     */
    function clampPan({ offsetX, offsetY, scaledWidth, scaledHeight, viewportWidth, viewportHeight }) {
      function clampAxis(offset, scaled, viewport) {
        const finiteOffset = Number.isFinite(offset) ? offset : 0
        // 视口尺寸未知（还没测量）时不做夹紧：把 offset 归零会让刚设置的
        // 缩放锚点在布局完成的瞬间跳一下。
        if (!Number.isFinite(scaled) || !Number.isFinite(viewport) || viewport <= 0) return finiteOffset
        const limit = (scaled - viewport) / 2
        if (limit <= 0) return 0
        return Math.min(limit, Math.max(-limit, finiteOffset))
      }
      return {
        offsetX: clampAxis(offsetX, scaledWidth, viewportWidth),
        offsetY: clampAxis(offsetY, scaledHeight, viewportHeight),
      }
    }

    /** 计算「适应窗口」的缩放：不限制放大上限（小图也要能看清），但结果仍夹到 [0.1, 8]。 */
    function fitScale(naturalWidth, naturalHeight, viewportWidth, viewportHeight) {
      if (
        !Number.isFinite(naturalWidth) ||
        !Number.isFinite(naturalHeight) ||
        !Number.isFinite(viewportWidth) ||
        !Number.isFinite(viewportHeight) ||
        naturalWidth <= 0 ||
        naturalHeight <= 0 ||
        viewportWidth <= 0 ||
        viewportHeight <= 0
      ) {
        return 1
      }
      return clampScale(Math.min(viewportWidth / naturalWidth, viewportHeight / naturalHeight))
    }

    /** 可聚焦元素（焦点陷阱用）。 */
    const FOCUSABLE_SELECTOR = [
      'button:not([disabled])',
      '[href]',
      'input:not([disabled])',
      'select:not([disabled])',
      'textarea:not([disabled])',
      '[tabindex]:not([tabindex="-1"])',
    ].join(',')

    /** 按键是否发生在「正在输入」的元素上（这些按键不能被查看器吞掉）。 */
    function isTypingTarget(target) {
      if (target === null || target === undefined) return false
      const tag = typeof target.tagName === 'string' ? target.tagName.toLowerCase() : ''
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return true
      if (target.isContentEditable === true) return true
      return false
    }

    /**
     * 造 ImageViewerModal 组件。
     *
     * 数据源只有一份：调用方传进来的 `captures`（已经是最新详情）。
     * 刻意**不接受** onRequestDetail：两套数据源（父级的 detail 与查看器自己
     * 拉的）迟早会不一致，而「查看器显示的图与图库不一致」是这一轮最不能
     * 接受的缺陷。
     *
     * @param {any} ReactImpl React 实现（注入以便测试用替身）
     * @param {{SafeImage: Function, chooseCaptureImage: Function}} deps 依赖
     * @returns {Function} 组件
     */
    function createImageViewer(ReactImpl, { SafeImage, chooseCaptureImage }) {
      const h = ReactImpl.createElement

      function ImageViewerModal(props) {
        const { pageId, captures, initialCaptureId, onClose, refreshKey = 0 } = props
        const list = Array.isArray(captures) ? captures : []

        // 初始 Capture：调用方指定的那个（不是永远第一张）。指定值不在列表里时
        // 回退第一张 —— 直接崩溃或显示空白都会让用户以为「查看大图坏了」。
        const [currentCaptureId, setCurrentCaptureId] = ReactImpl.useState(() => {
          if (typeof initialCaptureId === 'string' && list.some((item) => item.id === initialCaptureId)) {
            return initialCaptureId
          }
          return list.length > 0 ? list[0].id : null
        })
        const [requestedView, setRequestedView] = ReactImpl.useState('auto')
        const [scale, setScale] = ReactImpl.useState(1)
        const [offset, setOffset] = ReactImpl.useState({ x: 0, y: 0 })
        const [fitMode, setFitMode] = ReactImpl.useState(true)
        const [naturalSize, setNaturalSize] = ReactImpl.useState({ width: 0, height: 0 })
        const [viewportSize, setViewportSize] = ReactImpl.useState({ width: 0, height: 0 })
        const [imageError, setImageError] = ReactImpl.useState(null)
        const [loading, setLoading] = ReactImpl.useState(true)
        const [drag, setDrag] = ReactImpl.useState(null)
        const [notice, setNotice] = ReactImpl.useState(null)

        const dialogRef = ReactImpl.useRef(null)
        const viewportRef = ReactImpl.useRef(null)
        const imageRef = ReactImpl.useRef(null)
        const restoreFocusRef = ReactImpl.useRef(null)
        const dragRef = ReactImpl.useRef(null)
        const resizeObserverRef = ReactImpl.useRef(null)
        const index = list.findIndex((item) => item.id === currentCaptureId)
        const current = index >= 0 ? list[index] : list[0] ?? null
        const selection = current === null
          ? null
          : chooseCaptureImage(current, { view: requestedView })

        /** 当前图片的 URL；没有 Capture 时为空串。 */
        const imageSrc = selection === null ? '' : selection.src

        // ---- 尺寸测量 ----
        const measureViewport = ReactImpl.useCallback(() => {
          const node = viewportRef.current
          if (node === null || node === undefined) return
          const rect = node.getBoundingClientRect ? node.getBoundingClientRect() : null
          const width = rect === null ? Number(node.clientWidth) : Number(rect.width)
          const height = rect === null ? Number(node.clientHeight) : Number(rect.height)
          if (!Number.isFinite(width) || !Number.isFinite(height)) return
          setViewportSize({ width, height })
        }, [])

        // ---- 打开：记住来源焦点、聚焦关闭按钮 ----
        ReactImpl.useEffect(() => {
          if (typeof document !== 'undefined' && document.activeElement) {
            restoreFocusRef.current = document.activeElement
          }
          // 优先聚焦关闭按钮：读屏会立刻读出「关闭」，
          // 用户按一次 Tab 就能到工具条。
          const dialog = dialogRef.current
          if (dialog !== null && dialog !== undefined) {
            const closeButton = dialog.querySelector ? dialog.querySelector('[data-wb-viewer-close]') : null
            if (closeButton !== null && typeof closeButton.focus === 'function') closeButton.focus()
            else if (typeof dialog.focus === 'function') dialog.focus()
          }
          return () => {
            // 关闭后焦点回到打开它的按钮：否则焦点会掉到 body，
            // 键盘用户要重新从页面顶部 Tab 一遍
            const target = restoreFocusRef.current
            restoreFocusRef.current = null
            if (target !== null && typeof target.focus === 'function') target.focus()
          }
        }, [])

        // ---- ResizeObserver：视口变化后重新计算适应比例 ----
        ReactImpl.useEffect(() => {
          measureViewport()
          const node = viewportRef.current
          if (node === null || node === undefined) return undefined
          if (typeof ResizeObserver !== 'function') {
            // 没有 ResizeObserver（老浏览器/测试）：至少窗口大小变化时补一次
            if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
              window.addEventListener('resize', measureViewport)
              return () => window.removeEventListener('resize', measureViewport)
            }
            return undefined
          }
          const observer = new ResizeObserver(() => measureViewport())
          observer.observe(node)
          resizeObserverRef.current = observer
          return () => {
            resizeObserverRef.current = null
            if (typeof observer.disconnect === 'function') observer.disconnect()
          }
        }, [measureViewport])

        // ---- 切换 Capture / 切换原图与标准化图：重置视图 ----
        //
        // 换 Capture 时**保留** requestedView（用户选了「原件」就该一直是原件），
        // 但一定要重置缩放/平移/错误/尺寸：不同照片的尺寸完全不同，沿用旧
        // offset 会让新图莫名其妙地偏在角落。
        ReactImpl.useEffect(() => {
          setFitMode(true)
          setScale(1)
          setOffset({ x: 0, y: 0 })
          setNaturalSize({ width: 0, height: 0 })
          setImageError(null)
          setLoading(true)
          setDrag(null)
          dragRef.current = null
        }, [currentCaptureId, imageSrc])

        // ---- captures 刷新：把回退提示同步成最新状态 ----
        ReactImpl.useEffect(() => {
          if (selection === null) return
          setNotice(selection.notice)
        }, [refreshKey, imageSrc, selection === null ? null : selection.notice])

        // ---- 兜底：当前 Capture 被新详情删掉 → 回退第一张；列表空了 → 关闭 ----
        ReactImpl.useEffect(() => {
          if (list.length === 0) {
            if (typeof onClose === 'function') onClose()
            return
          }
          if (currentCaptureId === null || !list.some((item) => item.id === currentCaptureId)) {
            setCurrentCaptureId(list[0].id)
          }
        }, [list, currentCaptureId, onClose])

        // ---- 几何辅助（都基于当前 state 的实时值）----

        /** 把新的缩放/偏移落到 state 上（同时退出「适应」模式）。 */
        const applyView = ReactImpl.useCallback((nextScale, nextOffset, { fit = false } = {}) => {
          setFitMode(fit)
          setScale(nextScale)
          setOffset(nextOffset)
        }, [])

        /**
         * 适应窗口。
         *
         * 自然尺寸未知时（图片还没 onLoad）退化成 scale=1 并把偏移归零，
         * 这样按钮点了**一定有反馈**，不会看起来没反应。
         */
        const applyFit = ReactImpl.useCallback(() => {
          const next = fitScale(
            naturalSize.width,
            naturalSize.height,
            viewportSize.width,
            viewportSize.height,
          )
          const scaledWidth = naturalSize.width * next
          const scaledHeight = naturalSize.height * next
          const clamped = clampPan({
            offsetX: 0,
            offsetY: 0,
            scaledWidth,
            scaledHeight,
            viewportWidth: viewportSize.width,
            viewportHeight: viewportSize.height,
          })
          applyView(next, clamped, { fit: true })
        }, [naturalSize, viewportSize, applyView])

        /** 缩放且保持屏幕中心为锚点（按钮缩放走这条路）。 */
        const zoomTo = ReactImpl.useCallback((nextScale) => {
          const next = clampScale(nextScale)
          const zoomed = zoomAroundPoint({
            scale,
            offsetX: offset.x,
            offsetY: offset.y,
            nextScale: next,
            // 屏幕中心作为锚点：相对中心的坐标就是 (0, 0)
            pointX: 0,
            pointY: 0,
          })
          const clamped = clampPan({
            offsetX: zoomed.offsetX,
            offsetY: zoomed.offsetY,
            scaledWidth: naturalSize.width * next,
            scaledHeight: naturalSize.height * next,
            viewportWidth: viewportSize.width,
            viewportHeight: viewportSize.height,
          })
          setFitMode(false)
          setScale(next)
          setOffset({ x: clamped.offsetX, y: clamped.offsetY })
        }, [scale, offset, naturalSize, viewportSize])

        const zoomIn = ReactImpl.useCallback(() => zoomTo(scale * ZOOM_STEP), [scale, zoomTo])
        const zoomOut = ReactImpl.useCallback(() => zoomTo(scale / ZOOM_STEP), [scale, zoomTo])

        /** 100%：scale=1、对焦到中心。 */
        const zoomActual = ReactImpl.useCallback(() => {
          const clamped = clampPan({
            offsetX: 0,
            offsetY: 0,
            scaledWidth: naturalSize.width,
            scaledHeight: naturalSize.height,
            viewportWidth: viewportSize.width,
            viewportHeight: viewportSize.height,
          })
          applyView(1, { x: clamped.offsetX, y: clamped.offsetY })
        }, [naturalSize, viewportSize, applyView])

        /** 重置：视图回到「自动选图 + 适应窗口 + 无平移」。 */
        const reset = ReactImpl.useCallback(() => {
          setRequestedView('auto')
          applyFit()
        }, [applyFit])

        // ---- 导航（不循环，边界 disabled）----
        const goPrev = ReactImpl.useCallback(() => {
          if (index <= 0) return
          setCurrentCaptureId(list[index - 1].id)
        }, [index, list])

        const goNext = ReactImpl.useCallback(() => {
          if (index < 0 || index >= list.length - 1) return
          setCurrentCaptureId(list[index + 1].id)
        }, [index, list])

        // ---- 键盘 ----
        ReactImpl.useEffect(() => {
          if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
          function onKeyDown(event) {
            // 输入框里的按键一律放行（否则在搜索框里打 f 就变成「适应」）
            if (isTypingTarget(event.target)) return
            const key = event.key
            if (key === 'Escape') {
              event.preventDefault()
              if (typeof onClose === 'function') onClose()
              return
            }
            if (key === 'ArrowLeft') {
              event.preventDefault()
              goPrev()
              return
            }
            if (key === 'ArrowRight') {
              event.preventDefault()
              goNext()
              return
            }
            if (key === '+' || key === '=') {
              event.preventDefault()
              zoomIn()
              return
            }
            if (key === '-') {
              event.preventDefault()
              zoomOut()
              return
            }
            if (key === '0') {
              event.preventDefault()
              zoomActual()
              return
            }
            if (key === 'f' || key === 'F') {
              event.preventDefault()
              applyFit()
              return
            }
            if (key === 'o' || key === 'O') {
              event.preventDefault()
              setRequestedView('original')
              return
            }
            if (key === 's' || key === 'S') {
              event.preventDefault()
              setRequestedView('standardized')
              return
            }
            // Tab / Shift+Tab：焦点循环限制在模态内
            if (key === 'Tab') {
              const dialog = dialogRef.current
              if (dialog === null || dialog === undefined || typeof dialog.querySelectorAll !== 'function') return
              const focusables = Array.from(dialog.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
                (node) => node !== null && node !== undefined && node.tabIndex !== -1,
              )
              if (focusables.length === 0) return
              const first = focusables[0]
              const last = focusables[focusables.length - 1]
              const active = typeof document !== 'undefined' ? document.activeElement : null
              if (event.shiftKey) {
                if (active === first || !focusables.includes(active)) {
                  event.preventDefault()
                  last.focus()
                }
              } else if (active === last || !focusables.includes(active)) {
                event.preventDefault()
                first.focus()
              }
            }
          }
          window.addEventListener('keydown', onKeyDown)
          return () => window.removeEventListener('keydown', onKeyDown)
        }, [onClose, goPrev, goNext, zoomIn, zoomOut, zoomActual, applyFit])

        // ---- 滚轮缩放（以指针为锚点），并阻止页面滚动 ----
        ReactImpl.useEffect(() => {
          const node = viewportRef.current
          if (node === null || node === undefined || typeof node.addEventListener !== 'function') return undefined
          function onWheel(event) {
            // 查看器内**任何** wheel 都不该滚动背后的页面：
            // 图片正在放大缩小时，背后的页面同时滚动是最让人困惑的体验。
            if (typeof event.preventDefault === 'function') event.preventDefault()
            const direction = event.deltaY > 0 ? -1 : 1
            const next = clampScale(direction > 0 ? scale * ZOOM_STEP : scale / ZOOM_STEP)
            if (next === scale) return
            const rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null
            const centerX = rect === null ? 0 : rect.left + rect.width / 2
            const centerY = rect === null ? 0 : rect.top + rect.height / 2
            const pointX = Number(event.clientX) - centerX
            const pointY = Number(event.clientY) - centerY
            const zoomed = zoomAroundPoint({
              scale,
              offsetX: offset.x,
              offsetY: offset.y,
              nextScale: next,
              pointX: Number.isFinite(pointX) ? pointX : 0,
              pointY: Number.isFinite(pointY) ? pointY : 0,
            })
            const clamped = clampPan({
              offsetX: zoomed.offsetX,
              offsetY: zoomed.offsetY,
              scaledWidth: naturalSize.width * next,
              scaledHeight: naturalSize.height * next,
              viewportWidth: viewportSize.width,
              viewportHeight: viewportSize.height,
            })
            setFitMode(false)
            setScale(next)
            setOffset({ x: clamped.offsetX, y: clamped.offsetY })
          }
          // passive: false 才能 preventDefault（浏览器默认把 wheel 设成 passive）
          node.addEventListener('wheel', onWheel, { passive: false })
          return () => node.removeEventListener('wheel', onWheel)
        }, [scale, offset, naturalSize, viewportSize])

        // ---- 指针拖动 ----
        function onPointerDown(event) {
          // 只响应主键：右键/中键是上下文菜单与自动滚动，不该拖动图片
          if (event.button !== undefined && event.button !== 0) return
          const node = event.currentTarget
          if (node !== null && node !== undefined && typeof node.setPointerCapture === 'function') {
            node.setPointerCapture(event.pointerId)
          }
          const next = {
            pointerId: event.pointerId,
            startX: Number(event.clientX),
            startY: Number(event.clientY),
            originX: offset.x,
            originY: offset.y,
          }
          dragRef.current = next
          setDrag(next)
        }

        function onPointerMove(event) {
          const active = dragRef.current
          if (active === null || active === undefined) return
          if (event.pointerId !== undefined && active.pointerId !== undefined && event.pointerId !== active.pointerId) {
            return
          }
          const deltaX = Number(event.clientX) - active.startX
          const deltaY = Number(event.clientY) - active.startY
          const clamped = clampPan({
            offsetX: active.originX + deltaX,
            offsetY: active.originY + deltaY,
            scaledWidth: naturalSize.width * scale,
            scaledHeight: naturalSize.height * scale,
            viewportWidth: viewportSize.width,
            viewportHeight: viewportSize.height,
          })
          setOffset({ x: clamped.offsetX, y: clamped.offsetY })
        }

        function endDrag() {
          dragRef.current = null
          setDrag(null)
        }

        // ---- 渲染 ----
        const scaledWidth = naturalSize.width * scale
        const scaledHeight = naturalSize.height * scale
        const atMin = scale <= MIN_SCALE + 1e-9
        const atMax = scale >= MAX_SCALE - 1e-9
        const dragActive = drag !== null

        const percentLabel = `${Math.round(scale * 100)}%`

        return h(
          'div',
          { className: 'wb-viewer-backdrop', onClick: (event) => {
            // 点遮罩关；点 dialog 内部不冒泡（dialog 上停止传播）
            if (event.target === event.currentTarget && typeof onClose === 'function') onClose()
          } },
          h(
            'div',
            {
              className: 'wb-viewer-dialog',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-labelledby': 'wb-viewer-title',
              tabIndex: -1,
              ref: dialogRef,
              onClick: (event) => {
                // 内容点击不得关闭（冒到 backdrop 会被当成点遮罩）
                if (typeof event.stopPropagation === 'function') event.stopPropagation()
              },
            },
            h(
              'div',
              { className: 'wb-viewer-header' },
              h(
                'h2',
                { className: 'wb-viewer-title', id: 'wb-viewer-title' },
                current === null ? '查看大图' : current.originalFilename,
              ),
              h('span', { className: 'wb-viewer-status' },
                current === null
                  ? ''
                  : `第 ${index + 1}/${list.length} 张 · ${selection === null ? '' : selection.standardizationStatus}`,
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'wb-viewer-tool wb-viewer-close',
                  'data-wb-viewer-close': 'true',
                  onClick: () => {
                    if (typeof onClose === 'function') onClose()
                  },
                },
                '关闭',
              ),
            ),

            h(
              'div',
              { className: 'wb-viewer-toolbar', role: 'toolbar' },
              h(
                'span',
                { className: 'wb-viewer-tool-group' },
                h(
                  'button',
                  { type: 'button', className: 'wb-viewer-tool', disabled: index <= 0, onClick: goPrev },
                  '上一张',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'wb-viewer-tool',
                    disabled: index < 0 || index >= list.length - 1,
                    onClick: goNext,
                  },
                  '下一张',
                ),
              ),
              h(
                'span',
                { className: 'wb-viewer-tool-group' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: requestedView === 'original' ? 'wb-viewer-tool wb-viewer-tool-active' : 'wb-viewer-tool',
                    onClick: () => setRequestedView('original'),
                  },
                  '原件',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: requestedView === 'standardized' ? 'wb-viewer-tool wb-viewer-tool-active' : 'wb-viewer-tool',
                    // 不 disabled：点了必须有反馈。非 ready 时显示原件 + 明确回退提示，
                    // 静默无响应才是真正的坏体验。
                    'aria-disabled': selection !== null && selection.fallback ? 'true' : undefined,
                    onClick: () => setRequestedView('standardized'),
                  },
                  '标准化图',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: requestedView === 'auto' ? 'wb-viewer-tool wb-viewer-tool-active' : 'wb-viewer-tool',
                    onClick: () => setRequestedView('auto'),
                  },
                  '自动',
                ),
              ),
              h(
                'span',
                { className: 'wb-viewer-tool-group' },
                h(
                  'button',
                  { type: 'button', className: 'wb-viewer-tool', disabled: atMin, onClick: zoomOut },
                  '缩小',
                ),
                h('span', { className: 'wb-viewer-zoom' }, percentLabel),
                h(
                  'button',
                  { type: 'button', className: 'wb-viewer-tool', disabled: atMax, onClick: zoomIn },
                  '放大',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: fitMode ? 'wb-viewer-tool wb-viewer-tool-active' : 'wb-viewer-tool',
                    onClick: applyFit,
                  },
                  '适应',
                ),
                h('button', { type: 'button', className: 'wb-viewer-tool', onClick: zoomActual }, '100%'),
                h('button', { type: 'button', className: 'wb-viewer-tool', onClick: reset }, '重置'),
              ),
            ),

            current === null
              ? h('div', { className: 'wb-viewer-empty' }, '这个页面还没有照片。')
              : h(
                'div',
                {
                  className: 'wb-viewer-viewport',
                  ref: viewportRef,
                  onPointerDown,
                  onPointerMove,
                  onPointerUp: endDrag,
                  onPointerCancel: endDrag,
                  onLostPointerCapture: endDrag,
                  style: { cursor: dragActive ? 'grabbing' : 'grab' },
                },
                imageError !== null
                  ? h('div', { className: 'wb-viewer-error' }, imageError)
                  : h('img', {
                    className: dragActive ? 'wb-viewer-image wb-viewer-image-dragging' : 'wb-viewer-image',
                    ref: imageRef,
                    // key 必须是 URL 本身：换图时让 React **重建** <img>，
                    // 而不是复用同一个元素改 src。复用会让「上一张图的 load
                    // 事件晚到」把新图的 naturalWidth 覆盖成旧图的尺寸 ——
                    // 那会让适应比例算错、图片显示成错误的大小。
                    key: imageSrc,
                    src: imageSrc,
                    alt: current.originalFilename,
                    draggable: false,
                    style: {
                      transform: `translate(-50%, -50%) translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
                    },
                    onLoad: (event) => {
                      const target = event && event.target ? event.target : null
                      if (target === null) return
                      // 身份防护：只有**当前**这个 <img> 元素的 load 才算数。
                      // 配合上面的 key，换图时旧元素已被卸载；即便它的 load
                      // 事件晚到，也会因为不是当前元素而被丢弃。
                      if (imageRef.current !== null && imageRef.current !== target) return
                      const width = Number(target.naturalWidth)
                      const height = Number(target.naturalHeight)
                      setNaturalSize({ width, height })
                      setLoading(false)
                      if (fitMode) {
                        const next = fitScale(width, height, viewportSize.width, viewportSize.height)
                        const scaledW = width * next
                        const scaledH = height * next
                        const clamped = clampPan({
                          offsetX: 0,
                          offsetY: 0,
                          scaledWidth: scaledW,
                          scaledHeight: scaledH,
                          viewportWidth: viewportSize.width,
                          viewportHeight: viewportSize.height,
                        })
                        setScale(next)
                        setOffset({ x: clamped.offsetX, y: clamped.offsetY })
                      }
                    },
                    onError: (event) => {
                      const target = event && event.target ? event.target : null
                      if (target !== null && imageRef.current !== null && imageRef.current !== target) return
                      setLoading(false)
                      setImageError('图片无法加载（可能已被移动或删除）。可关闭查看器后刷新图库。')
                    },
                  }),
                loading && imageError === null ? h('div', { className: 'wb-viewer-status' }, '加载中…') : null,
                notice !== null ? h('div', { className: 'wb-viewer-notice' }, notice) : null,
              ),
          ),
        )
      }

      return ImageViewerModal
    }

    return {
      isPlugin: false,
      createImageViewer,
      clampScale,
      zoomAroundPoint,
      clampPan,
      fitScale,
      isTypingTarget,
      MIN_SCALE,
      MAX_SCALE,
      ZOOM_STEP,
    }
  },
})
