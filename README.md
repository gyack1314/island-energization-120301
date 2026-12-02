# 储能孤岛分段复电

模拟配电网有三段母线、两处储能和依赖现有电压基准的光伏。

## 现场资料

- inputs/site.json 是设备能力、场地图和现场登记资料，字段按所在设备的单位读。
- inputs/telemetry.json 是设备观测来件。receivedAt 是网关收件时间，device 标识发送端，type 标识消息，payload 内的 at、readingAt、observedAt、sampleAt 或区间起止是设备观测时间。时间以场景起点起算的秒表示，各资料使用同一时间轴。原样保留补报与重送。

设备模式 grid-forming 表示可自行建立基准。功率为 kW，电量为 kWh。峰值以实报区间及设备能力为准，startupKw 是启动期间的总需求，minRunS 从真实送电开始。两侧时标允许差、相角容许范围及动作行程分别见 ties。contact 的 moving、closed、open 都是实例观测，并保留 operation 和 epoch。

## 本地检查

使用 Node.js 22。读取工具会显示资料段、设备和来件数，可传入另一份包含两种 JSON 的目录。

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

现有测试检查载荷读取、备用目录及坏记录提示。设备动作由本地合成数据和仿真定义。
