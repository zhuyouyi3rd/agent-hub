'use strict'
const fs = require('fs')
const path = require('path')

;(async () => {
  const list = await (await fetch('http://127.0.0.1:9222/json/list')).json()
  const page = list.find(t => t.type === 'page' && /index\.html/.test(t.url))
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
  const ev = async (x) => (await send('Runtime.evaluate', { expression: x, returnByValue: true })).result?.value
  const shot = async (name, clip) => {
    const r = await send('Page.captureScreenshot', clip ? { format: 'png', clip } : { format: 'png' })
    fs.writeFileSync(path.join(__dirname, '..', '..', 'shots', name), Buffer.from(r.data, 'base64'))
  }

  // 1) 手动把眼睛压扁，看渲染有没有变化
  const before = await ev(`document.querySelector('#memberList .av svg .eyes').getBoundingClientRect().height`)
  await ev(`document.querySelectorAll('#memberList .av svg .eyes, .msg .head .av svg .eyes').forEach(g => g.setAttribute('transform', 'translate(0 29) scale(1 0.08) translate(0 -29)'))`)
  await new Promise(r => setTimeout(r, 350))
  const after = await ev(`document.querySelector('#memberList .av svg .eyes').getBoundingClientRect().height`)
  console.log('手动闭眼：' + before.toFixed(1) + ' → ' + after.toFixed(1) + '  (比值 ' + (after / before).toFixed(3) + ')')

  // 拍一张闭眼的样子
  const box = await ev(`(() => { const r = document.querySelector('#memberList').getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: 120, scale: 2 } })()`)
  await shot('blink-closed.png', box)

  await ev(`document.querySelectorAll('.av svg .eyes').forEach(g => g.removeAttribute('transform'))`)
  await new Promise(r => setTimeout(r, 350))
  await shot('blink-open.png', box)
  console.log('📸 blink-closed.png / blink-open.png')

  // 2) 等一轮自动眨眼，看 transform 属性有没有被 JS 设上
  console.log('\n等 8 秒，看自动眨眼有没有触发…')
  let seen = false
  for (let i = 0; i < 40; i++) {
    const has = await ev(`!!document.querySelector('.av svg .eyes[transform]')`)
    if (has) { seen = true; console.log('  第 ' + (i * 0.2).toFixed(1) + ' 秒抓到了眨眼'); break }
    await new Promise(r => setTimeout(r, 200))
  }
  if (!seen) console.log('  8 秒内没抓到（周期 4.2~6.6 秒，可能刚好错过）')
  ws.close()
})().catch(e => { console.error(e.message); process.exit(1) })