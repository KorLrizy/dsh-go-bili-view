import { clean, Notice, reason } from './runtime.js'
import { commentId } from './links.js'
import { query } from './net.js'
import { comments, stamp } from './audience.js'
import { picture } from './photos.js'

export function withFocus(t, a) {
  const id = a.root?.trim()
  if (
    t.focus &&
    id &&
    ['comments', 'comment', 'picture'].includes(a.action) &&
    id !== t.focus &&
    !(a.action === 'comments' && id === t.thread)
  )
    throw new Notice('指定编号与分享链接不符；请使用原视频或图文链接和所选编号')
  if (!t.focus && id && ['comment', 'picture'].includes(a.action))
    return { ...t, focus: commentId(id) }
  if (a.action === 'comment' && !t.focus)
    throw new Notice('链接里没有具体评论编号，请发完整评论海报、带 #reply 的链接或提供编号')
  return t
}
function idOf(raw) {
  if (typeof raw === 'string' && /^\d{1,20}$/.test(raw)) return raw
  return Number.isSafeInteger(raw) ? String(raw) : ''
}
const decode = (s) =>
  s.replace(
    /&(amp|lt|gt|quot|#34|#39|apos);/g,
    (_, k) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#34': '"', '#39': "'", apos: "'" })[k],
  )
export async function focused(net, cache, v, t, a, visual, source, title) {
  const id = commentId(t.focus),
    type = v.commentType ?? 1,
    action = a.action || 'overview'
  const data = await net.json(query('/x/v2/reply/detail', { type, oid: v.aid, root: id, ps: 1 }), {
    auth: true,
  })
  const c = data?.root
  if (
    !c ||
    idOf(c.rpid_str ?? c.rpid) !== id ||
    idOf(c.oid_str ?? c.oid) !== String(v.aid) ||
    Number(c.type) !== type
  ) {
    throw new Notice('平台没有返回对应的原评论，可能已删除、受限或链接不匹配。未用热评替代')
  }
  const root = idOf(c.root_str ?? c.root)
  if (!root) throw new Notice('评论缺少主楼信息，无法确认归属')
  const thread = root === '0' ? id : root
  if (t.thread && t.thread !== thread) throw new Notice('主楼编号与分享链接不一致，已停止')
  if (action === 'comments')
    return {
      title: '楼中楼 · ' + thread,
      body: [
        source,
        `来自《${title}》，以下是主楼 ${thread} 的回复，不是整个评论区。`,
        await comments(net, v, { ...a, root: thread }),
      ].join('\n'),
    }
  const pics = Array.isArray(c.content?.pictures) ? c.content.pictures : []
  const user = clean(c.member?.uname, 60) || '未提供昵称'
  const images = [],
    notes = [],
    p = a.picture,
    section = action === 'picture' ? (a.section ?? 0) : 0
  if (action === 'picture' && (!Number.isInteger(p) || p < 1 || p > pics.length))
    throw new Notice(`该评论共 ${pics.length} 张图，请核对图片序号`)
  const batch = a.page ?? 1,
    offset = (batch - 1) * 3
  if (action === 'overview' && batch > 1 && offset >= pics.length)
    throw new Notice(`共 ${pics.length} 张评论配图，无此预览页`)
  const selected =
    action === 'picture'
      ? [p - 1]
      : action === 'overview'
        ? pics.slice(offset, offset + 3).map((_, j) => offset + j)
        : []
  if (!visual && selected.length) notes.push('模型无读图能力，未请求配图。')
  if (visual)
    for (const idx of selected) {
      const pic = pics[idx]
      try {
        const bytes = await picture(net, cache, pic?.img_src, action === 'picture', section)
        const parts = Math.ceil(Number(pic.img_height) / 1500)
        images.push({
          data: bytes,
          note:
            `评论图 ${idx + 1}/${pics.length}` +
            (section
              ? ` · 从上至下第 ${section} 段`
              : action === 'picture'
                ? ' · 整图'
                : ' · 缩放预览') +
            (parts > 1 ? `，可用 section=1 至 ${parts} 分段查看` : ''),
        })
      } catch (e) {
        net.signal.throwIfAborted()
        notes.push(`评论图 ${idx + 1} 未取得：${reason(e)}`)
      }
    }
  const kind = thread === id ? '主评论' : '楼中楼回复',
    count = Number(c.rcount ?? c.count ?? 0)
  const summary = [
    kind,
    user,
    `${Number(c.like || 0)} 赞`,
    `${count} 回复`,
    `共 ${pics.length} 图`,
    notes[0],
  ]
    .filter(Boolean)
    .join(' · ')
  const dest = new URL(source)
  dest.searchParams.set('comment_on', '1')
  dest.searchParams.set('comment_root_id', thread)
  if (thread !== id) dest.searchParams.set('comment_secondary_id', id)
  dest.hash = 'reply' + id
  const message = decode(clean(c.content?.message, 5001))
  const body = [
    `来自《${title}》 · ${v.commentLabel || '视频'}`,
    dest.href,
    `${summary} · ${stamp(c.ctime)} · 评论编号 ${id} · 主楼 ${thread}`,
    '【评论正文】' +
      (message.length > 5000
        ? message.slice(0, 5000).toWellFormed() + '…〔节选〕'
        : message || '未提供文字'),
    pics.length
      ? '配图按评论原序编号；用 picture 指定单图，section=0 看整图。未附上的图片不能当作已读。'
      : '',
    action === 'overview' && offset + 3 < pics.length
      ? `更多配图：overview page=${batch + 1}，每页 3 张。`
      : '',
    '需要讨论时用 comments 沿用评论链接查楼中楼；看来源内容则用不带评论参数的链接。',
    ...notes,
  ]
    .filter(Boolean)
    .join('\n')
  return { title: `${user} 的${kind}`, summary, body, images }
}
