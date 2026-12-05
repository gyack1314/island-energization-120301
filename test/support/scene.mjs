import { Journal } from '../../src/journal.mjs'
import { Simulator } from '../../src/engine.mjs'
import { deriveSituation } from '../../src/situation.mjs'
import { buildPlan } from '../../src/plan.mjs'
import { DEFAULT_POLICY } from '../../src/model.mjs'

// 测试夹具：可注入场景时间、持久化到临时目录或纯内存日志。

export function memoryJournal() {
  const journal = new Journal(null)
  return journal
}

export function makeSim(site, { now = 0, journal = memoryJournal(), policy = DEFAULT_POLICY } = {}) {
  let clock = now
  const sim = new Simulator({
    baseSite: site, policy, journal,
    deriveSituation, buildPlan,
    nowProvider: () => clock
  })
  return {
    sim,
    journal,
    setNow: value => { clock = value },
    advance: seconds => { clock += seconds },
    getNow: () => clock,
    event: payload => sim.addEvent(payload)
  }
}

/**
 * 建立“两岛可并列”的状态：A/B 均由各自的 grid-forming 电源带载，AB 明确断开，
 * 并给出一个有效的同步样本。返回执行所需的值。
 */
export function arrangeMergeableAB(harness, {
  now = 1000, syncAt = null, sync = null, openEpoch = 's8'
} = {}) {
  harness.setNow(now)
  harness.event({ receivedAt: now - 20, device: 'GA', type: 'mode',
    payload: { name: 'grid-forming', epoch: 'gA', kw: [85, 104], at: now - 20 } })
  harness.event({ receivedAt: now - 20, device: 'GB', type: 'mode',
    payload: { name: 'grid-forming', epoch: 'gB', kw: [60, 76], at: now - 20 } })
  harness.event({ receivedAt: now - 20, device: 'guard', type: 'run',
    payload: { action: 'l01', stage: 'energized', at: now - 20 } })
  harness.event({ receivedAt: now - 30, device: 'AB', type: 'command-accepted',
    payload: { operation: 'k40', desired: 'open', epoch: openEpoch, at: now - 30 } })
  harness.event({ receivedAt: now - 5, device: 'AB', type: 'contact',
    payload: { operation: 'k40', state: 'open', epoch: openEpoch, at: now - 6 } })
  const sampleAt = syncAt ?? now - 2
  harness.event({ receivedAt: sampleAt + 1, device: 'AB-sync', type: 'sample', payload: {
    aAt: sampleAt - 1, bAt: sampleAt,
    hzA: [49.99, 50.01], hzB: [50.0, 50.02],
    degrees: [-3, 2],
    ...sync
  } })
  return { sampleAt }
}
