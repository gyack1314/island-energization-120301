import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { makeSim } from './support/scene.mjs'

const site = () => JSON.parse(readFileSync(new URL('../inputs/site.json', import.meta.url)))

// 一整轮演练：在原有基础上申请新电源/母线/接线/负荷，逐段复电再合岛，最后交班。
test('用新电源、接线与负荷申请跑完整一轮演练', () => {
  const h = makeSim(site(), { now: 60 })

  // 1) 申请人提交四类申请。
  const source = h.sim.submitApplication({
    id: 'src-X', type: 'add-source', at: 55, applicant: '设备科',
    sourceId: 'GX', newBus: { id: 'X' },
    source: { formsGrid: true, rampKwS: 12, peakKw: 70, holdKWh: 22 }
  })
  const tie = h.sim.submitApplication({
    id: 'tie-AX', type: 'add-tie', at: 56, applicant: '调度',
    tieId: 'AX', tie: { from: 'A', to: 'X', maxSlipHz: 0.1,
      maxAngleDeg: 8, maxSkewS: 2, travelS: [3, 6] }
  })
  const load = h.sim.submitApplication({
    id: 'load-X', type: 'add-load', at: 57, applicant: '后勤',
    loadId: 'pump', load: { bus: 'X', steadyKw: 18, startupKw: 30,
      inrushS: 4, minRunS: 120, latest: 400 }
  })
  for (const result of [source, tie, load]) assert.equal(result.status, 'accepted')

  // 2) 新电源上报模式；X 段可独立起机，且负荷在裕度与能量内。
  h.event({ receivedAt: 60, device: 'GX', type: 'mode',
    payload: { name: 'grid-forming', epoch: 'gx1', kw: [40, 70], at: 60 } })
  h.event({ receivedAt: 61, device: 'GA', type: 'mode',
    payload: { name: 'grid-forming', epoch: 'ga1', kw: [85, 104], at: 61 } })
  h.setNow(62)
  const plan = h.sim.plan()
  const energize = plan.options.find(option => option.kind === 'energize-section' &&
    option.load === 'pump')
  assert.ok(energize)
  assert.equal(energize.feasible, true, energize.blockers.join('；'))

  // 3) 现场按计划送电 X 段。
  h.event({ receivedAt: 70, device: 'pump', type: 'run',
    payload: { action: 'p1', stage: 'energized', at: 70 } })
  const afterEnergize = h.sim.situation()
  const sectionX = afterEnergize.sections.find(section => section.buses.includes('X'))
  assert.equal(sectionX.energized, true)
  const pump = afterEnergize.loads.find(item => item.id === 'pump')
  assert.equal(pump.commitment.holding, true)

  // 4) 合岛前，A 与 X 之间需要有当前同步证据；工程师先发来 A 段可能已合的旧触点，不能采信。
  h.event({ receivedAt: 90, device: 'AX', type: 'contact',
    payload: { operation: 'old-op', state: 'closed', epoch: 'stale', at: 40 } })
  let situation = h.sim.situation()
  assert.equal(situation.ties.find(item => item.id === 'AX').conducting, false)

  h.event({ receivedAt: 79, device: 'AX', type: 'command-accepted',
    payload: { operation: 'ax-open', desired: 'open', epoch: 'ax0', at: 79 } })
  h.event({ receivedAt: 84, device: 'AX', type: 'contact',
    payload: { operation: 'ax-open', state: 'open', epoch: 'ax0', at: 83 } })
  const sampleAt = 88
  h.event({ receivedAt: sampleAt + 1, device: 'AX-sync', type: 'sample',
    payload: { aAt: sampleAt - 1, bAt: sampleAt, hzA: [49.99, 50.01],
      hzB: [49.98, 50.02], degrees: [-4, 3] } })
  h.setNow(90)

  const mergePlan = h.sim.plan()
  const merge = mergePlan.options.find(option => option.kind === 'close-tie' &&
    option.tie === 'AX')
  assert.equal(merge.feasible, true, merge.blockers.join('；'))
  assert.ok(merge.assumptions.some(item => item.includes('pump')), '要保住 X 段已运行的承诺')

  const issued = h.sim.execute({ optionId: merge.id, tieId: 'AX',
    confirmSyncSampleAt: sampleAt })
  assert.equal(issued.refused, false)

  // 5) 开关走位中途取消，不能补发；已确认前不发新命令。
  h.setNow(91)
  const cancel = h.sim.execute({ optionId: `cancel:AX:${issued.record.command.operation}`,
    action: 'cancel-pending-merge', tieId: 'AX',
    operation: issued.record.command.operation })
  assert.equal(cancel.duplicate, false)
  const postCancel = h.sim.situation().ties.find(item => item.id === 'AX')
  assert.equal(postCancel.cancelled, true)
  assert.equal(postCancel.conducting, false)
  assert.equal(h.journal.records.filter(record => record.kind === 'dispatch').length, 1)

  // 6) 交班：X 段已送电、A/X 联络线取消待核，所有申请可追溯。
  const handover = h.sim.handover()
  assert.equal(handover.loads.find(item => item.id === 'pump').disposition, '已送电')
  assert.ok(handover.openOperations.some(item => item.tie === 'AX'))
  assert.equal(handover.evidenceCursor.records, h.journal.records.length)
  const accepted = h.sim.situation().applications.accepted.map(item => item.id)
  assert.deepEqual(accepted.sort(), ['load-X', 'src-X', 'tie-AX'])
  assert.equal(h.sim.situation().site.sources.GX.peakKw, 70)
})
