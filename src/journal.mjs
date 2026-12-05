import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'

// 追加式日志：每条记录在返回前落盘。恢复时逐条重放，命令只在首次产生时写一次。
export class Journal {
  constructor(path) {
    this.path = path ?? null
    this.records = []
    this.fd = null
    if (!this.path) return
    if (existsSync(this.path)) {
      const text = readFileSync(this.path, 'utf8')
      const lines = text.split('\n')
      // 崩溃可能留下尾部半行：只有最后一段允许缺换行，其余坏行直接报错。
      const last = lines.length - 1
      for (const [index, line] of lines.entries()) {
        if (!line) continue
        try {
          this.records.push(JSON.parse(line))
        } catch (error) {
          if (index === last && !text.endsWith('\n')) continue
          throw new Error(`${this.path} 第 ${index + 1} 行无法解析：${error.message}`)
        }
      }
    }
    mkdirSync(dirname(this.path), { recursive: true })
    this.fd = openSync(this.path, 'a')
  }

  append(record) {
    this.records.push(record)
    if (!this.fd) return record
    writeSync(this.fd, JSON.stringify(record) + '\n')
    fsyncSync(this.fd)
    return record
  }

  close() {
    if (this.fd !== null) {
      closeSync(this.fd)
      this.fd = null
    }
  }
}
