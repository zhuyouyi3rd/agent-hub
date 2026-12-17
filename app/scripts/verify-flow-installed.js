'use strict'
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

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
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result || m.error); pending.delete(m.id) }
  }
  const send = (method, params = {}) => new Promise(res => {
    const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params }))
  })
  const ev = async (x) => {
    const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || ''))
    return r.result?.value
  }

  await sleep(800)
  console.log('flowGet API:', await ev(`typeof window.hub.flowGet`))
  console.log('flowRuns API:', await ev(`typeof window.hub.flowRuns`))
  console.log('flowRunSave API:', await ev(`typeof window.hub.flowRunSave`))
  console.log('侧栏画布入口:', await ev(`document.querySelector('#flowEntry')?.textContent.replace(/\\s+/g, ' ').trim()`))
  await ev(`document.querySelector('#flowEntry').click()`)
  await sleep(300)
  console.log('画布已打开:', await ev(`!document.querySelector('#canvasWrap').hidden`))
  console.log('是弹窗吗:', await ev(`document.querySelector('#canvasWrap').classList.contains('modal')`))
  console.log('画布按钮:', await ev(`[...document.querySelectorAll('#flowBar button')].map(b => b.textContent.trim())`))
  console.log('空画布提示:', await ev(`document.querySelector('.flow-empty')?.textContent`))
  console.log('续跑按钮隐藏:', await ev(`document.querySelector('#flowResume').hidden`))
  console.log('内联确认区隐藏:', await ev(`document.querySelector('#flowAsk').hidden`))
  await ev(`document.querySelector('#flowRunsBtn').click()`)
  await sleep(500)
  console.log('运行记录面板打开:', await ev(`!document.querySelector('#flowRuns').hidden`))
  console.log('运行记录列表:', await ev(`document.querySelector('#flowRunsList')?.innerText.replace(/\\s+/g, ' ').trim()`))
  console.log('内存中的运行记录数:', await ev(`state.flowRuns.length`))
  await ev(`document.querySelector('#flowRunsClose').click()`)
  await sleep(250)
  console.log('运行记录面板收起:', await ev(`document.querySelector('#flowRuns').hidden`))
  console.log('输入框隐藏:', await ev(`getComputedStyle(document.querySelector('#composer')).display === 'none'`))
  console.log('当前节点数:', await ev(`document.querySelectorAll('.fnode').length`))
  await ev(`document.querySelector('#flowBack').click()`)
  await sleep(250)
  console.log('已返回对话:', await ev(`document.querySelector('#canvasWrap').hidden && !document.querySelector('#chatWrap').hidden`))

  ws.close()
})().catch(e => { console.error('失败:', e.message); process.exit(1) })
