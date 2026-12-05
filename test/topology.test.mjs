import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Evidence } from '../src/evidence.mjs'
import { buildTopology, baselinePicker } from '../src/plant.mjs'
import { DEFAULT_POLICY } from '../src/model.mjs'
import { makeSim, arrangeMergeableAB } from './support/scene.mjs'

const site = () => JSON.parse(readFileSync(new URL('../inputs/site.json', import.meta.url)))
const events = () => JSON.parse(readFileSync(new URL('../inputs/telemetry.json', import.meta.url))).events

test('样例：A、B 各自成岛，未因两侧频率接近而连通', () => {
  const h = makeSim(site(), { now: 145 })
  for (const event of events()) h.event(event)
  const situation = h.sim.situation()
  const ids = situation.ties.map(tie => tie.id)
  const ab = situation.ties.find(tie => tie.id === 'AB')
  assert.equal(ab.conducting, false)
  assert.equal(ab.phase, 'failed-to-close')
  assert.equal(situation.sections.length, 3)
  const a = situation.sections.find(section => section.buses.includes('A'))
  const b = situation.sections.find(section => section.buses.includes('B'))
  assert.notEqual(a.id, b.id, '两侧不能因频率相近自动视为并列')
  assert.deepEqual(ids, ['AB', 'BC'])
})

test('迟到补报的旧触点不能把 AB 当作已合，也不能补开 C', () => {
  const h = makeSim(site(), { now: 145 })
  for (const event of events()) h.event(event)
  const topology = h.sim.situation().topo
  // k29 观测于 62s、收于 122s，属于旧触点；不得导通 A/B。
  assert.equal(topology.ties.AB.conducting, false)
  assert.equal(topology.ties.BC.phase, 'unknown')
  assert.equal(topology.sections.length, 3)
})

test('只收到命令、尚未确认时不得当作已合', () => {
  const h = makeSim(site(), { now: 200 })
  h.event({ receivedAt: 180, device: 'AB', type: 'command-accepted',
    payload: { operation: 'k50', desired: 'closed', epoch: 'e1', at: 180 } })
  const situation = h.sim.situation()
  assert.equal(situation.ties.find(t => t.id === 'AB').phase, 'issued')
  assert.equal(topologyOf(situation, 'AB').conducting, false)
})

test('正在走位的开关不能让分区导通', () => {
  const h = makeSim(site(), { now: 200 })
  h.event({ receivedAt: 180, device: 'AB', type: 'command-accepted',
    payload: { operation: 'k50', desired: 'closed', epoch: 'e1', at: 180 } })
  h.event({ receivedAt: 182, device: 'AB', type: 'contact',
    payload: { operation: 'k50', state: 'moving', epoch: 'e1', at: 182 } })
  const situation = h.sim.situation()
  assert.equal(situation.ties.find(t => t.id === 'AB').phase, 'moving')
  assert.equal(situation.sections.length, 3)
})

test('关联合位触点才导通，且两侧承诺不被中断', () => {
  const h = makeSim(site(), { now: 1000 })
  const { sampleAt } = arrangeMergeableAB(h, { now: 1000 })
  const result = h.sim.execute({ optionId: 'close:AB', tieId: 'AB', confirmSyncSampleAt: sampleAt })
  assert.equal(result.refused, false)
  assert.ok(result.record.command.operation)
  h.setNow(1006)
  h.event({ receivedAt: 1006, device: 'AB', type: 'contact',
    payload: { operation: result.record.command.operation, state: 'closed',
      epoch: result.record.command.epoch, at: 1005 } })
  const situation = h.sim.situation()
  const ab = situation.ties.find(tie => tie.id === 'AB')
  assert.equal(ab.phase, 'closed-confirmed')
  assert.equal(ab.conducting, true)
  assert.equal(situation.sections.length, 2)
  const guard = situation.loads.find(load => load.id === 'guard')
  assert.ok(guard.commitment, '合岛后 guard 的最短运行段仍是承诺')
})

test('已有电的分区不能凭同一分区的开关动作被当作补开另一分区', () => {
  const h = makeSim(site(), { now: 1000 })
  arrangeMergeableAB(h, { now: 1000 })
  // A/B 的合位触点若带旧 epoch，不能使 BC 侧也带电。
  h.event({ receivedAt: 995, device: 'AB', type: 'contact',
    payload: { operation: 'k39', state: 'closed', epoch: 'old', at: 990 } })
  const topology = h.sim.situation().topo
  assert.equal(topology.ties.AB.conducting, false, '旧 epoch 的触点不得当作当前合位')
  assert.equal(topology.ties.BC.phase, 'unknown')
})

function topologyOf(situation, tieId) {
  return situation.topo.ties[tieId]
}
