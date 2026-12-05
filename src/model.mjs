// 领域基础：时间、区间、场地校验与负荷用能。
// 场景时间单位是秒，功率 kW，电量 kWh。

export const DEFAULT_POLICY = Object.freeze({
  // 同步表读数距场景当前时间的最大有效时长。
  syncMaxAgeS: 12,
  // 控制模式是闩锁状态，但过旧的报告不能支撑起机承诺。
  modeMaxAgeS: 600,
  // 未关联命令的辅助触点，只能作为“当前位置”的旁证，且必须足够新。
  baselineContactMaxAgeS: 120,
  // 就地负荷计量的有效时长。
  meterMaxAgeS: 120,
  // 观测时间早于收件时间太多，视为补报的旧触点，不得当作现状。
  lateContactS: 20,
  // 观测时间允许领先场景时间的容差（设备时标误差）。
  futureToleranceS: 5,
  // 等待同步窗的默认时长。
  maxWaitS: 20,
  maxBodyBytes: 1024 * 1024,
  // 就地计量达到稳定值的这一比例，视为该段可能正在带载。
  meterRunningRatio: 0.8
})

export class InputError extends Error {
  constructor(message) {
    super(message)
    this.name = 'InputError'
  }
}

export class ConflictError extends InputError {
  constructor(message, details = {}) {
    super(message)
    this.name = 'ConflictError'
    this.details = details
  }
}

export function assert(condition, message) {
  if (!condition) throw new InputError(message)
}

export const isFiniteNumber = value => typeof value === 'number' && Number.isFinite(value)
export const isNonNegativeInteger = value => Number.isSafeInteger(value) && value >= 0
export const isPositive = value => isFiniteNumber(value) && value > 0

export function parseRange(value, label) {
  assert(Array.isArray(value) && value.length === 2 && value.every(isFiniteNumber),
    `${label} 应为两个有限数值组成的区间`)
  const lo = Math.min(value[0], value[1])
  const hi = Math.max(value[0], value[1])
  return { lo, hi }
}

export const formatRange = value => (Array.isArray(value) && value.length === 2
  ? `${Math.min(value[0], value[1])}..${Math.max(value[0], value[1])}`
  : String(value))

/** 两台表频率区间的最坏滑差：两区间端点差的最大绝对值。 */
export function worstSlip(hzA, hzB) {
  const a = parseRange(hzA, 'hzA')
  const b = parseRange(hzB, 'hzB')
  return Math.max(Math.abs(a.lo - b.hi), Math.abs(a.hi - b.lo))
}

/** 老表只给相角范围时，取范围两端最大的绝对值，不能按中心值判定。 */
export function angleBound(degrees) {
  const d = parseRange(degrees, 'degrees')
  return Math.max(Math.abs(d.lo), Math.abs(d.hi))
}

/** 设备观测时间。sample 的一侧时间缺失时也保留，校核时再判定。 */
export function observationTimes(type, payload) {
  const p = payload && typeof payload === 'object' ? payload : {}
  if (type === 'sample') {
    const aAt = isFiniteNumber(p.aAt) ? p.aAt : null
    const bAt = isFiniteNumber(p.bAt) ? p.bAt : null
    const explicit = isFiniteNumber(p.sampleAt) ? p.sampleAt : isFiniteNumber(p.at) ? p.at : null
    const derived = aAt !== null && bAt !== null ? Math.max(aAt, bAt) : aAt ?? bAt
    return { at: explicit ?? derived, aAt, bAt }
  }
  return { at: isFiniteNumber(p.at) ? p.at : null, aAt: null, bAt: null }
}

/** minRunS 内的用能：先按 startupKw 持续 inrushS，再按 steadyKw。 */
export function requiredEnergy(load, minRunS = load.minRunS) {
  const startupS = Math.min(load.inrushS, minRunS)
  return (load.startupKw * startupS + load.steadyKw * (minRunS - startupS)) / 3600
}

export function validateSite(site) {
  assert(site && typeof site === 'object' && !Array.isArray(site), '场地资料应为 JSON 对象')
  for (const name of ['buses', 'sources', 'ties', 'loads']) {
    const section = site[name]
    assert(section && typeof section === 'object' && !Array.isArray(section),
      `场地资料缺少 ${name}`)
  }
  for (const [id, bus] of Object.entries(site.buses)) {
    assert(typeof bus.source === 'string' && bus.source, `母线 ${id} 缺少电源`)
    assert(site.sources[bus.source], `母线 ${id} 的电源 ${bus.source} 未登记`)
    if (bus.extraSources !== undefined) {
      assert(Array.isArray(bus.extraSources), `母线 ${id} 的 extraSources 应为数组`)
      for (const source of bus.extraSources) {
        assert(site.sources[source], `母线 ${id} 的电源 ${source} 未登记`)
      }
    }
  }
  for (const [id, source] of Object.entries(site.sources)) {
    assert(typeof source.formsGrid === 'boolean', `电源 ${id} 缺少 formsGrid`)
    if (source.formsGrid) {
      for (const key of ['rampKwS', 'peakKw', 'holdKWh']) {
        assert(isPositive(source[key]), `电源 ${id} 的 ${key} 应大于 0`)
      }
    } else {
      assert(isPositive(source.peakKw), `电源 ${id} 的 peakKw 应大于 0`)
      assert(isFiniteNumber(source.stableInputS) && source.stableInputS >= 0,
        `电源 ${id} 的 stableInputS 应不小于 0`)
    }
  }
  for (const [id, tie] of Object.entries(site.ties)) {
    assert(site.buses[tie.from], `联络 ${id} 的 from 母线不存在`)
    assert(site.buses[tie.to], `联络 ${id} 的 to 母线不存在`)
    assert(tie.from !== tie.to, `联络 ${id} 的两端不能是同一母线`)
    for (const key of ['maxSlipHz', 'maxAngleDeg', 'maxSkewS']) {
      assert(isPositive(tie[key]), `联络 ${id} 的 ${key} 应大于 0`)
    }
    const travel = parseRange(tie.travelS, `联络 ${id} 的 travelS`)
    assert(travel.lo > 0, `联络 ${id} 的动作行程应大于 0`)
  }
  const busIds = new Set(Object.keys(site.buses))
  for (const [id, load] of Object.entries(site.loads)) {
    assert(typeof load.bus === 'string' && busIds.has(load.bus), `负荷 ${id} 的母线不存在`)
    for (const key of ['steadyKw', 'startupKw', 'inrushS', 'minRunS', 'latest']) {
      assert(isFiniteNumber(load[key]) && load[key] >= 0, `负荷 ${id} 的 ${key} 应不小于 0`)
    }
    assert(load.startupKw >= load.steadyKw, `负荷 ${id} 的 startupKw 应不小于 steadyKw`)
    assert(load.inrushS <= load.minRunS, `负荷 ${id} 的 inrushS 应不大于 minRunS`)
  }
}

export const clone = value => JSON.parse(JSON.stringify(value))

/** 母线登记的电源，含后续申请的增补电源。 */
export function busSources(site, busId) {
  const bus = site.buses[busId]
  if (!bus) return []
  const sources = []
  if (typeof bus.source === 'string') sources.push(bus.source)
  if (Array.isArray(bus.extraSources)) sources.push(...bus.extraSources)
  return sources.filter(source => site.sources[source])
}

/** 电源所在的母线；同一电源只挂一处。 */
export function sourceBus(site, sourceId) {
  for (const busId of Object.keys(site.buses)) {
    if (busSources(site, busId).includes(sourceId)) return busId
  }
  return null
}
