// 错题本插件 · 前端图片工具（浏览器 chunk 模块）
//
// 为什么单独成 chunk，而不是留在 client.js 里：
//  · 查看器（client.image-viewer.js）与轮询控制器都要用到这里的「选哪张图」
//    与「状态徽标」逻辑，写两份必然漂移；
//  · 这些函数是**纯函数**（除了 SafeImage 组件），可以被 VM 单独加载做单元
//    测试，不需要渲染整个页面。
//
// 加载方式必须是 `window.__ModuleLoader__.load({id, chunk, factory})` +
// `require.async('./client.image-utils.js')`：普通 package `exports` 只解决
// 「打包/测试能定位到文件」，浏览器**不会**因为 exports 里多一条就自动加载它。
//
// 这里的所有判断都基于 Host 已经算好的字段：
//  · `capture.displayImage`（source / url / thumbnailUrl）
//  · `capture.standardization`（status / assets）
// 前端**绝不**自己从 asset 列表去推「哪张是最新的」——那一定会和 SQL 的
// 口径分叉，而且会让「最新版本失败时回退旧 ready」这种缺陷重新长出来。

window.__ModuleLoader__.load({
  id: 'dsh-wrongbook',
  chunk: 'client.image-utils.js',
  factory(require) {
    const React = require('react')

    /**
     * 带「加载失败」可见反馈的图片。
     *
     * 与 client.js 里那份是同一个实现（两边都保留一份**短**实现，而不是让
     * 主页面先渲染一个占位再切换：切换会让已加载好的图片闪一下）。
     * client.js 在工具 chunk 加载完成后会改用这里导出的版本。
     *
     * 为什么必须显式反馈：数据库里有记录不等于文件还在（用户手工移动、
     * Windows 盘掉线）。<img> 加载失败时浏览器只画一个空白框，看起来和
     * 「还在加载」没区别 —— 那就等于把坏引用伪装成成功。
     *
     * @param {object} props src / alt / className / errorClassName / errorText / errorTag / loading
     * @returns {object} React 元素
     */
    function createSafeImageComponent(ReactImpl) {
      const h = ReactImpl.createElement
      function SafeImage(props) {
        const [failed, setFailed] = ReactImpl.useState(false)
        // URL 变了必须重置：同一个组件被复用到另一张图时要重新尝试加载，
        // 否则「上一次失败」会一直粘在位置上（换页/换 Capture 时最明显）。
        ReactImpl.useEffect(() => {
          setFailed(false)
        }, [props.src])

        if (failed) {
          // 缩略图在 <button> 里时调用方传 errorTag='span'：button 的内容模型
          // 只允许 phrasing content，塞 div 是无效 HTML。
          const wrapper = props.errorTag || 'div'
          return h(
            wrapper,
            { className: props.errorClassName || 'wb-img-missing' },
            h('span', { className: 'wb-err' }, props.errorText || '原件无法加载（归档文件可能已被移动或删除）'),
            h('span', { className: 'wb-mono wb-img-url' }, String(props.src || '')),
          )
        }
        return h('img', {
          className: props.className,
          src: props.src,
          alt: props.alt,
          loading: props.loading,
          draggable: false,
          onError: () => setFailed(true),
        })
      }
      return SafeImage
    }

    /** 状态 → 回退提示（只在用户**主动**要看标准化图而不可用时出现）。 */
    const FALLBACK_NOTICE = Object.freeze({
      none: '标准化图尚未生成，当前显示原件。',
      generating: '标准化图正在生成，当前显示原件。',
      failed: '最新标准化失败，当前显示原件；不会回退旧版本。',
      needs_review: '最新标准化结果待复核，当前显示原件。',
    })

    /**
     * 决定查看器里显示哪张图。
     *
     * `view` 三种取值对应三个按钮：
     *  · auto        —— 有 ready 的标准化图就用它，否则原件（默认策略）；
     *  · original    —— 强制原件；
     *  · standardized—— 用户明确要看标准化图；不可用时仍显示原件，
     *                    但必须 `fallback=true` 并给出明确提示，
     *                    **不能静默无响应**（用户会以为按钮坏了）。
     *
     * `notice` 只在 standardized 请求落空时出现：auto 落空是正常策略，
     * 每次都弹一句「当前显示原件」只会变成噪音。
     *
     * @param {object} capture presentCapture 的 Capture
     * @param {{view?: 'auto'|'original'|'standardized'}} [options] 视图
     * @returns {object} {src, source, requestedSource, fallback, notice, standardizationStatus}
     */
    function chooseCaptureImage(capture, { view = 'auto' } = {}) {
      const requestedSource = view === 'original' || view === 'standardized' ? view : 'auto'
      const standardization = (capture && capture.standardization) || {}
      const status = typeof standardization.status === 'string' ? standardization.status : 'none'
      const display = (capture && capture.displayImage) || {}
      const standardizedReady = status === 'ready' && display.source === 'standardized' && typeof display.url === 'string'
      const originalUrl = typeof capture?.originalUrl === 'string' ? capture.originalUrl : ''

      if (requestedSource === 'original') {
        return {
          src: originalUrl,
          source: 'original',
          requestedSource,
          fallback: false,
          // 用户明确要看原件：这不是回退，不需要提示
          notice: null,
          standardizationStatus: status,
        }
      }

      if (standardizedReady) {
        return {
          src: display.url,
          source: 'standardized',
          requestedSource,
          fallback: false,
          notice: null,
          standardizationStatus: status,
        }
      }

      // 走到这里：标准化图不可用（none / generating / failed / needs_review）。
      // 一律显示原件 —— 尤其 failed/needs_review 时**绝不**回退到历史 ready 版本。
      return {
        src: originalUrl,
        source: 'original',
        requestedSource,
        // auto 落到原件是正常路径，不算 fallback；主动请求才算
        fallback: requestedSource === 'standardized',
        notice: requestedSource === 'standardized' ? FALLBACK_NOTICE[status] ?? FALLBACK_NOTICE.none : null,
        standardizationStatus: status,
      }
    }

    /** 五种标准化状态的徽标文案与样式类（与 Host 的 state 一一对应）。 */
    const BADGES = Object.freeze({
      none: { text: '待处理', className: 'wb-badge wb-badge-pending', active: false },
      generating: { text: '标准化中', className: 'wb-badge wb-badge-active', active: true },
      ready: { text: '已标准化', className: 'wb-badge wb-badge-ok', active: false },
      failed: { text: '标准化失败·显示原件', className: 'wb-badge wb-badge-err', active: false },
      needs_review: { text: '待复核·显示原件', className: 'wb-badge wb-badge-warn', active: false },
    })

    /**
     * Capture → 标准化徽标。
     *
     * 未知状态一律落到「待处理」而不是 ready：把一个无法识别的状态显示成
     * 「已标准化」会让用户以为某张图已经处理好了，而实际上它可能根本没生成。
     *
     * @param {object} capture presentCapture 的 Capture
     * @returns {{text: string, className: string, active: boolean}} 徽标
     */
    function standardizationBadge(capture) {
      const status = capture?.standardization?.status
      return BADGES[status] ?? BADGES.none
    }

    // ---- 轮询控制器 ------------------------------------------------------
    //
    // 为什么要一个控制器而不是每张卡各 setInterval：
    //  · N 张卡 = N 个定时器，它们会在同一时刻一起发请求（对齐的抖动）；
    //  · 停止条件必须由「整页是否还有活动任务」决定，单卡看不到其他卡；
    //  · 测试需要能注入假定时器，setInterval 直接写在组件里就没法测时序。

    /**
     * 标准化状态轮询控制器（页面级、单例）。
     *
     * 语义：
     *  · `request()` 表示「这一轮渲染后，如果还有活动任务就隔 delayMs 再来一次」；
     *  · 同一时刻最多一个定时器；连续 render 不会叠加；
     *  · `stop()` 立刻清掉定时器并让挂起的 tick 作废（代际号）；
     *  · tick 的内部执行由调用方通过 `onTick` 提供，本控制器不管请求细节。
     *
     * @param {{
     *   delayMs?: number,
     *   setTimer?: Function,
     *   clearTimer?: Function,
     *   isActive: () => boolean,
     *   onTick: () => Promise<void> | void,
     *   onError?: (error: any) => void,
     * }} options 依赖
     * @returns {{request: Function, stop: Function, dispose: Function, pending: Function}} 控制器
     */
    function createStandardizationPollingController({
      delayMs = 2000,
      setTimer,
      clearTimer,
      isActive,
      onTick,
      onError,
    }) {
      const schedule = typeof setTimer === 'function' ? setTimer : (fn, ms) => setTimeout(fn, ms)
      const cancel = typeof clearTimer === 'function' ? clearTimer : (handle) => clearTimeout(handle)

      let handle = null
      // 代际号：stop/dispose 之后，已经排队的 tick 必须能识别自己是老一代的。
      // 只 clearTimeout 不够 —— 定时器可能已经触发、正 await onTick 的过程中被 stop。
      let generation = 0
      let running = false
      let disposed = false

      function clearHandle() {
        if (handle !== null) {
          cancel(handle)
          handle = null
        }
      }

      function scheduleNext() {
        if (disposed || handle !== null) return
        const myGeneration = generation
        handle = schedule(() => {
          handle = null
          if (disposed || myGeneration !== generation) return
          void tick(myGeneration)
        }, delayMs)
      }

      async function tick(myGeneration) {
        // 上一轮还没结束就不要再发：重叠轮询会让请求数翻倍、旧响应覆盖新数据。
        if (running) return
        running = true
        try {
          await onTick()
        } catch (error) {
          // 后台轮询失败不阻塞页面：报告给调用方（它负责显示非阻塞提示），
          // 下一轮如果条件仍成立会自然重试。
          if (typeof onError === 'function') onError(error)
        } finally {
          running = false
        }
        // 本轮结束后再判断一次：期间可能已被 stop/dispose，或活动任务已消失。
        if (disposed || myGeneration !== generation) return
        if (isActive()) scheduleNext()
      }

      return {
        /**
         * 请求（或继续）轮询。
         *
         * 有活动任务时保证有且只有一个定时器；没有活动任务时把已有的停掉。
         *
         * @returns {void}
         */
        request() {
          if (disposed) return
          if (running) return
          if (!isActive()) {
            // 条件消失：把已排队的定时器撤掉，否则会在 2 秒后白跑一轮
            clearHandle()
            return
          }
          scheduleNext()
        },
        /** 停止轮询并让在途 tick 作废。 */
        stop() {
          generation += 1
          clearHandle()
        },
        /** 卸载：stop + 往后永不再排。 */
        dispose() {
          disposed = true
          generation += 1
          clearHandle()
        },
        /** 测试用：当前是否有一个已排队的定时器。 */
        pending() {
          return handle !== null
        },
      }
    }

    return {
      isPlugin: false,
      createSafeImageComponent,
      chooseCaptureImage,
      standardizationBadge,
      createStandardizationPollingController,
      FALLBACK_NOTICE,
      BADGES,
    }
  },
})
