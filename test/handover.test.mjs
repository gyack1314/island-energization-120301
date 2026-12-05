import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { makeSim, arrangeMergeableAB } from './support/scene.mjs'

const site = () => JSON.parse(readFileSync(new URL('../inputs/site.json', import.meta.url)))

test('交班记录区分已送电、调度保留与候复电负荷', () => {
  const h = makeSim(site(), { now: 145 })
  h.event({ receivedAt: 88, device: 'guard', type: 'run',
    payload: { action: 'l01', stage: 'energized', at: 88 } })
  h.event({ receivedAt: 125, device: 'cold', type: 'run',
    payload: { action: 'l02', stage: 'start-waiting', at: 124 } })
  const handover = h.sim.handover()
  const guard = handover.loads.find(load => load.id === 'guard')
  const cold = handover.loads.find(load => load.id === 'cold')
  const vent = handover.loads.find(load => load.id === 'vent')
  assert.equal(guard.disposition, '已送电')
  assert.equal(cold.disposition, '候复电（已过最晚恢复时间）')
  assert.equal(vent.disposition, '调度保留（尚无送电回报）')
  assert.ok(guard.commitment, '已送电且在最小运行段内，要带承诺')
  assert.equal(cold.overdue, true)
  assert.ok(handover.evidenceCursor.lastEventReceivedAt >= 0)
})

test('交班记录追到当时拓扑、设备回报与未完成申请', () => {
  const h = makeSim(site(), { now: 145 })
  for (const event of JSON.parse(readFileSync(new URL('../inputs/telemetry.json', import.meta.url))).events) {
    h.event(event)
  }
  // 一条格式完整但引用不存在的母线的负荷申请：保留为待补，而不是丢弃。
  h.sim.submitApplication({
    id: 'app-1', type: 'add-load', at: 140, applicant: 'cold-store',
    loadId: 'freezer-2',
    load: { bus: 'Z', steadyKw: 10, startupKw: 15, inrushS: 2, minRunS: 60, latest: 200 }
  })
  const handover = h.sim.handover()
  assert.equal(handover.pendingApplications.length, 1)
  assert.equal(handover.pendingApplications[0].id, 'app-1')
  assert.match(handover.pendingApplications[0].reason, /母线不存在/u)
  assert.equal(handover.topology.length, 3)
  assert.equal(handover.evidenceCursor.lastEventReceivedAt, 138)
  assert.ok(handover.loads.every(load => load.evidence.every(item => typeof item.at === 'number')))
})

test('合岛计划的下一步与是否需要现场检查是可见的', () => {
  const h = makeSim(site(), { now: 1000 })
  const { sampleAt } = arrangeMergeableAB(h, { now: 1000 })
  const plan = h.sim.plan()
  const option = plan.options.find(item => item.id === 'close:AB')
  assert.equal(option.feasible, true)
  // 开关已由触点确认分位、通信在线：本次合岛不需要额外现场检查。
  assert.equal(option.hardwareCheck, false)
  assert.deepEqual(option.scope.sections, ['sec-0', 'sec-1'])
  assert.equal(option.sync.sampleAt, sampleAt)
  assert.ok(option.preview.includes('行程'))
})

test('等待短同步窗可被登记，且不会在窗口外保留合岛选项', () => {
  const h = makeSim(site(), { now: 1000 })
  const { sampleAt } = arrangeMergeableAB(h, { now: 1000 })
  h.setNow(sampleAt + 14)
  const plan = h.sim.plan()
  const option = plan.options.find(item => item.id === 'close:AB')
  assert.equal(option.sync.valid, false)
  assert.ok(option.wait.available)
  const waitOption = option.alternatives.find(item => item.kind === 'wait-for-sync')
  const result = h.sim.execute({ optionId: waitOption.id, action: 'wait-for-sync',
    tieId: 'AB', until: waitOption.until })
  assert.equal(result.duplicate, false)
  const handover = h.sim.handover()
  assert.equal(handover.pendingWaits.length, 1)
  assert.equal(handover.pendingWaits[0].tie, 'AB')
})

test('申请受理后进入场地，重复编号幂等', () => {
  const h = makeSim(site(), { now: 100 })
  const application = {
    id: 'new-source-1', type: 'add-source', at: 95, applicant: 'dispatch',
    sourceId: 'GX', newBus: { id: 'X' },
    source: { formsGrid: true, rampKwS: 10, peakKw: 60, holdKWh: 18 }
  }
  const first = h.sim.submitApplication(application)
  assert.equal(first.status, 'accepted')
  const second = h.sim.submitApplication(application)
  assert.equal(second.duplicate, true)
  const situation = h.sim.situation()
  assert.deepEqual(Object.keys(situation.site.buses).sort(), ['A', 'B', 'C', 'X'])
  assert.ok(situation.sections.some(section => section.buses.includes('X')))
  assert.equal(h.journal.records.filter(record => record.kind === 'application').length, 1)
})

test('未完成申请可补齐后再提交，原记录保留', () => {
  const h = makeSim(site(), { now: 100 })
  const rejected = h.sim.submitApplication({
    id: 'bad-tie', type: 'add-tie', at: 90, applicant: 'dispatch',
    tieId: 'AC', tie: { from: 'A', to: 'C', maxSlipHz: 0.1,
      maxAngleDeg: -1, maxSkewS: 2, travelS: [4, 7] }
  })
  assert.ok(['rejected', 'incomplete'].includes(rejected.status))
  assert.match(rejected.reason, /maxAngleDeg/u)
  const retried = h.sim.retryApplication('bad-tie', {
    id: 'bad-tie-2', type: 'add-tie', at: 92, applicant: 'dispatch',
    tieId: 'AC', tie: { from: 'A', to: 'C', maxSlipHz: 0.1, maxAngleDeg: 8,
      maxSkewS: 2, travelS: [4, 7] }
  })
  assert.equal(retried.status, 'accepted')
  assert.ok(h.sim.situation().site.ties.AC)
  // 原未完成申请保留在交班记录中，直到有人明确关闭；补齐成功不删历史。
  const pending = h.sim.handover().pendingApplications
  assert.equal(pending.length, 1)
  assert.equal(pending[0].id, 'bad-tie')
  assert.equal(pending[0].status, 'incomplete')
})
