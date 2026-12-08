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

  console.log('采样 9 秒内眼睛组 transform 的变化：')
  const seen = new Set()
  for (let i = 0; i < 45; i++) {
    const t = await ev(`(() => { const g = document.querySelector('#memberList .av svg .eyes'); return g ? (g.getAttribute('transform') || '(无)') : 'none' })()`)
    if (!seen.has(t)) {
      seen.add(t)
      console.log('  ' + t)
    }
    await new Promise(r => setTimeout(r, 200))
  }
  console.log('共出现 ' + seen.size + ' 种姿态')

  // 三个方向各拍一张
  const box = await ev(`(() => { const r = document.querySelector('#memberList').getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: 110, scale: 3 } })()`)
  const poses = [['左看', 'translate(-2.5 0)'], ['右看', 'translate(2.5 0)'], ['上看', 'translate(0 -1.9)']]
  for (const [name, tf] of poses) {
    await ev(`document.querySelectorAll('#memberList .av svg .eyes').forEach(g => g.setAttribute('transform', '${tf}'))`)
    await new Promise(r => setTimeout(r, 260))
    const r = await send('Page.captureScreenshot', { format: 'png', clip: box })
    fs.writeFileSync(path.join(__dirname, '..', '..', 'shots', 'look-' + name + '.png'), Buffer.from(r.data, 'base64'))
  }
  console.log('📸 look-左看.png / look-右看.png / look-上看.png')
  ws.close()
})().catch(e => { console.error(e.message); process.exit(1) })