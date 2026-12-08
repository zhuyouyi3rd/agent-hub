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
    const i = document.querySelector('#input')
    const r = i.getBoundingClientRect()
    const cs = getComputedStyle(i)
    const row = document.querySelector('#inputRow').getBoundingClientRect()
    const comp = document.querySelector('#composer').getBoundingClientRect()
    return [
      'input   rect h=' + Math.round(r.height) + '  computed height=' + cs.height + '  box=' + cs.boxSizing,
      'inputRow rect h=' + Math.round(row.height),
      'composer rect h=' + Math.round(comp.height),
      'input rows=' + i.getAttribute('rows') + '  scrollHeight=' + i.scrollHeight,
      'input 内联 style=' + JSON.stringify(i.getAttribute('style'))
    ].join('\\n')
  })()`))

  console.log('\n--- 试着强制设成 46 看会不会好 ---')
  await ev(`document.querySelector('#input').style.height = '46px'`)
  await new Promise(r => setTimeout(r, 300))
  console.log(await ev(`(() => {
    const i = document.querySelector('#input').getBoundingClientRect()
    const t = document.querySelector('#targetBar').getBoundingClientRect()
    const c = document.querySelector('#composer').getBoundingClientRect()
    return 'input h=' + Math.round(i.height) + '  targetBar top=' + Math.round(t.top) + '  composer top=' + Math.round(c.top) + ' h=' + Math.round(c.height)
  })()`))
  ws.close()
})().catch(e => { console.error(e.message); process.exit(1) })