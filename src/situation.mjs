import {
  isFiniteNumber, worstSlip, angleBound, formatRange, requiredEnergy, busSources
} from './model.mjs'
import { buildTopology, baselinePicker } from './plant.mjs'
import { Evidence } from './evidence.mjs'
import { materializeSite, applicationListing } from './applications.mjs'

// 态势视图：把当前证据整理成交班与规划可用的形状。
// “有电”必须有实测；同步证据只在该窗口内有意义；负荷承诺从真实送电时刻起算。

const round = value => Math.round(value * 1000) / 1000

export function deriveSituation(baseSite, records, policy, now) {
  const site = materializeSite(baseSite, records)
  const evidence = new Evidence(site, records, policy)
  const topo = buildTopology(evidence, site, baselinePicker(policy, now), policy)
  const sections = topo.sections.map(section => sectionView(site, topo, section, evidence, policy, now))
  const ties = Object.values(topo.ties).map(tie => tieView(tie, topo, site, evidence, policy, now))
  const loads = loadView(site, topo, evidence, policy, now)
  const commitments = loads.filter(load => load.commitment)
    .map(load => ({ loadId: load.id, section: load.section, until: load.commitment.until }))
  const applications = applicationListing(records)
  return { site, sections, ties, loads, commitments, applications, topo, evidence, now, policy }
}

/** 对外的态势视图：去掉内部证据对象，仅保留可序列化的结论。 */
export function publicSituation(situation) {
  return {
    now: situation.now,
    site: situation.site,
    sections: situation.sections,
    ties: situation.ties,
    loads: situation.loads,
    commitments: situation.commitments,
    applications: situation.applications,
    policy: situation.policy
  }
}

function sectionView(site, topo, section, evidence, policy, now) {
  const sources = section.buses.flatMap(bus => busSources(site, bus))
  const live = sources.map(id => sourceView(site, evidence, id, policy, now))
  const forming = live.filter(item => item.forming)
  const blockers = live.filter(item => !item.forming)
    .map(item => ({ sourceId: item.sourceId, reason: item.reason }))
  const capacityKw = {
    lo: round(forming.reduce((sum, item) => sum + item.marginKw.lo, 0)),
    hi: round(forming.reduce((sum, item) => sum + item.marginKw.hi, 0))
  }
  const rampKwS = forming.reduce((sum, item) => sum + item.model.rampKwS, 0)
  const holdKWh = forming.reduce((sum, item) => sum + item.model.holdKWh, 0)

  const powerEvidence = []
  const energizedLoads = evidence.loadReports
    .filter(report => report.stage === 'energized' && isFiniteNumber(report.at))
    .sort((a, b) => a.at - b.at)
  for (const report of energizedLoads) {
    const load = site.loads[report.loadId]
    if (load && topo.busSection.get(load.bus) === section.id) {
      powerEvidence.push({ kind: 'load', id: report.loadId, at: report.at })
    }
  }
  for (const bus of section.buses) {
    for (const meter of evidence.metersForBus(bus)) {
      if (isFiniteNumber(meter.at) && now - meter.at <= policy.meterMaxAgeS &&
          Array.isArray(meter.steadyKw) && meter.steadyKw.every(isFiniteNumber) &&
          Math.max(...meter.steadyKw) > 0) {
        powerEvidence.push({ kind: 'meter', id: meter.device, at: meter.at,
          kw: meter.steadyKw })
      }
    }
  }
  const latestEvidence = powerEvidence.reduce((max, item) =>
    (max === null || item.at > max ? item.at : max), null)
  return {
    id: section.id, buses: section.buses, sources,
    forming, blockers,
    selfStarting: forming.length > 0,
    capacityKw, rampKwS: round(rampKwS), holdKWh: round(holdKWh),
    energized: powerEvidence.length > 0,
    energizedAt: latestEvidence,
    energizationEvidence: powerEvidence,
    rationale: forming.length
      ? `由 ${forming.map(item => item.sourceId).join('、')} 以 grid-forming 运行`
      : live.length
        ? '区内电源未报 grid-forming：' + live.map(item => `${item.sourceId}（${item.reason}）`).join('；')
        : '区内没有登记的电源',
    energizationReason: powerEvidence.length
      ? powerEvidence.map(item => item.kind === 'load'
        ? `负荷 ${item.id} 于 ${item.at}s 报告已送电`
        : `${item.id} 就地计量 ${formatRange(item.kw)}kW（${item.at}s）`).join('；')
      : '没有已送电负荷或有效的电源侧负荷计量，不能仅凭连接推定有电'
  }
}

function sourceView(site, evidence, sourceId, policy, now) {
  const model = site.sources[sourceId]
  const mode = evidence.source(sourceId)
  const base = { sourceId, model, forming: false, marginKw: { lo: 0, hi: 0 },
    epoch: mode?.epoch ?? null, modeAt: mode?.at ?? null, reason: null, deratedAt: null }
  if (!mode) return { ...base, reason: '没有控制模式实测' }
  if (!isFiniteNumber(mode.at)) return { ...base, reason: '控制模式缺少观测时间' }
  if (now - mode.at > policy.modeMaxAgeS) {
    return { ...base, reason: `控制模式实测已过期 ${Math.round(now - mode.at)}s` }
  }
  if (mode.name !== 'grid-forming') {
    return { ...base, reason: `控制模式为 ${mode.name ?? '未知'}，不是 grid-forming` }
  }
  if (!Array.isArray(mode.kw) || mode.kw.length !== 2 || !mode.kw.every(isFiniteNumber)) {
    return { ...base, reason: '模式回报缺少可用出力区间' }
  }
  const derate = evidence.derate(sourceId)
  let lo = Math.min(...mode.kw)
  let hi = Math.max(...mode.kw)
  if (derate) {
    if (derate.epoch && mode.epoch && derate.epoch !== mode.epoch) {
      return { ...base, reason: `降额 epoch ${derate.epoch} 与模式 epoch ${mode.epoch} 不一致` }
    }
    if (!Array.isArray(derate.kw) || derate.kw.length !== 2 || !derate.kw.every(isFiniteNumber)) {
      return { ...base, reason: '降额回报缺少可用出力区间' }
    }
    // 降额是同 epoch 下更新的可用出力区间：以它为准，再不超过电源峰值。
    lo = Math.max(0, Math.min(...derate.kw))
    hi = Math.min(model.peakKw, Math.max(...derate.kw))
    if (lo > hi) return { ...base, reason: '降额区间与电源峰值不相容' }
  }
  return { ...base, forming: true, marginKw: { lo: round(lo), hi: round(hi) },
    deratedAt: derate?.at ?? null, reason: null }
}

function tieView(tie, topo, site, evidence, policy, now) {
  const fromSection = topo.busSection.get(tie.from)
  const toSection = topo.busSection.get(tie.to)
  const same = fromSection === toSection
  const base = {
    id: tie.tieId, from: tie.from, to: tie.to,
    phase: tie.phase, note: tie.note,
    conducting: tie.conducting, confirmedPosition: tie.confirmedPosition,
    requiresLocalCheck: tie.requiresLocalCheck,
    operation: tie.operation, epoch: tie.epoch, desired: tie.desired, source: tie.source,
    movingAt: tie.movingAt, confirmedAt: tie.confirmedAt,
    cancelled: tie.cancelled, cancelAt: tie.cancelAt, cancelReason: tie.cancelReason,
    unresolved: tie.unresolved,
    fromSection, toSection, sameSection: same,
    travelS: tie.travelSConfig, limits: tie.limits,
    link: evidence.link(tie.tieId)
  }
  if (tie.conducting) {
    return { ...base, sync: null, merge: null }
  }
  const latest = evidence.samplesFor(tie.tieId)
    .filter(sample => isFiniteNumber(sample.at) && sample.at <= now + policy.futureToleranceS)
    .at(-1) ?? null
  return {
    ...base,
    sync: latest ? syncView(latest, tie.limits, policy, now) : emptySync('没有同步样本'),
    merge: null
  }
}

function emptySync(reason) {
  return { valid: false, reason, sampleAt: null, ageS: null }
}

/** 同步证据评估：窗口有效期、两侧采样错开、频率区间最坏滑差、相角范围最坏偏差。 */
export function syncView(sample, limits, policy, now) {
  if (!sample || !isFiniteNumber(sample.at)) return emptySync('同步样本缺少观测时间')
  const age = now - sample.at
  if (age < -policy.futureToleranceS) {
    return { ...emptySync('同步样本时间晚于当前场景时间'), sampleAt: sample.at, ageS: round(age) }
  }
  if (age > policy.syncMaxAgeS) {
    return { ...emptySync(`同步样本已过期 ${Math.round(age)}s（上限 ${policy.syncMaxAgeS}s）`),
      sampleAt: sample.at, ageS: round(age) }
  }
  if (!isFiniteNumber(sample.aAt) || !isFiniteNumber(sample.bAt)) {
    return { ...emptySync('同步样本缺少一侧采样时间'), sampleAt: sample.at, ageS: round(age) }
  }
  const skew = Math.abs(sample.aAt - sample.bAt)
  if (skew > limits.maxSkewS) {
    return { ...emptySync(`两侧采样错开 ${round(skew)}s，超过 ${limits.maxSkewS}s`),
      sampleAt: sample.at, ageS: round(age), skewS: round(skew) }
  }
  let slip = null
  if (Array.isArray(sample.hzA) && Array.isArray(sample.hzB)) {
    try { slip = worstSlip(sample.hzA, sample.hzB) } catch { slip = null }
  }
  if (slip === null) {
    return { ...emptySync('同步样本缺少可用的频率区间'), sampleAt: sample.at,
      ageS: round(age), skewS: round(skew) }
  }
  if (slip > limits.maxSlipHz) {
    return { ...emptySync(`最坏滑差 ${round(slip)}Hz，超过 ${limits.maxSlipHz}Hz`),
      sampleAt: sample.at, ageS: round(age), skewS: round(skew), slipHz: round(slip) }
  }
  let angle = null
  if (sample.degrees !== undefined) {
    try { angle = angleBound(sample.degrees) } catch { angle = null }
  }
  if (angle === null) {
    return { ...emptySync('同步样本缺少相角范围'), sampleAt: sample.at,
      ageS: round(age), skewS: round(skew), slipHz: round(slip) }
  }
  if (angle > limits.maxAngleDeg) {
    return { ...emptySync(`相角范围最坏可达 ${round(angle)}°，超过 ${limits.maxAngleDeg}°`),
      sampleAt: sample.at, ageS: round(age), skewS: round(skew),
      slipHz: round(slip), angleDeg: round(angle) }
  }
  return {
    valid: true, reason: null, sampleAt: sample.at, ageS: round(age),
    skewS: round(skew), slipHz: round(slip), angleDeg: round(angle),
    degrees: sample.degrees,
    detail: `滑差 ${round(slip)}Hz，相角 ${formatRange(sample.degrees)}°，两侧采样错开 ${round(skew)}s`
  }
}

function loadView(site, topo, evidence, policy, now) {
  const loads = []
  for (const [loadId, load] of Object.entries(site.loads)) {
    const section = topo.busSection.get(load.bus) ?? null
    const reports = evidence.reportsFor(loadId)
    const energized = reports.filter(report => report.stage === 'energized' && isFiniteNumber(report.at))
      .sort((a, b) => a.at - b.at).at(-1) ?? null
    const waiting = reports.filter(report => report.stage === 'start-waiting' && isFiniteNumber(report.at))
      .sort((a, b) => a.at - b.at).at(-1) ?? null
    const stopped = reports.filter(report =>
      (report.stage === 'stopped' || report.stage === 'off') && isFiniteNumber(report.at))
      .sort((a, b) => a.at - b.at).at(-1) ?? null

    let status = 'reported-idle'
    if (energized) status = 'energized'
    else if (waiting) status = 'start-waiting'
    if (stopped && (!energized || stopped.at > energized.at)) status = 'stopped'

    let commitment = null
    if (energized && status === 'energized') {
      const until = energized.at + load.minRunS
      commitment = {
        startedAt: energized.at,
        minRunS: load.minRunS,
        until,
        holding: now < until,
        interruptible: now >= until,
        basis: `负荷 ${loadId} 于 ${energized.at}s 报告已送电，最小运行段至 ${until}s`
      }
    }
    const latestAt = reports.reduce((max, report) =>
      (isFiniteNumber(report.at) && (max === null || report.at > max) ? report.at : max), null)

    // 候复电的最晚恢复时间从场景起点起算（场所资料 latest）。
    const waitingForPower = status === 'start-waiting' || status === 'reported-idle'
    loads.push({
      id: loadId, bus: load.bus, section, status,
      steadyKw: load.steadyKw,
      startupKw: load.startupKw, inrushS: load.inrushS, minRunS: load.minRunS,
      startup: { peakKw: load.startupKw, steadyKw: load.steadyKw, inrushS: load.inrushS,
        extraKw: round(load.startupKw - load.steadyKw) },
      energyRequiredKWh: round(requiredEnergy(load)),
      commitment: commitment?.holding ? commitment : null,
      commitmentRecord: commitment,
      latest: load.latest,
      deadline: waitingForPower ? load.latest : null,
      overdue: waitingForPower && now > load.latest,
      latestAt,
      reports
    })
  }
  return loads
}
