import { setTimeout as delay } from 'node:timers/promises'
import { clean, clock, Notice, reason } from './runtime.js'
import { target } from './links.js'
import { mediaURL, query } from './net.js'
import { overview, frame, tracks } from './frames.js'
import { comments, danmaku } from './audience.js'
import { readPost } from './posts.js'
import { focused, withFocus } from './comment.js'
import { space, spaceActions } from './space.js'
import { picture } from './photos.js'

export async function resolveVideo(net, cache, a, resolved) {
  const { bvid, aid, p } = resolved ?? (await target(net, a.url, a.part))
  const key = 'video:' + (bvid || `av${aid}`)
  let v = cache.json(key)
  if (!v || (a.action === 'cover' && !v.cover)) {
    const d = await net.json(query('/x/web-interface/view', bvid ? { bvid } : { aid }))
    if (!d?.pages?.length || !d.aid) throw new Notice('无法取得视频目录')
    v = {
      bvid: d.bvid || bvid,
      aid: d.aid,
      title: clean(d.title),
      author: clean(d.owner?.name, 60),
      desc: clean(d.desc, 500),
      cover: d.pic?.split('?')[0] || '',
      pages: d.pages.map((i) => ({ cid: i.cid, duration: i.duration, part: clean(i.part) })),
    }
    cache.save(key, v)
  }
  const item = v.pages[p - 1]
  if (!item?.cid) throw new Notice(`该投稿共 ${v.pages.length} 集，请核对分 P`)
  return { ...v, ...item, p }
}

export function cues(items, asr = false) {
  return (Array.isArray(items) ? items : [])
    .map((c) => ({
      at: asr ? c.start_time / 1000 : c.from,
      end: asr ? c.end_time / 1000 : c.to,
      text: clean(asr ? c.transcript : c.content, 1200),
    }))
    .filter(
      (c) =>
        c.text && Number.isFinite(c.at) && c.at >= 0 && Number.isFinite(c.end) && c.end >= c.at,
    )
    .sort((a, b) => a.at - b.at)
}
async function transcript(net, v, cache) {
  const key = 'cues:' + v.cid,
    old = cache.json(key)
  if (old) return old
  const d = await net.json(query('/x/player/v2', { bvid: v.bvid, cid: v.cid }), { auth: true })
  const tracks = (d?.subtitle?.subtitles || []).filter((i) => i.subtitle_url)
  const t =
    tracks.find((i) => /^zh/i.test(i.lan)) || tracks.find((i) => /zh/i.test(i.lan)) || tracks[0]
  if (!t)
    throw new Notice(
      d?.need_login_subtitle ? '字幕需要登录，可在「看 B 站」面板扫码' : '未取得独立字幕轨',
    )
  const { data } = await net.request(mediaURL(t.subtitle_url))
  const rows = cues(JSON.parse(data.toString()).body)
  if (!rows.length) throw new Notice('字幕轨内没有有效台词')
  const result = { source: '站内字幕 · ' + clean(t.lan_doc || t.lan, 36), rows }
  cache.save(key, result)
  return result
}

export async function transcribe(net, v, cache, ask) {
  if (
    !(await ask(
      'speech',
      `是否仅这一次把 ${v.bvid} 第 ${v.p} 集的整集音频地址交给必剪在线转写？不提交账号凭据。`,
    ))
  )
    throw new Notice('未授权在线转写，未提交音频地址。请勿自动重试')
  net.signal.throwIfAborted()
  const stream = (await tracks(net, v))?.audio?.[0]
  if (!stream) throw new Notice('无法取得音频轨，未提交转写')
  const resource = mediaURL(stream.baseUrl || stream.base_url)
  const base = 'https://member.bilibili.com/x/bcut/rubick-interface/task'
  const t = await net.json(base, { body: { resource, model_id: '8' } })
  if (!t?.task_id) throw new Notice('必剪未返回任务编号，请改用画面核对')
  for (let i = 0; i < 24; i++) {
    await delay(4000, undefined, { signal: net.signal })
    const result = await net.json(
      base + '/result?' + new URLSearchParams({ model_id: 8, task_id: t.task_id }),
    )
    if (result?.state === 3) throw new Notice('必剪转写未成功')
    if (result?.state !== 4) continue
    const rows = cues(JSON.parse(result.result).utterances, true)
    if (!rows.length) throw new Notice('未识别出有效语音')
    const value = { source: '必剪机器转写（可能误识别）', rows }
    cache.save('cues:' + v.cid, value)
    return value
  }
  throw new Notice('已提交必剪，等待结果超时；未自动重新提交')
}

export function selection(track, a) {
  const { source, rows } = track,
    page = a.page ?? 1,
    keyword = clean(a.keyword, 80).toLowerCase()
  let chosen = rows.filter(
    (c) =>
      (a.from == null || c.end >= a.from) &&
      (a.to == null || c.at <= a.to) &&
      (!keyword || c.text.toLowerCase().includes(keyword)),
  )
  const total = chosen.length,
    sample = (!a.action || a.action === 'overview') && total > 60
  const size = 60
  if (sample)
    chosen = Array.from(
      { length: size },
      (_, i) => chosen[Math.round((i * (total - 1)) / (size - 1))],
    )
  else chosen = chosen.slice((page - 1) * size, page * size)
  return [
    `${source}，共 ${rows.length} 条，筛选后 ${total} 条。${sample ? '跨全段抽样 60 条，非全文。用 text 分页。' : `第 ${page} 页展示 ${chosen.length} 条。${page * size < total ? '可续读 page=' + (page + 1) : ''}`}`,
    ...chosen.map(
      (c) =>
        `[${clock(c.at)}] ${c.text.slice(0, 180).toWellFormed()}${c.text.length > 180 ? '…[节选]' : ''}`,
    ),
  ].join('\n')
}

export async function watch(net, cache, a, ask, images = true) {
  const action = a.action || 'overview',
    page = a.page ?? 1
  if (!Number.isInteger(page) || page < 1 || page > 10000) throw new Notice('页码需从 1 开始')
  if ((a.from ?? 0) < 0 || (a.to != null && a.to <= (a.from ?? 0)))
    throw new Notice('请按秒指定起止时间，终点需晚于起点')
  const resolved = withFocus(await target(net, a.url, a.part), a)
  if (resolved.kind === 'space') return space(net, cache, resolved, a, images)
  if (Object.hasOwn(spaceActions, action))
    throw new Notice('空间查询请提供 UID:数字 或 UP 主空间链接')
  if (action === 'cover' && resolved.kind) throw new Notice('查看视频封面请传 BV 号或视频链接')
  if (resolved.kind) return readPost(net, cache, resolved, a, images)
  if (action === 'picture' && !resolved.focus)
    throw new Notice('查看评论配图需要带评论编号的链接；视频画面请用 frame 并提供秒数')
  const v = await resolveVideo(net, cache, a, resolved)
  if (action === 'cover') {
    if (!images) throw new Notice('当前模型不能读图，未下载封面')
    return {
      title: v.title,
      summary: '视频封面 · 非视频画面',
      body: `${v.author} · ${v.bvid} · ${v.title}\n封面不代表视频内容。`,
      images: [{ data: await picture(net, cache, v.cover, true), note: '视频封面' }],
    }
  }
  if (resolved.focus && ['overview', 'comment', 'text', 'picture', 'comments'].includes(action)) {
    const url = `https://www.bilibili.com/video/${v.bvid}/` + (v.p > 1 ? `?p=${v.p}` : '')
    return focused(net, cache, v, resolved, a, images, url, v.title)
  }
  const lines = [
    `《${v.title}》 · ${v.author} · ${v.bvid} P${v.p}/${v.pages.length} ${v.part} · ${clock(v.duration)}`,
    `https://www.bilibili.com/video/${v.bvid}/?p=${v.p}`,
  ]
  let image
  if (action === 'parts') {
    const list = v.pages
      .map((p, i) => `P${i + 1} · ${clock(p.duration)} · ${p.part}`)
      .filter((s) => s.toLowerCase().includes(clean(a.keyword, 80).toLowerCase()))
    lines.push(
      `匹配 ${list.length} 集，每页 40 集，当前第 ${page} 页。`,
      ...list.slice((page - 1) * 40, page * 40),
    )
  } else if (action === 'comments') lines.push(await comments(net, v, a))
  else if (action === 'danmaku') lines.push(await danmaku(net, v, a))
  else {
    if (action === 'overview') lines.push('投稿简介（不是台词）：' + v.desc)
    if (action === 'frame' && (!Number.isFinite(a.at) || a.at < 0 || a.at >= v.duration))
      throw new Notice('请提供本集内的 at 秒数')
    let track
    try {
      track = await transcript(net, v, cache)
    } catch (e) {
      net.signal.throwIfAborted()
      lines.push(reason(e))
    }
    if (!track && action === 'speech') track = await transcribe(net, v, cache, ask)
    if (track)
      lines.push(
        selection(track, action === 'frame' ? { action, from: a.at - 10, to: a.at + 10 } : a),
      )
    else lines.push('无口播文稿。仅当问题必须听讲解才能回答时可用 speech，插件会先询问本人。')
    if (['overview', 'frame'].includes(action)) {
      if (!images) {
        lines.push('未启用读图，未请求视频画面。请勿推测画面。')
        return {
          title: `P${v.p} · ${v.part || v.title}`,
          body: lines.join('\n'),
          summary: '仅文字 · 未请求画面',
        }
      }
      try {
        if (action === 'frame')
          image = {
            data: await frame(net, v, cache, a.at, ask),
            note: `目标 ${clock(a.at)}（${a.at} 秒）附近的单帧，非连续画面。`,
          }
        else image = await overview(net, v, cache)
      } catch (e) {
        net.signal.throwIfAborted()
        lines.push('未取得本次画面：' + reason(e))
      }
    }
  }
  return { title: `P${v.p} · ${v.part || v.title}`, body: lines.join('\n'), image }
}
