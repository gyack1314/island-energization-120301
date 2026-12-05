import { createServer } from 'node:http'
import { InputError, ConflictError } from './model.mjs'

// 本地演练服务：JSON over HTTP。
// 所有写操作先追加日志再返回；同 optionId 的重复提交返回原记录（幂等），
// 重启后从同一日志重放，不会重新发出可能已走位的合闸动作。

const ROUTES = [
  ['GET', /^\/health$/u, (engine) => ({ ok: true, now: engine.now })],
  ['GET', /^\/situation$/u, engine => engine.publicSituation()],
  ['GET', /^\/plan$/u, engine => engine.plan()],
  ['GET', /^\/handover$/u, engine => engine.handover()],
  ['POST', /^\/events$/u, (engine, body) => {
    if (Array.isArray(body?.events)) {
      const accepted = body.events.map(event => engine.addEvent(event))
      return { accepted: accepted.length, events: accepted }
    }
    return { event: engine.addEvent(body) }
  }],
  ['POST', /^\/applications$/u, (engine, body) => engine.submitApplication(body)],
  ['POST', /^\/applications\/([^/]+)\/retry$/u, (engine, body, match) =>
    engine.retryApplication(decodeURIComponent(match[1]), body)],
  ['POST', /^\/execute$/u, (engine, body) => engine.execute(body)],
  ['POST', /^\/local-checks$/u, (engine, body) => engine.recordLocalCheck(body)],
  ['POST', /^\/clock$/u, (engine, body) => {
    if (!body || typeof body !== 'object' || !Number.isFinite(body.at)) {
      throw new InputError('clock 请求需要有限数值 at')
    }
    return { now: engine.advanceTo(body.at) }
  }]
]

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        reject(new InputError('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!size) return resolve(null)
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        reject(new InputError('请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function send(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders
  })
  res.end(body)
}

export function createApp(engine) {
  return async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname
    let matched = null
    let match = null
    for (const [method, pattern, handler] of ROUTES) {
      if (req.method !== method) continue
      const found = path.match(pattern)
      if (found) { matched = handler; match = found; break }
    }
    if (!matched) return send(res, 404, { error: '没有该接口', path })
    let body = null
    if (req.method === 'POST') {
      try {
        body = await readBody(req, engine.policy.maxBodyBytes)
      } catch (error) {
        return send(res, error instanceof InputError ? 400 : 500, { error: error.message })
      }
    }
    try {
      const result = await matched(engine, body ?? {}, match)
      return send(res, 200, result)
    } catch (error) {
      if (error instanceof ConflictError) {
        return send(res, 409, { error: error.message, ...error.details })
      }
      if (error instanceof InputError) return send(res, 400, { error: error.message })
      console.error(error)
      return send(res, 500, { error: '内部错误' })
    }
  }
}

export function startServer(engine, { host = '127.0.0.1', port = 0 } = {}) {
  const server = createServer(createApp(engine))
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      const address = server.address()
      resolve({ server, url: `http://${host}:${address.port}` })
    })
  })
}
