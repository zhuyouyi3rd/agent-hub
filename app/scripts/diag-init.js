'use strict'
;(async () => {
  const list = await (await fetch('http://127.0.0.1:9222/json/list')).json()
  const p = list.find(t => t.type === 'page' && t.url.includes('index.html'))
  const ws = new WebSocket(p.webSocketDebuggerUrl)
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
  let i = 0
  const pend = new Map()
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m.result); pend.delete(m.id) } }
  const send = (method, params = {}) => new Promise(r => { const n = ++i; pend.set(n, r); ws.send(JSON.stringify({ id: n, method, params })) })
  const ev = async x => (await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true })).result?.value

  console.log('init 顶层键:', await ev('(async()=>Object.keys(await window.hub.init()).join(","))()'))
  console.log('state 键  :', await ev('(async()=>Object.keys((await window.hub.init()).state).join(","))()'))
  console.log('agents    :', await ev('(async()=>{const s=(await window.hub.init()).state;return JSON.stringify((s.agents||[]).map(a=>a.id+" / "+a.name))})()'))
  console.log('workspace :', await ev('(async()=>{const s=(await window.hub.init()).state;return String(s.workspace)})()'))
  ws.close()
})().catch(e => { console.error(e.message); process.exit(1) })