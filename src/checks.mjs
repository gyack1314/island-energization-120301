import {
  assert, isFiniteNumber, InputError
} from './model.mjs'

// 现场核对：值班员/现场人员在确认开关实际位置后登记一条带操作名的核对记录。
// 它必须指向当前动作或当前 epoch，且不能晚于场景时间过多；
// 不能用它把旧触点“补”成新动作——它本身就是一项新的观测。

const POSITIONS = new Set(['closed', 'open'])

export function validateLocalCheck(raw, site, records, now) {
  assert(raw && typeof raw === 'object' && !Array.isArray(raw), '核对记录应为对象')
  const tieId = raw.tieId
  assert(typeof tieId === 'string' && site.ties[tieId], `联络 ${tieId ?? '（缺失）'} 不存在`)
  assert(typeof raw.operation === 'string' && raw.operation, '核对记录缺少 operation')
  assert(POSITIONS.has(raw.position), 'position 应为 closed 或 open')
  assert(isFiniteNumber(raw.at) && raw.at >= 0, '核对记录缺少非负的场景时间 at')
  assert(typeof raw.operator === 'string' && raw.operator, '核对记录缺少 operator')
  assert(raw.epoch === undefined || raw.epoch === null || typeof raw.epoch === 'string',
    'epoch 应为字符串')
  if (raw.at > now + 5) throw new InputError('核对时间晚于当前场景时间过多')
  const prior = records.filter(record => record.kind === 'local-check' &&
    record.tieId === tieId && record.operation === raw.operation)
  if (prior.some(record => record.epoch === (raw.epoch ?? null) && record.at === raw.at)) {
    throw new InputError('同一核对记录重复提交')
  }
  const serviceCommand = records.find(record =>
    record.kind === 'dispatch' && record.tieId === tieId &&
    record.command?.operation === raw.operation)
  const epoch = raw.epoch ?? serviceCommand?.command?.epoch ?? null
  if (serviceCommand && raw.epoch && raw.epoch !== serviceCommand.command.epoch) {
    throw new InputError(`epoch 与命令 ${raw.operation} 不一致`)
  }
  return { tieId, operation: raw.operation, epoch, position: raw.position,
    at: raw.at, operator: raw.operator, note: raw.note ?? null }
}
