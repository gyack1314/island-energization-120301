import { isFiniteNumber, observationTimes } from './model.mjs'

// 证据层：把日志重放成设备事实。要点是“关联”：
// - 触点只有在 operation 与 epoch 都对上一条已登记命令、且观测时间/收件顺序在命令之后，
//   才算该命令的确认。
// - 其余触点是旁证，永不导通分区；观测时间明显早于收件时间的，是补报的旧触点。
// - 设备标识决定消息归属；未知设备/类型只保留原样，不参与判定。

export const eventKey = event =>
  `${event.device}\u0000${event.type}\u0000${JSON.stringify(event.payload)}`

export class Evidence {
  constructor(site, records = [], policy = { lateContactS: 20 }) {
    this.site = site
    this.lateContactS = policy.lateContactS ?? 20
    this.rebuild(records)
  }

  rebuild(records) {
    this.records = records
    this.commands = []
    this.cancellations = []
    this.modes = new Map()
    this.derates = new Map()
    this.samples = []
    this.contacts = []
    this.links = new Map()
    this.loadReports = []
    this.meters = []
    this.seen = new Set()
    this.attestations = []

    // 先登记服务/调度/现场命令，触点才能正确关联。
    for (const record of records) {
      if (record.kind === 'command') this.commands.push({ ...record })
      else if (record.kind === 'cancellation') this.cancellations.push({ ...record })
      else if (record.kind === 'dispatch' && record.timeKnown !== false &&
        record.action === 'close-tie' && record.command) {
        this.commands.push({
          kind: 'command', commandId: record.dispatchId,
          tieId: record.tieId, operation: record.command.operation,
          epoch: record.command.epoch, desired: record.command.desired ?? 'closed',
          at: record.command.at, receivedAt: record.receivedAt,
          source: 'service', planId: record.planId ?? null, optionId: record.optionId ?? null
        })
      }
      if (record.kind === 'local-check') {
        if (!this.site.ties[record.tieId]) continue
        // 现场核对是一条新的、带操作名的核对记录，不是旧触点的重放。
        this.attestations.push({
          tieId: record.tieId, operation: record.operation, epoch: record.epoch ?? null,
          position: record.position, at: record.at, receivedAt: record.receivedAt,
          checkId: record.checkId, operator: record.operator ?? null,
          note: record.note ?? null
        })
        this.commands.push({
          kind: 'command', commandId: record.checkId,
          tieId: record.tieId, operation: record.operation, epoch: record.epoch ?? null,
          desired: record.position, at: record.at, receivedAt: record.receivedAt,
          source: 'local', planId: null, note: record.note ?? null,
          operator: record.operator ?? null
        })
      }
    }
    for (const record of records) {
      if (record.kind === 'event') this.accept(record.event, record.dedupe !== false)
    }
    // 外部调度命令（command-accepted）也登记，用于把它的触点与历史基线区分开。
    for (const record of records) {
      if (record.kind !== 'event' || record.event.type !== 'command-accepted') continue
      const event = record.event
      if (!this.site.ties[event.device]) continue
      const payload = event.payload ?? {}
      if (typeof payload.operation !== 'string' || !payload.operation) continue
      const duplicate = this.commands.some(command =>
        command.tieId === event.device && command.operation === payload.operation &&
        (command.epoch === null || payload.epoch === undefined || command.epoch === payload.epoch))
      if (duplicate) continue
      this.commands.push({
        kind: 'command', commandId: `remote:${event.device}:${payload.operation}`,
        tieId: event.device, operation: payload.operation, epoch: payload.epoch ?? null,
        desired: payload.desired ?? 'closed',
        at: isFiniteNumber(payload.at) ? payload.at : null,
        receivedAt: event.receivedAt, source: 'remote', planId: null
      })
    }
    this.commands.sort((a, b) => order(a) - order(b) || a.receivedAt - b.receivedAt)
  }

  accept(event, dedupe = true) {
    const key = eventKey(event)
    if (dedupe && this.seen.has(key)) return false
    this.seen.add(key)
    const { device, type, payload } = event
    const p = payload ?? {}
    const obs = observationTimes(type, p)
    const at = obs.at

    if (type === 'mode' && this.site.sources[device]) {
      const entry = { sourceId: device, name: p.name, epoch: p.epoch ?? null, kw: p.kw,
        at, receivedAt: event.receivedAt }
      const prior = this.modes.get(device)
      if (!prior || newerObservation(at, prior.at)) this.modes.set(device, entry)
    } else if (type === 'derate' && this.site.sources[device]) {
      const entry = { sourceId: device, epoch: p.epoch ?? null, kw: p.kw,
        at, receivedAt: event.receivedAt }
      const prior = this.derates.get(device)
      if (!prior || newerObservation(at, prior.at)) this.derates.set(device, entry)
    } else if (type === 'sample') {
      this.samples.push({ device, tieId: this.tieForSample(device, p), at,
        aAt: obs.aAt, bAt: obs.bAt, hzA: p.hzA, hzB: p.hzB, degrees: p.degrees,
        receivedAt: event.receivedAt })
    } else if (type === 'contact' && this.site.ties[device]) {
      this.contacts.push({ tieId: device, operation: p.operation ?? null,
        epoch: p.epoch ?? null, state: p.state, at, receivedAt: event.receivedAt,
        late: isFiniteNumber(at) && at < event.receivedAt - this.lateThreshold })
    } else if (type === 'link' && this.site.ties[device]) {
      const entry = { tieId: device, state: p.state, at, receivedAt: event.receivedAt }
      const prior = this.links.get(device)
      if (!prior || newerObservation(at, prior.at, event.receivedAt, prior.receivedAt)) {
        this.links.set(device, entry)
      }
    } else if (type === 'run' && this.site.loads[device]) {
      this.loadReports.push({ loadId: device, action: p.action ?? null,
        stage: p.stage, at, receivedAt: event.receivedAt })
    } else if (type === 'load-meter') {
      const bus = this.busFor(device) ?? (this.site.buses[device] ? device : null)
      if (bus) this.meters.push({ device, bus, steadyKw: p.steadyKw, at,
        receivedAt: event.receivedAt })
    }
    return true
  }

  get lateThreshold() {
    return this.lateContactS ?? 20
  }

  tieForSample(device, payload) {
    if (typeof payload?.tie === 'string' && this.site.ties[payload.tie]) return payload.tie
    if (typeof device === 'string') {
      const match = device.match(/^([A-Za-z0-9_-]+)-sync$/u)
      if (match && this.site.ties[match[1]]) return match[1]
    }
    return null
  }

  busFor(device) {
    if (this.site.buses[device]) return device
    for (const [busId, bus] of Object.entries(this.site.buses)) {
      if (bus.source === device) return busId
      if (Array.isArray(bus.extraSources) && bus.extraSources.includes(device)) return busId
    }
    return null
  }

  source(sourceId) {
    return this.modes.get(sourceId) ?? null
  }

  derate(sourceId) {
    return this.derates.get(sourceId) ?? null
  }

  link(tieId) {
    return this.links.get(tieId) ?? null
  }

  samplesFor(tieId) {
    return this.samples
      .filter(sample => sample.tieId === tieId)
      .slice()
      .sort((a, b) => order(a) - order(b) || a.receivedAt - b.receivedAt)
  }

  commandsFor(tieId) {
    return this.commands.filter(command => command.tieId === tieId)
  }

  cancellationsFor(tieId, operation) {
    return this.cancellations
      .filter(item => item.tieId === tieId && item.operation === operation)
      .slice()
      .sort((a, b) => order(a) - order(b) || a.receivedAt - b.receivedAt)
  }

  /** 触点是否确实属于该命令：操作名、epoch、收件与观测时间都要对得上。 */
  relates(contact, command) {
    if (!command || !contact.operation || contact.operation !== command.operation) return false
    if (contact.epoch && command.epoch && contact.epoch !== command.epoch) return false
    if (contact.epoch && !command.epoch) return false
    if (isFiniteNumber(contact.at) && isFiniteNumber(command.at) && contact.at < command.at) return false
    if (contact.late) return false
    // 本服务发出的命令必须在发出（收件）之后才可能收到它的触点；
    // 外部调度命令只以 operation/epoch 关联，允许触点先于本服务收件。
    if (command.source === 'service' && contact.receivedAt <= command.receivedAt) return false
    return true
  }

  contactsFor(command) {
    return this.contacts
      .filter(contact => this.relates(contact, command))
      .slice()
      .sort((a, b) => order(a) - order(b) || a.receivedAt - b.receivedAt)
  }

  /** 没有关联到任何已登记命令的触点。 */
  unlinkedContacts(tieId) {
    return this.contacts.filter(contact => {
      if (contact.tieId !== tieId) return false
      if (!contact.operation) return true
      if (contact.late) return true
      return !this.commands.some(command =>
        command.operation === contact.operation &&
        (!contact.epoch || !command.epoch || contact.epoch === command.epoch))
    })
  }

  reportsFor(loadId) {
    return this.loadReports.filter(report => report.loadId === loadId)
  }

  metersForBus(busId) {
    return this.meters.filter(meter => meter.bus === busId)
  }
}

function order(record) {
  return isFiniteNumber(record.at) ? record.at : record.receivedAt
}

function newerObservation(at, priorAt, receivedAt, priorReceivedAt) {
  if (isFiniteNumber(at)) {
    if (!isFiniteNumber(priorAt)) return true
    return at >= priorAt
  }
  if (!isFiniteNumber(priorAt)) return (receivedAt ?? 0) >= (priorReceivedAt ?? 0)
  return false
}
