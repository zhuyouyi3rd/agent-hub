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

  console.log(await ev(`(() => {
    const m = document.querySelector('#memberList .member')
    if (!m) return '没有成员行'
    const r = m.getBoundingClientRect()
    const rows = ['member 宽=' + Math.round(r.width)]
    m.childNodes.forEach(n => {
      if (n.nodeType !== 1) return
      const c = n.getBoundingClientRect()
      rows.push('  ' + (n.className || n.tagName) + '  w=' + Math.round(c.width) + ' x=' + Math.round(c.left))
    })
    const nm = m.querySelector('.nm')
    rows.push('nm scrollWidth=' + nm.scrollWidth + ' clientWidth=' + nm.clientWidth)
    rows.push('nm 文本=' + nm.textContent)
    return rows.join('\\n')
  })()`))
  ws.close()
})().catch(e => { console.error(e.message); process.exit(1) })