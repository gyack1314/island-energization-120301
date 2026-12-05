#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Journal } from '../src/journal.mjs'
import { Simulator } from '../src/engine.mjs'
import { deriveSituation } from '../src/situation.mjs'
import { buildPlan } from '../src/plan.mjs'
import { startServer } from '../src/server.mjs'
import { DEFAULT_POLICY, validateSite } from '../src/model.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

/** 场景时钟跟随最新的观测/收件时间（不含未来时间，避免回拨）。 */
function latestObservation(records) {
  let latest = 0
  for (const record of records) {
    for (const value of [record.at, record.receivedAt, record.event?.receivedAt,
      record.event?.payload?.at, record.event?.payload?.aAt, record.event?.payload?.bAt]) {
      if (Number.isFinite(value)) latest = Math.max(latest, value)
    }
  }
  return latest
}

function argument(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  if (index === -1) return fallback
  const value = process.argv[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`--${name} 缺少取值`)
  return value
}

async function main() {
  const sitePath = resolve(argument('site', resolve(root, 'inputs/site.json')))
  const journalPath = resolve(argument('journal', resolve(root, 'run/journal.jsonl')))
  const port = Number(argument('port', process.env.PORT ?? 0))
  const host = argument('host', '127.0.0.1')
  const nowArg = argument('now', null)

  const site = JSON.parse(await readFile(sitePath, 'utf8'))
  validateSite(site)
  const journal = new Journal(journalPath)
  // 未指定 --now 时，场景时钟自动跟随来件的观测时间；也可用 POST /clock 显式推进。
  let fixedNow = null
  if (nowArg !== null) {
    const value = Number(nowArg)
    if (!Number.isFinite(value)) throw new Error('--now 应为有限数值')
    fixedNow = value
  }
  const nowProvider = fixedNow === null ? undefined : () => fixedNow
  const engine = new Simulator({
    baseSite: site, policy: DEFAULT_POLICY, journal,
    deriveSituation, buildPlan, nowProvider
  })
  if (fixedNow === null) engine.advanceTo(Math.max(engine.clock, latestObservation(journal.records)))
  const { url } = await startServer(engine, { host, port })
  console.log(`演练服务已启动：${url}`)
  console.log(`场景资料：${sitePath}`)
  console.log(`运行日志：${journalPath}（${journal.records.length} 条记录）`)
  const shutdown = () => {
    journal.close()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
