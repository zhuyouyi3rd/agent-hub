'use strict'
const fs = require('fs')
const path = require('path')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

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
  const box = async (sel) => ev(`(() => {
    const e = document.querySelector('${sel}')
    if (!e) return 'not found'
    const r = e.getBoundingClientRect()
    return Math.round(r.left) + ' → ' + Math.round(r.right) + '  (宽 ' + Math.round(r.width) + ')'
  })()`)

  console.log('chat      ', await box('#chat'))
  console.log('targetBar ', await box('#targetBar'))
  console.log('inputRow  ', await box('#inputRow'))
  console.log('input     ', await box('#input'))
  console.log('btnComputer', await box('#btnComputer'))
  console.log('主色     ', await ev(`document.documentElement.dataset.accent`))
  console.log('明暗     ', await ev(`document.documentElement.dataset.theme`))
  console.log('左栏底色 ', await ev(`getComputedStyle(document.querySelector('#members')).backgroundColor`))
  console.log('中栏底色 ', await ev(`getComputedStyle(document.querySelector('#chatWrap')).backgroundColor`))

  const r = await send('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(path.join(__dirname, '..', '..', 'shots', 'layout-check.png'), Buffer.from(r.data, 'base64'))
  console.log('📸 layout-check.png')
  ws.close()
})().catch(e => { console.error('失败:', e.message); process.exit(1) })