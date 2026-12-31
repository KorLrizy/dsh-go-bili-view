import fs from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { MB, Notice } from './runtime.js'

// All mutations are synchronous within the single plugin instance. No media URLs,
// login records or video streams are written here. Account epochs isolate logins.
const filePattern = /^(anon|[a-f0-9-]{36})-[a-f0-9]{64}\.(bin|tmp)$/
const ttl = 86400000
export class Cache {
  constructor(dir, cap = 200 * MB) {
    this.dir = dir
    this.cap = cap
    this.epoch = new AbortController()
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.sweep()
  }
  sweep(remove, reserve = 0) {
    const files = []
    let total = 0
    for (const f of fs.readdirSync(this.dir)) {
      const match = filePattern.exec(f)
      if (!match) continue
      const path = join(this.dir, f),
        st = fs.lstatSync(path)
      if (!st.isFile()) continue
      if (match[2] === 'tmp' && Date.now() - st.mtimeMs < 60000) continue
      if (
        match[2] === 'tmp' ||
        remove === 'all' ||
        match[1] === remove ||
        Date.now() - st.mtimeMs >= ttl
      ) {
        fs.unlinkSync(path)
        continue
      }
      files.push({ path, time: st.mtimeMs, size: st.size })
      total += st.size
    }
    files.sort((a, b) => a.time - b.time)
    for (const f of files) {
      if (total + reserve <= this.cap) break
      fs.unlinkSync(f.path)
      total -= f.size
    }
    return total
  }
  clear(scope = 'all') {
    this.epoch.abort(new Notice('账号或缓存已变更，请重试'))
    this.epoch = new AbortController()
    return this.sweep(scope)
  }
  session(scope, signal) {
    if (!/^(?:anon|[a-f0-9-]{36})$/.test(scope)) throw new Notice('登录状态异常，请重新扫码')
    const gate = AbortSignal.any([this.epoch.signal, signal].filter(Boolean))
    const file = (key) =>
      join(this.dir, scope + '-' + createHash('sha256').update(key).digest('hex') + '.bin')
    const get = (key) => {
      gate.throwIfAborted()
      try {
        const path = file(key),
          st = fs.lstatSync(path)
        if (st.isFile() && Date.now() - st.mtimeMs < ttl && st.size <= 12 * MB)
          return fs.readFileSync(path)
      } catch (e) {
        if (e.code !== 'ENOENT') throw e
      }
    }
    const put = (key, data) => {
      gate.throwIfAborted()
      const size = Buffer.byteLength(data)
      if (size > Math.min(this.cap, 12 * MB)) return
      this.sweep(null, size)
      const temp = file(randomUUID()).replace(/bin$/, 'tmp')
      try {
        fs.writeFileSync(temp, data, { flag: 'wx', mode: 0o600 })
        fs.renameSync(temp, file(key))
      } finally {
        if (fs.existsSync(temp)) fs.unlinkSync(temp)
      }
    }
    return {
      signal: gate,
      epoch: this.epoch.signal,
      scope,
      get,
      put,
      json(key) {
        const v = get(key)
        if (v)
          try {
            return JSON.parse(v)
          } catch {}
      },
      save: (key, v) => put(key, JSON.stringify(v)),
    }
  }
}
