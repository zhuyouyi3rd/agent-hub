'use strict'
/** 看千问返回的原始 tool_calls，判断是参数缺失还是 JSON 被截断 */
const llm = require('../src/main/llm')
const tools = require('../src/main/tools')

const BASE = 'https://ws-drphv7e14fwm6s1n.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const KEY = process.env.AGENTHUB_PROBE_KEY || ''

;(async () => {
  const r = await llm.chat({
    baseUrl: BASE,
    apiKey: KEY,
    model: 'qwen-plus',
    messages: [
      { role: 'system', content: '你是网页开发者。用工具把成果写进文件，一次写完整。' },
      { role: 'user', content: '读一下 news.md，然后做一个 HTML 卡片页面 news.html，含标题、摘要、来源，深色主题，样式好看。' },
      { role: 'assistant', content: '先读文件。' },
      { role: 'user', content: '[假装已经读过 news.md，内容是关于 RoboOH 2.0 发布的新闻]现在写 news.html。' }
    ],
    tools: tools.SCHEMAS,
    temperature: 0.7
  })

  console.log('finish_reason 未知，先看结构：')
  console.log('content 长度:', (r.content || '').length)
  console.log('content 前 80:', (r.content || '').slice(0, 80))
  console.log('tool_calls 数:', (r.tool_calls || []).length)

  for (const tc of r.tool_calls || []) {
    const args = tc.function?.arguments || ''
    console.log('\n--- tool:', tc.function?.name, '---')
    console.log('arguments 长度:', args.length)
    console.log('结尾 120 字符:', args.slice(-120))
    try { JSON.parse(args); console.log('JSON 解析: OK') }
    catch (e) { console.log('JSON 解析: 失败 ->', e.message) }
  }
})()