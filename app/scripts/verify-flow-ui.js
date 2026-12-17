'use strict'
const fs = require('fs')
const path = require('path')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const OUT = path.join(__dirname, '..', '..', 'shots')

async function page() {
  const list = await (await fetch('http://127.0.0.1:9222/json/list')).json()
  const p = list.find(t => t.type === 'page' && /index\.html/.test(t.url))
  if (!p) throw new Error('没有主界面页面')
  return p
}

;(async () => {
  const p = await page()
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
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.data, 'base64'))
    console.log('📸', name)
  }

  await sleep(600)
  console.log('侧栏画布入口:', await ev(`!!document.querySelector('#flowEntry')`))
  console.log('侧栏顺序:', await ev(`[...document.querySelectorAll('#members .sec-title')].map(e => e.textContent.trim())`))

  // 进入画布
  await ev(`document.querySelector('#flowEntry').click()`)
  await sleep(300)
  console.log('画布可见:', await ev(`!document.querySelector('#canvasWrap').hidden`))
  console.log('弹窗式?:', await ev(`document.querySelector('#canvasWrap').classList.contains('modal')`))
  console.log('输入框隐藏:', await ev(`getComputedStyle(document.querySelector('#composer')).display === 'none'`))
  console.log('按钮:', await ev(`[...document.querySelectorAll('#flowBar button')].map(b => b.textContent.trim() + (b.hidden ? '(hidden)' : ''))`))

  // 添加两个节点
  await ev(`document.querySelector('#flowAddNode').click(); document.querySelector('#flowAddNode').click()`)
  await sleep(200)
  console.log('节点数:', await ev(`document.querySelectorAll('.fnode').length`))

  // 填任务
  await ev(`(() => {
    const nodes = [...document.querySelectorAll('.fnode')]
    const ps = nodes.map(n => n.querySelector('.fprompt'))
    ps[0].value = '第一步：列出三个候选方案'
    ps[0].dispatchEvent(new Event('input', { bubbles: true }))
    ps[1].value = '第二步：把上游方案合并成最终建议'
    ps[1].dispatchEvent(new Event('input', { bubbles: true }))
    return nodes.length
  })()`)

  // 用鼠标事件连通口 1 → 节点 2
  const link = await ev(`(() => {
    const nodes = [...document.querySelectorAll('.fnode')]
    const from = nodes[0].querySelector('.fport.out')
    const to = nodes[1].querySelector('.fport.in')
    const fr = from.getBoundingClientRect()
    const tr = to.getBoundingClientRect()
    from.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: fr.left + fr.width / 2, clientY: fr.top + fr.height / 2 }))
    document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: tr.left + tr.width / 2, clientY: tr.top + tr.height / 2 }))
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: tr.left + tr.width / 2, clientY: tr.top + tr.height / 2 }))
    return { edges: state.flow.edges, paths: document.querySelectorAll('#flowEdges .fedge').length }
  })()`)
  console.log('通路:', JSON.stringify(link))
  await sleep(400)

  await shot('flow-ui.png')

  // 持久化 + 重新读取
  await ev(`saveFlowNow()`)
  await sleep(300)
  console.log('数据库读回:', await ev(`window.hub.flowGet(state.flow.id).then(r => JSON.stringify({ n: r.canvas?.nodes?.length, e: r.canvas?.edges?.length, prompts: r.canvas?.nodes?.map(n => n.prompt) }))`))
  console.log('flowList 文案:', await ev(`document.querySelector('#flowEntry').textContent.replace(/\\s+/g, ' ').trim()`))

  // 模拟重新载入：把节点状态清掉后重读
  await ev(`(() => { const id = state.flow.id; state.flow.nodes = []; state.flow.edges = []; return loadFlow(id) })()`)
  await sleep(300)
  console.log('重新载入后节点数:', await ev(`document.querySelectorAll('.fnode').length`))
  console.log('重新载入后通路数:', await ev(`document.querySelectorAll('#flowEdges .fedge').length`))

  // 清理测试画布
  await ev(`(async () => { state.flow.nodes = []; state.flow.edges = []; renderCanvas(); renderFlowList(); await saveFlowNow() })()`)
  await sleep(300)
  console.log('清理后:', await ev(`document.querySelector('#flowStats').textContent`))

  ws.close()
})().catch(e => { console.error('失败:', e.message); process.exit(1) })
