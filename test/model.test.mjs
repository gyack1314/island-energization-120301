import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { worstSlip, angleBound, requiredEnergy, validateSite } from '../src/model.mjs'

const siteFile = fileURLToPath(new URL('../inputs/site.json', import.meta.url))

test('最坏滑差按区间端点计算，而非中心值', () => {
  assert.equal(worstSlip([49.98, 50.01], [49.98, 50.03]).toFixed(3), '0.050')
  // 两个区间都不宽，但端点相距 0.2Hz，必须按最坏端点判定。
  assert.equal(worstSlip([49.80, 49.90], [50.05, 50.15]).toFixed(3), '0.350')
})

test('相角只给范围时取两端最大绝对值', () => {
  assert.equal(angleBound([-15, 14]), 15)
  assert.equal(angleBound([-5, 5]), 5)
})

test('最小运行段能量包含启动冲击', async () => {
  const site = JSON.parse(await readFile(siteFile, 'utf8'))
  validateSite(site)
  const cold = site.loads.cold
  const energy = requiredEnergy(cold)
  const naive = cold.steadyKw * cold.minRunS / 3600
  assert.ok(energy > naive, '含启动冲击的能量应大于稳态估算')
  assert.equal(energy.toFixed(3), ((69 * 8 + 36 * 112) / 3600).toFixed(3))
})

test('场地资料拒绝只跟随光伏的电源被当作建基准电源', async () => {
  const site = JSON.parse(await readFile(siteFile, 'utf8'))
  assert.equal(site.sources.PV1.formsGrid, false)
})
