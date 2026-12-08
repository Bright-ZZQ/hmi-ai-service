/**
 * AI Generate SSE 路由
 *
 * POST /api/ai/generate
 * Body: { prompt: string, editorType: 'display' | 'symbol', history?, currentJson?, images? }
 * images：参考图数组，元素为 data URL / http(s) 地址字符串，或 { url | dataUrl, width?, height? }；也兼容单图字段 image: { dataUrl, width, height }。传入后按图还原
 * Response: SSE 流 (text/event-stream)
 */
import { randomUUID } from 'node:crypto'
import { Router, Request, Response } from 'express'
import { runAgentLoop } from '../agent/agent-service'
import { normalizeImages } from '../agent/user-content'
import { createSSEPacer } from './sse-pacer'
import { DEFAULT_IMAGE_PROMPT } from '../prompts'
import { loadConfig } from '../config'
import type { EditorType, SSEEvent, AgentResult, ConversationMessage } from '../types'

// 显式标注，避免 declaration emit 泄漏 pnpm 内部的类型解析路径。
const router: Router = Router()

router.post('/ai/generate', async (req: Request, res: Response) => {
  const { prompt: rawPrompt, editorType, history, currentJson, images: rawImages, image: rawImage } = req.body as {
    prompt?: string
    editorType?: EditorType
    history?: ConversationMessage[]
    currentJson?: Record<string, unknown>
    images?: unknown
    image?: unknown
  }
  // 兼容单图字段 image: { dataUrl, width, height }
  const images = normalizeImages(Array.isArray(rawImages) ? rawImages : rawImage ? [rawImage] : [])
  console.log(`[AiGenerate] editorType=${editorType} promptLen=${typeof rawPrompt === 'string' ? rawPrompt.length : 0} images=${images.length} bodyKeys=${Object.keys(req.body ?? {}).join(',')}`)
  // 只传参考图时给一个默认指令
  const prompt = typeof rawPrompt === 'string' && rawPrompt.trim()
    ? rawPrompt
    : images.length > 0 ? DEFAULT_IMAGE_PROMPT : undefined

  // 参数验证
  if (!prompt) {
    res.status(400).json({ error: '缺少 prompt 参数' })
    return
  }
  if (!editorType || !['display', 'symbol'].includes(editorType)) {
    res.status(400).json({ error: 'editorType 必须是 display 或 symbol' })
    return
  }

  // 设置 SSE headers
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no') // 禁用 nginx 缓冲

  const streamId = randomUUID()
  let seq = 0

  // SSE 写出
  const writeSSE = (event: SSEEvent) => {
    if (res.writableEnded) return
    const data = JSON.stringify({ ...event, streamId, seq: seq++ })
    res.write(`event: ${event.type}\ndata: ${data}\n\n`)
  }
  // 发送入口：按配置对图元事件整形（默认不整形），加载配置后替换
  let pacer = createSSEPacer(writeSSE, 0)
  const sendSSE = (event: SSEEvent) => pacer.send(event)

  // 心跳注释帧，避免长任务被代理按空闲超时掐断
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n')
  }, 15000)
  // 客户端中途断开（响应未正常结束）时中止模型请求，避免继续消耗模型额度
  const abortController = new AbortController()
  const stopHeartbeat = () => clearInterval(heartbeat)
  res.on('close', () => {
    stopHeartbeat()
    pacer.cancel()
    if (!res.writableFinished) abortController.abort()
  })

  try {
    const config = loadConfig()
    pacer = createSSEPacer(writeSSE, config.streamElementIntervalMs)

    if (!config.agent.modelApiKey) {
      sendSSE({ type: 'error', content: 'AI 模型 API Key 未配置，请检查 .env 文件' })
      stopHeartbeat()
      res.end()
      return
    }

    // 执行 Agent Loop
    const result: AgentResult = await runAgentLoop(
      prompt,
      editorType,
      config.agent,
      sendSSE,
      {
        history: Array.isArray(history) ? history : [],
        images,
        signal: abortController.signal,
        currentJson: currentJson && typeof currentJson === 'object' && !Array.isArray(currentJson)
          ? currentJson
          : undefined,
        modelPointApi: config.editorSvcUrl
          ? {
              baseUrl: config.editorSvcUrl,
              authorization: req.header('authorization') || undefined,
              namespace: req.header('namespace') || undefined,
            }
          : undefined,
      },
    )

    if (!result.success && !result.question) {
      sendSSE({
        type: 'error',
        content: result.error || '生成失败',
      })
    }

    await pacer.drain()
    stopHeartbeat()
    res.end()
  } catch (err) {
    const message = err instanceof Error ? err.message : '服务器内部错误'
    console.error('[AiGenerate] 异常:', err)
    sendSSE({ type: 'error', content: message })
    await pacer.drain()
    stopHeartbeat()
    res.end()
  }
})

export default router
