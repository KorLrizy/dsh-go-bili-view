import { clean, clock, MB, Notice } from './runtime.js'
import { query } from './net.js'

function integer(n, min, max) {
  if (!Number.isSafeInteger(n) || n < min || n > max)
    throw new Notice(`请输入 ${min} 到 ${max} 之间的整数`)
  return n
}
export const stamp = (t) =>
  Number.isFinite(t) && t > 0 && t < 1e11
    ? new Date((t + 28800) * 1000).toISOString().slice(0, 16).replace('T', ' ')
    : ''
export async function comments(net, v, a) {
  const pn = integer(a.page ?? 1, 1, 1000),
    root = a.root?.trim() || undefined,
    latest = a.order === 'latest'
  if (root !== undefined && !/^\d{1,20}$/.test(root)) throw new Notice('楼中楼需要主评论的数字编号')
  const params = {
    type: v.commentType ?? 1,
    oid: v.aid,
    pn,
    ps: 20,
    ...(root ? { root } : { sort: latest ? 0 : 2 }),
  }
  const page = await net.json(query('/x/v2/reply' + (root ? '/reply' : ''), params), { auth: true })
  const list = page?.replies || [],
    top = pn === 1 && !root ? page?.top?.upper || page?.upper?.top : null
  const items = [
    ...new Map(
      [...(top ? [top] : []), ...list].map((c) => [String(c.rpid_str || c.rpid), c]),
    ).values(),
  ]
  const title = root ? `楼中楼 ${root}` : latest ? '最新评论' : '热门评论'
  const keyword = clean(a.keyword, 80).toLowerCase()
  const lines = []
  for (const c of items.slice(0, 21)) {
    const text = clean(c.content?.message, 4096)
    if (!text.toLowerCase().includes(keyword)) continue
    const pinned = top && String(top.rpid_str ?? top.rpid) === String(c.rpid_str ?? c.rpid)
    const line = `${pinned ? '[置顶] ' : ''}${String(c.rpid_str || c.rpid)} · ${clean(c.member?.uname, 36)} · ${stamp(c.ctime)} · ${Number(c.like || 0)}赞 · ${Number(c.rcount ?? c.count ?? 0)}回复：${text.slice(0, 360).toWellFormed()}${text.length > 360 ? '…[节选]' : ''}`
    const pics = c.content?.pictures
    lines.push(line + (Array.isArray(pics) && pics.length ? `〔附 ${pics.length} 图〕` : ''))
  }
  const more =
    pn < 1000 &&
    list.length > 0 &&
    (page?.page?.count != null
      ? pn * (Number(page.page.size) || 20) < Number(page.page.count)
      : list.length >= 20)
  const scope = root ? '仅此主楼的回复' : v.commentLabel || '整个投稿，不限分 P'
  return `${title} · ${scope} · 第 ${pn} 页，接口本页 ${list.length} 条${top ? '，另检查置顶' : ''}，显示 ${lines.length} 条。${keyword ? '关键词仅筛本页。' : ''}可能受登录或平台筛选限制，非全部历史。${more ? '可尝试 page=' + (pn + 1) + '。' : ''}\n${lines.join('\n')}`
}

// DmSegMobileReply.elems: consume only the public presentation fields; discard
// account identifiers and metadata. Unknown protobuf fields are skipped by wire type.
function fields(buf, visit) {
  let p = 0
  const fail = () => {
    throw new Notice('弹幕格式异常，未把错误响应当成弹幕')
  }
  function read() {
    let value = 0,
      mult = 1
    for (let i = 0; i < 10; i++) {
      if (p >= buf.length) fail()
      const b = buf[p++]
      value += (b & 127) * mult
      if (!(b & 128)) return value
      mult *= 128
    }
    fail()
  }
  while (p < buf.length) {
    const tag = read(),
      k = Math.floor(tag / 8),
      wire = tag % 8
    if (!k) fail()
    if (wire === 0) visit(k, read())
    else if (wire === 2) {
      const n = read()
      if (n > buf.length - p) fail()
      visit(k, buf.subarray(p, p + n))
      p += n
    } else if (wire === 1 || wire === 5) p += wire === 1 ? 8 : 4
    else fail()
    if (p > buf.length) fail()
  }
}
export function parseDm(buf) {
  const rows = []
  fields(buf, (id, entry) => {
    if (id !== 1 || !Buffer.isBuffer(entry)) return
    let ms = 0,
      mode = 1,
      text = ''
    fields(entry, (field, val) => {
      if (field === 2 && typeof val === 'number') ms = val
      if (field === 3 && typeof val === 'number') mode = val
      if (field === 7 && Buffer.isBuffer(val)) text = clean(val.toString(), 300)
    })
    if (text && ms < 86400000) rows.push({ time: ms / 1000, mode, text })
  })
  return rows
}
export async function danmaku(net, v, a) {
  const from = a.from ?? 0,
    until = Math.min(v.duration, a.to ?? from + 1800)
  if (!(from >= 0 && until > from)) throw new Notice('弹幕时间不在当前分集内')
  const start = Math.floor(from / 360),
    end = Math.min(start + 6, Math.ceil(until / 360)),
    to = Math.min(until, end * 360)
  const page = integer(a.page ?? 1, 1, 1000),
    keyword = clean(a.keyword, 80).toLowerCase()
  const modes = { scroll: [1, 2, 3], bottom: [4], top: [5] },
    rows = [],
    missing = []
  for (let n = start; n < end; n++) {
    try {
      const { data } = await net.request(
        query('/x/v2/dm/web/seg.so', { type: 1, oid: v.cid, segment_index: n + 1 }),
        { auth: true, max: 2 * MB },
      )
      if (data[0] === 123) throw new Notice('未返回弹幕')
      for (const row of parseDm(data)) if (row.time >= from && row.time < to) rows.push(row)
    } catch {
      net.signal.throwIfAborted()
      missing.push(n + 1)
    }
  }
  if (missing.length === end - start) throw new Notice('未能读取所选时间段的弹幕，不能判断是否为空')
  const matched = rows
    .filter(
      (r) =>
        (!a.style || a.style === 'all' || modes[a.style]?.includes(r.mode)) &&
        r.text.toLowerCase().includes(keyword),
    )
    .sort((a, b) => a.time - b.time)
  const counts = new Map(),
    peaks = new Map()
  for (const r of matched) {
    counts.set(r.text, (counts.get(r.text) || 0) + 1)
    const t = Math.floor(r.time / 10) * 10
    peaks.set(t, (peaks.get(t) || 0) + 1)
  }
  const top = (m) =>
    Array.from(m)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
  const offset = (page - 1) * 40
  const lines = matched
    .slice(offset, offset + 40)
    .map(
      (r) =>
        `[${clock(r.time)} ${r.mode === 5 ? '顶' : r.mode === 4 ? '底' : r.mode <= 3 ? '滚' : '其他'}] ${r.text}`,
    )
  return [
    `P${v.p} 弹幕 · ${clock(from)} 至 ${clock(to)}（不含终点），取得 ${rows.length} 条，匹配 ${matched.length} 条，第 ${page} 页显示 ${lines.length} 条。接口可能筛选，并非完整历史。`,
    missing.length ? `缺少第 ${missing.join('、')} 个六分钟段。` : '',
    `重复弹幕：${
      top(counts)
        .filter(([, n]) => n > 1)
        .map(([s, n]) => s + ' ×' + n)
        .join('；') || '无'
    }`,
    `密集时段（10 秒分桶）：${
      top(peaks)
        .map(([t, n]) => clock(t) + ' ' + n + '条')
        .join('；') || '无'
    }`,
    ...lines,
    offset + lines.length < matched.length ? `同区间下一页 page=${page + 1}` : '',
    to < (a.to ?? v.duration) ? `后续时间从 from=${to} 继续，page 重置为 1。` : '',
  ]
    .filter(Boolean)
    .join('\n')
}
