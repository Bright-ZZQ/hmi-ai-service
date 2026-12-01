const assert = require('node:assert/strict')
const http = require('node:http')
const { describe, it } = require('node:test')
const { createSession, enableImageReproduction, executeToolCall } = require('../dist/tools')
const { selectTools } = require('../dist/agent/tool-routing')
const { runAgentLoop } = require('../dist/agent/agent-service')
const { decodeText } = require('../dist/tools/lib/element-lookup')

const run = (session, name, args) => JSON.parse(executeToolCall(name, args, session, () => {}, () => {}))
const types = session => session.workingElements.map(el => el.type ?? el.className)
const IMAGE = { width: 800, height: 600 }

describe('create_elements（图纸）', () => {
  it('一次创建多种图元，按数组顺序叠放，defaults 合并且单项覆盖', () => {
    const session = createSession('display')
    const result = run(session, 'create_elements', {
      defaults: { text: { fontSize: 18, fill: '#112233' }, line: { stroke: '#1E90FF', lineWidth: 3, appearance: 'flat' } },
      elements: [
        { type: 'rect', x: 0, y: 0, width: 100, height: 50, name: '底板' },
        { type: 'text', text: '原水箱', x: 10, y: 10, width: 80, height: 24, name: '标题' },
        { type: 'text', text: '覆盖', x: 10, y: 40, width: 80, height: 24, fontSize: 12, name: '覆盖' },
        { type: 'line', points: [[0, 0], [100, 0]], name: '直线' },
        { type: 'line', points: [[0, 0], [50, 0], [50, 80]], name: '折线' },
        { type: 'polygon', points: [[0, 0], [20, 0], [10, 20]], name: '三角' },
      ],
    })
    assert.equal(result.success, true)
    assert.equal(result.created, 6)
    assert.equal(result.failed, undefined)
    assert.deepEqual(types(session), ['Rectangle', 'Text', 'Text', 'Line', 'Polyline', 'Polygon'])
    assert.deepEqual(result.byType, { Rectangle: 1, Text: 2, Line: 1, Polyline: 1, Polygon: 1 })

    const [, title, override, line, polyline, triangle] = session.workingElements
    assert.equal(decodeText(title.text), '原水箱')
    assert.ok(title.font.includes('18'))
    assert.ok(override.font.includes('12'))
    assert.equal(line.borderWidth ?? line.strokeWidth, 3)
    assert.equal(polyline.borderWidth, 3)
    assert.deepEqual(polyline.polygon, [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 80 }])
    assert.deepEqual(triangle.polygon ?? triangle.points, [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 10, y: 20 }])
    assert.equal(session.steps.length, 1, '逐项步骤合并为一条')
  })

  it('线条按 appearance 决定类型：flat 为连接线，tube 为管道，不做改写', () => {
    const session = createSession('display')
    const result = run(session, 'create_elements', {
      elements: [
        { type: 'line', appearance: 'flat', points: [[0, 0], [200, 0], [200, 100]], lineWidth: 8, stroke: '#00AAFF' },
        { type: 'line', appearance: 'tube', points: [[0, 50], [200, 50]], lineWidth: 12, name: '主管' },
      ],
    })
    assert.equal(result.success, true)
    assert.deepEqual(types(session), ['Polyline', 'Pipeline'])
    assert.equal(session.workingElements[0].borderWidth, 8)
    assert.equal(session.workingElements[1].borderWidth, 12)
    assert.equal(result.hint, undefined, '非按图还原不附带核对提示')
    assert.equal(result.notes, undefined)
  })

  it('多点线需要虚线或箭头时拆成多段直线，箭头只在首尾', () => {
    const session = createSession('display')
    run(session, 'create_elements', {
      elements: [{ type: 'line', appearance: 'flat', points: [[0, 0], [50, 0], [50, 50], [100, 50]], lineStyle: 'dashed', endArrowType: 1, name: '回流' }],
    })
    assert.deepEqual(types(session), ['Line', 'Line', 'Line'])
    assert.deepEqual(session.workingElements.map(el => el.name), ['回流-1', '回流-2', '回流-3'])
    assert.ok(session.workingElements.every(el => el.borderStyle === 1))
    assert.deepEqual(session.workingElements.map(el => el.endArrowType), [undefined, undefined, 1])
  })

  it('未填写 appearance 按 flat 创建并在结果中提示', () => {
    const session = createSession('display')
    const result = run(session, 'create_elements', { elements: [{ type: 'line', points: [[0, 0], [10, 10]] }] })
    assert.deepEqual(types(session), ['Line'])
    assert.equal(result.notes.length, 1)
    assert.match(result.notes[0], /appearance/)
  })

  it('部分项失败不影响其他项，返回失败下标与原因；全部失败时整体失败', () => {
    const session = createSession('display')
    const result = run(session, 'create_elements', {
      elements: [
        { type: 'rect', x: 0, y: 0, width: 10, height: 10 },
        { type: 'pipe', points: [[0, 0], [10, 0]] },
        { type: 'rect', x: 0, y: 0 },
        { type: 'star' },
        { type: 'line', points: [[0, 0]] },
        { type: 'line', appearance: 'thick', points: [[0, 0], [5, 5]] },
        'oops',
        { type: 'ellipse', x: 5, y: 5, width: 10, height: 10 },
      ],
    })
    assert.equal(result.success, true)
    assert.equal(result.created, 2)
    assert.deepEqual(result.failed.map(item => item.i), [1, 2, 3, 4, 5, 6])
    assert.match(result.failed[0].error, /appearance="tube"/)
    assert.match(result.failed[1].error, /width、height|缺少必填参数/)
    assert.deepEqual(types(session), ['Rectangle', 'Ellipse'])

    const allFailed = run(session, 'create_elements', { elements: [{ type: 'star' }] })
    assert.equal(allFailed.success, false)
    assert.equal(allFailed.failed.length, 1)
  })

  it('参数校验：elements 为空、超过上限、defaults 非对象', () => {
    const session = createSession('display')
    assert.equal(run(session, 'create_elements', { elements: [] }).success, false)
    const tooMany = Array.from({ length: 201 }, (_, i) => ({ type: 'rect', x: i, y: 0, width: 1, height: 1 }))
    assert.match(run(session, 'create_elements', { elements: tooMany }).error, /200/)
    assert.equal(run(session, 'create_elements', { elements: [{ type: 'rect' }], defaults: [1] }).success, false)
    assert.equal(session.workingElements.length, 0)
    const stringified = run(session, 'create_elements', { elements: JSON.stringify([{ type: 'rect', x: 0, y: 0, width: 1, height: 1 }]) })
    assert.equal(stringified.created, 1)
  })

  it('相同 batchId 重复提交不重复创建', () => {
    const session = createSession('display')
    const args = { batchId: 'region-1', elements: [{ type: 'rect', x: 0, y: 0, width: 10, height: 10 }] }
    assert.equal(run(session, 'create_elements', args).duplicate, undefined)
    const again = run(session, 'create_elements', args)
    assert.equal(again.duplicate, true)
    assert.equal(again.created, 1)
    assert.equal(session.workingElements.length, 1)
    run(session, 'create_elements', { ...args, batchId: 'region-2' })
    assert.equal(session.workingElements.length, 2)
  })
})

describe('按图还原下的管道核对提示与工具层检查', () => {
  it('按图还原时创建管道附带核对提示，但不拦截、不改写', () => {
    const session = createSession('display')
    enableImageReproduction(session, IMAGE)
    const single = run(session, 'create_display_pipe', { polygon: [{ x: 0, y: 0 }, { x: 100, y: 0 }], name: '进水管' })
    assert.equal(single.success, true)
    assert.equal(single.element.type, 'Pipeline')
    assert.match(single.hint, /appearance="flat"/)

    const batch = run(session, 'create_elements', { elements: [{ type: 'line', appearance: 'tube', points: [[0, 10], [100, 10]] }] })
    assert.match(batch.hint, /1 条管道/)
    assert.deepEqual(types(session), ['Pipeline', 'Pipeline'])

    const plain = createSession('display')
    const raw = run(plain, 'create_display_pipe', { polygon: [{ x: 0, y: 0 }, { x: 100, y: 0 }] })
    assert.equal(raw.type, 'Pipeline', '非按图还原时返回值保持为图元本身')
  })

  it('按图还原检查在 executeToolCall 统一执行', () => {
    const session = createSession('display')
    enableImageReproduction(session, IMAGE)
    assert.equal(session.canvas.pageWidth, IMAGE.width)
    assert.equal(session.preserveCreationOrder, true)
    const blocked = run(session, 'align_elements', { mode: 'left' })
    assert.equal(blocked.success, false)
    assert.match(blocked.error, /按图还原/)
    assert.match(run(session, 'assemble_display', { pageName: 'A', pageWidth: 1 }).error, /按图还原/)
  })
})

describe('update_elements / delete_elements', () => {
  const seed = () => {
    const session = createSession('display')
    run(session, 'create_elements', {
      elements: [
        { type: 'rect', x: 0, y: 0, width: 10, height: 10, name: 'A' },
        { type: 'text', text: '标签', x: 0, y: 20, width: 40, height: 20, name: 'B' },
        { type: 'ellipse', x: 0, y: 40, width: 10, height: 10, name: '灯1' },
        { type: 'ellipse', x: 20, y: 40, width: 10, height: 10, name: '灯2' },
      ],
    })
    return session
  }

  it('批量修改：逐项合并，文字自动编码，失败项单独返回', () => {
    const session = seed()
    const result = run(session, 'update_elements', {
      items: [
        { target: 'A', changes: { name: 'A2' } },
        { target: 'B', changes: { text: '新标签' } },
        { target: '不存在', changes: { name: 'x' } },
        { target: 'A2', changes: 'not json' },
      ],
    })
    assert.equal(result.success, true)
    assert.equal(result.updated, 2)
    assert.deepEqual(result.failed.map(item => item.i), [2, 3])
    assert.equal(session.workingElements[0].name, 'A2')
    assert.equal(decodeText(session.workingElements[1].text), '新标签')
    assert.equal(run(session, 'update_elements', { items: [{ target: '不存在', changes: {} }] }).success, false)
  })

  it('批量删除：targets 与 filter 取并集，找不到的目标单独列出', () => {
    const session = seed()
    const result = run(session, 'delete_elements', { targets: ['A', '不存在'], filter: '{"nameContains":"灯"}' })
    assert.equal(result.deleted, 3)
    assert.deepEqual(result.notFound, ['不存在'])
    assert.deepEqual(session.workingElements.map(el => el.name), ['B'])
    assert.equal(run(session, 'delete_elements', {}).success, false)
    assert.equal(run(session, 'delete_elements', { targets: ['不存在'] }).success, false)
  })
})

describe('create_elements（图符）', () => {
  it('顶点写成 [[x,y]] 自动转为扁平数组；多点线生成折线，带箭头时拆段', () => {
    const session = createSession('symbol')
    const result = run(session, 'create_elements', {
      defaults: { line: { stroke: '#333333' } },
      elements: [
        { type: 'rect', x: 0, y: 0, width: 50, height: 30 },
        { type: 'line', points: [[0, 0], [40, 0]], lineWidth: 2, lineStyle: 'dashed' },
        { type: 'line', points: [[0, 0], [40, 0], [40, 40]] },
        { type: 'line', points: [[0, 0], [40, 0], [40, 40]], endArrowType: 1 },
        { type: 'polygon', points: [[0, 0], [10, 0], [5, 8]] },
        { type: 'pipe', points: [[0, 0], [1, 1]] },
      ],
    })
    assert.equal(result.created, 5)
    assert.deepEqual(result.failed.map(item => item.i), [5])
    const comps = session.workingElements
    assert.deepEqual(comps.map(comp => comp.store?.shape ?? comp.className), ['Rectangle', 'Line', 'Curve', 'Line', 'Line', 'Polygon'])
    assert.deepEqual(comps[1].attrs.points.slice(0, 4).length, 4)
    assert.equal(comps[1].attrs.strokeWidth, 2)
    assert.ok(Array.isArray(comps[1].attrs.dash))
    assert.equal(comps[1].attrs.stroke, '#333333')
    assert.deepEqual(comps[2].attrs.points.length, 6)
  })
})

describe('工具下发', () => {
  const names = tools => tools.map(tool => tool.function.name)

  it('create_elements 始终下发（图纸与图符），批量修改/删除随编辑工具下发', () => {
    for (const type of ['display', 'symbol']) {
      const plain = names(selectTools(type, { prompt: '画一个矩形' }))
      assert.ok(plain.includes('create_elements'), type)
      assert.ok(!plain.includes('update_elements'), type)
      const editing = names(selectTools(type, { prompt: '改一下', isEditing: true }))
      for (const name of ['create_elements', 'update_elements', 'delete_elements']) assert.ok(editing.includes(name), `${type} ${name}`)
    }
    const reproduce = names(selectTools('display', { prompt: '根据图片生成', reproduceImage: true }))
    for (const name of ['create_elements', 'update_elements', 'delete_elements']) assert.ok(reproduce.includes(name), name)
  })
})

describe('内部 Agent 重试回滚', () => {
  const sse = obj => `data: ${JSON.stringify(obj)}\n\n`
  const toolChunk = (index, name, args) => sse({
    choices: [{ delta: { tool_calls: [{ index, id: `call_${index}`, type: 'function', function: { name, arguments: args } }] } }],
  })

  it('模型流中断重试时，batchId 缓存随图元一起回滚，重试后照常创建', async () => {
    const batch = JSON.stringify({ batchId: 'b1', elements: [{ type: 'rect', x: 0, y: 0, width: 10, height: 10 }, { type: 'rect', x: 20, y: 0, width: 10, height: 10 }] })
    let attempts = 0
    const server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', chunk => { raw += chunk })
      req.on('end', () => {
        const body = JSON.parse(raw)
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        if (!body.tools) {
          res.end(sse({ choices: [{ delta: { content: '方案' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n')
          return
        }
        attempts++
        const plan = toolChunk(0, 'declare_generation_plan', JSON.stringify({ summary: '两个矩形', requiredFeatureTools: [], distinctFeatureTargets: false }))
        if (attempts === 1) {
          // create_elements 已在流内执行（下一个 tool_call 开始即派发），随后连接中断
          res.write(plan + toolChunk(1, 'create_elements', batch) + toolChunk(2, 'assemble_display', '{"pageN'))
          setTimeout(() => res.destroy(), 20)
          return
        }
        res.end(plan + toolChunk(1, 'create_elements', batch) + toolChunk(2, 'assemble_display', JSON.stringify({ pageName: '回滚' }))
          + sse({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) + 'data: [DONE]\n\n')
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const config = {
      modelApiUrl: `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
      modelApiKey: 'test',
      model: 'mock',
      maxRetries: 1,
      modelApiMaxRetries: 1,
      modelApiRetryDelay: 1,
      modelApiRetryMaxDelay: 1,
      modelApiRateLimitRetryDelay: 1,
    }
    try {
      const result = await runAgentLoop('画两个矩形', 'display', config, () => {})
      assert.equal(attempts, 2)
      assert.equal(result.success, true, result.error)
      assert.equal(result.json.document.elements.length, 2)
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  })
})
