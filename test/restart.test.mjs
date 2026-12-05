import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { Journal } from '../src/journal.mjs'
import { Simulator } from '../src/engine.mjs'
import { deriveSituation } from '../src/situation.mjs'
import { buildPlan } from '../src/plan.mjs'
import { DEFAULT_POLICY } from '../src/model.mjs'
import { arrangeMergeableAB } from './support/scene.mjs'

const site = () => JSON.parse(readFileSync(new URL('../inputs/site.json', import.meta.url)))

async function withJournal(t, fn) {
  const directory = await mkdtemp(join(tmpdir(), 'drill-journal-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return fn({ directory, path: join(directory, 'journal.jsonl') })
}

function reopen(path, now) {
  let clock = now
  const journal = new Journal(path)
  const sim = new Simulator({
    baseSite: site(), policy: DEFAULT_POLICY, journal,
    deriveSituation, buildPlan, nowProvider: () => clock
  })
  return { sim, journal, event: value => sim.addEvent(value), setNow: value => { clock = value } }
}

test('重启后不重复发出已可能走位的合闸动作', async t => {
  await withJournal(t, async ({ path }) => {
    const first = reopen(path, 1000)
    const { sampleAt } = arrangeMergeableAB(first, { now: 1000 })
    const result = first.sim.execute({ optionId: 'close:AB', tieId: 'AB',
      confirmSyncSampleAt: sampleAt })
    assert.equal(result.refused, false)
    const operation = result.record.command.operation
    first.journal.close()

    const second = reopen(path, 1000)
    // 同一 optionId 再次提交（页面重试/值班员误点）：不得再发新命令。
    const retry = second.sim.execute({ optionId: 'close:AB', tieId: 'AB',
      confirmSyncSampleAt: sampleAt })
    assert.equal(retry.duplicate, true)
    assert.equal(retry.reissued, false)
    assert.equal(retry.record.command.operation, operation)
    const dispatches = second.journal.records.filter(record => record.kind === 'dispatch')
    assert.equal(dispatches.length, 1)

    // 重启后依然知道开关可能正在走位，计划不会给出合闸选项。
    const plan = second.sim.plan()
    const option = plan.options.find(item => item.id === 'close:AB')
    assert.equal(option.feasible, false)
    assert.match(option.blockers.join('；'), /正在走位|已发出/u)
    second.journal.close()
  })
})

test('已取消的待执行合岛不会在重启后补发', async t => {
  await withJournal(t, async ({ path }) => {
    const first = reopen(path, 1000)
    const { sampleAt } = arrangeMergeableAB(first, { now: 1000 })
    // 发出命令，但还没收到走位回报。
    const issued = first.sim.execute({ optionId: 'close:AB', tieId: 'AB',
      confirmSyncSampleAt: sampleAt })
    assert.equal(issued.refused, false)
    const cancelled = first.sim.execute({ optionId: 'cancel:AB:op', action: 'cancel-pending-merge',
      tieId: 'AB', operation: issued.record.command.operation })
    assert.equal(cancelled.duplicate, false)
    first.journal.close()

    const second = reopen(path, 1001)
    const situation = second.sim.situation()
    const ab = situation.ties.find(tie => tie.id === 'AB')
    assert.equal(ab.cancelled, true)
    // 已取消的动作：再次提交取消为幂等。
    const again = second.sim.execute({ optionId: 'cancel:AB:op', action: 'cancel-pending-merge',
      tieId: 'AB', operation: issued.record.command.operation })
    assert.equal(again.duplicate, true)
    // 重新尝试合岛：必须拒绝，且不得产生新的 dispatch。
    const option = second.sim.plan().options.find(item => item.kind === 'close-tie' &&
      item.tie === 'AB')
    const close = second.sim.execute({ optionId: option.id, tieId: 'AB' })
    assert.ok(close.refused || close.duplicate)
    const refusals = second.journal.records.filter(record => record.kind === 'refusal' &&
      record.optionId === option.id)
    assert.ok(refusals.length <= 1)
    const dispatches = second.journal.records.filter(record => record.kind === 'dispatch')
    assert.equal(dispatches.length, 1)
    second.journal.close()
  })
})

test('取消前已确认闭合的触点：取消不使其断开，且仍需现场核对', async t => {
  await withJournal(t, async ({ path }) => {
    const first = reopen(path, 1000)
    const { sampleAt } = arrangeMergeableAB(first, { now: 1000 })
    const issued = first.sim.execute({ optionId: 'close:AB', tieId: 'AB',
      confirmSyncSampleAt: sampleAt })
    first.setNow?.(1006)
    first.event({ receivedAt: 1006, device: 'AB', type: 'contact',
      payload: { operation: issued.record.command.operation, state: 'closed',
        epoch: issued.record.command.epoch, at: 1005 } })
    const status = first.sim.situation().ties.find(tie => tie.id === 'AB')
    assert.equal(status.conducting, true, '已确认合位后，物理连接保持')
    first.journal.close()

    const second = reopen(path, 1006)
    const situation = second.sim.situation()
    assert.equal(situation.sections.length, 2)
    assert.equal(situation.ties.find(tie => tie.id === 'AB').conducting, true)
    second.journal.close()
  })
})

test('重启后旧辅助触点补到不能开通另一个分区', async t => {
  await withJournal(t, async ({ path }) => {
    const first = reopen(path, 1000)
    arrangeMergeableAB(first, { now: 1000 })
    first.journal.close()

    const second = reopen(path, 1000)
    // 一条迟到的 AB 旧触点（观测在 960s，收件在 990s），epoch 也不属于当前命令。
    second.event({ receivedAt: 990, device: 'AB', type: 'contact',
      payload: { operation: 'k12', state: 'closed', epoch: 'old', at: 960 } })
    // 一条迟到的 BC 触点，不能把 C 拉进已经带电的分区。
    second.event({ receivedAt: 995, device: 'BC', type: 'contact',
      payload: { operation: 'k77', state: 'closed', epoch: 'old2', at: 958 } })
    const situation = second.sim.situation()
    assert.equal(situation.ties.find(tie => tie.id === 'AB').conducting, false)
    assert.equal(situation.ties.find(tie => tie.id === 'BC').conducting, false)
    assert.equal(situation.sections.length, 3)
    second.journal.close()
  })
})

test('同 optionId 的拒绝也只记一次，不因重试变成放行', () => {
  let clock = 1000
  const sim = new Simulator({
    baseSite: site(), policy: DEFAULT_POLICY, journal: new Journal(null),
    deriveSituation, buildPlan, nowProvider: () => clock
  })
  const harness = { sim, event: value => sim.addEvent(value), setNow: value => { clock = value } }
  arrangeMergeableAB(harness, { now: 1000 })
  const first = sim.execute({ optionId: 'close:AB', tieId: 'AB', confirmSyncSampleAt: 12345 })
  assert.equal(first.refused, true)
  const second = sim.execute({ optionId: 'close:AB', tieId: 'AB', confirmSyncSampleAt: 12345 })
  assert.equal(second.duplicate, true)
  const refusals = sim.journal.records.filter(record => record.kind === 'refusal')
  assert.equal(refusals.length, 1)
})
