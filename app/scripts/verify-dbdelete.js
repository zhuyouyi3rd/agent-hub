'use strict'
/** 验证：删除按钮渲染、点击删除、检索 IPC */
const fs = require('fs')
const path = require('path')
const OUT = path.join(__dirname, '..', '..', 'shots')

;(async () => {
  const list = await (await fetch('http://127.0.0.1:9222/json/list')).json()
  const page = list.find(t => t.type === 'page' && t.url.includes('index.html'))
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  let id = 0
  const pending = new Map()
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data)
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id) }
  }
  const send = (method, params = {}) => new Promise(res => {
    const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params }))
  })
  const ev = async (x) => (await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true })).result?.value

  console.log('① 页面上的删除按钮数:', await ev(`document.querySelectorAll('.msg-del').length`))
  console.log('   可删除的消息带 id:', await ev(`[...document.querySelectorAll('.msg-del')].slice(0,3).map(b => b.dataset.del).join(',')`))

  console.log('\n② 数据库统计:', await ev(`(async()=>{const r = await window.hub.dbStats(); return JSON.stringify(r.stats)})()`))

  console.log('\n③ 检索「插图」:', await ev(`(async()=>{const r = await window.hub.searchMessages({q:'插图'}); return r.ok ? r.hits.length + ' 条' : '失败' })()`))
  console.log('   检索「赞」:', await ev(`(async()=>{const r = await window.hub.searchMessages({q:'赞'}); return r.ok ? r.hits.length + ' 条：' + (r.hits[0]?.text||'').slice(0,40) : '失败' })()`))

  // ④ 删一条试试
  const before = await ev(`document.querySelectorAll('.msg-del').length`)
  const targetId = await ev(`document.querySelector('.msg-del')?.dataset.del`)
  console.log('\n④ 删除 id=' + targetId)

  await ev(`(() => {
    const b = document.querySelector('.msg-del')
    if (b) b.click()
    return true
  })()`)
  await new Promise(r => setTimeout(r, 1200))

  const after = await ev(`document.querySelectorAll('.msg-del').length`)
  console.log('   删除前按钮数:', before, '→ 现在:', after)

  const stats = await ev(`(async()=>{const r = await window.hub.dbStats(); return JSON.stringify(r.stats)})()`)
  console.log('   数据库:', stats)

  const r = await send('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(path.join(OUT, 'db-delete.png'), Buffer.from(r.data, 'base64'))
  console.log('📸 db-delete.png')
  ws.close()
})().catch(e => { console.error('失败:', e.message); process.exit(1) })