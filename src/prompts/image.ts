/**
 * 参考图还原提示词：用户上传了图片时，作为附加系统消息追加在循环系统提示词之后。
 * 只给方向与约束，具体识别、布局、取色交给模型自己完成。
 */

import type { EditorType, ReferenceImage } from '../types'

export const DEFAULT_IMAGE_PROMPT = '请按参考图还原。'

export function buildImageRecreatePrompt(editorType: EditorType, images: ReferenceImage[]): string {
  const target = editorType === 'symbol' ? '图符' : '图纸'
  const sized = images.filter(image => image.width && image.height)
  const sizeHint = sized.length > 0
    ? `\n- 参考图原始尺寸：${sized.map((image, index) => `第 ${index + 1} 张 ${image.width}×${image.height}`).join('，')}。画布宽高比应与参考图一致，尺寸可取原尺寸，过大时按比例缩放（宽不超过 2560）。`
    : '\n- 画布宽高比应与参考图一致，宽度建议 1880～2560。'

  return `## 按参考图还原

用户上传了参考图，请把它还原为可编辑的${target}：用基础图元近似画出图中的结构、文字与配色，而不是描述图片。

- 不要用 create_display_picture 或任何方式嵌入原图，所有内容都要用图元重画。
- 先看图再动手：用几行文字说明图的整体结构与分区，**同一轮内紧接着调用工具开始创建，不要停在文字分析上**；在创建图元前先确定画布尺寸${editorType === 'display' ? '（set_page_property）' : ''}与背景色，并最先创建覆盖画布的背景。${sizeHint}
- 位置与大小按图中的相对比例换算成画布坐标，保持对齐、间距、层次关系与原图一致；图元数量较多时按区域（如上/中/下、左/右）分批创建。
- 文字照图抄写，颜色、线宽、字号尽量取自图中；看不清的内容不要编造，用合理占位并在最后说明。
- 重复出现的结构（一排按钮、多台同类设备、网格）用批量工具生成；设备、管线用基础图形与管线组合近似。
- 用户没有明确要求时只还原静态外观，不添加动态特性。
- 完成后对照参考图自查一遍：是否漏画区域、文字是否缺失、位置是否明显偏移，有问题先修正再组装。`
}
