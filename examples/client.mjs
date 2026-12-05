#!/usr/bin/env node
// 示例：连接本地演练服务，载入现场资料，查看态势/计划/交班。
// 用法：node examples/client.mjs [服务地址]
// 仅演示只读接口；写操作见 README 的 curl 片段。

const base = process.argv[2] ?? 'http://127.0.0.1:8000'

async function get(path) {
  const response = await fetch(base + path)
  if (!response.ok) throw new Error(`${path} -> ${response.status}`)
  return response.json()
}

const [situation, plan, handover] = await Promise.all([
  get('/situation'), get('/plan'), get('/handover')
])

console.log('== 分区 ==')
for (const section of situation.sections) {
  console.log([
    section.buses.join('+'),
    section.selfStarting ? '可自行建压' : '不能独立起机',
    section.energized ? '有电' : '无电实测',
    `裕度 ${section.capacityKw.lo}..${section.capacityKw.hi}kW`,
    `爬坡 ${section.rampKwS}kW/s`,
    `可持 ${section.holdKWh}kWh`
  ].join(' · '))
}

console.log('\n== 联络 ==')
for (const tie of situation.ties) {
  const sync = tie.sync ? `同步：${tie.sync.valid ? '有效' : tie.sync.reason}` : '同步：不适用'
  console.log(`${tie.id} ${tie.phase} · ${tie.note} · ${sync}`)
}

console.log('\n== 计划选项 ==')
for (const option of plan.options) {
  const state = option.feasible ? '可执行' : '不可执行'
  console.log(`${option.kind} ${option.id}：${state}`)
  for (const blocker of option.blockers) console.log(`  阻塞：${blocker}`)
  for (const assumption of option.assumptions) console.log(`  前提：${assumption}`)
}

console.log('\n== 交班 ==')
for (const load of handover.loads) {
  const promise = load.commitment
    ? `，承诺至 ${load.commitment.until}s`
    : ''
  console.log(`${load.id}（${load.bus}）：${load.disposition}${promise}`)
}
for (const item of handover.pendingApplications) {
  console.log(`未完成申请 ${item.id}：${item.status} · ${item.reason}`)
}
console.log(`证据截至：设备来件 ${handover.evidenceCursor.lastEventReceivedAt}s，`
  + `场景 ${handover.evidenceCursor.now}s，日志 ${handover.evidenceCursor.records} 条`)
