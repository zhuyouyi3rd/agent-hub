'use strict'
const fs = require('fs')
const path = require('path')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const OUT = path.join(__dirname, '..', '..', 'shots')

;(async () => {
  const list = await (await fetch('http://127.0.0.1:9222/json/list')).json()
  const loginPage = list.find(t => t.type === 'page' && t.url.includes('login.html'))
  if (!loginPage) throw new Error('没有登录页')

  const ws = new WebSocket(loginPage.webSocketDebuggerUrl)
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

  console.log('点「本机」账号…')
  await ev(`document.querySelector('.user[data-id]')?.click()`)
  await sleep(4000)

  // 重新找页面（可能已经跳到 index.html）
  const after = await (await fetch('http://127.0.0.1:9222/json/list')).json()
  const pages = after.filter(t => t.type === 'page').map(t => t.url.split('/').pop())
  console.log('当前页面:', pages.join(', '))

  if (pages.includes('index.html')) {
    console.log('✅ 已进入主界面')
    const idx = after.find(t => t.type === 'page' && t.url.includes('index.html'))
    const ws2 = new WebSocket(idx.webSocketDebuggerUrl)
    await new Promise((res, rej) => { ws2.onopen = res; ws2.onerror = rej })
    let id2 = 0
    const p2 = new Map()
    ws2.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && p2.has(m.id)) { p2.get(m.id)(m.result); p2.delete(m.id) } }
    const send2 = (method, params = {}) => new Promise(res => { const n = ++id2; p2.set(n, res); ws2.send(JSON.stringify({ id: n, method, params })) })

    await sleep(2500)
    const info = await send2('Runtime.evaluate', {
      expression: `JSON.stringify({
        members: [...document.querySelectorAll('#memberList .member .nm')].map(e => e.textContent),
        ws: document.querySelector('#wsPath')?.textContent,
        msgCount: document.querySelectorAll('#chat .msg').length
      })`,
      returnByValue: true
    })
    console.log('主界面状态:', info.result?.value)

    const r = await send2('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(path.join(OUT, 'after-login.png'), Buffer.from(r.data, 'base64'))
    console.log('📸 after-login.png')
    ws2.close()
  } else {
    console.log('❌ 还停在登录页')
    console.log('错误提示:', await ev(`document.querySelector('.err')?.textContent`))
    const r = await send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(path.join(OUT, 'login-stuck.png'), Buffer.from(r.data, 'base64'))
  }
  ws.close()
})().catch(e => { console.error('失败:', e.message); process.exit(1) })