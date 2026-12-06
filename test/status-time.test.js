import test from 'node:test'
import assert from 'node:assert/strict'
import {fixture} from './fixtures.js'
import {fakeEmbedding} from '../src/embedding.js'
import {applyTestFixture, formatStatusTime} from '../src/dsh-plugin.js'
import {systemPrinciples} from '../src/agent.js'

test('当前时间行使用北京时间和中文星期', () => {
  assert.equal(formatStatusTime(new Date('2026-12-06T07:09:00.000Z')),
    '当前时间：2026-12-06（周日）15:09 北京时间')
  assert.equal(formatStatusTime(Date.parse('2026-12-07T07:09:00.000Z'), 'Asia/Shanghai'),
    '当前时间：2026-12-07（周一）15:09 北京时间')
})

test('跨 UTC 日期时使用北京时间的日期和星期', () => {
  assert.equal(formatStatusTime(Date.parse('2026-12-05T16:30:00.000Z')),
    '当前时间：2026-12-06（周日）00:30 北京时间')
})

test('当前时间行只精确到分钟', () => {
  const now = Date.parse('2026-12-06T07:09:00.000Z')
  assert.equal(formatStatusTime(now), formatStatusTime(now + 59_999))
  assert.equal(formatStatusTime(now + 60_000), '当前时间：2026-12-06（周日）15:10 北京时间')
})

test('时间注册为必需的运行时上下文，排在常驻记忆之前并动态刷新', async t => {
  const {directory, cleanup} = fixture()
  const hooks = new Map()
  const sections = new Map()
  const contexts = new Map()
  const agent = {
    session: {id: 'synthetic'},
    ctx: {
      on() {},
      tools: {register() {}},
      systemPrompt: {
        section: entry => sections.set(entry.name, entry),
        context: entry => contexts.set(entry.name, entry),
      },
    },
  }
  t.after(() => {
    try { hooks.get('agent/disposed')?.({agent}) } finally { cleanup() }
  })
  applyTestFixture({on: (name, fn) => hooks.set(name, fn)},
    {directory, namespace: () => 'synthetic'}, fakeEmbedding())
  await hooks.get('agent/created')({agent})

  const status = contexts.get('jmem-status')
  assert.ok(status)
  assert.ok(!sections.has('jmem-status'))
  assert.equal(sections.get('jmem-principles').text, systemPrinciples)
  assert.doesNotMatch(sections.get('jmem-principles').text, /当前时间：/u)
  assert.ok(status.order < contexts.get('jmem-residents').order)
  assert.equal(status.interpolate, false)
  assert.equal(status.required, true)
  assert.equal(typeof status.text, 'function')

  let now = Date.parse('2026-12-06T07:09:00.000Z')
  const clock = t.mock.method(Date, 'now', () => now)
  try {
    assert.equal(status.text(), '当前时间：2026-12-06（周日）15:09 北京时间')
    now += 61_000
    assert.equal(status.text(), '当前时间：2026-12-06（周日）15:10 北京时间')
  } finally {
    clock.mock.restore()
  }
})
