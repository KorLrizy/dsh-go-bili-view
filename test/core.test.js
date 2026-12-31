import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { inputSchema, readBili } from '../lib/core.js'
import { frame, segmentAt } from '../lib/frames.js'
import { createHandler, spec } from '../examples/adapter.mjs'
import { comments } from '../lib/audience.js'

const url = 'BV1xx411c7mD'
function fixture(t) {
  const seen = []
  t.mock.method(globalThis, 'fetch', async (u, options) => {
    assert.equal(options.headers.Cookie, undefined)
    seen.push(u.pathname)
    if (u.pathname === '/x/web-interface/view')
      return Response.json({
        code: 0,
        data: { aid: 42, title: '例子', pages: [{ cid: 9, duration: 100, part: '导读' }] },
      })
    if (u.pathname === '/x/player/v2')
      return Response.json({ code: 0, data: { subtitle: { subtitles: [] } } })
    throw new Error('unexpected request')
  })
  return seen
}
test('portable tool rejects unknown actions, options and wrong types before I/O', async (t) => {
  const seen = fixture(t)
  for (const input of [
    {},
    { url, action: 'invalid' },
    { url, confirm: true },
    { url, images: true },
    { url, session: 'fake' },
    { url, part: '2' },
    { url, at: NaN },
    { url, action: 'frame' },
    { url, action: 'picture' },
    { url, pages: 5 },
    { url, skip: -1 },
  ]) {
    assert.equal((await readBili(input)).ok, false)
  }
  assert.deepEqual(seen, [])
  assert.equal(spec.inputSchema, inputSchema)
  assert.deepEqual(inputSchema.required, ['url'])
  assert.equal(inputSchema.additionalProperties, false)
})
test('text-only calls never fetch previews or video streams', async (t) => {
  const seen = fixture(t)
  for (const action of ['overview', 'frame']) {
    const result = await readBili({ url, action, at: 1 })
    assert.equal(result.ok, true)
    assert.match(result.text, /未请求视频画面/)
    assert.equal(result.images.length, 0)
  }
  assert.deepEqual(seen, [
    '/x/web-interface/view',
    '/x/player/v2',
    '/x/web-interface/view',
    '/x/player/v2',
  ])
  const response = await createHandler()({ url, action: 'parts' })
  assert.equal(response.isError, false)
  assert.match(response.content[0].text, /导读/)
})
test('missing consent and truthy non-boolean answers do not share audio', async (t) => {
  const seen = fixture(t)
  for (const confirm of [
    undefined,
    async () => false,
    async () => ({ approved: true }),
    async () => 'yes',
  ]) {
    const result = await readBili({ url, action: 'speech' }, { confirm })
    assert.equal(result.ok, false)
    assert.match(result.text, /未授权/)
  }
  assert.equal(seen.length, 8)
})
test('caller abort propagates without I/O', async (t) => {
  const seen = fixture(t)
  await assert.rejects(readBili({ url }, { signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.equal(seen.length, 0)
})
test('a pending UI decision cannot keep a cancelled call alive', { timeout: 3000 }, async (t) => {
  const seen = fixture(t),
    ctrl = new AbortController()
  const confirm = () =>
    new Promise(() => {
      setImmediate(() => ctrl.abort())
    })
  await assert.rejects(readBili({ url, action: 'speech' }, { signal: ctrl.signal, confirm }), {
    name: 'AbortError',
  })
  assert.equal(seen.length, 2)
})
test('truncated segment indexes and failed transfers do not start an unconstrained retry', async () => {
  for (const n of [8, 24, 32]) {
    const b = Buffer.alloc(n)
    b.write('sidx', 4)
    b[8] = 1
    assert.equal(segmentAt(b, 0), null)
  }
  let calls = 0
  const net = {
    signal: new AbortController().signal,
    json: async () => ({
      dash: {
        video: [
          {
            id: 32,
            codecid: 7,
            baseUrl: 'https://a.bilivideo.com/file',
            SegmentBase: { indexRange: '100-999' },
          },
        ],
      },
    }),
    request: async () => {
      calls++
      throw Error('network')
    },
  }
  await assert.rejects(
    frame(net, { duration: 20 }, { get: () => undefined }, 1, async () => false),
    /network/,
  )
  assert.equal(calls, 1)
})
test('string-only reply identifiers are not all pinned', async () => {
  const body = await comments(
    { json: async () => ({ replies: [{ rpid_str: '11', content: { message: 'ordinary' } }] }) },
    { aid: 1 },
    {},
  )
  assert.doesNotMatch(body, /置顶/)
})
test('stdio example exports the exact shared schema and rejects unsafe input offline', () => {
  const invoke = (args, input) =>
    spawnSync(process.execPath, ['examples/reader.mjs', ...args], {
      input,
      encoding: 'utf8',
      timeout: 15000,
    })
  const schema = invoke(['--schema'], '')
  assert.equal(schema.status, 0)
  assert.deepEqual(JSON.parse(schema.stdout).inputSchema, inputSchema)
  const denied = invoke([], JSON.stringify({ url, session: 'not-allowed' }))
  assert.equal(denied.status, 1)
  assert.equal(JSON.parse(denied.stdout).ok, false)
  assert.equal(invoke([], 'bad json').status, 2)
})
