'use strict'
/** 诊断：DashScope 联网检索对不同 query 形式的返回差异 */
const BASE = 'https://ws-drphv7e14fwm6s1n.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const KEY = process.env.AGENTHUB_PROBE_KEY || ''

async function ask(label, body) {
  const t0 = Date.now()
  const r = await fetch(BASE + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: JSON.stringify(body)
  })
  const txt = await r.text()
  let j = null
  try { j = JSON.parse(txt) } catch {}
  const msg = j?.choices?.[0]?.message
  const content = (msg?.content || '').replace(/\n+/g, ' ').slice(0, 260)
  console.log(`\n[${label}] ${r.status} ${((Date.now() - t0) / 1000).toFixed(1)}s`)
  console.log('  ', content || txt.slice(0, 200))
  if (msg?.search_info) console.log('   search_info:', JSON.stringify(msg.search_info).slice(0, 200))
}

;(async () => {
  const sys = { role: 'system', content: '你是检索代理。只根据检索到的网页内容作答，绝不编造。' }
  const tpl = (q) => ({
    model: 'qwen-plus',
    messages: [
      sys,
      { role: 'user', content: `检索：${q}\n\n请返回最多 4 条结果，每条形如：\n- 标题｜一句话要点｜来源站点｜日期\n如果检索不到可靠信息，只回复「未检索到可靠结果」。` }
    ],
    enable_search: true,
    search_options: { forced_search: true },
    temperature: 0.2
  })

  await ask('A 简单中文 Query', tpl('最近一周 AI 领域重大新闻'))
  await ask('B 带年份中文 Query', tpl('2026年11月 最新 AI 新闻 重大突破'))
  await ask('C 带 site: 语法', tpl('2026 AI news site:techcrunch.com'))
  await ask('D 英文自然语言', tpl('latest AI industry news this week'))
  await ask('E 强制搜索但不带 search_options', {
    model: 'qwen-plus',
    messages: [sys, { role: 'user', content: '搜索：最近一周 AI 领域重大新闻。返回最多 3 条结果，每条含标题/要点/来源/日期。' }],
    enable_search: true
  })
})()