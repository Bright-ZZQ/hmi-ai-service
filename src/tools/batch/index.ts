/**
 * Batch 批量与重复生成工具：clone_element_grid / bulk_apply_feature / copy_features / import_point_table / group / ungroup，
 * 以及批量图元工具 create_elements / update_elements / delete_elements（图纸与图符通用）。
 */

import { defineTool } from '../core/tool-module'
import type { ToolModule } from '../core/tool-module'
import { BATCH_TOOL_HANDLERS } from './batch-tools'
import {
  BULK_APPLY_FEATURE,
  CLONE_ELEMENT_GRID,
  COPY_FEATURES,
  GROUP_ELEMENTS,
  IMPORT_POINT_TABLE,
  UNGROUP_ELEMENTS,
} from './definitions'
import {
  CREATE_DISPLAY_ELEMENTS,
  CREATE_SYMBOL_ELEMENTS,
  DELETE_DISPLAY_ELEMENTS,
  DELETE_SYMBOL_ELEMENTS,
  UPDATE_DISPLAY_ELEMENTS,
  UPDATE_SYMBOL_ELEMENTS,
} from './definitions.elements'
import { ELEMENT_BATCH_HANDLERS } from './element-batch'

const BATCH_PHASES = ['create', 'feature', 'edit'] as const
const CREATE_ELEMENTS_KEYWORDS = ['批量', '大量', '按图', '还原', '照图', '复刻']

function batch(entry: typeof CLONE_ELEMENT_GRID, keywords: string[]): ToolModule {
  return defineTool(entry, BATCH_TOOL_HANDLERS[entry.toolDef.function.name], { category: 'batch', phases: [...BATCH_PHASES], keywords })
}

// create_elements 是基础绘图能力，按 shape 类别始终下发；批量修改 / 删除随编辑类工具下发
const createElements = (entry: typeof CREATE_DISPLAY_ELEMENTS): ToolModule =>
  defineTool(entry, ELEMENT_BATCH_HANDLERS.create_elements, { category: 'shape', phases: ['create', 'edit'], keywords: CREATE_ELEMENTS_KEYWORDS })
const editElements = (entry: typeof UPDATE_DISPLAY_ELEMENTS, name: 'update_elements' | 'delete_elements'): ToolModule =>
  defineTool(entry, ELEMENT_BATCH_HANDLERS[name], { category: 'edit', phases: ['edit'] })

export const BATCH_TOOLS: ToolModule[] = [
  batch(CLONE_ELEMENT_GRID, ['复制', '阵列', '网格', '批量', '重复', '克隆', '副本', '多台', '多个', '行列', '相同的', '一样的']),
  batch(BULK_APPLY_FEATURE, ['批量', '所有', '全部', '每个', '每台', '各个', '分别', '统一', '都加', '都设置']),
  batch(COPY_FEATURES, ['复制特性', '复制配置', '拷贝', '同样的特性', '相同特性', '同样配置', '沿用', '复制']),
  batch(IMPORT_POINT_TABLE, ['点表', '导入', 'csv', 'CSV', 'Excel', 'excel', '表格', '位号表', '测点表', '清单']),
  batch(GROUP_ELEMENTS, ['组合', '成组', '打组', '编组']),
  batch(UNGROUP_ELEMENTS, ['取消组合', '解组', '拆分组合', '解除组合', '拆组']),
  createElements(CREATE_DISPLAY_ELEMENTS),
  createElements(CREATE_SYMBOL_ELEMENTS),
  editElements(UPDATE_DISPLAY_ELEMENTS, 'update_elements'),
  editElements(UPDATE_SYMBOL_ELEMENTS, 'update_elements'),
  editElements(DELETE_DISPLAY_ELEMENTS, 'delete_elements'),
  editElements(DELETE_SYMBOL_ELEMENTS, 'delete_elements'),
]
