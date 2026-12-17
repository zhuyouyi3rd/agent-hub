'use strict'
/** 临时/开发用：node cdp-eval.js "<表达式>"，连当前主界面求值并打印 */
const expr = process.argv.slice(2).join(' ')
;(async () => {
  const list = await (await fetch('http://127.0.0.1:9222/json/list')).json()
  const p = list.find(t => t.type === 'page' && /index\.html/.test(t.url))
  if (!p) throw new Error('没有主界面页面')
  const ws = new WebSocket(p.webSocketDebuggerUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  let id = 0
  const pending = new Map()
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data)
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id); pending.delete(m.id)
      m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result)
    }
  }
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const mid = ++id; pending.set(mid, { resolve, reject }); ws.send(JSON.stringify({ id: mid, method, params }))
  })
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) {
    console.error('EXC:', r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    process.exit(1)
  }
  const v = r.result?.value
  if (typeof v === 'string') console.log(v)
  else console.log(JSON.stringify(v, null, 2))
  ws.close()
})().catch(err => { console.error(err.message || err); process.exit(1) })
