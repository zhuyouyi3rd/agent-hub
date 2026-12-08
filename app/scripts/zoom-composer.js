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

  // 底部区域的位置
  const box = await ev(`(() => {
    const r = document.querySelector('#composer').getBoundingClientRect()
    return { x: r.left, y: r.top, w: r.width, h: r.height }
  })()`)
  console.log('composer:', JSON.stringify(box))

  // 各子元素的实际情况
  console.log(await ev(`(() => {
    const out = []
    document.querySelectorAll('#targetBar > *, #inputRow > *').forEach(e => {
      const r = e.getBoundingClientRect()
      const cs = getComputedStyle(e)
      out.push(e.id || e.className || e.tagName, 
        'x=' + Math.round(r.left) + ' w=' + Math.round(r.width) + ' h=' + Math.round(r.height),
        'bg=' + cs.backgroundColor, 'color=' + cs.color, 'disp=' + cs.display)
    })
    return out.join('\\n')
  })()`))

  const r = await send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: box.x, y: box.y, width: box.w, height: box.h, scale: 2 }
  })
  fs.writeFileSync(path.join(__dirname, '..', '..', 'shots', 'composer-zoom.png'), Buffer.from(r.data, 'base64'))
  console.log('📸 composer-zoom.png')
  ws.close()
})().catch(e => { console.error('失败:', e.message); process.exit(1) })