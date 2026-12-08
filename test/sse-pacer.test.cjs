const assert = require('node:assert/strict')
const { describe, it } = require('node:test')
const { createSSEPacer } = require('../dist/routes/sse-pacer')

const el = n => ({ type: 'element', elements: [{ id: String(n) }] })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

describe('SSE 发送整形', () => {
  it('间隔为 0 时原样透传', () => {
    const out = []
    const pacer = createSSEPacer(event => out.push(event), 0)
    pacer.send(el(1))
    pacer.send(el(2))
    assert.equal(out.length, 2)
  })

  it('图元事件按最小间隔放行，其他事件保持相对顺序', async () => {
    const out = []
    const pacer = createSSEPacer(event => out.push({ ...event, at: Date.now() }), 40)
    const events = [el(1), el(2), { type: 'thinking', content: 'a' }, el(3)]
    events.forEach(event => pacer.send(event))
    assert.equal(out.length, 1, '第一个图元立即发出，其余排队')
    await pacer.drain()
    assert.deepEqual(out.map(e => e.type), ['element', 'element', 'thinking', 'element'])
    const elementTimes = out.filter(e => e.type === 'element').map(e => e.at)
    assert.ok(elementTimes[1] - elementTimes[0] >= 30)
    assert.ok(elementTimes[2] - elementTimes[1] >= 30)
  })

  it('队列为空时非图元事件不被延迟', () => {
    const out = []
    const pacer = createSSEPacer(event => out.push(event), 100)
    pacer.send({ type: 'thinking', content: 'x' })
    assert.equal(out.length, 1)
  })

  it('积压很多时自动加快，不会把总耗时拖长', async () => {
    const out = []
    const pacer = createSSEPacer(event => out.push(event), 50)
    const startedAt = Date.now()
    for (let i = 0; i < 200; i++) pacer.send(el(i))
    await pacer.drain()
    assert.equal(out.length, 200)
    assert.ok(Date.now() - startedAt < 200 * 50 / 2, '远小于 200 × 50ms')
  })

  it('result 到达后不再等待，尽快送出剩余事件', async () => {
    const out = []
    const pacer = createSSEPacer(event => out.push(event), 200)
    for (let i = 0; i < 5; i++) pacer.send(el(i))
    pacer.send({ type: 'result', json: {} })
    pacer.send({ type: 'done' })
    const startedAt = Date.now()
    await pacer.drain()
    assert.ok(Date.now() - startedAt < 150)
    assert.deepEqual(out.map(e => e.type), ['element', 'element', 'element', 'element', 'element', 'result', 'done'])
  })

  it('cancel 丢弃未发送事件并释放 drain', async () => {
    const out = []
    const pacer = createSSEPacer(event => out.push(event), 100)
    for (let i = 0; i < 5; i++) pacer.send(el(i))
    const waiting = pacer.drain()
    pacer.cancel()
    await waiting
    await sleep(150)
    assert.equal(out.length, 1)
  })
})
