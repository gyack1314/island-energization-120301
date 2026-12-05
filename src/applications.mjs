import {
  assert, isFiniteNumber, parseRange, validateSite, clone, InputError
} from './model.mjs'

// 场景申请：把电源、接线、负荷的变更作为可审计的申请。受理后才进入场地资料；
// 未完成的申请保留状态，并重复提交视为幂等。

const APPLICATION_TYPES = new Set(['add-source', 'add-tie', 'add-load', 'add-bus'])
export const APPLICATION_STATUSES = new Set(['received', 'accepted', 'rejected'])

function object(value, label) {
  assert(value && typeof value === 'object' && !Array.isArray(value), `${label} 应为对象`)
  return value
}

function validateSourceShape(id, body) {
  object(body, `电源 ${id}`)
  assert(typeof body.formsGrid === 'boolean', `电源 ${id} 缺少 formsGrid`)
  if (body.formsGrid) {
    for (const key of ['rampKwS', 'peakKw', 'holdKWh']) {
      assert(isFiniteNumber(body[key]) && body[key] > 0, `电源 ${id} 的 ${key} 应大于 0`)
    }
    return { formsGrid: true, rampKwS: body.rampKwS, peakKw: body.peakKw, holdKWh: body.holdKWh }
  }
  assert(isFiniteNumber(body.peakKw) && body.peakKw > 0, `电源 ${id} 的 peakKw 应大于 0`)
  assert(isFiniteNumber(body.stableInputS) && body.stableInputS >= 0,
    `电源 ${id} 的 stableInputS 应不小于 0`)
  return { formsGrid: false, peakKw: body.peakKw, stableInputS: body.stableInputS }
}

function validateTieShape(id, body) {
  object(body, `联络 ${id}`)
  for (const key of ['from', 'to']) {
    assert(typeof body[key] === 'string' && body[key], `联络 ${id} 缺少 ${key}`)
  }
  for (const key of ['maxSlipHz', 'maxAngleDeg', 'maxSkewS']) {
    assert(isFiniteNumber(body[key]) && body[key] > 0, `联络 ${id} 的 ${key} 应大于 0`)
  }
  const travel = parseRange(body.travelS, `联络 ${id} 的 travelS`)
  assert(travel.lo > 0, `联络 ${id} 的 travelS 应大于 0`)
  return { from: body.from, to: body.to, maxSlipHz: body.maxSlipHz,
    maxAngleDeg: body.maxAngleDeg, maxSkewS: body.maxSkewS, travelS: [travel.lo, travel.hi] }
}

function validateLoadShape(id, body) {
  object(body, `负荷 ${id}`)
  assert(typeof body.bus === 'string' && body.bus, `负荷 ${id} 缺少母线`)
  for (const key of ['steadyKw', 'startupKw', 'inrushS', 'minRunS', 'latest']) {
    assert(isFiniteNumber(body[key]) && body[key] >= 0, `负荷 ${id} 的 ${key} 应不小于 0`)
  }
  assert(body.startupKw >= body.steadyKw, `负荷 ${id} 的 startupKw 应不小于 steadyKw`)
  assert(body.inrushS <= body.minRunS, `负荷 ${id} 的 inrushS 应不大于 minRunS`)
  return { bus: body.bus, steadyKw: body.steadyKw, startupKw: body.startupKw,
    inrushS: body.inrushS, minRunS: body.minRunS, latest: body.latest }
}

/** 校验申请本身的结构；结构不符抛 InputError。 */
export function validateApplication(raw) {
  const body = object(raw, '申请')
  assert(typeof body.id === 'string' && body.id, '申请缺少 id')
  assert(typeof body.type === 'string' && APPLICATION_TYPES.has(body.type),
    `申请 type 应为 ${[...APPLICATION_TYPES].join(' / ')}`)
  assert(isFiniteNumber(body.at) && body.at >= 0, '申请缺少非负的场景时间 at')
  const applicant = body.applicant ?? 'dispatch'
  assert(typeof applicant === 'string' && applicant, 'applicant 应为非空字符串')

  if (body.type === 'add-source') {
    assert(typeof body.sourceId === 'string' && body.sourceId, '申请缺少 sourceId')
    const source = validateSourceShape(body.sourceId, body.source)
    let newBus = null
    if (body.newBus !== undefined) {
      const bus = object(body.newBus, 'newBus')
      assert(typeof bus.id === 'string' && bus.id, 'newBus 缺少 id')
      newBus = { id: bus.id }
    } else {
      assert(typeof body.busId === 'string' && body.busId, '申请缺少 busId 或 newBus')
    }
    return { id: body.id, type: body.type, at: body.at, applicant,
      application: { sourceId: body.sourceId, source,
        busId: body.busId ?? null, newBusId: newBus?.id ?? null } }
  }
  if (body.type === 'add-tie') {
    assert(typeof body.tieId === 'string' && body.tieId, '申请缺少 tieId')
    return { id: body.id, type: body.type, at: body.at, applicant,
      application: { tieId: body.tieId, tie: validateTieShape(body.tieId, body.tie) } }
  }
  if (body.type === 'add-load') {
    assert(typeof body.loadId === 'string' && body.loadId, '申请缺少 loadId')
    return { id: body.id, type: body.type, at: body.at, applicant,
      application: { loadId: body.loadId, load: validateLoadShape(body.loadId, body.load) } }
  }
  if (body.type === 'add-bus') {
    assert(typeof body.busId === 'string' && body.busId, '申请缺少 busId')
    assert(typeof body.sourceId === 'string' && body.sourceId, '申请缺少 sourceId')
    return { id: body.id, type: body.type, at: body.at, applicant,
      application: { busId: body.busId, sourceId: body.sourceId } }
  }
  throw new InputError('无法识别的申请类型')
}

/**
 * 冲突检测与实际并入。返回并入后的新场地副本；不修改传入的 site。
 * 冲突（重名、引用不存在）抛 InputError，由调用方决定拒绝还是保留待补。
 */
export function applyApplication(site, application, type) {
  const next = clone(site)
  if (type === 'add-source') {
    const { sourceId, source, busId, newBusId } = application
    assert(!next.sources[sourceId], `电源 ${sourceId} 已存在`)
    if (newBusId) {
      assert(!next.buses[newBusId], `母线 ${newBusId} 已存在`)
      next.buses[newBusId] = { source: sourceId }
    } else {
      assert(next.buses[busId], `母线 ${busId} 不存在`)
      // 一台母线可以并挂多台电源；额外电源记入 extraSources。
      const bus = next.buses[busId]
      if (bus.source !== sourceId) {
        const extras = bus.extraSources ?? []
        assert(!extras.includes(sourceId), `电源 ${sourceId} 已挂在母线 ${busId}`)
        next.buses[busId] = { ...bus, extraSources: [...extras, sourceId] }
      }
    }
    next.sources[sourceId] = { ...source }
  } else if (type === 'add-bus') {
    const { busId, sourceId } = application
    assert(!next.buses[busId], `母线 ${busId} 已存在`)
    assert(next.sources[sourceId], `电源 ${sourceId} 未登记`)
    next.buses[busId] = { source: sourceId }
  } else if (type === 'add-tie') {
    const { tieId, tie } = application
    assert(!next.ties[tieId], `联络 ${tieId} 已存在`)
    assert(next.buses[tie.from], `母线 ${tie.from} 不存在`)
    assert(next.buses[tie.to], `母线 ${tie.to} 不存在`)
    assert(tie.from !== tie.to, `联络 ${tieId} 的两端不能是同一母线`)
    next.ties[tieId] = { ...tie }
  } else if (type === 'add-load') {
    const { loadId, load } = application
    assert(!next.loads[loadId], `负荷 ${loadId} 已存在`)
    assert(next.buses[load.bus], `负荷 ${load.bus} 的母线不存在`)
    next.loads[loadId] = { ...load }
  } else {
    throw new InputError('无法应用的申请类型')
  }
  validateSite(next)
  return next
}

/** 从申请记录重建当前场地。只有 accepted 的申请生效；应用失败则抛出（应由写入端保证）。 */
export function materializeSite(baseSite, records) {
  let site = clone(baseSite)
  for (const record of records) {
    if (record.kind !== 'application' || record.status !== 'accepted') continue
    try {
      site = applyApplication(site, record.application, record.type)
    } catch (error) {
      throw new Error(`申请 ${record.id} 无法应用：${error.message}`, { cause: error })
    }
  }
  return site
}

/** 交班用的申请清单：完成的与仍未完成的都要有。 */
export function applicationListing(records) {
  const items = []
  for (const record of records) {
    if (record.kind !== 'application') continue
    items.push({
      id: record.id, type: record.type, at: record.at, applicant: record.applicant,
      status: record.status, receivedAt: record.receivedAt,
      reason: record.reason ?? null,
      application: record.application
    })
  }
  const pending = items.filter(item => item.status !== 'accepted')
  return { items, pending, accepted: items.filter(item => item.status === 'accepted') }
}
