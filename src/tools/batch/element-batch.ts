/**
 * 批量图元工具：create_elements / update_elements / delete_elements
 *
 * 逐项复用单个创建 / 修改工具的 handler（构建、校验与推送完全一致），只是把多次调用合成一次：
 * 外部 agent 不必为成百上千个图元逐个往返，内部 Agent 也能省去大量重复的工具名与样式参数。
 */

import { SHAPE_TOOLS } from '../shape'
import { PIPE_REVIEW_HINT } from '../shape/handlers'
import { handleUpdateElement } from '../edit/handlers'
import { emitDelete, fail, getElementKey, ok, parseJsonArg, readFilter, recordStep, resolveTargetIndices, toStringList } from '../core/context'
import type { Rec, SessionState, StreamedCreateBatch, ToolExecContext, ToolHandler } from '../core/context'
import { isRecord } from '../lib/element-lookup'
import type { EditorType, SSEEvent } from '../../types'
import { DISPLAY_ELEMENT_TYPES, MAX_BATCH_ITEMS, SYMBOL_ELEMENT_TYPES } from './definitions.elements'

const MAX_REPORTED_FAILURES = 30

interface Point {
  x: number
  y: number
}

interface Invocation {
  tool: string
  args: Rec
}

interface ItemFailure {
  i: number
  error: string
}

const SHAPE_BY_NAME = new Map(SHAPE_TOOLS.map(module => [
  module.definition.function.name,
  { handler: module.handler, required: module.definition.function.parameters.required },
]))

const LINE_STYLES: Record<string, 'solid' | 'dashed' | 'dotted'> = {
  solid: 'solid',
  dashed: 'dashed',
  dash: 'dashed',
  dotted: 'dotted',
  dot: 'dotted',
}
const SYMBOL_BORDER_STYLE: Record<string, number> = { solid: 0, dashed: 1, dotted: 2 }
const ARROW_KEYS = ['startArrowType', 'endArrowType', 'startArrowSize', 'endArrowSize'] as const

const noop = () => undefined
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

/** 顶点可写成 [[x,y],...]、[{x,y},...] 或扁平数组 [x1,y1,x2,y2,...] */
function readPoints(value: unknown): Point[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  if (value.every(item => typeof item === 'number')) {
    if (value.length % 2 !== 0) return undefined
    const points: Point[] = []
    for (let i = 0; i < value.length; i += 2) points.push({ x: value[i], y: value[i + 1] })
    return points.every(p => isFiniteNumber(p.x) && isFiniteNumber(p.y)) ? points : undefined
  }
  const points = value.map((item): Partial<Point> => {
    if (Array.isArray(item)) return { x: item[0], y: item[1] }
    if (isRecord(item)) return { x: item.x as number, y: item.y as number }
    return {}
  })
  return points.every(p => isFiniteNumber(p.x) && isFiniteNumber(p.y)) ? points as Point[] : undefined
}

const flatten = (points: Point[]): number[] => points.flatMap(p => [p.x, p.y])

function withoutArrows(fields: Rec): Rec {
  const rest = { ...fields }
  for (const key of ARROW_KEYS) delete rest[key]
  return rest
}

function hasArrow(fields: Rec): boolean {
  return ['startArrowType', 'endArrowType'].some(key => isFiniteNumber(fields[key]) && (fields[key] as number) > 0)
}

/** 多点线需要虚线 / 箭头而折线不支持时，拆成首尾相接的多段直线：起点箭头放第一段，终点箭头放最后一段 */
function splitSegments(points: Point[], fields: Rec, build: (a: Point, b: Point, segment: Rec) => Invocation): Invocation[] {
  const base = withoutArrows(fields)
  const name = typeof fields.name === 'string' && fields.name ? fields.name : undefined
  const last = points.length - 2
  return points.slice(0, -1).map((a, index) => build(a, points[index + 1], {
    ...base,
    ...(name ? { name: `${name}-${index + 1}` } : {}),
    ...(index === 0 ? pick(fields, ['startArrowType', 'startArrowSize']) : {}),
    ...(index === last ? pick(fields, ['endArrowType', 'endArrowSize']) : {}),
  }))
}

function pick(fields: Rec, keys: string[]): Rec {
  return Object.fromEntries(keys.filter(key => fields[key] !== undefined).map(key => [key, fields[key]]))
}

type Translation = { calls: Invocation[], defaultedAppearance?: boolean } | { error: string }

function translateDisplayLine(fields: Rec, points: Point[], lineWidth: number | undefined, lineStyle: string | undefined): Translation {
  const { appearance, ...rest } = fields
  if (appearance !== undefined && appearance !== 'flat' && appearance !== 'tube') {
    return { error: 'appearance 只能是 flat（单色无明暗的线）或 tube（有立体明暗的管道）' }
  }
  if (appearance === 'tube') {
    return { calls: [{ tool: 'create_display_pipe', args: { ...withoutArrows(rest), polygon: points, ...(lineWidth !== undefined ? { borderWidth: lineWidth } : {}) } }] }
  }
  const defaultedAppearance = appearance === undefined
  const lineArgs = (a: Point, b: Point, segment: Rec): Invocation => ({
    tool: 'create_display_line',
    args: {
      ...segment,
      x1: a.x,
      y1: a.y,
      x2: b.x,
      y2: b.y,
      ...(lineWidth !== undefined ? { strokeWidth: lineWidth } : {}),
      ...(lineStyle ? { lineStyle } : {}),
    },
  })
  if (points.length === 2) return { calls: [lineArgs(points[0], points[1], rest)], defaultedAppearance }
  // 折线不支持线型与箭头，需要时拆成多段直线保持外观
  if ((lineStyle && lineStyle !== 'solid') || hasArrow(rest)) {
    return { calls: splitSegments(points, rest, lineArgs), defaultedAppearance }
  }
  return {
    calls: [{ tool: 'create_display_polyline', args: { ...rest, polygon: points, ...(lineWidth !== undefined ? { borderWidth: lineWidth } : {}) } }],
    defaultedAppearance,
  }
}

function translateSymbolLine(fields: Rec, points: Point[], lineWidth: number | undefined, lineStyle: string | undefined): Translation {
  const { appearance: _appearance, ...rest } = fields
  const style = {
    ...(lineWidth !== undefined ? { strokeWidth: lineWidth } : {}),
    ...(lineStyle ? { borderStyle: SYMBOL_BORDER_STYLE[lineStyle] } : {}),
  }
  const lineArgs = (a: Point, b: Point, segment: Rec): Invocation => ({
    tool: 'create_symbol_line',
    args: { ...segment, points: [a.x, a.y, b.x, b.y], ...style },
  })
  if (points.length === 2) return { calls: [lineArgs(points[0], points[1], rest)] }
  // 图符折线不支持箭头，需要时拆成多段直线
  if (hasArrow(rest)) return { calls: splitSegments(points, rest, lineArgs) }
  return { calls: [{ tool: 'create_symbol_polyline', args: { ...withoutArrows(rest), points: flatten(points), ...style } }] }
}

function translateLine(editorType: EditorType, fields: Rec): Translation {
  const points = readPoints(fields.points ?? fields.polygon)
  if (!points || points.length < 2) return { error: 'line 需要 points：至少 2 个顶点，如 [[x1,y1],[x2,y2]]' }
  const { points: _points, polygon: _polygon, lineWidth, lineStyle, ...rest } = fields
  if (lineWidth !== undefined && (!isFiniteNumber(lineWidth) || lineWidth < 0)) return { error: 'lineWidth 必须是非负数字' }
  const style = lineStyle === undefined ? undefined : LINE_STYLES[String(lineStyle)]
  if (lineStyle !== undefined && !style) return { error: 'lineStyle 只能是 solid / dashed / dotted' }
  return editorType === 'display'
    ? translateDisplayLine(rest, points, lineWidth as number | undefined, style)
    : translateSymbolLine(rest, points, lineWidth as number | undefined, style)
}

/** 非线条图元：顶点字段允许写成 [[x,y],...]，转换为对应工具要求的格式 */
function normalizePointFields(editorType: EditorType, fields: Rec): Rec {
  const next = { ...fields }
  for (const key of ['points', 'polygon']) {
    if (next[key] === undefined) continue
    const points = readPoints(next[key])
    if (points) next[key] = editorType === 'display' ? points : flatten(points)
  }
  return next
}

function translateItem(editorType: EditorType, item: Rec, defaults: Rec): Translation {
  const rawType = typeof item.type === 'string' ? item.type.trim().toLowerCase() : ''
  const allowed: readonly string[] = editorType === 'display' ? DISPLAY_ELEMENT_TYPES : SYMBOL_ELEMENT_TYPES
  if (rawType === 'pipe' && editorType === 'display') {
    return { error: '线条统一用 type="line"：有立体明暗的管道传 appearance="tube"，单色无明暗的线传 appearance="flat"' }
  }
  const type = rawType === 'polyline' ? 'line' : rawType
  if (!allowed.includes(type)) return { error: `不支持的 type: ${String(item.type ?? '(空)')}，可选：${allowed.join(' / ')}` }

  const preset = isRecord(defaults[type]) ? defaults[type] as Rec : {}
  const { type: _type, ...fields } = { ...preset, ...item }
  if (type === 'line') return translateLine(editorType, fields)
  const prefix = editorType === 'display' ? 'create_display_' : 'create_symbol_'
  return { calls: [{ tool: `${prefix}${type}`, args: normalizePointFields(editorType, fields) }] }
}

function missingRequired(call: Invocation): string | undefined {
  const tool = SHAPE_BY_NAME.get(call.tool)
  if (!tool) return `不支持的创建工具: ${call.tool}`
  const missing = tool.required.filter(key => call.args[key] === undefined)
  return missing.length > 0 ? `缺少必填参数 ${missing.join('、')}（参数同 ${call.tool}）` : undefined
}

function errorOf(raw: string): string | undefined {
  try {
    const parsed = JSON.parse(raw)
    if (!isRecord(parsed)) return undefined
    if (parsed.success === false) return typeof parsed.error === 'string' ? parsed.error : '创建失败'
    if (parsed.success === undefined && typeof parsed.error === 'string') return parsed.error
    return undefined
  } catch {
    return undefined
  }
}

function readList(value: unknown, label: string): { list: unknown[] } | { error: string } {
  const parsed = parseJsonArg(value)
  if ('error' in parsed) return { error: `${label} ${parsed.error}` }
  if (!Array.isArray(parsed.value)) return { error: `${label} 必须是数组` }
  if (parsed.value.length === 0) return { error: `${label} 不能为空` }
  if (parsed.value.length > MAX_BATCH_ITEMS) {
    return { error: `${label} 单次最多 ${MAX_BATCH_ITEMS} 项（当前 ${parsed.value.length}），请按区域分批提交` }
  }
  return { list: parsed.value }
}

function failWith(error: string, failed: ItemFailure[]): string {
  return JSON.stringify({ success: false, error, failed: failed.slice(0, MAX_REPORTED_FAILURES) })
}

// ============================================================
// create_elements
// ============================================================

function newTally(defaults: Rec, batchId?: string): StreamedCreateBatch {
  return {
    defaults,
    batchId,
    processed: new Set(),
    byType: {},
    failed: [],
    createdItems: 0,
    createdElements: 0,
    defaultedAppearance: 0,
    elementKeys: [],
  }
}

/** 创建 elements 中的一项并累计统计；单项失败只记录，不影响其余项 */
function createOne(
  session: SessionState,
  emit: (event: SSEEvent) => void,
  item: unknown,
  i: number,
  defaults: Rec,
  tally: StreamedCreateBatch,
): void {
  tally.processed.add(i)
  if (!isRecord(item)) {
    tally.failed.push({ i, error: '每项必须是对象' })
    return
  }
  const translated = translateItem(session.editorType, item, defaults)
  if ('error' in translated) {
    tally.failed.push({ i, error: translated.error })
    return
  }
  const invalid = translated.calls.map(missingRequired).find(Boolean)
  if (invalid) {
    tally.failed.push({ i, error: invalid })
    return
  }
  for (const call of translated.calls) {
    const tool = SHAPE_BY_NAME.get(call.tool)!
    let error: string | undefined
    try {
      error = errorOf(tool.handler({ name: call.tool, args: call.args, session, onStep: noop, emit }))
    } catch (thrown) {
      error = `${call.tool} 执行失败: ${thrown instanceof Error ? thrown.message : String(thrown)}`
    }
    if (error) {
      tally.failed.push({ i, error })
      return
    }
    const element = session.workingElements[session.workingElements.length - 1]
    const type = String(element?.type ?? element?.className ?? 'unknown')
    tally.byType[type] = (tally.byType[type] ?? 0) + 1
    tally.createdElements++
    if (element) tally.elementKeys.push(getElementKey(element))
  }
  tally.createdItems++
  if (translated.defaultedAppearance) tally.defaultedAppearance++
}

/**
 * 模型还在输出 create_elements 参数时，开始一个流内批次。
 * 返回 false 表示不应流式创建（如 batchId 已执行过），由最终调用按原逻辑处理。
 */
export function beginStreamedCreate(session: SessionState, toolCallId: string, defaults: Rec, batchId?: string): boolean {
  if (!toolCallId) return false
  if (batchId && session.batchResults?.[batchId]) return false
  session.streamedBatches ??= new Map()
  session.streamedBatches.set(toolCallId, newTally(defaults, batchId))
  return true
}

/** 流内创建 elements 的一项并立即推送；返回已创建图元数，未开启流内批次时返回 -1 */
export function streamCreateItem(
  session: SessionState,
  emit: (event: SSEEvent) => void,
  toolCallId: string,
  index: number,
  item: unknown,
): number {
  const tally = session.streamedBatches?.get(toolCallId)
  if (!tally || index >= MAX_BATCH_ITEMS || tally.processed.has(index)) return -1
  // 单个创建工具各自记录的步骤在最终调用时合并为一条
  const stepsBefore = session.steps.length
  createOne(session, emit, item, index, tally.defaults, tally)
  session.steps.splice(stepsBefore)
  return tally.createdElements
}

/** 流内批次发现重复提交的 batchId 时，撤销已推送的图元 */
function undoStreamed(ctx: ToolExecContext, tally: StreamedCreateBatch): void {
  const keys = new Set(tally.elementKeys)
  const elements = ctx.session.workingElements
  for (let i = elements.length - 1; i >= 0 && keys.size > 0; i--) {
    const key = getElementKey(elements[i])
    if (!keys.has(key)) continue
    emitDelete(ctx, elements[i])
    elements.splice(i, 1)
    keys.delete(key)
  }
}

const handleCreateElements: ToolHandler = (ctx) => {
  const { session, args } = ctx
  const streamed = ctx.toolCallId ? session.streamedBatches?.get(ctx.toolCallId) : undefined
  if (ctx.toolCallId) session.streamedBatches?.delete(ctx.toolCallId)

  const batchId = typeof args.batchId === 'string' && args.batchId.trim() ? args.batchId.trim() : undefined
  const previous = batchId ? session.batchResults?.[batchId] : undefined
  if (previous) {
    if (streamed) undoStreamed(ctx, streamed)
    return JSON.stringify({ ...JSON.parse(previous), duplicate: true, message: `batchId "${batchId}" 已执行过，未重复创建` })
  }

  // 参数被截断 / 无法解析时，已流内创建的图元保留，只告知模型从哪一项继续
  let list: unknown[] = []
  let truncated = false
  if (streamed && args.elements === undefined) {
    truncated = true
  } else {
    const read = readList(args.elements, 'elements')
    if ('error' in read) {
      if (!streamed || streamed.processed.size === 0) return fail(read.error)
      truncated = true
    } else {
      list = read.list
    }
  }
  const parsedDefaults = parseJsonArg(args.defaults)
  if ('error' in parsedDefaults) return fail(`defaults ${parsedDefaults.error}`)
  if (parsedDefaults.value !== undefined && !isRecord(parsedDefaults.value)) return fail('defaults 必须是按 type 分组的对象')
  const defaults = (parsedDefaults.value ?? streamed?.defaults ?? {}) as Rec

  const stepsBefore = session.steps.length
  const tally = streamed ?? newTally(defaults, batchId)
  list.forEach((item, i) => {
    if (!tally.processed.has(i)) createOne(session, ctx.emit, item, i, defaults, tally)
  })
  const { byType, failed, createdItems, createdElements, defaultedAppearance } = tally
  if (truncated && tally.processed.size === 0) return fail('elements 缺失或 JSON 不完整（可能被截断），请缩小批次后重新提交')
  const total = truncated ? tally.processed.size : list.length

  // 单个创建工具各自记录的步骤合并为一条，避免步骤列表随图元数量膨胀
  session.steps.splice(stepsBefore)
  if (createdItems === 0) return failWith(`全部 ${total} 项创建失败，请按 failed 中的原因修正后重新提交`, failed)
  recordStep(ctx, `已批量创建 ${createdElements} 个图元${failed.length ? `（${failed.length} 项失败）` : ''}`)

  const notes: string[] = []
  if (defaultedAppearance > 0) {
    notes.push(`${defaultedAppearance} 条线未填写 appearance，已按 flat（连接线）创建；若原图中是有立体明暗的管道，请删除后以 appearance="tube" 重建`)
  }
  const pipes = byType.Pipeline ?? 0
  const result = ok({
    created: createdItems,
    elementCount: createdElements,
    byType,
    ...(failed.length > 0 ? { failedCount: failed.length, failed: failed.slice(0, MAX_REPORTED_FAILURES) } : {}),
    ...(notes.length > 0 ? { notes } : {}),
    ...(pipes > 0 && session.sourceImage ? { hint: `本批创建了 ${pipes} 条管道。${PIPE_REVIEW_HINT}` } : {}),
    ...(truncated ? { truncated: true, processedItems: total } : {}),
    message: truncated
      ? `提交的 JSON 不完整（可能被截断或超限），前 ${total} 项（下标 0~${total - 1}）已处理，请只提交其余图元，不要重复前面的项，并缩小每批数量`
      : failed.length > 0
        ? '失败项未创建，按 failed 中的原因修正后只重新提交失败项'
        : `继续创建其余图元，全部完成后调用 ${session.editorType === 'display' ? 'assemble_display' : 'assemble_symbol'}`,
  })
  if (batchId && !truncated) session.batchResults = { ...session.batchResults, [batchId]: result }
  return result
}

// ============================================================
// update_elements
// ============================================================

function readChanges(item: Rec): Rec | undefined {
  const raw = item.changes ?? item.changesJson
  const parsed = parseJsonArg(raw)
  return 'error' in parsed || !isRecord(parsed.value) ? undefined : parsed.value
}

const handleUpdateElements: ToolHandler = (ctx) => {
  const { session } = ctx
  const read = readList(ctx.args.items, 'items')
  if ('error' in read) return fail(read.error)

  const stepsBefore = session.steps.length
  const failed: ItemFailure[] = []
  let updated = 0
  read.list.forEach((item, i) => {
    if (!isRecord(item)) {
      failed.push({ i, error: '每项必须是 {target, changes} 对象' })
      return
    }
    const target = typeof item.target === 'string' || typeof item.target === 'number' ? String(item.target).trim() : ''
    if (!target) {
      failed.push({ i, error: '缺少 target' })
      return
    }
    const changes = readChanges(item)
    if (!changes) {
      failed.push({ i, error: 'changes 必须是 JSON 对象' })
      return
    }
    const raw = handleUpdateElement({
      name: 'update_element',
      args: { target, changesJson: JSON.stringify(changes) },
      session,
      onStep: noop,
      emit: ctx.emit,
    })
    const error = errorOf(raw)
    if (error) failed.push({ i, error })
    else updated++
  })

  session.steps.splice(stepsBefore)
  if (updated === 0) return failWith(`全部 ${read.list.length} 项修改失败`, failed)
  recordStep(ctx, `已批量修改 ${updated} 个图元${failed.length ? `（${failed.length} 项失败）` : ''}`)
  return ok({
    updated,
    ...(failed.length > 0 ? { failedCount: failed.length, failed: failed.slice(0, MAX_REPORTED_FAILURES) } : {}),
  })
}

// ============================================================
// delete_elements
// ============================================================

const handleDeleteElements: ToolHandler = (ctx) => {
  const { session, args } = ctx
  const targets = toStringList(args.targets)
  const filter = readFilter(args.filter)
  if (targets.length === 0 && !filter) return fail('必须提供 targets（图元 id 或名称列表）或 filter')

  const indices = new Set<number>()
  const notFound: string[] = []
  for (const target of targets) {
    const resolved = resolveTargetIndices(session, [target], undefined)
    if ('error' in resolved) notFound.push(target)
    else resolved.indices.forEach(index => indices.add(index))
  }
  if (filter) {
    const resolved = resolveTargetIndices(session, [], filter)
    if (!('error' in resolved)) resolved.indices.forEach(index => indices.add(index))
  }
  if (indices.size === 0) return fail(`没有匹配的图元${notFound.length > 0 ? `：${notFound.join('、')}` : ''}`)

  for (const index of [...indices].sort((a, b) => b - a)) {
    const [removed] = session.workingElements.splice(index, 1)
    emitDelete(ctx, removed)
  }
  recordStep(ctx, `已批量删除 ${indices.size} 个图元`)
  return ok({ deleted: indices.size, ...(notFound.length > 0 ? { notFound } : {}) })
}

export const ELEMENT_BATCH_HANDLERS: Record<'create_elements' | 'update_elements' | 'delete_elements', ToolHandler> = {
  create_elements: handleCreateElements,
  update_elements: handleUpdateElements,
  delete_elements: handleDeleteElements,
}
