import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { startServer } from '../src/server.mjs'
import { Simulator } from '../src/engine.mjs'
import { Journal } from '../src/journal.mjs'
import { deriveSituation } from '../src/situation.mjs'
import { buildPlan } from '../src/plan.mjs'
import { DEFAULT_POLICY } from '../src/model.mjs'

const site = () => JSON.parse(readFileSync(new URL('../inputs/site.json', import.meta.url)))

test('HTTP 服务提供态势、计划与交班，且错误码可区分', async t => {
  let clock = 1000
  const sim = new Simulator({
    baseSite: site(), policy: DEFAULT_POLICY, journal: new Journal(null),
    deriveSituation, buildPlan, nowProvider: () => clock
  })
  const { server, url } = await startServer(sim)
  t.after(() => server.close())
  const call = async (path, options) => {
    const response = await fetch(url + path, options)
    return { status: response.status, body: await response.json() }
  }

  assert.equal((await call('/health')).status, 200)
  assert.equal((await call('/situation')).body.ties.length, 2)
  assert.equal((await call('/plan')).body.options.length >= 1, true)
  assert.equal((await call('/handover')).body.loads.length, 3)

  // 坏记录 -> 400，并说明字段。
  const bad = await call('/events', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ receivedAt: -1, device: 'GA', type: 'mode', payload: {} })
  })
  assert.equal(bad.status, 400)
  assert.match(bad.body.error, /receivedAt/u)

  // 合法来件 -> 200，并出现在下一轮态势。
  const good = await call('/events', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ receivedAt: 150, device: 'GA', type: 'mode',
      payload: { name: 'grid-forming', epoch: 'g1', kw: [90, 104], at: 150 } })
  })
  assert.equal(good.status, 200)
  clock = 160
  const situation = (await call('/situation')).body
  assert.equal(situation.sections.find(s => s.buses.includes('A')).selfStarting, true)

  // 不存在的接口 -> 404。
  assert.equal((await call('/nope')).status, 404)
})

test('HTTP 执行合岛：同 optionId 重复请求只落一条命令', async t => {
  let clock = 1000
  const sim = new Simulator({
    baseSite: site(), policy: DEFAULT_POLICY, journal: new Journal(null),
    deriveSituation, buildPlan, nowProvider: () => clock
  })
  const { server, url } = await startServer(sim)
  t.after(() => server.close())
  const post = async (path, body) => {
    const response = await fetch(url + path, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
    return { status: response.status, body: await response.json() }
  }

  const sampleAt = 998
  await post('/events', { events: [
    { receivedAt: 980, device: 'GA', type: 'mode',
      payload: { name: 'grid-forming', epoch: 'gA', kw: [85, 104], at: 980 } },
    { receivedAt: 980, device: 'GB', type: 'mode',
      payload: { name: 'grid-forming', epoch: 'gB', kw: [60, 76], at: 980 } },
    { receivedAt: 970, device: 'AB', type: 'command-accepted',
      payload: { operation: 'k40', desired: 'open', epoch: 'open', at: 970 } },
    { receivedAt: 995, device: 'AB', type: 'contact',
      payload: { operation: 'k40', state: 'open', epoch: 'open', at: 994 } },
    { receivedAt: sampleAt + 1, device: 'AB-sync', type: 'sample',
      payload: { aAt: sampleAt - 1, bAt: sampleAt, hzA: [49.99, 50.01],
        hzB: [50.0, 50.02], degrees: [-3, 2] } }
  ] })

  const optionId = (await (await fetch(url + '/plan')).json()).options
    .find(item => item.id === 'close:AB').id
  const payload = { optionId, tieId: 'AB', confirmSyncSampleAt: sampleAt }
  const first = await post('/execute', payload)
  assert.equal(first.status, 200)
  assert.equal(first.body.refused, false)
  const second = await post('/execute', payload)
  assert.equal(second.body.duplicate, true)
  assert.equal(second.body.reissued, false)
  assert.equal(sim.journal.records.filter(record => record.kind === 'dispatch').length, 1)

  // 同 optionId 再提交，但同步证据不匹配：仍按首次办理结果幂等，不再产生命令。
  const bad = await post('/execute', { optionId, tieId: 'AB', confirmSyncSampleAt: 123 })
  assert.equal(bad.status, 200)
  assert.equal(bad.body.duplicate, true)
  assert.equal(bad.body.reissued, false)
  assert.equal(sim.journal.records.filter(record => record.kind === 'dispatch').length, 1)
})

test('HTTP 现场核对可以登记，并纠正需现场检查的开关状态', async t => {
  let clock = 1010
  const sim = new Simulator({
    baseSite: site(), policy: DEFAULT_POLICY, journal: new Journal(null),
    deriveSituation, buildPlan, nowProvider: () => clock
  })
  const { server, url } = await startServer(sim)
  t.after(() => server.close())
  const post = async (path, body) => {
    const response = await fetch(url + path, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
    return { status: response.status, body: await response.json() }
  }

  for (const event of JSON.parse(readFileSync(new URL('../inputs/telemetry.json', import.meta.url))).events) {
    sim.addEvent(event)
  }
  const before = sim.situation().ties.find(tie => tie.id === 'AB')
  assert.equal(before.phase, 'failed-to-close')
  assert.equal(before.requiresLocalCheck, true)

  const check = await post('/local-checks', {
    tieId: 'AB', operation: 'k37', position: 'open', operator: '值班员甲', at: 1010,
    note: '现场目视分位指示器'
  })
  assert.equal(check.status, 200)
  const after = sim.situation().ties.find(tie => tie.id === 'AB')
  assert.equal(after.phase, 'open-confirmed')
  assert.equal(after.conducting, false)
  assert.match(after.note, /现场核对/u)

  const bad = await post('/local-checks', { tieId: 'AB', operation: 'k37',
    position: 'maybe', operator: '甲', at: 1010 })
  assert.equal(bad.status, 400)
})
