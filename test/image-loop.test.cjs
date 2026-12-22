const assert = require('node:assert/strict')
const { describe, it, afterEach } = require('node:test')
const { runAgentLoop } = require('../dist/agent/agent-service')

const realFetch = global.fetch
const config = {
  modelApiUrl: 'http://x/v1',
  modelApiKey: 'k',
  model: 'm',
  maxRetries: 1,
  modelApiMaxRetries: 0,
  modelApiRetryDelay: 1,
  modelApiRetryMaxDelay: 1,
  modelApiRateLimitRetryDelay: 1,
}

const textOnly = (text) => new Response(new ReadableStream({
  start(controller) {
    const enc = new TextEncoder()
    const chunks = [{ choices: [{ delta: { content: text } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }]
    for (const chunk of chunks) controller.enqueue(enc.encode(`data: ${JSON.stringify(chunk)}\n\n`))
    controller.enqueue(enc.encode('data: [DONE]\n\n'))
    controller.close()
  },
}), { status: 200 })

describe('参考图按图还原的首轮文字回复', () => {
  afterEach(() => { global.fetch = realFetch })

  it('首轮只有分析文字时催促调用工具，而不是直接判失败', async () => {
    const mainBodies = []
    global.fetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      if (body.tools) mainBodies.push(body)
      return textOnly('关键分析：上中下三个分区')
    }
    const image = { url: 'data:image/png;base64,iVBORw0KGgo=' }
    const result = await runAgentLoop('请按参考图还原。', 'display', config, () => {}, { images: [image] })
    assert.equal(result.success, false)
    assert.equal(mainBodies.length, 2)
    assert.equal(mainBodies[0].tool_choice, 'auto')
    assert.equal(mainBodies[1].tool_choice, 'required')
    const last = mainBodies[1].messages.at(-1)
    assert.equal(last.role, 'user')
    assert.match(last.content, /declare_generation_plan/)
    const userMessage = mainBodies[0].messages.find(message => Array.isArray(message.content))
    assert.equal(userMessage.content[1].type, 'image_url')
  })

  it('没有参考图时首轮文字回复仍直接返回（保持原有澄清行为）', async () => {
    let mainCalls = 0
    global.fetch = async (_url, init) => {
      if (JSON.parse(init.body).tools) mainCalls++
      return textOnly('请问要画什么？')
    }
    const result = await runAgentLoop('画点东西', 'display', config, () => {})
    assert.equal(result.success, false)
    assert.equal(mainCalls, 1)
  })
})
