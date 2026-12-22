/**
 * SSE 发送整形：保持事件顺序不变，只对 element 事件按最小间隔放行，
 * 让一次性到达的多个图元在画布上逐个出现，而不是同一瞬间全部冒出来。
 *
 * - 间隔 <= 0 时原样透传；
 * - 积压越多间隔越短（积压达到 MAX_BACKLOG 时不再等待），整形不会拖慢整体耗时；
 * - result / done / error 到达后不再等待，尽快送出剩余事件。
 */

import type { SSEEvent } from '../types'

const MAX_BACKLOG = 100
const FLUSH_TYPES: ReadonlySet<string> = new Set(['result', 'done', 'error', 'question'])

export interface SSEPacer {
  send: (event: SSEEvent) => void
  /** 等待队列发完 */
  drain: () => Promise<void>
  /** 丢弃未发送的事件（连接已断开） */
  cancel: () => void
}

export function createSSEPacer(write: (event: SSEEvent) => void, intervalMs: number): SSEPacer {
  if (!(intervalMs > 0)) {
    return { send: write, drain: async () => undefined, cancel: () => undefined }
  }

  const queue: SSEEvent[] = []
  let timer: NodeJS.Timeout | undefined
  let lastElementAt = 0
  let flushing = false
  let cancelled = false
  let idleWaiters: Array<() => void> = []

  const settle = () => {
    const waiters = idleWaiters
    idleWaiters = []
    for (const resolve of waiters) resolve()
  }

  const pump = () => {
    timer = undefined
    while (queue.length > 0 && !cancelled) {
      const event = queue[0]
      if (event.type === 'element' && !flushing) {
        const backlog = queue.filter(item => item.type === 'element').length
        const interval = intervalMs * Math.max(0, 1 - backlog / MAX_BACKLOG)
        const wait = lastElementAt + interval - Date.now()
        if (wait > 0) {
          timer = setTimeout(pump, wait)
          return
        }
        lastElementAt = Date.now()
      }
      queue.shift()
      write(event)
    }
    if (queue.length === 0) settle()
  }

  return {
    send(event) {
      if (cancelled) return
      if (FLUSH_TYPES.has(event.type)) {
        flushing = true
        // 正在等待下一个图元的间隔时，立即唤醒，尽快送出剩余事件
        if (timer) {
          clearTimeout(timer)
          timer = undefined
          queue.push(event)
          pump()
          return
        }
      }
      // 队列为空且不是 element 时无需排队，直接发送以保持低延迟
      if (queue.length === 0 && !timer && event.type !== 'element') {
        write(event)
        return
      }
      queue.push(event)
      if (!timer) pump()
    },
    drain() {
      if (queue.length === 0) return Promise.resolve()
      if (!timer) pump()
      return queue.length === 0 ? Promise.resolve() : new Promise(resolve => idleWaiters.push(resolve))
    },
    cancel() {
      cancelled = true
      queue.length = 0
      if (timer) clearTimeout(timer)
      timer = undefined
      settle()
    },
  }
}
