import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assertV4RowAdmission,
  assertReleasedV4Relationships,
} from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { preStep } from '../lib/index.js'

// Creating the message is not enough. Exercise both durable message slots used
// by the host without writing anything to a real user's session.
function admit(messages) {
  const events = [
    { type: 'agent/inbox/spliced', seq: 0, data: { inserted: messages } },
    ...messages.map((data, i) => ({ type: 'user/message', seq: i + 1, surfaceOp: 'append', data })),
  ]
  for (const row of events) assertV4RowAdmission(row)
  assertReleasedV4Relationships(
    { events, inheritedEventCount: 0, header: { id: 'offline-bili-test' } },
    new Set(events.map((row) => row.type)),
  )
}

const bv = 'BV1xx411c7mD'
const message = (text, kind = 'user') => ({
  role: 'user',
  source: { kind },
  content: [{ type: 'text', text }],
})
const run = (m, result) =>
  preStep(
    { messages: [m] },
    async () => result,
    undefined,
    (hint) => ({ ...hint, role: 'user' }),
  )

test('v4 rejects the former generic plugin source', () => {
  assert.throws(() => admit([message(bv, 'plugin')]), /producer-owned source kind/)
})

for (const input of [
  bv,
  `https://www.bilibili.com/video/${bv}/?p=4`,
  'UID:123',
  'https://b23.tv/Test123',
  'cv123',
]) {
  test(`v4 admits a single automatic hint for ${input}`, async () => {
    const m = message(input)
    const result = await run(m, { kind: 'enter', messages: [m], startsRequestSeries: true })
    assert.equal(result.messages.length, 2)
    assert.equal(result.messages[0], m)
    assert.equal(result.startsRequestSeries, true)
    admit(result.messages)
    const hint = result.messages[1]
    assert.equal(hint.source.kind, 'plugin:local-bili-view')
    assert.ok(!Object.hasOwn(hint.source, 'plugin'))
    assert.equal(hint.source.sections[0].text, hint.content[0].text)
    assert.equal(await run(m, result), result)
  })
}

test('only direct user inputs trigger: no recursion, overriding rejection or rewriting explicit prompts', async () => {
  for (const m of [
    message(bv, 'plugin:local-bili-view'),
    message(bv, 'plugin'),
    message(bv, 'schedule'),
    message(`看看这个视频 ${bv}`),
  ]) {
    const original = { kind: 'enter', messages: [m] }
    assert.equal(await run(m, original), original)
  }
  const reject = { kind: 'reject' }
  assert.equal(await run(message(bv), reject), reject)
})
