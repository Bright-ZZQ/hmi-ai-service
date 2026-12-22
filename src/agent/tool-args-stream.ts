/**
 * 增量解析模型流式输出的 tool_call 参数（一个 JSON 对象）：
 * - 根对象闭合时立即通知，工具无需等下一个 tool_call 出现或整个流结束才执行；
 * - 可选地把某个顶层数组（如 create_elements 的 elements）中已闭合的对象逐项取出，
 *   并取出指定顶层键（如 defaults / batchId）的完整值，让图元在模型继续输出时就能创建。
 *
 * 逐字符扫描，只对已闭合的片段做 JSON.parse；遇到无法安全对齐的内容（数组里出现非对象项、
 * 某项解析失败）就停止逐项输出，其余交给流结束后的整体执行。
 */

export interface ToolArgsStreamOptions {
  /** 逐项取出的顶层数组键 */
  arrayKey?: string
  /** 需要在数组之前取出完整值的顶层键 */
  valueKeys?: string[]
  onValue?: (key: string, value: unknown) => void
  /** 数组开始，此时 valueKeys 中已出现的值都已通过 onValue 通知 */
  onArrayStart?: () => void
  onItem?: (index: number, item: unknown) => void
}

type Expect = 'key' | 'colon' | 'value' | 'comma'

export class ToolArgsStream {
  private buf = ''
  private pos = 0
  private depth = 0
  private inString = false
  private escaped = false
  private stringStart = -1
  private expect: Expect = 'key'
  private key = ''
  private valueStart = -1
  private valueKind: '' | 'string' | 'container' | 'scalar' = ''
  private inArray = false
  private itemStart = -1
  private itemIndex = 0
  private itemsDisabled = false
  private rootClosed = false

  constructor(private readonly options: ToolArgsStreamOptions = {}) {}

  /** 根对象是否已完整闭合 */
  get complete(): boolean {
    return this.rootClosed
  }

  push(chunk: string): void {
    if (!chunk || this.rootClosed) return
    this.buf += chunk
    while (this.pos < this.buf.length && !this.rootClosed) {
      this.step(this.buf[this.pos], this.pos)
      this.pos++
    }
  }

  private step(c: string, i: number): void {
    if (this.inString) {
      if (this.escaped) this.escaped = false
      else if (c === '\\') this.escaped = true
      else if (c === '"') {
        this.inString = false
        this.onStringEnd(i)
      }
      return
    }
    if (c === ' ' || c === '\n' || c === '\r' || c === '\t') return

    if (this.depth === 0) {
      if (c === '{') {
        this.depth = 1
        this.expect = 'key'
      }
      return
    }

    if (this.depth === 1) {
      this.stepRoot(c, i)
      return
    }

    // depth >= 2：容器内部
    if (c === '"') {
      this.inString = true
      this.stringStart = i
      if (this.inArray && this.depth === 2) this.itemsDisabled = true
    } else if (c === '{' || c === '[') {
      this.depth++
      if (this.inArray && this.depth === 3) {
        if (c === '{' && !this.itemsDisabled) this.itemStart = i
        else this.itemsDisabled = true
      }
    } else if (c === '}' || c === ']') {
      this.depth--
      if (this.inArray && this.depth === 2 && c === '}' && this.itemStart >= 0) this.finishItem(i)
      else if (this.depth === 1) this.finishValue(i + 1)
    } else if (this.inArray && this.depth === 2 && c !== ',') {
      this.itemsDisabled = true
    }
  }

  private stepRoot(c: string, i: number): void {
    if (this.expect === 'colon') {
      if (c === ':') this.expect = 'value'
      return
    }
    if (this.expect === 'key') {
      if (c === '"') {
        this.inString = true
        this.stringStart = i
      } else if (c === '}') {
        this.closeRoot()
      }
      return
    }
    if (this.expect === 'value') {
      if (this.valueKind === 'scalar') {
        if (c === ',' || c === '}') {
          this.finishValue(i)
          this.expect = c === ',' ? 'key' : 'comma'
          if (c === '}') this.closeRoot()
        }
        return
      }
      if (c === '"') {
        this.inString = true
        this.stringStart = i
        this.valueStart = i
        this.valueKind = 'string'
      } else if (c === '{' || c === '[') {
        this.valueStart = i
        this.valueKind = 'container'
        this.depth = 2
        this.inArray = c === '[' && this.key === this.options.arrayKey
        if (this.inArray) {
          this.itemIndex = 0
          this.itemStart = -1
          this.options.onArrayStart?.()
        }
      } else {
        this.valueStart = i
        this.valueKind = 'scalar'
      }
      return
    }
    // expect === 'comma'
    if (c === ',') this.expect = 'key'
    else if (c === '}') this.closeRoot()
  }

  private onStringEnd(end: number): void {
    if (this.depth !== 1) return
    if (this.expect === 'key') {
      try {
        this.key = JSON.parse(this.buf.slice(this.stringStart, end + 1)) as string
      } catch {
        this.key = ''
      }
      this.expect = 'colon'
    } else if (this.expect === 'value' && this.valueKind === 'string') {
      this.finishValue(end + 1)
    }
  }

  private finishValue(end: number): void {
    if (this.valueKind !== '' && this.options.valueKeys?.includes(this.key)) {
      try {
        this.options.onValue?.(this.key, JSON.parse(this.buf.slice(this.valueStart, end)))
      } catch {
        // 值不完整或非法：忽略，交给最终整体解析
      }
    }
    this.inArray = false
    this.valueKind = ''
    this.expect = 'comma'
  }

  private finishItem(end: number): void {
    const start = this.itemStart
    this.itemStart = -1
    try {
      const item = JSON.parse(this.buf.slice(start, end + 1))
      this.options.onItem?.(this.itemIndex, item)
      this.itemIndex++
    } catch {
      this.itemsDisabled = true
    }
  }

  private closeRoot(): void {
    this.rootClosed = true
    this.depth = 0
  }
}
