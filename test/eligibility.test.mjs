import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { makeSim, arrangeMergeableAB } from './support/scene.mjs'
import { syncView } from '../src/situation.mjs'
import { DEFAULT_POLICY } from '../src/model.mjs'

const site = () => JSON.parse(readFileSync(new URL('../inputs/site.json', import.meta.url)))

test('只跟随光伏的分区不被安排独立起机', () => {
  const h = makeSim(site(), { now: 1000 })
  h.event({ receivedAt: 990, device: 'PV1', type: 'mode',
    payload: { name: 'grid-following', epoch: 'p1', kw: [0, 52], at: 990 } })
  const plan = h.sim.plan()
  const option = plan.options.find(o => o.id === 'energize:sec-2:vent')
  assert.ok(option, '应有对 C 段的说明项')
  assert.equal(option.feasible, false)
  assert.match(option.blockers.join('；'), /没有处于 grid-forming 的电源/u)
})

test('电源的可供裕度取模式与降额的交集，且要求同一 epoch', () => {
  const h = makeSim(site(), { now: 200 })
  h.event({ receivedAt: 150, device: 'GA', type: 'mode',
    payload: { name: 'grid-forming', epoch: 'g1', kw: [94, 104], at: 150 } })
  h.event({ receivedAt: 180, device: 'GA', type: 'derate',
    payload: { epoch: 'g1', kw: [71, 81], at: 180 } })
  const section = h.sim.situation().sections.find(s => s.buses.includes('A'))
  assert.deepEqual(section.capacityKw, { lo: 71, hi: 81 })
  assert.equal(section.rampKwS, 14)
  assert.equal(section.holdKWh, 32)
})

test('降额 epoch 与模式不一致时不作为起机资格', () => {
  const h = makeSim(site(), { now: 200 })
  h.event({ receivedAt: 150, device: 'GA', type: 'mode',
    payload: { name: 'grid-forming', epoch: 'g1', kw: [94, 104], at: 150 } })
  h.event({ receivedAt: 180, device: 'GA', type: 'derate',
    payload: { epoch: 'g2', kw: [1, 1], at: 180 } })
  const section = h.sim.situation().sections.find(s => s.buses.includes('A'))
  assert.equal(section.selfStarting, false)
  assert.match(section.blockers.map(b => b.reason).join('；'), /epoch/u)
})

test('控制模式没有实测时不能凭额定值起机', () => {
  const h = makeSim(site(), { now: 50 })
  // 场所资料里 GA 的 peakKw=104，但没有 mode 来件。
  const section = h.sim.situation().sections.find(s => s.buses.includes('A'))
  assert.equal(section.selfStarting, false)
  assert.match(section.blockers.map(b => b.reason).join('；'), /没有控制模式实测/u)
  const option = h.sim.plan().options.find(o => o.kind === 'energize-section' &&
    o.section === section.id && o.load === 'guard')
  assert.equal(option.feasible, false)
})

test('冷库启动需求按启动功率而非稳态功率核算', () => {
  const h = makeSim(site(), { now: 100 })
  h.event({ receivedAt: 90, device: 'GB', type: 'mode',
    payload: { name: 'grid-forming', epoch: 'gB', kw: [60, 76], at: 90 } })
  h.event({ receivedAt: 95, device: 'cold', type: 'run',
    payload: { action: 'l02', stage: 'start-waiting', at: 95 } })
  const plan = h.sim.plan()
  const option = plan.options.find(o => o.load === 'cold')
  assert.equal(option.feasible, false)
  assert.match(option.blockers.join('；'), /69kW/u, '应按 startupKw=69 判定，不按 36kW')
  assert.match(option.blockers.join('；'), /超过当前可供裕度/u)
})

test('候复电负荷超过最晚恢复时间时不给独立起机建议', () => {
  const h = makeSim(site(), { now: 200 })
  h.event({ receivedAt: 190, device: 'GA', type: 'mode',
    payload: { name: 'grid-forming', epoch: 'gA', kw: [90, 104], at: 190 } })
  h.event({ receivedAt: 195, device: 'guard', type: 'run',
    payload: { action: 'l01', stage: 'start-waiting', at: 195 } })
  const plan = h.sim.plan()
  const option = plan.options.find(o => o.load === 'guard' && o.kind === 'energize-section')
  assert.equal(option.feasible, false)
  assert.match(option.blockers.join('；'), /最后恢复时间 110s 已过/u)
})

test('同步样本过期、采样错开、频率区间滑差、相角范围分别独立判定', () => {
  const limits = { maxSlipHz: 0.12, maxAngleDeg: 10, maxSkewS: 2 }
  const base = { at: 100, aAt: 99, bAt: 100, hzA: [49.99, 50.01], hzB: [50.0, 50.02],
    degrees: [-5, 4] }
  assert.equal(syncView(base, limits, DEFAULT_POLICY, 103).valid, true)
  const stale = syncView(base, limits, DEFAULT_POLICY, 130)
  assert.equal(stale.valid, false)
  assert.match(stale.reason, /过期/u)

  const skewed = syncView({ ...base, aAt: 95, bAt: 100 }, limits, DEFAULT_POLICY, 103)
  assert.equal(skewed.valid, false)
  assert.match(skewed.reason, /采样错开/u)

  const slipping = syncView({ ...base, hzA: [49.86, 49.96], hzB: [50.05, 50.15] },
    limits, DEFAULT_POLICY, 103)
  assert.equal(slipping.valid, false)
  assert.match(slipping.reason, /滑差/u)

  // 中心值 0，但范围两端超出：老表只给范围时要按最坏端点。
  const angled = syncView({ ...base, degrees: [-14, 14] }, limits, DEFAULT_POLICY, 103)
  assert.equal(angled.valid, false)
  assert.match(angled.reason, /相角/u)
})

test('相近频率与额定电压不能替代同步证据', () => {
  const h = makeSim(site(), { now: 1000 })
  const { sampleAt } = arrangeMergeableAB(h, { now: 1000 })
  // 让同步样本过窗；两侧电源与频率依然“看起来正常”。
  h.setNow(sampleAt + DEFAULT_POLICY.syncMaxAgeS + 1)
  const plan = h.sim.plan()
  const option = plan.options.find(o => o.id === 'close:AB')
  assert.equal(option.feasible, false)
  assert.equal(option.sync.valid, false)
  assert.ok(option.wait, '应提供等待短同步窗的选项')
  const result = h.sim.execute({ optionId: 'close:AB', tieId: 'AB',
    confirmSyncSampleAt: sampleAt })
  assert.equal(result.refused, true)
})
