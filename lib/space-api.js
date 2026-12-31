import { createHash } from 'node:crypto'
import { api } from './net.js'
import { Notice } from './runtime.js'

// Standard Bilibili Web (WBI) read requests. Use only the public navigation
// metadata; no device simulation, retries or fallback on a verification challenge.
const order = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28,
  14, 39, 12, 38, 41, 13,
]
const sessions = new WeakMap()
async function webMetadata(net, cache) {
  const key = cache?.epoch || net
  const saved = sessions.get(key)
  if (saved?.until > Date.now()) return saved.value
  const { data } = await net.request(api + '/x/web-interface/nav', { max: 300000 })
  const nav = JSON.parse(data.toString())
  const info = nav.data?.wbi_img
  if (![0, -101].includes(nav.code) || !info)
    throw new Notice('暂时无法获取 B 站网页接口信息，请稍后再试')
  const stem = (url) => String(url).match(/\/([a-f0-9]{32})\.[a-z]+(?:\?.*)?$/i)?.[1] || ''
  const names = stem(info.img_url) + stem(info.sub_url)
  if (names.length !== 64) throw new Notice('B 站网页接口格式已变化')
  const value = order.map((i) => names[i]).join('')
  sessions.set(key, { value, until: Date.now() + 600000 })
  return value
}
export async function spaceQuery(net, cache, path, params) {
  const key = await webMetadata(net, cache)
  const args = { ...params, wts: Math.floor(Date.now() / 1000) }
  const q = Object.keys(args)
    .sort()
    .map(
      (k) =>
        `${encodeURIComponent(k)}=${encodeURIComponent(String(args[k]).replace(/[!'()*]/g, ''))}`,
    )
    .join('&')
  const checksum = createHash('md5')
    .update(q + key)
    .digest('hex')
  return net.json(`${api}${path}?${q}&w_rid=${checksum}`, { auth: true })
}
