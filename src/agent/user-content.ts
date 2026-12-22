/**
 * 用户消息内容：有参考图时组装为多模态内容，否则保持纯文本。
 */

import type { MessageContentPart, ReferenceImage } from '../types'

export const MAX_REFERENCE_IMAGES = 4
/** 单张图片 URL（含 data URL）的长度上限，约 8MB */
export const MAX_IMAGE_URL_LENGTH = 8 * 1024 * 1024

/** 校验并规整请求里的参考图；非法项直接丢弃。兼容字符串、{url} 与旧格式 {dataUrl} */
export function normalizeImages(input: unknown): ReferenceImage[] {
  if (!Array.isArray(input)) return []
  const images: ReferenceImage[] = []
  for (const item of input) {
    const raw = typeof item === 'string'
      ? { url: item }
      : (item as { url?: unknown, dataUrl?: unknown, width?: unknown, height?: unknown } | null)
    const candidate = raw?.url ?? raw?.dataUrl
    const url = typeof candidate === 'string' ? candidate.trim() : ''
    if (!url || url.length > MAX_IMAGE_URL_LENGTH) continue
    if (!/^(data:image\/|https?:\/\/)/i.test(url)) continue
    const image: ReferenceImage = { url }
    const { width, height } = raw as { width?: unknown, height?: unknown }
    if (typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0) {
      image.width = Math.round(width)
      image.height = Math.round(height)
    }
    images.push(image)
    if (images.length >= MAX_REFERENCE_IMAGES) break
  }
  return images
}

export function buildUserContent(prompt: string, images: ReferenceImage[] = []): string | MessageContentPart[] {
  if (images.length === 0) return prompt
  return [
    { type: 'text', text: prompt },
    ...images.map(image => ({ type: 'image_url' as const, image_url: { url: image.url } })),
  ]
}
