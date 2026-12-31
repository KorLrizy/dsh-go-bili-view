import { clean, Notice, reason } from './runtime.js'
import { picture } from './photos.js'
import { mediaURL, query } from './net.js'
import { comments } from './audience.js'
import { focused } from './comment.js'

const dynamic = '/x/polymer/web-dynamic/v1/'
const opusFeatures =
  'onlyfansVote,onlyfansAssetsV2,decorationCard,htmlNewStyle,ugcDelete,editable,opusPrivateVisible'
const feedFeatures =
  'itemOpusStyle,listOnlyfans,opusBigCover,onlyfansVote,forwardListHidden,decorationCard,commentsNewVersion,onlyfansAssetsV2,ugcDelete,onlyfansQaCard'
// Briefly keep normalized posts in memory so a follow-up about an image or
// another page does not refetch the same document. Never persist signed URLs.
const snapshots = new WeakMap()
export async function snapshot(cache, key, load) {
  if (!cache?.epoch) return load()
  cache.signal.throwIfAborted()
  const id = cache.scope + ':' + key
  let items = snapshots.get(cache.epoch)
  if (!items) {
    items = new Map()
    snapshots.set(cache.epoch, items)
    cache.epoch.addEventListener('abort', () => items.clear(), { once: true })
  }
  const prev = items.get(id)
  if (prev && prev.until > Date.now()) return prev.value
  const value = await load()
  cache.signal.throwIfAborted()
  if (Buffer.byteLength(JSON.stringify(value)) <= 512000) {
    if (items.size >= 10) items.delete(items.keys().next().value)
    const entry = { value, until: Date.now() + 180000 }
    items.set(id, entry)
    const timer = setTimeout(() => {
      if (items.get(id) === entry) items.delete(id)
    }, 180000)
    timer.unref()
  }
  return value
}
const strId = (v) =>
  typeof v === 'string' && /^[1-9]\d{0,19}$/.test(v)
    ? v
    : Number.isSafeInteger(v) && v > 0
      ? String(v)
      : ''
const link = (id) => 'https://www.bilibili.com/opus/' + id
const plain = (value) =>
  typeof value === 'string'
    ? value
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\u202a-\u202e\u2066-\u2069]/gu, '')
        .trim()
        .toWellFormed()
    : ''
const array = (x) => (Array.isArray(x) ? x : [])
const date = (t) =>
  Number(t) > 0 && Number(t) < 1e11
    ? new Date((Number(t) + 28800) * 1000).toISOString().slice(0, 16).replace('T', ' ')
    : ''
function stats(s) {
  return [
    ['like', '赞'],
    ['comment', '评论'],
    ['forward', '转发'],
    ['favorite', '收藏'],
  ]
    .flatMap(([k, title]) => {
      const value = s?.[k],
        n = value?.count ?? value
      return !value?.hidden && ['number', 'string'].includes(typeof n)
        ? [title + ' ' + clean(n, 20)]
        : []
    })
    .join(' · ')
}
function postBase(item) {
  const basic = item.basic || {},
    type = Number(basic.comment_type),
    id = strId(basic.comment_id_str) || strId(basic.rid_str)
  return {
    title: '',
    author: '',
    time: '',
    uid: strId(basic.uid),
    lines: [],
    pics: [],
    warnings: [],
    stats: '',
    label: type === 12 ? '专栏' : '动态',
    reply:
      id && [1, 11, 12, 17].includes(type)
        ? {
            aid: id,
            commentType: type,
            commentLabel: type === 12 ? '专栏' : type === 1 ? '关联视频' : '动态',
          }
        : null,
  }
}
function addPic(post, raw) {
  try {
    const url = mediaURL(raw)
    if (!/(^|\.)(hdslb\.com|biliimg\.com)$/.test(new URL(url).hostname)) throw new Error()
    if (!post.pics.includes(url)) {
      post.pics.push(url)
      post.lines.push(`〔图 ${post.pics.length}〕`)
    }
  } catch {
    post.warnings.push('部分图片来源不受支持')
  }
}
function author(post, a) {
  post.author = clean(a?.name, 70)
  post.uid = strId(a?.mid) || post.uid
  post.time = clean(a?.pub_time, 50) || date(a?.pub_ts)
}
function words(t) {
  if (typeof t === 'string') return plain(t)
  return (
    plain(
      array(t?.nodes || t?.rich_text_nodes)
        .map((n) => n?.word?.words ?? n?.rich?.text ?? n?.formula?.latex_content ?? n?.text ?? '')
        .join(''),
    ) || plain(t?.text)
  )
}
function paragraph(p, post, depth = 0) {
  if (!p || depth > 5) {
    post.warnings.push('有无法展开的嵌套段落')
    return
  }
  const t = p.text ?? p.heading?.text ?? p.heading ?? p.blockquote?.text
  if (t) {
    const s = words(t)
    if (s) post.lines.push(s)
    else if (array(t.nodes).some((n) => !n.word && !n.rich))
      post.warnings.push('部分特殊行内元素未展示')
  } else if (p.pic) {
    for (const pic of array(p.pic.pics)) addPic(post, pic.url)
  } else if (p.code?.content) post.lines.push(plain(p.code.content))
  else if (p.line) post.lines.push('—')
  else if (p.list || p.blockquote) {
    const children = array(p.list?.items ?? p.blockquote?.paragraphs)
    if (!children.length) post.warnings.push('部分列表或引用未展开')
    for (const child of children) {
      if (child?.paragraphs)
        for (const sub of array(child.paragraphs)) paragraph(sub, post, depth + 1)
      else paragraph(child, post, depth + 1)
    }
  } else if (p.link_card) {
    const card = p.link_card.card || p.link_card
    post.lines.push(`〔关联卡片：${clean(card.title || card.archive?.title || '未展开')}〕`)
  } else post.warnings.push('含未解析的段落或互动组件')
}
function original(post, item, depth) {
  if (item.type !== 'DYNAMIC_TYPE_FORWARD' && !item.orig) return
  post.label = '转发动态'
  if (depth || !item.orig || item.orig.type === 'DYNAMIC_TYPE_NONE')
    post.warnings.push('原帖不可见或未继续展开')
  else {
    post.original = Array.isArray(item.orig.modules)
      ? opusPost(item.orig, depth + 1)
      : dynamicPost(item.orig, depth + 1)
    post.original.id = strId(item.orig.id_str)
  }
}
export function opusPost(item, depth = 0) {
  const post = postBase(item)
  for (const m of array(item.modules)) {
    if (m.module_blocked || m.module_item_null)
      throw new Notice('该图文不可见，可能已删除或当前账号无权访问')
    if (m.module_paywall) post.warnings.push('存在阅读权限限制，仅显示可见部分')
    if (m.module_title) post.title = clean(m.module_title.text, 200)
    if (m.module_author) author(post, m.module_author)
    if (m.module_stat) post.stats = stats(m.module_stat)
    for (const pic of array(m.module_top?.display?.album?.pics)) addPic(post, pic.url)
    for (const p of array(m.module_content?.paragraphs)) paragraph(p, post)
  }
  if (!post.lines.length) post.warnings.push('未取得可读正文，不能据标题推断内容')
  original(post, item, depth)
  return post
}
export function dynamicPost(item, depth = 0) {
  const post = postBase(item),
    m = item.modules || {},
    d = m.module_dynamic || {},
    major = d.major || {},
    o = major.opus
  author(post, m.module_author)
  post.stats = stats(m.module_stat)
  post.title = clean(o?.title || major.article?.title || major.archive?.title, 200)
  const desc = words(d.desc),
    summary = words(o?.summary) || plain(major.article?.desc)
  if (desc) post.lines.push(desc)
  if (summary && summary !== desc) post.lines.push(summary)
  if (summary) post.warnings.push('动态卡片摘要，不保证是全文')
  for (const pic of array(o?.pics || major.draw?.items)) addPic(post, pic.url || pic.src)
  if (major.archive?.bvid)
    post.lines.push(
      `关联视频：${clean(major.archive.bvid, 20)} · ${clean(major.archive.desc, 240)}`,
    )
  original(post, item, depth)
  if (!post.lines.length) post.warnings.push('未取得该动态的文字或配图')
  return post
}
const request = (net, path, args) => net.json(query(dynamic + path, args), { auth: true })
function webParams(spm) {
  return {
    'x-bili-device-req-json': JSON.stringify({ platform: 'web', device: 'pc' }),
    'x-bili-web-req-json': JSON.stringify({ spm_id: spm }),
  }
}
async function detail(net, id) {
  const data = await request(net, 'detail', {
    id,
    timezone_offset: -480,
    platform: 'web',
    gaia_source: 'main_web',
    features:
      'itemOpusStyle,opusBigCover,onlyfansVote,endFooterHidden,decorationCard,onlyfansAssetsV2,ugcDelete',
    web_location: '333.1368',
    ...webParams('333.1368'),
  })
  if (!data?.item || data.item.type === 'DYNAMIC_TYPE_NONE')
    throw new Notice('该动态不可用或已删除')
  return dynamicPost(data.item)
}
async function opus(net, id) {
  const data = await request(net, 'opus/detail', {
    timezone_offset: -480,
    id,
    features: opusFeatures,
  })
  if (data?.fallback) return detail(net, id)
  if (!data?.item?.modules) throw new Notice('未能取得图文正文，请确认内容是否仍可见')
  return opusPost(data.item)
}
async function article(net, id) {
  const url = `https://www.bilibili.com/read/cv${id}/`
  const location = await net.request(url, { short: true })
  if (location) {
    const u = new URL(location, url),
      mapped = /^\/opus\/(\d{1,20})\/?$/.exec(u.pathname)
    if (!['www.bilibili.com', 'm.bilibili.com'].includes(u.hostname) || !mapped)
      throw new Notice('专栏未跳转到可读图文，可能需要在官方 App 验证')
    const post = await opus(net, mapped[1])
    post.alias = link(mapped[1])
    return post
  }
  const data = await net.json(query('/x/article/view', { id }), { auth: true })
  if (strId(data?.dyn_id_str)) return opus(net, data.dyn_id_str)
  const post = postBase({ basic: { comment_type: 12, comment_id_str: id } })
  author(post, data?.author)
  post.title = clean(data?.title)
  post.time = date(data?.publish_time)
  post.stats = stats(data?.stats)
  // Legacy article HTML is text data only: no scripting, external resources, or navigation.
  const content = String(data?.content || '').replace(
    /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
    '',
  )
  for (const chunk of content.split(/(<img\b[^>]*>)/i)) {
    if (/^<img\b/i.test(chunk)) {
      const src = chunk.match(/\bdata-src=["']([^"']+)/i) || chunk.match(/\bsrc=["']([^"']+)/i)
      if (src) addPic(post, src[1])
      continue
    }
    const text = plain(
      chunk
        .replace(/<\/?(?:p|br|li|h[1-6])\b[^>]*>/gi, '\n')
        .replace(/<[^>]*>/g, '')
        .replace(
          /&(amp|lt|gt|quot|nbsp|#39);/g,
          (_, k) => ({ amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', '#39': "'" })[k],
        ),
    )
    if (text) post.lines.push(text)
  }
  if (!post.lines.length) post.warnings.push('旧版专栏未提供正文')
  return post
}

export async function feedPage(net, cache, uid, offset) {
  return snapshot(cache, `feed:${uid}:${offset}`, async () => {
    const data = await request(net, 'feed/space', {
      host_mid: uid,
      offset,
      features: feedFeatures,
      timezone_offset: -480,
      ...webParams('333.1387'),
    })
    if (!Array.isArray(data?.items)) throw new Notice('没有取得可读的动态列表')
    const items = data.items.map((item) => {
      const post = dynamicPost(item),
        orig = post.original,
        id = strId(item.id_str)
      const text = [
        post.title,
        ...post.lines,
        orig && `原帖 · ${orig.author}：${orig.title} ${orig.lines.join(' ')}`,
      ]
        .filter(Boolean)
        .join(' ')
      const kind =
        orig || item.type === 'DYNAMIC_TYPE_FORWARD'
          ? 'forward'
          : item.modules?.module_dynamic?.major?.archive
            ? 'video'
            : 'post'
      const href = id
        ? item.modules?.module_dynamic?.major?.opus
          ? link(id)
          : 'https://t.bilibili.com/' + id
        : ''
      return {
        id,
        href,
        text,
        kind,
        author: post.author,
        stats: post.stats,
        time: date(item.modules?.module_author?.pub_ts) || post.time,
        pinned: item.modules?.module_tag?.text === '置顶',
      }
    })
    const next = data.has_more && data.offset ? String(data.offset) : ''
    return { next, items, warning: data.has_more && !next ? '缺少下一页动态游标，结果不完整' : '' }
  })
}

function header(p) {
  return [p.label, p.title && `《${p.title}》`, p.author, p.uid && `UID ${p.uid}`, p.time, p.stats]
    .filter(Boolean)
    .join(' · ')
}
function sections(post, pics, original = false) {
  const start = pics.length
  pics.push(...post.pics)
  const rows = [(original ? '【原帖卡片】' : '【当前内容】') + header(post)]
  if (original && post.id) rows.push('https://t.bilibili.com/' + post.id)
  for (const row of post.lines)
    rows.push(row.replace(/^〔图 (\d+)〕$/, (_, n) => `〔图 ${start + Number(n)}〕`))
  rows.push(...new Set(post.warnings))
  if (post.original) rows.push(...sections(post.original, pics, true))
  return rows
}
export async function readPost(net, cache, t, a, visual) {
  const action = a.action || 'overview',
    page = a.page ?? 1
  if (!['overview', 'text', 'picture', 'comments', 'comment'].includes(action))
    throw new Notice('图文支持概览、正文、单张配图和评论，不支持视频操作')
  const url =
    t.kind === 'article'
      ? `https://www.bilibili.com/read/cv${t.id}`
      : t.kind === 'dynamic'
        ? `https://t.bilibili.com/${t.id}`
        : link(t.id)
  const post = await snapshot(cache, (t.kind === 'article' ? 'cv:' : 'opus:') + t.id, () =>
    t.kind === 'article' ? article(net, t.id) : opus(net, t.id),
  )
  const title = post.title || `${post.author || 'UP 主'}的${post.label}`
  if (t.focus) {
    if (!post.reply) throw new Notice('未找到图文评论区编号，不能定位这条评论')
    return focused(net, cache, post.reply, t, a, visual, url, title)
  }
  if (action === 'comments') {
    if (!post.reply) throw new Notice('未找到这条内容的评论区编号，未猜测或读取其他评论区')
    return { title, body: [url, header(post), await comments(net, post.reply, a)].join('\n') }
  }
  const pics = [],
    sectionsAll = sections(post, pics),
    kw = clean(a.keyword, 80).toLowerCase()
  const rows = kw ? sectionsAll.filter((s) => s.toLowerCase().includes(kw)) : sectionsAll
  const chars = Array.from(rows.join('\n')),
    count = Math.max(1, Math.ceil(chars.length / 4800))
  if (page > count && action !== 'picture') throw new Notice(`正文仅有 ${count} 页`)
  const images = [],
    notes = []
  if (
    action === 'picture' &&
    (!Number.isInteger(a.picture) || a.picture < 1 || a.picture > pics.length)
  )
    throw new Notice(`共 ${pics.length} 张配图，请指定有效的图片序号`)
  const indices =
    action === 'picture'
      ? [a.picture - 1]
      : action === 'overview' && page === 1
        ? pics.slice(0, 3).map((_, i) => i)
        : []
  if (!visual && indices.length) notes.push('当前模型不能读图，未下载配图。')
  if (visual)
    for (const i of indices) {
      const section = action === 'picture' ? (a.section ?? 0) : 0
      try {
        images.push({
          data: await picture(net, cache, pics[i], action === 'picture', section),
          note: `图 ${i + 1}（${section ? '第 ' + section + ' 段' : '静态缩放'}）`,
        })
      } catch (e) {
        net.signal.throwIfAborted()
        notes.push(`图 ${i + 1} 未取得：${reason(e)}`)
      }
    }
  const summary = [
    post.label,
    action === 'picture' ? `第 ${a.picture} 张` : `${kw ? '匹配段落' : '正文'} ${page}/${count} 页`,
    `共 ${pics.length} 图`,
    notes[0],
    post.warnings[0],
  ]
    .filter(Boolean)
    .join(' · ')
  const body = [
    url,
    post.alias,
    summary,
    action === 'picture'
      ? header(post)
      : chars.slice((page - 1) * 4800, page * 4800).join('') || '未匹配到文字（不含图片内文字）',
    page < count && action !== 'picture' ? `正文有省略，用 text page=${page + 1} 续读。` : '',
    pics.length ? '配图按全文顺序编号，概览至多 3 张；用 picture 和 picture=序号逐张查看。' : '',
    ...notes,
  ]
    .filter(Boolean)
    .join('\n')
  return { title, summary, body, images }
}
