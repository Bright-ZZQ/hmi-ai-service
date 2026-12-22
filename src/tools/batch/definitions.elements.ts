/**
 * 批量图元工具定义：create_elements / update_elements / delete_elements（图纸与图符各一套，同名同 handler）
 *
 * 执行逻辑见 element-batch.ts。
 */

import type { EditorType, SkillRegistryEntry } from '../../types'
import { FILTER_PROP, TARGETS_PROP } from '../_shared/fragments'

export const MAX_BATCH_ITEMS = 200

/** 批量创建支持的 type → 对应的单个创建工具（线条另行映射） */
export const DISPLAY_ELEMENT_TYPES = ['rect', 'ellipse', 'text', 'line', 'polygon', 'picture', 'pie', 'arc', 'chord', 'curve', 'regular_polygon'] as const
export const SYMBOL_ELEMENT_TYPES = ['rect', 'ellipse', 'text', 'line', 'polygon', 'arc', 'chord', 'pie'] as const

const POINTS_PROP = {
  type: 'array',
  items: { type: 'array', items: { type: 'number' } },
  description: '顶点数组 [[x,y],[x,y],...]（line 至少 2 点）',
} as const

const DISPLAY_LINE_RULES = `- 线条统一用 type="line"：points 为顶点 [[x,y],...]（≥2 点），lineWidth 线宽，lineStyle 线型（solid/dashed/dotted），startArrowType/endArrowType 箭头（1=实心、2=开放），并按原图外观填写 appearance：
  flat = 单色、无立体明暗的线（连接线、工艺流程连线，不论粗细和颜色）→ 2 点生成直线，多点生成折线（多点线需要虚线或箭头时拆成多段直线）；
  tube = 管身横截面有立体明暗/高光/纹理的管状对象 → 生成管道（lineWidth 为管径，可配 lineCap/lineJoin）。
  只按外观判断，不要按行业含义（水、管路、工艺）判断；未填写时按 flat 创建并在结果中提示。`

const SYMBOL_LINE_RULES = `- 线条统一用 type="line"：points 为顶点 [[x,y],...]（≥2 点），lineWidth 线宽，lineStyle 线型（solid/dashed/dotted），startArrowType/endArrowType 箭头；2 点生成直线，多点生成折线（可传 closed、controlPoints；多点线需要箭头时拆成多段直线）。`

function createElementsDescription(editorType: EditorType): string {
  const prefix = editorType === 'display' ? 'create_display_' : 'create_symbol_'
  const types = (editorType === 'display' ? DISPLAY_ELEMENT_TYPES : SYMBOL_ELEMENT_TYPES).join(' / ')
  const pointTypes = editorType === 'display' ? 'polygon / curve' : 'polygon'
  return `一次创建多个图元，等价于按顺序逐个调用对应的 ${prefix}* 工具，但只需一次调用。按图还原或一次绘制大量互不相同的图元时优先使用；完全相同的图元用 clone_element_grid。
- elements 每项用 type 指定类型（${types}），其余字段与对应 ${prefix}<type> 工具的参数相同（如 rect 对应 ${prefix}rect）。数组顺序即层级顺序（从下到上）。
${editorType === 'display' ? DISPLAY_LINE_RULES : SYMBOL_LINE_RULES}
- ${pointTypes} 的顶点也可写成 [[x,y],...]。
- defaults 按 type 提供公共参数，单项字段覆盖默认值，如 {"text":{"fontSize":12,"fill":"#333333"},"line":{"stroke":"#1E90FF","lineWidth":2${editorType === 'display' ? ',"appearance":"flat"' : ''}}}。**参数书写顺序：先 batchId（如需）、再 defaults（没有公共参数也写 {}）、最后 elements**，这样图元会在你输出 elements 的同时逐个出现在画布上。
- 单次最多 ${MAX_BATCH_ITEMS} 项；图元多时按区域分批。某项失败不影响其他项，结果返回失败项的下标与原因，修正后只重新提交失败项。
- batchId 可选：同一会话内重复提交相同 batchId 不会重复创建，直接返回上次结果（用于超时重试；重新提交失败项请换新的 batchId 或省略）。`
}

function createElementsSkill(editorType: EditorType): SkillRegistryEntry {
  const types = editorType === 'display' ? DISPLAY_ELEMENT_TYPES : SYMBOL_ELEMENT_TYPES
  return {
    group: editorType,
    toolDef: {
      type: 'function',
      function: {
        name: 'create_elements',
        description: createElementsDescription(editorType),
        parameters: {
          type: 'object',
          properties: {
            batchId: { type: 'string', description: '可选，批次标识；重复提交相同 batchId 时不重复创建' },
            defaults: {
              type: 'object',
              description: '按 type 提供的公共参数，如 {"text":{"fontSize":12},"line":{"stroke":"#000000"}}；没有公共参数时写 {}，且必须写在 elements 之前',
            },
            elements: {
              type: 'array',
              description: `要创建的图元列表，按从下到上的层级顺序排列，最多 ${MAX_BATCH_ITEMS} 项`,
              items: {
                type: 'object',
                properties: {
                  type: { type: 'string', enum: [...types], description: '图元类型' },
                  ...(editorType === 'display'
                    ? { appearance: { type: 'string', enum: ['flat', 'tube'], description: '仅 line：flat=单色无明暗的线，tube=有立体明暗的管道' } }
                    : {}),
                  points: POINTS_PROP,
                  lineWidth: { type: 'number', description: '仅 line：线宽（tube 时为管径）' },
                  lineStyle: { type: 'string', enum: ['solid', 'dashed', 'dotted'], description: '仅 line：线型，默认 solid' },
                  name: { type: 'string', description: '图元名称' },
                },
                required: ['type'],
              },
            },
          },
          required: ['elements'],
        },
      },
    },
  }
}

function updateElementsSkill(editorType: EditorType): SkillRegistryEntry {
  return {
    group: editorType,
    toolDef: {
      type: 'function',
      function: {
        name: 'update_elements',
        description: `批量修改已有图元，等价于逐项调用 update_element，但只需一次调用；适合自查后按原图集中修正。
items 每项为 {target, changes}：target 为图元 id 或名称，changes 为要递归合并到图元 JSON 的对象（规则同 update_element 的 changesJson；图纸文字图元的 text 直接传原始文字）。
不能改变图元类型（如管道改为连接线），这种情况用 delete_elements 删除后用 create_elements 重建。某项失败不影响其他项，单次最多 ${MAX_BATCH_ITEMS} 项。`,
        parameters: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              description: '修改列表',
              items: {
                type: 'object',
                properties: {
                  target: { type: 'string', description: '目标图元的 id 或名称' },
                  changes: { type: 'object', description: '要合并到图元的字段' },
                },
                required: ['target', 'changes'],
              },
            },
          },
          required: ['items'],
        },
      },
    },
  }
}

function deleteElementsSkill(editorType: EditorType): SkillRegistryEntry {
  return {
    group: editorType,
    toolDef: {
      type: 'function',
      function: {
        name: 'delete_elements',
        description: `批量删除已有图元，等价于逐个调用 delete_element。用 targets 列出图元 id 或名称，或用 filter 按类型/名称/文字内容批量选择；找不到的目标会在结果中列出，不影响其余目标。`,
        parameters: {
          type: 'object',
          properties: {
            targets: TARGETS_PROP,
            filter: FILTER_PROP,
          },
          required: [],
        },
      },
    },
  }
}

export const CREATE_DISPLAY_ELEMENTS = createElementsSkill('display')
export const CREATE_SYMBOL_ELEMENTS = createElementsSkill('symbol')
export const UPDATE_DISPLAY_ELEMENTS = updateElementsSkill('display')
export const UPDATE_SYMBOL_ELEMENTS = updateElementsSkill('symbol')
export const DELETE_DISPLAY_ELEMENTS = deleteElementsSkill('display')
export const DELETE_SYMBOL_ELEMENTS = deleteElementsSkill('symbol')
