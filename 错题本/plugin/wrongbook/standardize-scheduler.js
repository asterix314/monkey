// 错题本插件 · 标准化后台调度器（DESIGN §10.3 / §12，6B 的后台触发面）
//
// 职责边界（为什么单独成模块，而不是塞进 standardize-service.js）：
//   · standardize-service 回答「一次标准化怎么预约、执行、发布」——它的生命周期
//     由一次 HTTP 请求或一次后台任务决定；
//   · 本模块回答「什么时候轮到谁」——它的生命周期是**插件**（跨请求、跨导入）。
//   两者的状态机、测试夹具与失败语义都不同，合在一起会让那个已经 1300+ 行的
//   服务再背上 FIFO / 去重 / dispose 这些纯队列细节。
//
// 依赖方向是单向的：
//   ImportService ──可选调用──> StandardizeScheduler ──调用──> StandardizeService
//   StandardizeService **不**依赖本模块（它不知道自己被谁调用）。
//
// 内存里只允许保存「调度所需」的状态：等待队列、当前在跑的 Capture、异步预检
// 期间的占位、以及 idle 等待者。**绝不**保存 Capture 的业务状态
// （ready / failed / 版本 / asset 副本）—— 那些事实的唯一来源是
// page_transforms + image_assets，一旦在内存里复制一份，Host 重启、外部改写
// 或多进程部署时就会立刻分叉。
//
// 并发模型（刻意做成最笨的那个）：
//   · 全局串行：同一时刻只有一个 startStandardize 在跑（Python 是 CPU 密集的
//     OpenCV 任务，并发只会互相抢核，还会把 pg 连接池压满）；
//   · 串行的是**整个执行期**，不只是预约阶段：必须等 startStandardize 的
//     Promise 落定（含 Python 跑完）才出下一个。只串行预约的实现会瞬间起 N 个
//     Python 进程，那是这个模块最需要防止的缺陷。
//
// 失败语义：任何单项失败都只记日志并继续下一项。调度器的价值是「尽力而为地
// 推进队列」，它一旦抛错就会让导入（调用方）看到失败——而标准化失败本来
// 就不该阻塞导入与浏览（DESIGN 约束 11）。

/** 单次入队结果的 reason 白名单。调用方（含测试）按它判断分支。 */
const ENQUEUE_REASONS = Object.freeze([
  'enqueued',
  'already_queued',
  'ready',
  'active',
  'terminal',
  'disposed',
  'precheck_failed',
])

/**
 * 标准化后台调度器。
 */
export class StandardizeScheduler {
  /**
   * @param {{
   *   standardizeService: object,
   *   log?: any,
   *   onStarted?: (info: {captureId: string, reason: string, force: boolean}) => void,
   *   schedule?: (fn: () => void) => void,
   * }} options 依赖
   */
  constructor({ standardizeService, log, onStarted, schedule } = {}) {
    if (standardizeService === null || typeof standardizeService !== 'object') {
      throw new Error('StandardizeScheduler 需要 standardizeService')
    }
    this.standardizeService = standardizeService
    this.log = log
    this.onStarted = typeof onStarted === 'function' ? onStarted : null
    // 缺省 queueMicrotask：让 enqueueCapture 立刻返回、pump 在微任务里跑，
    // 这样 registerCapture 的调用方不会因为「刚巧队首是空的」而同步跑起 Python。
    this.schedule = typeof schedule === 'function' ? schedule : queueMicrotask

    /** @type {Array<{captureId: string, reason: string, force: boolean}>} FIFO 等待队列 */
    this.waiting = []
    /** @type {string | null} 正在执行 startStandardize 的 Capture（含 Python 执行期） */
    this.activeCaptureId = null
    /**
     * 异步预检尚未完成的 Capture。
     *
     * 没有它就一定会重复入队：enqueueCapture 要先 await getStatus（一次数据库
     * 往返），两个并发调用会在那次 await 之间同时看到「waiting 里没有我」，
     * 于是同一张 Capture 被排两次。这个 Set 覆盖的正是那个窗口。
     *
     * 它**不是**业务状态：只表示「有个 enqueueCapture 正在干活」，预检结束就删。
     * @type {Set<string>}
     */
    this.reservedCaptureIds = new Set()
    /** 是否已安排一次 pump（防止同一轮重复调度）。 */
    this.pumpScheduled = false
    /** 插件卸载后拒绝新任务；已入队的清空，在跑的允许自然收尾。 */
    this.disposed = false
    /** @type {Set<() => void>} whenIdle 的等待者。 */
    this.idleWaiters = new Set()
  }

  /**
   * 把一张 Capture 排进后台队列（不等待 Python 完成）。
   *
   * 预检（getStatus）只是为了**少做无用功**：已经 ready 的不必再排、正在跑的
   * 不必重复排、普通失败/待复核的不该自动重试。它**不是**并发正确性的来源——
   * 预检之后状态随时可能变化，真正的仲裁在 startStandardize 的 Capture 行锁
   * 与事务里。所以预检异常时只记日志并返回 precheck_failed，绝不抛出。
   *
   * @param {string} captureId captures.id
   * @param {{ reason?: 'import' | 'stale_recovery' }} [options] 触发来源
   * @returns {Promise<{enqueued: boolean, reason: string}>} 入队结果
   */
  async enqueueCapture(captureId, { reason = 'import' } = {}) {
    if (this.disposed) return { enqueued: false, reason: 'disposed' }
    if (typeof captureId !== 'string' || captureId === '') {
      return { enqueued: false, reason: 'precheck_failed' }
    }
    const triggerReason = reason === 'stale_recovery' ? 'stale_recovery' : 'import'
    // 启动恢复是**唯一**允许 force 的来源（决定②：普通 failed 不自动重试）。
    const force = triggerReason === 'stale_recovery'

    // 去重必须在 await 之前完成：预检是一次数据库往返，窗口内同 ID 的第二次
    // 调用会看到「waiting 里还没有我」。
    if (this.reservedCaptureIds.has(captureId) || this.activeCaptureId === captureId) {
      return { enqueued: false, reason: 'already_queued' }
    }
    if (this.waiting.some((task) => task.captureId === captureId)) {
      return { enqueued: false, reason: 'already_queued' }
    }
    this.reservedCaptureIds.add(captureId)

    let decision
    try {
      const status = await this.standardizeService.getStatus({ captureId })
      const jobStatus = status?.job?.status ?? 'none'
      if (jobStatus === 'ready') decision = 'ready'
      else if (jobStatus === 'generating') decision = 'active'
      else if (jobStatus === 'failed' || jobStatus === 'needs_review') {
        // 语义坍缩（6A 已定稿的 getStatus 口径）：陈旧 generating 被视为
        // failed —— 它背后没有活着的进程会再来推进，UI 不能无限转圈。
        // 启动恢复的候选**恰好**就是这种「陈旧 generating」，它们已经由
        // listStaleRecoveryCandidates 的严格 SQL 筛过（最新版本有陈旧
        // generating、无活跃 generating、任意历史版本都没有完整 ready）。
        //
        // 所以这里绝不能一刀切当 terminal：否则 recoverOnStart 扫到的
        // 每一条候选都会被自己的预检拒掉，决定②（自动重试超时的最新
        // generating）在真实 getStatus 语义下永远入不了队。按来源放行，
        // 真正的仲裁仍然在 startStandardize 的 Capture 行锁与事务里。
        decision = triggerReason === 'stale_recovery' ? 'enqueue' : 'terminal'
      } else decision = 'enqueue'
    } catch (error) {
      // 预检失败不等于导入失败：这张照片只是这次没排上后台任务，
      // 用户仍可手工 POST /wrongbook/standardize 触发（6A 语义不变）。
      this.log?.warn(
        '标准化预检失败（capture %s）：%s',
        captureId,
        error instanceof Error ? error.message : String(error),
      )
      this.reservedCaptureIds.delete(captureId)
      return { enqueued: false, reason: 'precheck_failed' }
    }
    this.reservedCaptureIds.delete(captureId)

    if (this.disposed) return { enqueued: false, reason: 'disposed' }
    if (decision !== 'enqueue') {
      return { enqueued: false, reason: decision }
    }

    this.waiting.push({ captureId, reason: triggerReason, force })
    this.#pump()
    return { enqueued: true, reason: 'enqueued' }
  }

  /**
   * 启动时的陈旧任务恢复（决定②的唯一入口）。
   *
   * 只扫描「最新版本有陈旧 generating、且同 Capture 没有任何完整 ready 版本」
   * 的记录，并以 force=true 入队。**不在这里**先把那些行 UPDATE 成 failed：
   * 回收与新建版本必须由 startStandardize 在**同一个预约事务**里完成，否则
   * 两次事务之间再崩溃一次，就会留下「已回收但没有新版本」的死状态，
   * 而且下次启动再也扫不到它（它已经不是 generating 了）。
   *
   * 返回值只表示「扫描并入队完成」，不等待 Python。
   *
   * @returns {Promise<{scanned: number, enqueued: number, failed: number}>} 扫描统计
   */
  async recoverOnStart() {
    if (this.disposed) return { scanned: 0, enqueued: 0, failed: 0 }
    let candidates
    try {
      if (typeof this.standardizeService.listStaleRecoveryCandidates !== 'function') {
        return { scanned: 0, enqueued: 0, failed: 0 }
      }
      candidates = await this.standardizeService.listStaleRecoveryCandidates({ limit: 100 })
    } catch (error) {
      // 扫描失败绝不能阻止插件启动：那会把「一次查询抖动」放大成
      // 「整个错题本页面起不来」。
      this.log?.warn(
        '启动恢复扫描失败（本轮跳过）：%s',
        error instanceof Error ? error.message : String(error),
      )
      return { scanned: 0, enqueued: 0, failed: 1 }
    }

    const ids = Array.isArray(candidates) ? candidates : []
    let enqueued = 0
    let failed = 0
    for (const captureId of ids) {
      try {
        const result = await this.enqueueCapture(captureId, { reason: 'stale_recovery' })
        if (result.reason === 'enqueued') enqueued += 1
      } catch (error) {
        // 单条失败不阻断其余候选
        failed += 1
        this.log?.warn(
          '启动恢复入队失败（capture %s）：%s',
          captureId,
          error instanceof Error ? error.message : String(error),
        )
      }
    }
    if (ids.length > 0) {
      this.log?.info('启动恢复：扫描 %d 条陈旧 generating，入队 %d 条', ids.length, enqueued)
    }
    return { scanned: ids.length, enqueued, failed }
  }

  /**
   * 卸载调度器。
   *
   * 语义边界（6A 没有 Python 取消协议，所以这里刻意「不做」几件事）：
   *   · 不把正在执行的 asset 标成 failed —— 那个任务还活着，执行完会自己写
   *     ready/failed，替它做决定只会制造一条假记录；
   *   · 不调用 recoverStaleGenerating —— 我们没有资格在这里回收别人的任务；
   *   · 不伪造任何数据库状态。
   * 只做两件事：拒绝新任务、丢掉还没开始的那些。
   */
  dispose() {
    this.disposed = true
    this.waiting.length = 0
    // 预检占位对后续入队已无意义（disposed 会先挡住），清掉让状态更直观
    this.reservedCaptureIds.clear()
    this.#resolveIfIdle()
  }

  /**
   * 等到「队列空 + 没有在跑的任务」。
   *
   * 只用于测试与受控关闭。它**不**取消正在跑的 Python 任务：那个 Promise
   * 自然落定后才 resolve。
   *
   * @returns {Promise<void>} 静默后 resolve
   */
  whenIdle() {
    if (this.#isIdle()) return Promise.resolve()
    return new Promise((resolve) => {
      this.idleWaiters.add(resolve)
    })
  }

  /** 队列与在跑任务都已清空？ */
  #isIdle() {
    return this.activeCaptureId === null && this.waiting.length === 0 && !this.pumpScheduled
  }

  /** 若已静默，唤醒全部 whenIdle 等待者。 */
  #resolveIfIdle() {
    if (!this.#isIdle()) return
    const waiters = [...this.idleWaiters]
    this.idleWaiters.clear()
    for (const resolve of waiters) resolve()
  }

  /**
   * 安排一次 pump（同一次 tick 内只安排一次）。
   *
   * 为什么用「安排」而不是直接执行：enqueueCapture 是 importOne 流程的最后一步，
   * 同步跑 Python 会把导入响应拖住几十秒。即使 schedule 是同步的
   * （测试注入），也只保证**不重入**，不保证不阻塞——那是测试想要的确定性。
   */
  #pump() {
    if (this.disposed) return
    if (this.pumpScheduled) return
    if (this.activeCaptureId !== null) return
    this.pumpScheduled = true
    this.schedule(() => {
      this.pumpScheduled = false
      if (this.disposed) {
        this.#resolveIfIdle()
        return
      }
      this.#runNext()
    })
  }

  /**
   * 取队首执行；执行完（含 Python）再排下一个。
   *
   * 这里刻意不用 `while` 循环 + await：递归式的「完成后调用下一轮」让
   * whenIdle 的判定点与 dispose 的生效点都只有一个（activeCaptureId 清空那一刻），
   * 测试也就不必猜「循环跑到第几步了」。
   */
  #runNext() {
    if (this.disposed) {
      this.#resolveIfIdle()
      return
    }
    if (this.activeCaptureId !== null) return
    const task = this.waiting.shift()
    if (task === undefined) {
      this.#resolveIfIdle()
      return
    }

    this.activeCaptureId = task.captureId
    // onStarted 在**实际出队、即将调用 startStandardize** 时触发一次。
    // 回调异常只记日志：观测钩子不该改变调度结果。
    if (this.onStarted !== null) {
      try {
        this.onStarted({ captureId: task.captureId, reason: task.reason, force: task.force })
      } catch (error) {
        this.log?.warn('onStarted 回调异常：%s', error instanceof Error ? error.message : String(error))
      }
    }

    const promise = (async () => {
      try {
        await this.standardizeService.startStandardize({
          captureId: task.captureId,
          mode: 'auto',
          force: task.force,
        })
      } catch (error) {
        this.#logTaskFailure(task, error)
      } finally {
        this.activeCaptureId = null
        // 先看看队列里还有没有下一个；没有就 resolve 掉 whenIdle。
        if (this.disposed) this.#resolveIfIdle()
        else this.#pump()
        if (this.#isIdle()) this.#resolveIfIdle()
      }
    })()

    // 任何异常都已在内部吸收，不会成为 unhandled rejection。
    // 这里刻意**不**把 promise 存到实例字段上：没有任何读取者，
    // whenIdle 的判定只依赖 activeCaptureId / waiting / pumpScheduled。
    promise.catch(() => {})
  }

  /**
   * 把一次任务失败记录成一条**有信息量**的日志，并且绝不重试。
   *
   * 各错误码的处置理由：
   *   · STANDARDIZATION_BUSY：说明有外部任务（手工 POST）或状态竞态。以数据库
   *     为准，不强行 force、不立即重试——重试只会在同一个 BUSY 上打转；
   *   · NEEDS_REVIEW：正常终态（低置信度需要人看），不是故障；
   *   · CAPTURE_NOT_READY / CAPTURE_NOT_FOUND：这张 Capture 当前不该/不能处理，
   *     跳过即可，不影响后续队列；
   *   · 其余（PROCESS_FAILED / PROCESS_TIMEOUT / 磁盘与数据库异常）：记录警告。
   *     自动重试会把「稳定的坏输入」变成无限循环，而 DESIGN 要求失败只回退
   *     显示原件，不做后台死磕。
   *
   * @param {{captureId: string, reason: string}} task 出队的任务
   * @param {any} error 失败原因
   */
  #logTaskFailure(task, error) {
    const code = typeof error?.code === 'string' ? error.code : 'UNKNOWN'
    const message = error instanceof Error ? error.message : String(error)
    if (code === 'STANDARDIZATION_BUSY') {
      this.log?.info('后台标准化跳过（capture %s）：已有活跃任务', task.captureId)
      return
    }
    if (code === 'NEEDS_REVIEW') {
      this.log?.info('后台标准化完成但需要人工复核（capture %s）', task.captureId)
      return
    }
    if (code === 'CAPTURE_NOT_READY' || code === 'CAPTURE_NOT_FOUND') {
      this.log?.info('后台标准化跳过（capture %s）：%s', task.captureId, code)
      return
    }
    this.log?.warn('后台标准化失败（capture %s，%s）：%s', task.captureId, code, message)
  }
}

export { ENQUEUE_REASONS }
