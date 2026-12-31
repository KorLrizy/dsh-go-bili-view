import { randomUUID } from 'node:crypto'
import qrcode from 'qrcode-generator'
import { name, MB, Notice, reason } from './runtime.js'
import { host } from './dsh.js'
import { Net } from './net.js'

const accountKey = () => host('@deepseek-ai/dsh-credentials').credentialKey(name, 'bilibili')
const passport = 'https://passport.bilibili.com/x/passport-login/web/qrcode/'
const panelId = 'bili-manage'
const text = (text, muted = false) => ({ type: 'text', text, ...(muted ? { tone: 'muted' } : {}) })
const button = (action, label, icon, style = 'plain') => ({ action, label, icon, style })
const buttons = (...items) => ({ type: 'actions', items })
export async function account(store) {
  const grant = (await store?.readRecord(accountKey()))?.payload
  if (!grant) return { scope: 'anon' }
  if (!grant.scope || !grant.session) throw new Notice('请退出后重新登录 B 站')
  return grant
}

// Login is available only via a native button. Never put the QR, redirect or
// credential into a conversation, model tool, log or public image service.
export function management(app, state, makeNet = (signal) => new Net(signal)) {
  const record = accountKey()
  const store = app.get('credentials'),
    go = app.dshGo
  let pending,
    timer,
    busy = false
  const refresh = () => go.refresh?.(panelId)
  function cancel() {
    clearTimeout(timer)
    pending = undefined
  }
  function operation(label, fn) {
    return () => ({
      pending: { label, timeoutMs: 25000 },
      result: async (signal) => {
        if (busy) return { toast: '请等上一步完成' }
        busy = true
        try {
          const msg = await fn(signal)
          refresh()
          return { toast: msg }
        } catch (e) {
          return { toast: e instanceof Notice ? reason(e) : '操作未完成，请检查网络后再试' }
        } finally {
          busy = false
        }
      },
    })
  }
  const begin = operation('正在生成登录码', async (signal) => {
    if (!store || (await store.describeRecord(record)).configured) return '请先退出已有账号'
    cancel()
    const d = await makeNet(signal).json(passport + 'generate?source=main-fe-header')
    const u = new URL(d.url)
    if (
      u.protocol !== 'https:' ||
      u.username ||
      u.password ||
      u.port ||
      !/(^|\.)bilibili\.com$/.test(u.hostname) ||
      !d.qrcode_key ||
      u.href.length > 1024
    )
      throw new Notice('登录码无效，请重新获取')
    const qr = qrcode(0, 'M')
    qr.addData(u.href)
    qr.make()
    const img = qr.createDataURL(5, 20)
    if (img.length > 24000) throw new Notice('登录码过大，请重新获取')
    signal.throwIfAborted()
    pending = { key: d.qrcode_key, img, expires: Date.now() + 170000 }
    timer = setTimeout(() => {
      cancel()
      refresh()
    }, 170000)
    timer.unref?.()
    return '请用哔哩哔哩扫码，再点「已确认」'
  })
  const check = operation('核对登录状态', async (signal) => {
    const current = pending
    if (!current || current.expires < Date.now()) return '登录码已失效，请重新获取'
    const r = await makeNet(signal).request(
      passport +
        'poll?' +
        new URLSearchParams({ qrcode_key: current.key, source: 'main-fe-header' }),
    )
    if (current !== pending) return '登录码已失效'
    const j = JSON.parse(r.data.toString()),
      code = j.code || j.data?.code
    if (code === 86101) return '尚未扫码，请先用哔哩哔哩扫一扫'
    if (code === 86090) return '请在哔哩哔哩中确认后再点「已确认」'
    if (code === 86038) {
      cancel()
      return '登录码已过期，请重新获取'
    }
    if (code !== 0) throw new Notice('未完成登录，请重新扫码')
    const session = r.headers
      .getSetCookie()
      .map((s) => /^SESSDATA=([^;\s]+)/.exec(s)?.[1])
      .find(Boolean)
    cancel()
    if (!session) {
      refresh()
      return '未获得登录状态，请重新扫码'
    }
    signal.throwIfAborted()
    await store.modifyRecord(record, async () => ({
      kind: 'grant',
      payload: { session, scope: randomUUID() },
    }))
    return '已保存登录状态，仅读取 B 站内容'
  })
  const logout = operation('正在退出', async () => {
    cancel()
    const { scope } = await account(store)
    if (scope !== 'anon') {
      state.cache.clear(scope)
      await store.deleteRecord(record)
      state.cache.clear(scope)
    }
    return '已退出插件账号，未改动哔哩哔哩 App'
  })
  app.effect(() => () => cancel())
  go.panel(panelId, {
    async view() {
      const logged = !!(await store?.describeRecord(record))?.configured
      const bytes = state.cache.sweep(),
        children = []
      if (pending && !logged) {
        children.push(
          text(
            '请用另一台设备上的哔哩哔哩扫码，确认登录后点「已确认」。约 3 分钟有效，勿分享登录码。',
          ),
          { type: 'image', src: pending.img, aspect: 1, alt: '哔哩哔哩登录二维码' },
          buttons(
            button('check', '已确认', 'check', 'primary'),
            button('cancel', '取消登录', 'clear'),
          ),
        )
      } else {
        children.push(
          text(
            '发 UID 或空间链接，试试“播放量最高的投稿”“找近 3 页的教程”“列出合集”。也可以发视频、专栏、动态或评论海报。',
          ),
          text('识别海报无需登录，二维码在本机解析。登录仅用于读取更多可见内容。', true),
          {
            type: 'keyValue',
            items: [
              ['账号', logged ? '已保存登录状态' : '匿名浏览'],
              ['本次引擎已读', `${(state.received / MB).toFixed(2)} MB`],
            ],
          },
          logged
            ? buttons(button('logout', '退出并清除账号缓存', 'account'))
            : buttons(button('begin', '扫码登录', 'qr')),
          text(
            logged
              ? '仅用于读取。若登录失效，退出后重新扫码。'
              : '登录可选，可能解锁更多字幕。扫码后登录状态保存在本机 DSH 凭据库。',
            true,
          ),
        )
      }
      children.push(
        {
          type: 'progress',
          label: '素材缓存',
          max: 200,
          value: bytes / MB,
          caption: `${(bytes / MB).toFixed(2)} / 200 MB · 最长 24 小时`,
        },
        buttons(button('update', '刷新', 'refresh'), button('clear', '清除缓存', 'clear')),
        text('缓存不含原视频。清除不影响聊天记录和附件。', true),
        text(
          '单次补看超过 20 MB 或大小未知会先问你。在线转写另行确认。统计仅含工具已读响应正文，不是系统计费流量。',
          true,
        ),
      )
      return { type: 'stack', children }
    },
    actions: {
      begin,
      check,
      logout,
      cancel() {
        cancel()
        return { refresh: true, toast: '已取消登录' }
      },
      clear() {
        state.cache.clear()
        return { refresh: true, toast: '已清除插件素材缓存' }
      },
      update() {
        return { refresh: true }
      },
    },
  })
}
