'use strict'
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

  // 把动画时间钉在 95%（正在闭眼）和 0%（睁眼）两个位置，直接读矩阵
  console.log(await ev(`(() => {
    const g = document.querySelector('#memberList .av svg .eyes')
    const a = g.getAnimations()[0]
    a.pause()
    const out = []
    for (const pct of [0, 50, 93, 95, 96]) {
      a.currentTime = 5400 * pct / 100
      const m = getComputedStyle(g).transform
      out.push('  ' + pct + '%  →  ' + m)
    }
    a.play()
    return out.join('\\n')
  })()`))

  // 顺便把渲染后的眼睛高度量一下
  console.log(await ev(`(() => {
    const g = document.querySelector('#memberList .av svg .eyes')
    const a = g.getAnimations()[0]
    a.pause()
    a.currentTime = 0
    const openH = g.getBoundingClientRect().height
    a.currentTime = 5400 * 0.95
    const shutH = g.getBoundingClientRect().height
    a.play()
    return '睁眼高度=' + openH.toFixed(1) + '  闭眼高度=' + shutH.toFixed(1) + '  比值=' + (shutH / openH).toFixed(3)
  })()`))
  ws.close()
})().catch(e => { console.error(e.message); process.exit(1) })