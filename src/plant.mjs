import { isFiniteNumber } from './model.mjs'

// 拓扑：由命令、取消记录与触点重放开关状态，再按确认合位划分电气分区。
// 收到命令、正在走位、闭合触点确认是三种不同状态，不能互相替代。

class UnionFind {
  constructor(nodes) {
    this.parent = new Map(nodes.map(node => [node, node]))
  }
  find(node) {
    let root = node
    while (this.parent.get(root) !== root) root = this.parent.get(root)
    while (this.parent.get(node) !== root) {
      const next = this.parent.get(node)
      this.parent.set(node, root)
      node = next
    }
    return root
  }
  union(a, b) {
    const ra = this.find(a)
    const rb = this.find(b)
    if (ra !== rb) this.parent.set(ra, rb)
  }
}

export const instant = record => {
  if (isFiniteNumber(record?.at)) return record.at
  if (isFiniteNumber(record?.receivedAt)) return record.receivedAt
  return -Infinity
}

const PHASE_LABELS = {
  issued: '命令已发出，尚未见走位回报',
  moving: '开关正在走位，位置未确认',
  'closed-confirmed': '辅助触点确认合位',
  'open-confirmed': '辅助触点确认分位',
  'failed-to-close': '合闸命令以分位结束，未合上',
  'failed-to-open': '分闸命令以合位结束，未分开',
  cancelled: '待执行动作已取消',
  failed: '动作失败，位置未确认',
  contested: '取消后仍收到闭合触点，位置矛盾',
  'baseline-closed': '未关联命令的触点曾报合位，只作旁证',
  'baseline-open': '未关联命令的触点曾报分位，只作旁证',
  'stale-baseline': '没有足够新的触点观测',
  unknown: '没有开关触点观测'
}

/**
 * 重放一条联络线。返回当前状态与历史条目。
 * phase: issued | moving | closed-confirmed | open-confirmed | failed-to-close |
 *        failed-to-open | cancelled | failed | contested | baseline-closed |
 *        baseline-open | stale-baseline | unknown
 */
export function replayTie(evidence, tieId, baseline, policy) {
  const entries = []
  for (const command of evidence.commandsFor(tieId)) {
    const related = evidence.contactsFor(command)
    const terminals = related.filter(contact => contact.state === 'closed' || contact.state === 'open')
    const moving = related.filter(contact => contact.state === 'moving')
    const terminal = terminals.at(-1) ?? null
    const lastMoving = moving.at(-1) ?? null
    const cancels = evidence.cancellationsFor(tieId, command.operation)
      .filter(item => instant(item) >= instant(command))
    const cancel = cancels.at(-1) ?? null
    const failures = evidence.cancellationsFor(tieId, command.operation)
      .filter(item => item.phase === 'failed' && instant(item) >= instant(command) &&
        (!cancel || instant(item) > instant(cancel)))
    const failure = failures.at(-1) ?? null

    let phase = 'issued'
    let confirmedAt = null
    let usedContact = lastMoving
    let cancelSeen = false
    if (terminal) {
      usedContact = terminal
      confirmedAt = terminal.at
      phase = terminal.state === 'closed'
        ? (command.desired === 'closed' ? 'closed-confirmed' : 'failed-to-open')
        : (command.desired === 'open' ? 'open-confirmed' : 'failed-to-close')
    } else if (lastMoving) {
      phase = 'moving'
    }
    if (command.source === 'local' && !terminal) {
      // 现场核对自带位置，是新的观测，不是旧触点重放。
      usedContact = { state: command.desired, at: command.at, receivedAt: command.receivedAt }
      confirmedAt = command.at
      phase = command.desired === 'closed' ? 'closed-confirmed' : 'open-confirmed'
    }

    if (cancel) {
      cancelSeen = true
      if (terminal) {
        // 取消晚于已确认的终态：位置已定，取消不再改变物理状态。
        // 取消早于该终态（或终态在取消后才到）：位置矛盾，不能据此开通分区。
        if (instant(terminal) > instant(cancel)) phase = 'contested'
        else if (instant(terminal) === instant(cancel)) phase = 'contested'
      } else {
        // 尚未见终态：取消生效。已见走位的，需现场核对是否已部分驱动。
        phase = 'cancelled'
      }
    }
    if (failure && (!cancel || instant(failure) > instant(cancel)) && !terminal) {
      phase = 'failed'
    }

    entries.push({
      operation: command.operation, epoch: command.epoch ?? null, desired: command.desired,
      source: command.source ?? 'remote', commandAt: instant(command),
      receivedAt: command.receivedAt ?? null,
      operator: command.operator ?? null,
      phase, confirmedAt,
      contact: usedContact ? { state: usedContact.state, at: usedContact.at,
        receivedAt: usedContact.receivedAt } : null,
      cancelAt: cancel?.at ?? null, cancelReason: cancel?.reason ?? null,
      failureReason: failure?.reason ?? null,
      cancelled: cancelSeen
    })
  }

  entries.sort((a, b) => a.commandAt - b.commandAt || (a.receivedAt ?? 0) - (b.receivedAt ?? 0))
  const current = entries.at(-1) ?? null

  // 电气导通由“已确认的触点位置”决定，而不是命令意图：
  // 合闸失败但触点确认合位，仍算连接；取消早于确认的，位置矛盾，不算。
  const confirmedPosition = current?.contact?.state === 'closed' || current?.contact?.state === 'open'
    ? current.contact.state
    : null
  const conducting = confirmedPosition === 'closed' && current?.phase !== 'contested'

  let phase
  let note
  let requiresLocalCheck = false
  if (current) {
    phase = current.phase
    note = PHASE_LABELS[phase] ?? phase
    requiresLocalCheck = ['issued', 'moving', 'failed-to-close', 'failed-to-open',
      'failed', 'contested', 'cancelled'].includes(phase)
    if (phase === 'cancelled' && current.desired === 'closed') {
      note = '待执行的合岛已取消，不会再次发出；开关可能已被部分驱动，需现场核对'
      requiresLocalCheck = true
    }
    if (phase === 'contested') requiresLocalCheck = true
    if (current.source === 'local') {
      note = `现场核对（${current.operator ?? '未署名'}）：${current.contact?.state === 'closed' ? '合位' : '分位'}`
    }
  } else if (baseline) {
    if (baseline.late) {
      phase = 'stale-baseline'
      note = `迟到的旧辅助触点（观测于 ${baseline.at}s，收于 ${baseline.receivedAt}s），不能当作当前位置`
      requiresLocalCheck = true
    } else if (baseline.usable) {
      phase = baseline.state === 'closed' ? 'baseline-closed' : 'baseline-open'
      note = `未关联命令的触点（${baseline.state}，${Math.round(baseline.age)}s 前），只作旁证`
      requiresLocalCheck = true
    } else {
      phase = 'stale-baseline'
      note = '没有足够新的触点观测'
      requiresLocalCheck = true
    }
  } else {
    phase = 'unknown'
    note = '没有开关触点观测'
    requiresLocalCheck = true
  }

  return {
    tieId, phase, note, requiresLocalCheck,
    conducting,
    confirmedPosition,
    operation: current?.operation ?? null, epoch: current?.epoch ?? null,
    desired: current?.desired ?? null, source: current?.source ?? null,
    confirmedAt: current?.confirmedAt ?? null, commandAt: current?.commandAt ?? null,
    movingAt: ['issued', 'moving'].includes(phase)
      ? (current?.contact?.at ?? current?.commandAt ?? null) : null,
    cancelled: current?.cancelled ?? false, cancelAt: current?.cancelAt ?? null,
    cancelReason: current?.cancelReason ?? null,
    commandReceivedAt: current?.receivedAt ?? null,
    unresolved: Boolean(current) && !['closed-confirmed', 'open-confirmed'].includes(current.phase),
    latest: current, history: entries
  }
}

/** 当前电气分区。确认合位的联络线才连通两侧。 */
export function buildTopology(evidence, site, baselineFor, policy) {
  const buses = Object.keys(site.buses)
  const uf = new UnionFind(buses)
  const ties = {}
  for (const [tieId, tie] of Object.entries(site.ties)) {
    const runtime = replayTie(evidence, tieId, baselineFor(tieId, evidence), policy)
    ties[tieId] = { ...runtime, from: tie.from, to: tie.to, travelSConfig: tie.travelS,
      limits: { maxSlipHz: tie.maxSlipHz, maxAngleDeg: tie.maxAngleDeg, maxSkewS: tie.maxSkewS } }
    if (runtime.conducting) uf.union(tie.from, tie.to)
  }
  const grouped = new Map()
  for (const bus of buses) {
    const root = uf.find(bus)
    if (!grouped.has(root)) grouped.set(root, [])
    grouped.get(root).push(bus)
  }
  const sections = []
  const busSection = new Map()
  let index = 0
  for (const [, members] of grouped) {
    const id = `sec-${index++}`
    for (const bus of members) busSection.set(bus, id)
    sections.push({ id, buses: members })
  }
  return { sections, busSection, ties }
}

/** 基线触点供拓扑使用：不与任何已登记命令关联、且不在明显补报迟到的。 */
export function baselinePicker(policy, now) {
  return (tieId, evidence) => {
    const unlinked = evidence.unlinkedContacts(tieId)
      .slice()
      .sort((a, b) => instant(a) - instant(b))
    let latest = null
    for (const contact of unlinked) {
      if (contact.late) continue
      if (!latest || instant(contact) > instant(latest)) latest = contact
    }
    if (!latest) {
      const lateOne = unlinked.at(-1)
      if (!lateOne) return null
      return { state: lateOne.state, at: lateOne.at, receivedAt: lateOne.receivedAt,
        age: isFiniteNumber(lateOne.at) ? now - lateOne.at : Infinity, usable: false, late: true }
    }
    const age = isFiniteNumber(latest.at) ? now - latest.at : Infinity
    return { state: latest.state, at: latest.at, receivedAt: latest.receivedAt,
      age, usable: age <= policy.baselineContactMaxAgeS, late: false }
  }
}
