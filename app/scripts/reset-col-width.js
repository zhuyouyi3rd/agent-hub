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

  console.log('清之前:', await ev(`JSON.stringify({ left: localStorage.getItem('hub-col-left'), right: localStorage.getItem('hub-col-right'), wl: getComputedStyle(document.documentElement).getPropertyValue('--wl'), actual: Math.round(document.querySelector('#members').getBoundingClientRect().width) })`))

  await ev(`localStorage.removeItem('hub-col-left'); localStorage.removeItem('hub-col-right'); document.documentElement.style.removeProperty('--wl'); document.documentElement.style.removeProperty('--wr'); location.reload()`)
  await new Promise(r => setTimeout(r, 3500))

  console.log('清之后:', await ev(`JSON.stringify({ actual: Math.round(document.querySelector('#members').getBoundingClientRect().width), nm: Math.round(document.querySelector('#memberList .member .nm').getBoundingClientRect().width), full: document.querySelectorAll('#memberList .member .nm')[1]?.textContent })`))
  ws.close()
})().catch(e => { console.error(e.message); process.exit(1) })