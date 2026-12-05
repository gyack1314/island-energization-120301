# 储能孤岛分段复电 —— 本地演练服务

Node.js 22 本地服务，模拟配电网中的两台储能变流器（可自行建立电压基准）、
只跟随光伏的分区、联络开关、同步表与就地负荷回报。值班员用它受理分段复电与并接，
并在证据范围内看到“下一步能做什么、需不需要现场核对”。

本项目不驱动任何真实设备：所有开关动作只写入本地日志，并由此重放成态势。
真实设备侧如何执行不在本仓库范围内。

## 现场资料

- `inputs/site.json`：母线、电源、联络线、负荷的能力与限值。字段按所在设备的单位读：
  功率 kW，电量 kWh，时间秒（场景起点起算）。
- `inputs/telemetry.json`：设备观测来件。`receivedAt` 是网关收件时间，`payload.at`
  （或 `readingAt`/`observedAt`/`sampleAt`/区间起止）是设备观测时间。补报与重送原样保留。

## 启动

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
node bin/drill.mjs --journal run/journal.jsonl --port 8000
```

- 不指定 `--now` 时，场景时钟自动跟随最新来件；也可 `POST /clock {"at": 120}` 显式推进。
- `--now 145` 固定场景时间（适合复现一次演练）。
- `run/journal.jsonl` 是事实源。重启服务会重放它：不会重新发出可能已走位的合闸动作，
  也不会因旧辅助触点补到而开通另一个分区。
- 示例客户端：`node examples/client.mjs http://127.0.0.1:8000`。

## 接口

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/health` | 存活与当前场景时间 |
| GET | `/situation` | 分区、有电实测、联络与同步证据、负荷状态与承诺 |
| GET | `/plan` | 三类下一步：独立恢复、等待短同步窗、取消待执行合岛 |
| GET | `/handover` | 交班记录：拓扑、设备回报、承诺、未完成申请 |
| POST | `/events` | 送一条或一批设备来件（原样保存，不改变事实） |
| POST | `/applications` | 受理新电源/母线/接线/负荷申请 |
| POST | `/applications/:id/retry` | 补齐未完成申请后重提 |
| POST | `/execute` | 执行计划选项（合岛、取消、等待）；同 `optionId` 幂等 |
| POST | `/local-checks` | 登记现场核对得到的开关实际位置 |

常见的演练片段：

```sh
# 送设备来件
curl -s -X POST localhost:8000/events -H 'content-type: application/json' \
  -d '{"events":[...]}'

# 查看计划，取一个 optionId
curl -s localhost:8000/plan

# 合岛：必须把本次使用的同步样本时刻带上，表示值班员当场确认了该证据
curl -s -X POST localhost:8000/execute -H 'content-type: application/json' \
  -d '{"optionId":"close:AB","tieId":"AB","confirmSyncSampleAt":998}'

# 取消待执行合岛（不会补发合闸命令）
curl -s -X POST localhost:8000/execute -H 'content-type: application/json' \
  -d '{"optionId":"cancel:AB:op-3","action":"cancel-pending-merge","tieId":"AB","operation":"op-3"}'

# 现场核对：登记开关实际位置（作为新的观测，而非重放旧触点）
curl -s -X POST localhost:8000/local-checks -H 'content-type: application/json' \
  -d '{"tieId":"AB","operation":"k37","position":"open","operator":"值班员甲","at":130}'
```

## 判定原则

- **起机资格**只看电源实际处于哪种控制模式、可供裕度、爬坡与可持能量。额定值不作证据；
  只跟随光伏的分区不会被安排独立起机。
- **分区有电**必须有实测：已送电负荷回报或有效的电源侧就地计量；不能仅凭连接推定。
- **开关状态**区分三种：收到命令（`issued`）、正在走位（`moving`）、触点确认
  （`closed-confirmed`/`open-confirmed`）。只有“本服务/调度命令 + 同 epoch + 命令之后观测”
  的闭合触点才让分区导通。
- **同步证据**必须同时满足：样本未过期、两侧采样错开不超限、频率区间最坏滑差在限值内、
  相角范围两端（老表只给范围时）都在容许内。相近频率或额定电压不能替代同步样本；
  合岛请求须由值班员显式确认所用样本时刻。
- **负荷承诺**：已送电负荷从真实送电起算最小运行段，期间不可中断；合岛计划会把它列为必须保住的前提。
- **候复电负荷**有最晚恢复时间，过期时不给独立起机建议。
- **冷库启动**按 `startupKw`（启动冲击）核算，不用稳态功率；能量按冲击段 + 稳定运行段累计。

## 重启与安全

- 日志记录命令、取消、现场核对、申请与拒绝，全部在返回前落盘；尾部半行可在崩溃后安全丢弃。
- 同一 `optionId` 的重复提交（含拒绝）只落一条记录，不会因重试变成放行。
- 已取消的动作不会补发；取消前已确认闭合的触点仍按物理位置保留连接。
- 迟到的旧触点（观测时间明显早于收件时间，或 epoch 对不上）不参与任何开通判定。

## 开发

```sh
npm test
```

测试覆盖：样例三段分离、旧触点不导通、走位不导通、同步各项独立判定、
只跟随光伏不得起机、冷库启动核算、承诺保护、申请全流程、重启幂等与取消、
HTTP 错误码与现场核对。
