import { isFiniteNumber } from './model.mjs'
import { instant } from './plant.mjs'

// 规划：在当前证据范围内给出可行的“下一步”。
// 选项只分三类：独立恢复某段、等待短同步窗、取消待执行的合岛。
// 任何“从两岛额定电压/相近频率推定可闭合”或“让只跟随光伏的分区独立起机”都会被拒绝，
// 并给出具体缺什么证据。

const round = value => Math.round(value * 1000) / 1000

export function buildPlan(situation, policy, now = situation.now ?? null) {
  const time = now ?? situation.now
  const options = []
  const sections = situation.sections
  const ties = situation.ties
  const loads = situation.loads

  const bySection = new Map(sections.map(section => [section.id, section]))

  for (const section of sections) {
    if (section.selfStarting && !section.energized) {
      const candidates = loads.filter(load => load.section === section.id &&
        load.status !== 'energized' && load.status !== 'stopped')
      for (const load of candidates) {
        const check = firmedLoad(section, load, time)
        const option = {
          kind: 'energize-section',
          id: `energize:${section.id}:${load.id}`,
          section: section.id, buses: section.buses,
          load: load.id, busesTarget: [load.bus],
          feasible: check.feasible,
          blockers: check.blockers,
          assumptions: check.assumptions,
          preview: check.preview,
          hardwareCheck: check.hardwareCheck
        }
        options.push(option)
      }
    } else if (!section.selfStarting) {
      const reason = section.blockers.length
        ? '分区内没有处于 grid-forming 的电源：' + section.blockers.map(item =>
          `${item.sourceId}（${item.reason}）`).join('；')
        : '分区内没有能自行建立基准的电源'
      const pendingLoads = loads.filter(load => load.section === section.id &&
        load.status !== 'energized' && load.status !== 'stopped')
      for (const load of pendingLoads) {
        options.push({
          kind: 'energize-section', id: `energize:${section.id}:${load.id}`,
          section: section.id, buses: section.buses, load: load.id,
          feasible: false, blockers: [reason],
          assumptions: [], preview: '不能安排独立起机', hardwareCheck: true
        })
      }
    }
  }

  for (const tie of ties) {
    if (tie.conducting) continue
    const from = bySection.get(tie.fromSection)
    const to = bySection.get(tie.toSection)
    if (!from || !to || !from.selfStarting || !to.selfStarting) {
      const missing = [!from?.selfStarting && tie.from, !to?.selfStarting && tie.to].filter(Boolean)
      const missingBlockers = missing.length
        ? [`${missing.join('、')} 所在分区没有能够自行建立基准的电源，不能靠闭合推定并列`]
        : []
      options.push({
        kind: 'close-tie', id: `close:${tie.id}:${tie.phase}`,
        tie: tie.id, from: tie.from, to: tie.to, phase: tie.phase,
        feasible: false,
        blockers: [
          ...(tie.requiresLocalCheck ? [`开关位置未确认：${tie.note}`] : []),
          ...missingBlockers
        ],
        sync: tie.sync, wait: null,
        assumptions: [], preview: '当前不能闭合', hardwareCheck: true
      })
      continue
    }
    const scope = mergeScope(tie, from, to, ties, sections)
    const blockers = []
    const assumptions = []
    // “是否还需本地检查”：只有位置未经确认或通信离线时才要求现场检查。
    const hardwareCheck = tie.requiresLocalCheck || tie.link?.state === 'offline'

    if (tie.unresolved || ['issued', 'moving'].includes(tie.phase)) {
      blockers.push('开关命令已发出或可能正在走位，须先确认位置，不能再发合闸命令')
    }
    if (tie.cancelled) blockers.push('该联络线的待执行合岛已取消；如确需恢复请重新申请')
    if (tie.phase === 'contested') blockers.push('取消后仍收到闭合触点，须现场核对开关实际位置')
    if (tie.link?.state === 'offline') blockers.push('联络线通信离线，不能远程操作')
    const sync = tie.sync
    if (!sync || !sync.valid) {
      blockers.push(sync ? sync.reason : '没有同步证据')
    }
    // 承诺保护：两侧有不可中断的运行段时，合岛不得使其停电。
    for (const commitment of situation.commitments) {
      if (commitment.section === from.id || commitment.section === to.id) {
        assumptions.push(`负荷 ${commitment.loadId} 的最短运行段持续到 ${commitment.until}s，合岛不得中断`)
      }
    }
    const ready = blockers.length === 0
    const optional = []
    if (!ready && sync && !sync.valid) {
      optional.push({
        kind: 'wait-for-sync', id: `wait:${tie.id}:${round(time)}`,
        tie: tie.id, until: round(time + policy.maxWaitS),
        note: `在 ${round(time + policy.maxWaitS)}s 前等待新的同步样本；到期无有效样本即放弃`
      })
    }
    options.push({
      kind: 'close-tie', id: `close:${tie.id}`,
      tie: tie.id, from: tie.from, to: tie.to, phase: tie.phase,
      fromSection: from.id, toSection: to.id,
      feasible: ready,
      blockers, assumptions,
      sync,
      scope,
      wait: sync && !sync.valid ? {
        available: true, until: round(time + policy.maxWaitS), seconds: policy.maxWaitS
      } : null,
      preview: ready
        ? `可在 ${tie.travelS[0]}..${tie.travelS[1]}s 行程内执行合闸，随后由辅助触点确认`
        : '缺证据，暂不执行合闸',
      hardwareCheck,
      alternatives: optional
    })
  }

  // 当前未完成的待执行合岛动作：允许取消。
  for (const tie of ties) {
    if (!['issued', 'moving'].includes(tie.phase)) continue
    if (tie.desired === 'open') continue
    options.push({
      kind: 'cancel-pending-merge', id: `cancel:${tie.id}:${tie.operation}`,
      tie: tie.id, operation: tie.operation, phase: tie.phase,
      feasible: true, blockers: [], assumptions: [],
      preview: '取消该待执行合岛；不会补发合闸命令，开关可能已部分驱动，需现场核对'
    })
  }
  for (const tie of ties) {
    if (!tie.cancelled) continue
    options.push({
      kind: 'cancel-pending-merge', id: `done-cancel:${tie.id}:${tie.operation}`,
      tie: tie.id, operation: tie.operation, phase: tie.phase,
      feasible: false, blockers: ['该动作已取消'], assumptions: [],
      preview: '已取消，不会补发'
    })
  }

  const pendingApplications = situation.applications.pending.map(item => ({
    id: item.id, type: item.type, at: item.at, status: item.status, reason: item.reason
  }))

  return {
    at: time,
    options,
    feasible: options.filter(option => option.feasible),
    pendingApplications,
    // 不会因为两侧频率接近或额定电压相同就给出合岛建议。
    notes: [
      '合岛必须来自当前同步样本，并在窗口内由辅助触点确认合位',
      '只跟随光伏的分区不会被安排独立起机',
      '已在最小运行段的负荷承诺优先于合岛'
    ]
  }
}

function firmedLoad(section, load, now) {
  const blockers = []
  const assumptions = []
  if (load.overdue) {
    blockers.push(`负荷 ${load.id} 的最后恢复时间 ${load.latest}s 已过（当前 ${now}s），需调度重新确认`)
  }
  if (load.status === 'energized') blockers.push('负荷已送电')
  const capacity = section.capacityKw
  if (load.startupKw > capacity.lo) {
    blockers.push(`启动需求 ${load.startupKw}kW 超过当前可供裕度下界 ${capacity.lo}kW`)
  }
  const energy = load.energyRequiredKWh
  if (energy > section.holdKWh) {
    blockers.push(`最小运行段需 ${energy}kWh，超过可持能量 ${section.holdKWh}kWh`)
  }
  const rampNeed = (load.startupKw - load.steadyKw) / Math.max(load.inrushS, 0.001)
  if (section.rampKwS > 0 && rampNeed > section.rampKwS) {
    assumptions.push(`启动增量 ${round(load.startupKw - load.steadyKw)}kW 需在 ${load.inrushS}s 内爬坡，`
      + `需求 ${round(rampNeed)}kW/s 已超过电源合计 ${section.rampKwS}kW/s 时需延长爬坡`)
  }
  const deadline = load.latest
  if (!load.overdue && deadline !== null) {
    assumptions.push(`须在 ${deadline}s 前完成送电，启动冲击 ${load.inrushS}s`)
  }
  return {
    feasible: blockers.length === 0,
    blockers,
    assumptions,
    preview: blockers.length === 0
      ? `先由 ${section.forming.map(item => item.sourceId).join('、')} 建压，再向 ${load.id} 送电`
      : '当前不能起机',
    hardwareCheck: false
  }
}

/** 合岛会带动哪些段：被并接的分区，以及仅通过本次合岛才连上的下游。 */
function mergeScope(tie, from, to, ties, sections) {
  const touched = new Set([from.id, to.id])
  let changed = true
  while (changed) {
    changed = false
    for (const other of ties) {
      if (other.conducting || other === tie) continue
      const a = other.fromSection
      const b = other.toSection
      // 只吸收可由这次合岛间接连上、且本身能建压的分区；不把只跟随光伏/无法建压的段算进来。
      if (touched.has(a) && !touched.has(b)) {
        const section = sections.find(item => item.id === b)
        if (section?.selfStarting) { touched.add(b); changed = true }
      } else if (touched.has(b) && !touched.has(a)) {
        const section = sections.find(item => item.id === a)
        if (section?.selfStarting) { touched.add(a); changed = true }
      }
    }
  }
  const buses = sections.filter(section => touched.has(section.id))
    .flatMap(section => section.buses)
  return { sections: [...touched], buses }
}
