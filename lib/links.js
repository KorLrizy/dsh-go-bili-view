import { Notice } from './runtime.js'

const bare = /^(BV[0-9A-Za-z]{10})(?:\?p=(\d+))?$/i
const identifier = /^(cv|uid|opus|dynamic)[:： ]?(\d{1,20})$/i
const link =
  /https?:\/\/(?:(?:(?:www|m)\.)?bilibili\.com\/(?:video\/(?:BV[\da-z]{10}|av\d{1,18})|(?:opus|dynamic|space)\/\d{1,20}|read\/(?:cv\d{1,15}|mobile(?:\/\d{1,15})?))|(?:t|space)\.bilibili\.com\/\d{1,20}(?:\/(?:dynamic|upload\/(?:video|article|opus)|video|article|lists(?:\/\d{1,20})?|channel\/(?:seriesdetail|collectiondetail)))?|b23\.tv\/[\da-z_-]+)(?![\da-z_./-]*[\da-z_-])\/?(?:[?#][^\s，。！？）】<>"']*)?/i
export function commentId(value) {
  if (!/^[1-9]\d{0,19}$/.test(String(value)))
    throw new Notice('评论编号无效，请重新复制完整分享链接')
  return String(value)
}
function commentLocator(url) {
  const read = (key) =>
    url.searchParams
      .getAll(key)
      .filter((x) => x && x !== '0')
      .map(commentId)
  const unique = (list) => {
    if (new Set(list).size > 1) throw new Notice('分享链接包含冲突的评论编号，请核对原链接')
    return list[0]
  }
  const root = unique(read('comment_root_id'))
  const child = unique([
    ...read('comment_secondary_id'),
    ...read('comment_reply_id'),
    ...read('reply_id'),
    ...read('rpid'),
  ])
  const hash = /^#reply(\d{1,20})$/i.exec(url.hash)?.[1]
  if (/^#reply/i.test(url.hash) && !hash) throw new Notice('评论锚点格式不正确')
  if (hash && child && hash !== root && hash !== child) throw new Notice('评论锚点与回复编号不一致')
  const focus = child || hash || root
  if (!focus) return {}
  return { focus: commentId(focus), ...(root ? { thread: root } : {}) }
}
function idTarget(prefix, id) {
  const kind = { cv: 'article', uid: 'space', opus: 'opus', dynamic: 'dynamic' }[
    prefix.toLowerCase()
  ]
  if (!kind || !/^([1-9]\d{0,19})$/.test(id) || (kind === 'article' && id.length > 15))
    throw new Notice('请核对 B 站编号')
  return { kind, id }
}
function sharedLink(text) {
  return text.match(link)?.[0]?.replace(/[!.,;:?)\]}”’]+$/u, '')
}
export function parse(text) {
  const s = String(text).trim(),
    id = bare.exec(s)
  if (id) return { bvid: 'BV' + id[1].slice(2), p: id[2] ? Number(id[2]) : undefined }
  const tag = identifier.exec(s)
  if (tag) return idTarget(tag[1], tag[2])
  const found = sharedLink(s)
  if (!found) throw new Notice('请发 B 站视频、专栏、动态、UP 主主页链接或 BV、cv、UID 编号')
  const url = new URL(found),
    p = url.searchParams.has('p') ? Number(url.searchParams.get('p')) : undefined
  const ref = commentLocator(url)
  if (url.hostname === 'b23.tv') return { short: 'https://b23.tv' + url.pathname, p, ...ref }
  const [, first, second, third] = url.pathname.toLowerCase().split('/')
  if (url.hostname === 'space.bilibili.com') {
    const space = idTarget('uid', first),
      tab = second === 'upload' ? third : second
    if (tab === 'dynamic' || tab === 'opus') space.tab = 'feed'
    if (tab === 'video' || tab === 'article') space.tab = tab === 'video' ? 'videos' : 'articles'
    if (tab === 'lists' || tab === 'channel') {
      space.tab = 'collections'
      const mode =
        tab === 'lists'
          ? url.searchParams.get('type')
          : third === 'seriesdetail'
            ? 'series'
            : 'season'
      const num = tab === 'lists' ? third : url.searchParams.get(mode + '_id')
      if (num) {
        if (!['season', 'series'].includes(mode) || !/^\d{1,20}$/.test(num))
          throw new Notice('合集链接缺少类型或编号，请先从该 UP 主的合集列表选择')
        space.collection = mode + ':' + num
      }
    }
    return space
  }
  if (url.hostname === 't.bilibili.com') return { ...idTarget('dynamic', first), ...ref }
  if (first === 'read')
    return {
      ...idTarget(
        'cv',
        second === 'mobile' ? third || url.searchParams.get('id') : second.slice(2),
      ),
      ...ref,
    }
  if (first !== 'video') return { ...idTarget(first === 'space' ? 'uid' : first, second), ...ref }
  if (second.startsWith('av')) return { aid: second.slice(2), p, ...ref }
  return { bvid: 'BV' + url.pathname.split('/')[2].slice(2), p, ...ref }
}
export function onlyLink(s) {
  s = s.trim()
  if (bare.test(s) || identifier.test(s)) return true
  const m = sharedLink(s)
  if (!m) return false
  return /^(?:【[^\n】]{1,180}】\s*(?:[-_ ]*哔哩哔哩)?\s*)?[（(。！!.）)]*$/.test(
    s.replace(m, '').trim(),
  )
}
export async function target(net, input, part) {
  let v = parse(input)
  if (v.short) {
    const location = await net.request(v.short, { short: true })
    if (!/^https?:\/\/(?:(?:www|m|t|space)\.)?bilibili\.com\//i.test(location))
      throw new Notice('短链未指向受支持的 B 站页面，请发完整链接')
    const dest = new URL(location)
    if (dest.href.match(link)?.index !== 0) throw new Notice('暂不支持该短链目标')
    const next = parse(dest.href)
    if (v.focus && next.focus && next.focus !== v.focus)
      throw new Notice('短链与目标评论编号不一致')
    if (v.thread && next.thread && next.thread !== v.thread)
      throw new Notice('短链与目标主楼不一致')
    if (v.focus) next.focus = v.focus
    if (v.thread) next.thread = v.thread
    v = next.kind ? next : { ...next, p: v.p ?? next.p }
  }
  if (v.kind) return v
  const p = part ?? v.p ?? 1
  if (!Number.isSafeInteger(p) || p < 1) throw new Notice('分 P 从 1 开始')
  return { ...v, p }
}
