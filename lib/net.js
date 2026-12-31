import { MB, Notice } from './runtime.js'

export const api = 'https://api.bilibili.com'
const headers = {
  'User-Agent':
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  Referer: 'https://www.bilibili.com/',
}
export const query = (path, args) => api + path + '?' + new URLSearchParams(args)
export function mediaURL(raw) {
  const u = new URL(String(raw).replace(/^\/\//, 'https://'))
  if (
    !['https:', 'http:'].includes(u.protocol) ||
    u.port ||
    u.username ||
    u.password ||
    !/(^|\.)(hdslb\.com|bilivideo\.(com|cn)|biliimg\.com|biliapi\.net)$/.test(u.hostname)
  )
    throw new Notice('不是受支持的 B 站媒体来源')
  u.protocol = 'https:'
  return u.href
}
export class Net {
  constructor(signal, session, count = () => {}, send = fetch) {
    this.signal = signal
    this.session = session
    this.count = count
    this.send = send
    this.bytes = 0
    this.media = 0
    this.cap = 20 * MB
  }
  async request(
    url,
    {
      auth = false,
      max = 4 * MB,
      body,
      range,
      method,
      short = false,
      media = false,
      whole = false,
      timeout = 12000,
    } = {},
  ) {
    const u = new URL(url),
      h = { ...headers }
    if (u.protocol !== 'https:' || u.port || u.username || u.password)
      throw new Notice('拒绝不安全的链接')
    const article =
      short &&
      u.hostname === 'www.bilibili.com' &&
      /^\/read\/cv\d{1,15}\/$/.test(u.pathname) &&
      !u.search
    if (
      !article &&
      !['api.bilibili.com', 'passport.bilibili.com', 'member.bilibili.com', 'b23.tv'].includes(
        u.hostname,
      )
    )
      mediaURL(u.href)
    if (auth && this.session && u.origin === api) h.Cookie = 'SESSDATA=' + this.session
    if (body) h['Content-Type'] = 'application/json'
    if (range) h.Range = `bytes=${range[0]}-${range[1]}`
    if (media) {
      max = Math.min(max, this.cap - this.media)
      if (max <= 0) throw new Notice('已达本次媒体读取上限')
    }
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(timeout)])
    const r = await this.send(u, {
      method: method || (body ? 'POST' : 'GET'),
      headers: h,
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'manual',
      signal,
    })
    const stop = async (msg, code) => {
      await r.body?.cancel().catch(() => {})
      throw Object.assign(new Notice(msg), { code })
    }
    if (short) {
      await r.body?.cancel()
      if (!r.ok && !(r.status >= 300 && r.status < 400))
        throw new Notice(`B 站返回 HTTP ${r.status}，未能解析跳转`)
      return r.headers.get('location')
    }
    if (!r.ok) return stop(`B 站返回 HTTP ${r.status}，请稍后再试`)
    if (method === 'HEAD') return r.headers
    if (range) {
      const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(r.headers.get('content-range') || '')
      if (r.status === 200) return stop('此视频不支持按片段读取', 'RANGE_UNSUPPORTED')
      if (r.status !== 206 || !m || Number(m[1]) !== range[0] || Number(m[2]) !== range[1])
        return stop('返回的媒体分段不匹配，已停止读取')
    }
    const declared = Number(r.headers.get('content-length'))
    if (
      whole &&
      this.cap === 20 * MB &&
      (!declared || declared > max || r.headers.has('content-encoding'))
    ) {
      await r.body?.cancel().catch(() => {})
      const e = new Notice('实际媒体大小与预估不符，已停止读取')
      e.recheckSize = r.headers.has('content-encoding') ? 0 : declared
      throw e
    }
    if (declared > max) return stop('已停止：内容超过本次读取上限')
    const parts = []
    let n = 0
    for await (const chunk of r.body) {
      n += chunk.length
      this.bytes += chunk.length
      this.count(chunk.length)
      if (media) this.media += chunk.length
      if (n > max) throw new Notice('已停止：内容超过本次读取上限')
      parts.push(chunk)
    }
    if (range && n !== range[1] - range[0] + 1) throw new Notice('视频片段不完整')
    return { data: Buffer.concat(parts, n), headers: r.headers }
  }
  async json(url, options) {
    const { data } = await this.request(url, options)
    const j = JSON.parse(data.toString())
    if (j.code === -101 && this.session && options?.auth && !options.body) {
      this.session = undefined
      this.expired = true
      return this.json(url, { ...options, auth: false })
    }
    if (j.code === -352 || j.code === -412)
      throw new Notice(`B 站要求验证或暂时限制访问（${j.code}），请在官方 App 查看或稍后重试`)
    if (j.code !== 0)
      throw new Notice(
        j.code === -101
          ? '登录已失效，请退出后重新扫码'
          : `B 站未提供内容（${Number(j.code)}），请稍后再试`,
      )
    return j.data
  }
}
