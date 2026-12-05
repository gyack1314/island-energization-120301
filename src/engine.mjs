import { isFiniteNumber, InputError, ConflictError, requiredEnergy } from './model.mjs'
import { materializeSite, validateApplication, applyApplication } from './applications.mjs'
import { validateLocalCheck } from './checks.mjs'
import { publicSituation } from './situation.mjs'

// 引擎：唯一写状态的地方。日志是事实源；每次写操作先落盘、失败即不改变内存状态。
// 关键保证：
// - 同一次合岛意图（planId/optionId）重复提交只产生一条命令。
// - 重启后从日志重放命令与触点；已经发出的合闸动作不会重新发出。
// - 已取消的动作不会再发出；取消前已确认的触点仍按物理位置处理。
// - 旧的、迟到的辅助触点不能补开另一个分区。

const round = value => Math.round(value * 1000) / 1000

export class Simulator {
  constructor({ baseSite, policy, journal, deriveSituation, buildPlan, nowProvider }) {
    this.baseSite = baseSite
    this.policy = policy
    this.journal = journal
    this.deriveSituation = deriveSituation
    this.buildPlan = buildPlan
    this.nowProvider = nowProvider
    this.sequence = 0
    this.clock = 0
    this._restore()
  }
  get now() {
    if (this.nowProvider) {
      const value = this.nowProvider()
      return isFiniteNumber(value) ? value : this.clock
    }
    return this.clock
  }

  /** 推进场景时钟（仅在无外部时钟注入时有效）。 */
  advanceTo(at) {
    if (this.nowProvider) throw new InputError('当前使用外部时钟，不能推进场景时间')
    if (!isFiniteNumber(at) || at < this.clock) throw new InputError('场景时间只能前进')
    if (at === this.clock) return this.clock
    this.clock = at
    this._append({ kind: 'clock', at })
    return this.clock
  }

  _restore() {
    for (const record of this.journal.records) {
      for (const value of [record.at, record.receivedAt, record.event?.receivedAt,
        record.event?.payload?.at, record.event?.payload?.aAt, record.event?.payload?.bAt,
        record.event?.payload?.sampleAt, record.command?.at]) {
        if (isFiniteNumber(value)) this.clock = Math.max(this.clock, value)
      }
    }
    // 记录里的序列号若存在，继续递增，避免重启后复用。
    this.sequence = this.journal.records.reduce((max, record) => {
      for (const value of Object.values(record)) {
        if (typeof value === 'string') {
          const found = value.match(/-(\d+)$/u)
          if (found) max = Math.max(max, Number(found[1]))
        }
      }
      return max
    }, 0)
  }

  _append(record) {
    this.journal.append(record)
    if (isFiniteNumber(record.at)) this.clock = Math.max(this.clock, record.at)
  }

  _nextId(prefix) {
    this.sequence += 1
    return `${prefix}-${this.sequence}`
  }

  addEvent(raw) {
    const { receivedAt, device, type, payload } = raw ?? {}
    if (!Number.isSafeInteger(receivedAt) || receivedAt < 0) {
      throw new InputError('receivedAt 应为非负整数')
    }
    if (typeof device !== 'string' || !device || typeof type !== 'string' || !type) {
      throw new InputError('device 与 type 应为非空字符串')
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new InputError('payload 应为对象')
    }
    const record = { kind: 'event', event: { receivedAt, device, type, payload } }
    this._append(record)
    return record.event
  }

  /** 受理申请：结构不符或与当前场地冲突时保留为待补记录，返回原因；不丢失申请。 */
  submitApplication(raw) {
    let normalized
    try {
      normalized = validateApplication(raw)
    } catch (error) {
      if (!(error instanceof InputError)) throw error
      // 有可用编号的残缺申请要进入交班记录，供后续补齐；连编号都没有的才拒绝受理。
      const id = typeof raw?.id === 'string' && raw.id ? raw.id : null
      if (!id) throw error
      const duplicate = this.journal.records.find(record =>
        record.kind === 'application' && record.id === id)
      if (duplicate) {
        return { id, status: duplicate.status, duplicate: true,
          reason: duplicate.reason ?? null, application: duplicate.application }
      }
      return this._recordApplication({
        id, type: typeof raw.type === 'string' ? raw.type : 'unknown',
        at: isFiniteNumber(raw.at) ? raw.at : this.now,
        applicant: typeof raw.applicant === 'string' ? raw.applicant : 'dispatch',
        status: 'incomplete', reason: error.message,
        receivedAt: this.now, application: raw
      })
    }
    const duplicate = this.journal.records.find(record =>
      record.kind === 'application' && record.id === normalized.id)
    if (duplicate) {
      // 同一编号再次提交：无论先前是否受理，都视为重送，不再产生新记录。
      return { id: normalized.id, status: duplicate.status, duplicate: true,
        reason: duplicate.reason ?? null, application: duplicate.application }
    }
    try {
      applyApplication(materializeSite(this.baseSite, this.journal.records),
        normalized.application, normalized.type)
    } catch (error) {
      if (error instanceof InputError) {
        return this._recordApplication({ ...normalized, status: 'rejected', reason: error.message })
      }
      throw error
    }
    return this._recordApplication({ ...normalized, status: 'accepted',
      receivedAt: this.now, at: normalized.at })
  }

  /** 未完成的申请补齐后再提交：结构相同的申请可使用原编号；原拒绝记录保留可审计。 */
  retryApplication(id, patch) {
    const existing = this.journal.records.find(record => record.kind === 'application' && record.id === id)
    if (!existing) throw new InputError(`申请 ${id} 不存在`)
    if (existing.status === 'accepted') throw new ConflictError(`申请 ${id} 已受理，不能重提`)
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new InputError('补齐内容应为对象')
    }
    return this.submitApplication({ ...patch })
  }

  _recordApplication(record) {
    const stored = {
      kind: 'application', id: record.id, type: record.type, at: record.at,
      applicant: record.applicant, status: record.status, reason: record.reason ?? null,
      receivedAt: record.receivedAt ?? this.now, application: record.application
    }
    this._append(stored)
    return stored
  }

  situation() {
    const now = this.now
    return this.deriveSituation(this.baseSite, this.journal.records, this.policy, now)
  }

  /** 对外态势（可 JSON 序列化），不含内部证据对象。 */
  publicSituation() {
    return publicSituation(this.situation())
  }

  plan(now = this.now) {
    return this.buildPlan(this.situation(), this.policy, now)
  }

  /** 执行选项。同 optionId 重复提交幂等；合岛的意图键是 optionId。 */
  execute(body) {
    const optionId = body?.optionId
    if (typeof optionId !== 'string' || !optionId) {
      throw new InputError('缺少 optionId')
    }
    const existing = this.journal.records.find(record => {
      if (!record.optionId || record.optionId !== optionId) return false
      if (record.kind === 'refusal') return true
      if (record.kind === 'dispatch') {
        return (body.action ?? 'close-tie') === record.action
      }
      if (record.kind === 'cancellation' || record.kind === 'wait') {
        return record.action === (body.action ?? record.action)
      }
      return false
    })
    if (existing) {
      return { duplicate: true, record: existing, reissued: false,
        refused: existing.kind === 'refusal',
        reasons: existing.reasons ?? null,
        note: '该选项此前已办理，未重复发出动作' }
    }
    const action = body.action ?? 'close-tie'
    if (action === 'close-tie') return this._closeTie(body, optionId)
    if (action === 'cancel-pending-merge') return this._cancel(body, optionId)
    if (action === 'wait-for-sync') return this._wait(body, optionId)
    if (action === 'energize-section') return this._refuseEnergize(body, optionId)
    throw new InputError(`未知动作 ${action}`)
  }

  _closeTie(body, optionId) {
    const situation = this.situation()
    const tie = situation.ties.find(item => item.id === body.tieId)
    if (!tie) throw new InputError(`联络 ${body.tieId} 不存在`)
    const plan = this.buildPlan(situation, this.policy, this.now)
    const option = plan.options.find(item => item.id === optionId)
    if (!option) throw new InputError(`选项 ${optionId} 不在当前计划中`)
    if (option.kind !== 'close-tie') throw new InputError(`选项 ${optionId} 不是合岛选项`)

    const now = this.now
    const refusals = []
    if (['issued', 'moving'].includes(tie.phase)) {
      refusals.push('开关命令已发出且可能正在走位，不能重复发合闸命令')
    }
    if (tie.cancelled) refusals.push('待执行合岛已取消，不能再次发出')
    if (tie.conducting) refusals.push('该联络线已确认合位')
    if (tie.link?.state === 'offline') refusals.push('联络线通信离线')
    if (!tie.sync?.valid) refusals.push(tie.sync?.reason ?? '没有有效同步证据')
    if (tie.requiresLocalCheck && ['contested', 'failed', 'failed-to-close', 'failed-to-open']
      .includes(tie.phase)) {
      refusals.push('开关位置未确认，需现场核对后再办理')
    }
    // 两侧必须都由能建立基准的电源支撑；只跟随光伏的一侧不能靠合闸推定并列。
    const unbacked = [tie.fromSection, tie.toSection].map(id =>
      situation.sections.find(section => section.id === id)).filter(section => !section?.selfStarting)
    if (unbacked.length) {
      refusals.push(`${unbacked.flatMap(section => section ? section.buses : []).join('、')} 所在分区`
        + '没有能自行建立基准的电源，不能靠闭合推定并列')
    }
    if (refusals.length) {
      return this._recordRefusal('close-tie', optionId, body.tieId, refusals)
    }

    const operation = this._nextId('op')
    const epoch = this._nextId('ep')
    const dispatchId = this._nextId('dp')
    const command = {
      kind: 'dispatch', dispatchId, action: 'close-tie', optionId,
      tieId: body.tieId, at: now, receivedAt: now,
      command: { operation, epoch, desired: 'closed', at: now }
    }
    if (!isFiniteNumber(body.confirmSyncSampleAt) ||
        body.confirmSyncSampleAt !== tie.sync.sampleAt) {
      return this._recordRefusal('close-tie', optionId, body.tieId,
        [`未确认本次使用的同步样本（样本时刻 ${tie.sync.sampleAt}s）；合岛须由值班员当场确认证据`])
    }
    this._append(command)
    return { duplicate: false, reissued: false, refused: false, record: command,
      command: command.command, tie: body.tieId, note: `命令已发出；需在 ${tie.travelS[0]}..${tie.travelS[1]}s 行程后收到辅助触点确认` }
  }

  _cancel(body, optionId) {
    const situation = this.situation()
    const tie = situation.ties.find(item => item.id === body.tieId)
    if (!tie) throw new InputError(`联络 ${body.tieId} 不存在`)
    if (tie.cancelled) {
      // 已取消：不再登记新的取消记录（幂等由 execute 的既有记录保证）。
      throw new ConflictError('该待执行动作已取消')
    }
    // 只有“尚未确认终态”的动作可以取消。已确认合位时，取消不会使开关分开。
    const cancellable = ['issued', 'moving', 'failed', 'failed-to-close', 'failed-to-open']
      .includes(tie.phase)
    if (!cancellable) {
      throw new ConflictError('当前开关动作没有可取消的待执行状态；'
        + '如已确认合位，取消不会使其断开，需单独申请分闸')
    }
    const operation = body.operation ?? tie.operation
    if (!operation) throw new InputError('没有可取消的待执行动作')
    const pending = this.journal.records.find(record =>
      (record.kind === 'dispatch' || record.kind === 'command') &&
      record.tieId === body.tieId && record.command?.operation === operation)
    if (!pending) throw new InputError('找不到对应的待执行命令')
    if (tie.desired === 'open') throw new InputError('该动作是分闸，不在合岛待执行范围内')
    const record = {
      kind: 'cancellation', cancellationId: this._nextId('cx'), optionId,
      action: 'cancel-pending-merge',
      tieId: body.tieId, operation, epoch: pending.command.epoch ?? null,
      phase: 'cancel', at: this.now, receivedAt: this.now,
      reason: body.reason ?? '值班员取消待执行合岛'
    }
    this._append(record)
    return { duplicate: false, record, note: '已登记取消；不会补发合闸命令，开关位置需现场核对' }
  }

  _wait(body, optionId) {
    const tieId = body.tieId
    const until = isFiniteNumber(body.until) ? body.until : this.now + this.policy.maxWaitS
    if (until <= this.now) throw new InputError('等待截止时间必须晚于当前场景时间')
    if (until > this.now + this.policy.maxWaitS) {
      throw new InputError(`等待不得超过 ${this.policy.maxWaitS}s`)
    }
    const record = { kind: 'wait', waitId: this._nextId('w'), optionId, action: 'wait-for-sync',
      tieId, until, at: this.now, receivedAt: this.now, reason: body.reason ?? null }
    this._append(record)
    return { duplicate: false, record, note: `等待到 ${until}s；到期无有效样本则不再保留该合岛选项` }
  }

  _refuseEnergize(body, optionId) {    const situation = this.situation()
    const section = situation.sections.find(item => item.id === body.sectionId)
    if (!section) throw new InputError(`分区 ${body.sectionId} 不存在`)
    if (!section.selfStarting) {
      return this._recordRefusal('energize-section', optionId, body.sectionId,
        ['分区内没有处于 grid-forming 的电源，不能安排独立起机'])
    }
    const load = situation.loads.find(item => item.id === body.loadId)
    if (!load) throw new InputError(`负荷 ${body.loadId} 不存在`)
    if (load.section !== section.id) throw new InputError('负荷不在该分区')
    const blockers = []
    if (load.overdue) blockers.push(`最后恢复时间 ${load.latest}s 已过`)
    if (load.startupKw > section.capacityKw.lo) {
      blockers.push(`启动需求 ${load.startupKw}kW 超过可供裕度 ${section.capacityKw.lo}kW`)
    }
    const energy = requiredEnergy(situation.site.loads[load.id])
    if (energy > section.holdKWh) {
      blockers.push(`最短运行段需 ${round(energy)}kWh，超过可持能量 ${section.holdKWh}kWh`)
    }
    if (blockers.length) {
      return this._recordRefusal('energize-section', optionId, section.id, blockers)
    }
    throw new ConflictError('模拟演练不直接驱动负荷；请依据计划中的送电顺序由现场执行', { optionId })
  }

  _recordRefusal(action, optionId, target, reasons) {
    const record = { kind: 'refusal', refusalId: this._nextId('rf'), action, optionId,
      target, at: this.now, receivedAt: this.now, reasons }
    this._append(record)
    return { duplicate: false, record, refused: true, reasons }
  }

  /** 现场核对登记：把确认到的位置作为一条新的观测写入日志。 */
  recordLocalCheck(raw) {
    const check = validateLocalCheck(raw, this.situation().site, this.journal.records, this.now)
    const record = { kind: 'local-check', checkId: this._nextId('lc'),
      ...check, receivedAt: this.now }
    this._append(record)
    return { duplicate: false, record,
      note: `已登记 ${check.tieId} 的现场核对（${check.position}）；可据此重新评估开关位置` }
  }

  /** 负荷就地回报也可作为申请送达；由值班员确认。 */
  handover() {
    const situation = this.situation()
    const records = this.journal.records
    const pendingApplications = situation.applications.pending
    const openOperations = []
    const openChecks = []
    const pendingWaits = []
    for (const tie of situation.ties) {
      if (tie.unresolved) {
        openOperations.push({ tie: tie.id, phase: tie.phase, operation: tie.operation,
          note: tie.note, requiresLocalCheck: tie.requiresLocalCheck })
      }
      const audit = records.filter(record => record.kind === 'local-check' && record.tieId === tie.id)
        .at(-1)
      if (audit && audit.position && tie.requiresLocalCheck) {
        openChecks.push({ tie: tie.id, checkId: audit.checkId, position: audit.position,
          note: tie.note })
      }
    }
    for (const record of records) {
      if (record.kind === 'wait' && record.until > this.now) {
        pendingWaits.push({ tie: record.tieId, until: record.until, waitId: record.waitId })
      }
    }
    const loads = situation.loads.map(load => ({
      id: load.id, bus: load.bus, section: load.section, status: load.status,
      disposition: dispositionOf(load),
      commitment: load.commitment,
      deadline: load.deadline, overdue: load.overdue,
      sectionEnergized: situation.sections.find(section => section.id === load.section)?.energized ?? false,
      evidence: load.reports.map(report => ({ stage: report.stage, at: report.at }))
    }))
    return {
      at: this.now,
      topology: situation.sections.map(section => ({
        id: section.id, buses: section.buses, energized: section.energized,
        selfStarting: section.selfStarting,
        capacityKw: section.capacityKw,
        energizationEvidence: section.energizationEvidence
      })) ,
      ties: situation.ties.map(tie => ({
        id: tie.id, phase: tie.phase, conducting: tie.conducting,
        note: tie.note, requiresLocalCheck: tie.requiresLocalCheck,
        operation: tie.operation, confirmedAt: tie.confirmedAt
      })),
      loads,
      openOperations,
      openChecks,
      pendingWaits,
      pendingApplications,
      agreements: situation.commitments,
      // 每项都追到当时的设备回报与未完成申请。
      evidenceCursor: {
        records: records.length, now: this.now,
        lastEventReceivedAt: records.filter(record => record.kind === 'event')
          .reduce((max, record) => Math.max(max, record.event.receivedAt), -1)
      }
    }
  }
}

function dispositionOf(load) {
  if (load.status === 'energized') return '已送电'
  if (load.status === 'start-waiting') return load.overdue ? '候复电（已过最晚恢复时间）' : '候复电'
  if (load.status === 'stopped') return '已停运'
  return '调度保留（尚无送电回报）'
}
