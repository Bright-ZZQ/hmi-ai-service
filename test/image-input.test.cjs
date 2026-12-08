const test = require('node:test')
const assert = require('node:assert/strict')

const { buildUserContent, normalizeImages } = require('../dist/agent/user-content')
const { selectTools } = require('../dist/agent/tool-routing')
const { buildImageRecreatePrompt } = require('../dist/prompts')

const PNG = 'data:image/png;base64,iVBORw0KGgo='

test('normalizeImages 只保留合法的图片地址并限制数量', () => {
  const images = normalizeImages([
    PNG,
    { url: 'https://example.com/a.png', width: 1920.4, height: 1080 },
    { dataUrl: PNG, width: 10, height: 20 },
    'javascript:alert(1)',
    'data:text/html;base64,AAAA',
    { url: 123 },
    null,
    PNG, PNG, PNG,
  ])
  assert.equal(images.length, 4)
  assert.deepEqual(images[1], { url: 'https://example.com/a.png', width: 1920, height: 1080 })
  assert.deepEqual(normalizeImages(undefined), [])
})

test('buildUserContent 无图保持纯文本，有图为多模态内容', () => {
  assert.equal(buildUserContent('hi'), 'hi')
  const content = buildUserContent('还原', [{ url: PNG }])
  assert.deepEqual(content, [
    { type: 'text', text: '还原' },
    { type: 'image_url', image_url: { url: PNG } },
  ])
})

test('带参考图时下发批量 / 页面 / 排版工具，静态需求仍不下发特性工具', () => {
  const names = (options) => selectTools('display', options).map(tool => tool.function.name)
  const plain = names({ prompt: '画一个水池' })
  const withImage = names({ prompt: '请按参考图还原。', hasImage: true })
  assert.ok(!plain.includes('set_page_property'))
  for (const name of ['set_page_property', 'create_elements', 'fit_to_canvas']) {
    assert.ok(withImage.includes(name), `缺少 ${name}`)
  }
  assert.ok(!withImage.includes('add_feature_rotate'))
})

test('参考图提示词包含尺寸提示与禁止嵌入原图', () => {
  const prompt = buildImageRecreatePrompt('display', [{ url: PNG, width: 1600, height: 900 }])
  assert.match(prompt, /1600×900/)
  assert.match(prompt, /create_display_picture/)
})
