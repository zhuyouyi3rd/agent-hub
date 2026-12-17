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

  // 重新载入，应用刚才的统计刷新修复
  await send('Page.reload')
  await sleep(1800)
  for (let i = 0; i < 20; i++) {
    const ready = await ev(`typeof state !== 'undefined' && !!document.querySelector('#flowList')`)
    if (ready) break
    await sleep(300)
  }

  await ev(`document.querySelector('#flowEntry').click()`)
  await sleep(200)
  await ev(`document.querySelector('#flowAddNode').click(); document.querySelector('#flowAddNode').click()`)
  await sleep(200)
  await ev(`(() => {
    const nodes = [...document.querySelectorAll('.fnode')]
    nodes.forEach((n, i) => {
      const ta = n.querySelector('.fprompt')
      ta.value = '测试步骤 ' + (i + 1)
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const from = nodes[0].querySelector('.fport.out')
    const to = nodes[1].querySelector('.fport.in')
    const fr = from.getBoundingClientRect(), tr = to.getBoundingClientRect()
    from.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: fr.left + fr.width / 2, clientY: fr.top + fr.height / 2 }))
    document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: tr.left + tr.width / 2, clientY: tr.top + tr.height / 2 }))
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: tr.left + tr.width / 2, clientY: tr.top + tr.height / 2 }))
  })()`)
  await sleep(300)
  console.log('连线后统计:', await ev(`document.querySelector('#flowStats').textContent`))

  // 用真实鼠标点击通路中点
  const mids = await ev(`(() => {
    const ps = [...document.querySelectorAll('#flowEdges .fedge-hit')]
    return ps.map(p => {
      const pt = p.getPointAtLength(p.getTotalLength() / 2)
      const q = p.ownerSVGElement.createSVGPoint()
      q.x = pt.x; q.y = pt.y
      const r = q.matrixTransform(p.getScreenCTM())
      return { x: r.x, y: r.y }
    })
  })()`)
  console.log('通路中点:', JSON.stringify(mids))
  if (!mids.length) throw new Error('没有画出通路')
  const m = mids[0]
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: m.x, y: m.y, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: m.x, y: m.y, button: 'left', clickCount: 1 })
  await sleep(400)
  console.log('点击后通路数:', await ev(`state.flow.edges.length`))
  console.log('点击后统计:', await ev(`document.querySelector('#flowStats').textContent`))
  console.log('点击后侧栏:', await ev(`document.querySelector('#flowEntry').textContent.replace(/\\s+/g, ' ').trim()`))
  console.log('节点块数:', await ev(`document.querySelectorAll('.fnode').length`))

  // 清理
  await ev(`(async () => { state.flow.nodes = []; state.flow.edges = []; renderCanvas(); renderFlowList(); await saveFlowNow() })()`)
  await sleep(300)
  console.log('清理后:', await ev(`document.querySelector('#flowStats').textContent`))
  ws.close()
})().catch(e => { console.error('失败:', e.message); process.exit(1) })
