'use strict'
const fs = require('fs')
const path = require('path')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const OUT = path.join(__dirname, '..', '..', 'shots')

async function connect(match = 'login.html') {
  const list = await (await fetch('http://127.0.0.1:9222/json/list')).json()
  const page = list.find(t => t.type === 'page' && t.url.includes(match))
  if (!page) throw new Error('找不到页面 ' + match)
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
  const shot = async (name, clip) => {
    const r = await send('Page.captureScreenshot', clip ? { format: 'png', clip } : { format: 'png' })
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.data, 'base64'))
    console.log('  📸', name)
  }
  return { ws, send, ev, shot }
}

;(async () => {
  const { ev, shot, ws } = await connect('login.html')

  console.log('① 账号列表:', await ev(`JSON.stringify(window.hub.login.list ? 'api ok' : 'no api')`))
  const users = await ev(`(async () => JSON.stringify(await window.hub.login.list()))()`)
  console.log('   现有账号:', users)

  await sleep(600)
  await shot('login-page.png')

  // 新建一个账号（不设密码，走最快路径）
  console.log('\n② 新建账号「测试员」')
  console.log('   ' + await ev(`(async () => { const r = await window.hub.login.create({ name: '测试员', password: '' }); return JSON.stringify(r) })()`))

  await sleep(500)
  await shot('login-page-2.png')
  console.log('③ 账号数:', await ev(`(async () => (await window.hub.login.list()).length)()`))
  ws.close()
})().catch(e => { console.error('失败:', e.message); process.exit(1) })