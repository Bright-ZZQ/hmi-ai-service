const assert = require('node:assert/strict')
const http = require('node:http')
const { describe, it } = require('node:test')
const { createSession, executeToolCall, beginStreamedCreate, streamCreateItem } = require('../dist/tools')
const { ToolArgsStream } = require('../dist/agent/tool-args-stream')
const { runAgentLoop } = require('../dist/agent/agent-service')

const rect = (x, extra = {}) => ({ type: 'rect', x, y: 0, width: 10, height: 10, ...extra })

function collect(text, chunkSize) {
  const events = []
  const stream = new ToolArgsStream({
    arrayKey: 'elements',
    valueKeys: ['defaults', 'batchId'],
    onValue: (key, value) => events.push(['value', key, value]),
    onArrayStart: () => events.push(['start']),
    onItem: (index, item) => events.push(['item', index, item]),
  })
  for (let i = 0; i < text.length; i += chunkSize) stream.push(text.slice(i, i + chunkSize))
  return { events, stream }
}

describe('ToolArgsStream 增量解析', () => {
  const args = {
    batchId: 'b"1',
    defaults: { text: { fontSize: 12 } },
    elements: [
      { type: 'text', text: '含 } ] , " 引号\\', style: { a: [1, 2] } },
      rect(1),
    ],
  }
  const text = JSON.stringify(args)

  it('无论怎样切分 chunk，结果一致，且根对象闭合后才 complete', () => {
    for (const size of [1, 3, 7, text.length]) {
      const { events, stream } = collect(text, size)
      assert.deepEqual(events, [
        ['value', 'batchId', 'b"1'],
        ['value', 'defaults', args.defaults],
        ['start'],
        ['item', 0, args.elements[0]],
        ['item', 1, args.elements[1]],
      ], `chunk=${size}`)
      assert.equal(stream.complete, true)
    }
  })

  it('每项在闭合的当下就被取出，不必等整个数组结束', () => {
    const partial = text.slice(0, text.indexOf(',{"type":"rect"') )
    const { events, stream } = collect(partial, 5)
    assert.deepEqual(events.filter(e => e[0] === 'item').map(e => e[1]), [0])
    assert.equal(stream.complete, false)
  })

  it('截断的参数只取出已闭合的项', () => {
    const { events, stream } = collect(text.slice(0, text.length - 12), 4)
    assert.equal(events.filter(e => e[0] === 'item').length, 1)
    assert.equal(stream.complete, false)
  })

  it('elements 在 defaults 之前时，数组开始前没有 defaults（上层据此不流式创建）', () => {
    const { events } = collect(JSON.stringify({ elements: [rect(0)], defaults: {} }), 6)
    assert.deepEqual(events[0], ['start'])
  })

  it('数组里出现非对象项后停止逐项输出', () => {
    const { events } = collect(JSON.stringify({ defaults: {}, elements: [rect(0), 5, rect(2)] }), 100)
    assert.deepEqual(events.filter(e => e[0] === 'item').map(e => e[1]), [0])
  })

  it('不带选项时用于判断任意 tool_call 参数是否闭合', () => {
    const stream = new ToolArgsStream()
    stream.push('{"pageName":"a","n":')
    assert.equal(stream.complete, false)
    stream.push('12}')
    assert.equal(stream.complete, true)
  })
})

describe('create_elements 流内逐项创建', () => {
  const emitted = []
  const emit = event => emitted.push(event)
  const finalCall = (session, args, id = 'call_1') =>
    JSON.parse(executeToolCall('create_elements', args, session, () => {}, emit, id))

  it('流内创建的图元不会被最终调用重复创建，统计合并', () => {
    const session = createSession('display')
    const elements = [rect(0), rect(20), { type: 'bogus' }, rect(40)]
    assert.equal(beginStreamedCreate(session, 'call_1', {}), true)
    elements.slice(0, 2).forEach((item, i) => streamCreateItem(session, emit, 'call_1', i, item))
    assert.equal(session.workingElements.length, 2)

    const result = finalCall(session, { defaults: {}, elements })
    assert.equal(result.success, true)
    assert.equal(session.workingElements.length, 3)
    assert.equal(result.created, 3)
    assert.equal(result.failedCount, 1)
    assert.equal(session.streamedBatches.size, 0)
    assert.equal(session.steps.length, 1, '步骤合并为一条')
  })

  it('与一次性提交的结果一致', () => {
    const elements = [rect(0), rect(20, { name: 'n' }), { type: 'text', text: 'hi', x: 0, y: 0, width: 20, height: 10 }]
    const whole = createSession('display')
    const wholeResult = finalCall(whole, { defaults: { text: { fontSize: 14 } }, elements })

    const streamed = createSession('display')
    beginStreamedCreate(streamed, 'call_1', { text: { fontSize: 14 } })
    elements.forEach((item, i) => streamCreateItem(streamed, emit, 'call_1', i, item))
    const streamedResult = finalCall(streamed, { defaults: { text: { fontSize: 14 } }, elements })

    assert.deepEqual(streamedResult, wholeResult)
    assert.deepEqual(
      streamed.workingElements.map(el => el.type ?? el.className),
      whole.workingElements.map(el => el.type ?? el.className),
    )
  })

  it('参数被截断时保留已创建的图元，并告知从哪一项继续', () => {
    const session = createSession('display')
    beginStreamedCreate(session, 'call_1', {})
    ;[rect(0), rect(20)].forEach((item, i) => streamCreateItem(session, emit, 'call_1', i, item))

    const result = finalCall(session, {})
    assert.equal(result.success, true)
    assert.equal(result.truncated, true)
    assert.equal(result.processedItems, 2)
    assert.equal(session.workingElements.length, 2)
  })

  it('已执行过的 batchId 不再流式创建；流内已创建后才发现重复则撤销', () => {
    const session = createSession('display')
    const first = finalCall(session, { batchId: 'x', defaults: {}, elements: [rect(0)] }, 'call_a')
    assert.equal(first.success, true)
    assert.equal(beginStreamedCreate(session, 'call_b', {}, 'x'), false)

    beginStreamedCreate(session, 'call_c', {})
    streamCreateItem(session, emit, 'call_c', 0, rect(50))
    assert.equal(session.workingElements.length, 2)
    const dup = finalCall(session, { batchId: 'x', defaults: {}, elements: [rect(50)] }, 'call_c')
    assert.equal(dup.duplicate, true)
    assert.equal(session.workingElements.length, 1)
  })

  it('没有 toolCallId（如 MCP）时行为不变', () => {
    const session = createSession('display')
    const result = JSON.parse(executeToolCall('create_elements', { elements: [rect(0), rect(20)] }, session, () => {}, emit))
    assert.equal(result.created, 2)
  })
})

describe('Agent 流内逐项绘制', () => {
  const sse = obj => `data: ${JSON.stringify(obj)}\n\n`
  const toolFragments = (index, name, args, size) => {
    const out = [sse({ choices: [{ delta: { tool_calls: [{ index, id: `call_${index}`, type: 'function', function: { name, arguments: '' } }] } }] })]
    for (let i = 0; i < args.length; i += size) {
      out.push(sse({ choices: [{ delta: { tool_calls: [{ index, function: { arguments: args.slice(i, i + size) } }] } }] }))
    }
    return out
  }

  it('图元在 create_elements 参数仍在输出时就已下发，早于参数结束', async () => {
    const elements = Array.from({ length: 6 }, (_, i) => rect(i * 20))
    const createArgs = JSON.stringify({ defaults: {}, elements })
    const plan = JSON.stringify({ summary: '六个矩形', requiredFeatureTools: [], distinctFeatureTargets: false })
    let writtenAll = false
    const server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', chunk => { raw += chunk })
      req.on('end', async () => {
        const body = JSON.parse(raw)
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        if (!body.tools) {
          res.end(sse({ choices: [{ delta: { content: '方案' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n')
          return
        }
        const frames = [
          sse({ choices: [{ delta: { content: '先画矩形' } }] }),
          ...toolFragments(0, 'declare_generation_plan', plan, 1000),
          ...toolFragments(1, 'create_elements', createArgs, 8),
          ...toolFragments(2, 'assemble_display', JSON.stringify({ pageName: '流式' }), 1000),
        ]
        for (const frame of frames) {
          res.write(frame)
          await new Promise(resolve => setTimeout(resolve, 1))
        }
        writtenAll = true
        res.end(sse({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) + 'data: [DONE]\n\n')
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const config = {
      modelApiUrl: `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
      modelApiKey: 'test',
      model: 'mock',
      maxRetries: 1,
      modelApiMaxRetries: 0,
      modelApiRetryDelay: 1,
      modelApiRetryMaxDelay: 1,
      modelApiRateLimitRetryDelay: 1,
    }
    const events = []
    try {
      const result = await runAgentLoop('画六个矩形', 'display', config, event => events.push({ ...event, at: writtenAll }))
      assert.equal(result.success, true, result.error)
      assert.equal(result.json.document.elements.length, 6)
      const drawn = events.filter(e => e.type === 'element')
      assert.equal(drawn.length, 6, '每个图元单独下发，且不重复')
      assert.ok(drawn.slice(0, 5).every(e => !e.at), '前几个图元在模型输出结束前就已下发')

      const thinking = events.filter(e => e.type === 'thinking')
      assert.ok(thinking.some(e => e.kind === 'narration' && e.content === '先画矩形'), '模型正文标记为 narration')
      assert.ok(thinking.some(e => e.kind === 'status'), '进度提示标记为 status')
      assert.ok(thinking.every(e => e.kind), '所有 thinking 事件都带类别')
      const progress = events.filter(e => e.type === 'progress')
      assert.ok(progress.every(e => typeof e.created === 'number' && e.created > 0))
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  })
})
