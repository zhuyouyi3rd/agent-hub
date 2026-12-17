'use strict'
/**
 * 工作流画布端到端验证（需要一个本地假服务 scripts/flow-mock-server.js）。
 * 自动临时加一个「流程测试AI」成员，跑完两个节点后清理，配置还原。
 */
const fs = require('fs')
const path = require('path')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const LOG = path.join(__dirname, 'flow-mock-log.jsonl')
const SHOT = path.join(__dirname, '..', '..', 'shots', 'flow-run.png')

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

  let original = null
  let changed = false

  try {
    original = await ev(`JSON.stringify(state.cfg)`)

    // 临时加入一个指向本地假服务的成员
    await ev(`(async () => {
      const cfg = JSON.parse(JSON.stringify(state.cfg))
      cfg.providers = (cfg.providers || []).filter(p => p.id !== 'p-flowtest')
      cfg.agents = (cfg.agents || []).filter(a => a.id !== 'a-flowtest')
      cfg.providers.push({ id: 'p-flowtest', name: '流程测试通道', baseUrl: 'http://127.0.0.1:8799/v1', apiKey: '', models: ['flowtest'], imageModel: '', enableSearch: false })
      cfg.agents.push({ id: 'a-flowtest', name: '流程测试AI', color: '#8b7bff', providerId: 'p-flowtest', model: 'flowtest', permission: 'full', system: '' })
      const r = await window.hub.saveConfig(cfg)
      state.cfg = r.config
      applyState(r.state)
      renderAll()
      return state.roster.map(a => a.name)
    })()`)
    changed = true
    console.log('成员:', await ev(`state.roster.map(a => a.name)`))

    // 保证画布是打开的，并把现有两个节点改到这个测试成员
    await ev(`(() => {
      if (!state.flowOpen) openCanvas()
      if (!state.flow.nodes.length) {
        state.flow.nodes = [
          { id: 'n-test-1', title: '节点 1', prompt: '第一步：列出三个候选方案', agentId: 'a-flowtest', x: 60, y: 60, status: 'idle', output: '', error: '' },
          { id: 'n-test-2', title: '节点 2', prompt: '第二步：把上游方案合并成最终建议', agentId: 'a-flowtest', x: 340, y: 60, status: 'idle', output: '', error: '' }
        ]
        state.flow.edges = [{ from: 'n-test-1', to: 'n-test-2' }]
      } else {
        state.flow.nodes[0].title = '节点 1'
        state.flow.nodes[0].prompt = '第一步：列出三个候选方案'
        state.flow.nodes[0].agentId = 'a-flowtest'
        state.flow.nodes[1].title = '节点 2'
        state.flow.nodes[1].prompt = '第二步：把上游方案合并成最终建议'
        state.flow.nodes[1].agentId = 'a-flowtest'
        state.flow.edges = [{ from: state.flow.nodes[0].id, to: state.flow.nodes[1].id }]
      }
      renderFlowList()
      renderCanvas()
      return state.flow.nodes.map(n => n.id)
    })()`)
    await ev(`saveFlowNow()`)
    await sleep(300)

    fs.writeFileSync(LOG, '')
    await ev(`document.querySelector('#flowRun').click()`)
    console.log('已点击运行，等待完成…')

    let done = false
    for (let i = 0; i < 120; i++) {
      await sleep(300)
      const snap = await ev(`JSON.stringify({
        running: state.flowRunning,
        nodes: state.flow.nodes.map(n => ({ status: n.status, output: n.output, error: n.error }))
      })`)
      const s = JSON.parse(snap)
      if (!s.running && s.nodes.length && s.nodes.every(n => n.status === 'done')) { done = true; console.log('运行结束:', snap); break }
      if (!s.running && s.nodes.some(n => n.status === 'error')) { console.log('运行出错:', snap); break }
    }
    if (!done) throw new Error('工作流没有在预期时间内完成')

    const runSnap = await ev(`JSON.stringify({
      nodes: state.flow.nodes.map(n => ({ title: n.title, status: n.status, output: n.output, error: n.error })),
      stats: document.querySelector('#flowStats').textContent,
      list: document.querySelector('#flowEntry').textContent.replace(/\\s+/g, ' ').trim(),
      runningHidden: document.querySelector('#flowRun').hidden === false,
      stopHidden: document.querySelector('#flowStop').hidden
    })`)
    console.log('画布状态:', runSnap)

    const rows = fs.readFileSync(LOG, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l))
    console.log('假服务收到的请求数:', rows.length)
    rows.forEach((r, i) => console.log(`--- 请求 ${i + 1} ---\n${r.lastUser}`))
    const second = rows[1]?.lastUser || ''
    if (!second.includes('模拟产出：这一步已经完成。')) throw new Error('下游节点的任务里没有包含上游产出')
    if (!second.includes('节点 1')) throw new Error('下游节点的任务里没有标注上游节点名')

    const r = await send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(SHOT, Buffer.from(r.data, 'base64'))
    console.log('📸 flow-run.png')
  } finally {
    // 清理：清空画布 + 还原临时成员
    try { await ev(`(async () => { state.flow.nodes = []; state.flow.edges = []; if (state.flowOpen) renderCanvas(); renderFlowList(); await saveFlowNow() })()`) } catch {}
    if (original) {
      try {
        await ev(`(async () => {
          const r = await window.hub.saveConfig(JSON.parse(${JSON.stringify(original)}))
          state.cfg = r.config
          applyState(r.state)
          renderAll()
          renderFlowList()
          return state.roster.map(a => a.name)
        })()`)
        console.log('成员已还原:', await ev(`state.roster.map(a => a.name)`))
      } catch (err) {
        console.error('还原配置失败:', err.message)
      }
    }
    ws.close()
  }
})().catch(e => { console.error('失败:', e.message); process.exit(1) })
