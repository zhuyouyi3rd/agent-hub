'use strict'
/**
 * 工作流可靠性端到端验证（需要 scripts/flow-mock-server.js 在 8799 端口运行）：
 * 失败 → 续跑 → 单节点重跑 → 画布内 ask_user → 画布内命令确认 → 最大步数 → 重载持久化
 * 临时加一个标准权限的测试成员，最后还原配置并清空测试画布。
 */
const fs = require('fs')
const path = require('path')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const LOG = path.join(__dirname, 'flow-mock-log.jsonl')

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
  const waitFor = async (expr, label, timeout = 40000) => {
    const started = Date.now()
    while (Date.now() - started < timeout) {
      try {
        if (await ev(expr)) return
      } catch {}
      await sleep(250)
    }
    throw new Error('等待超时: ' + label)
  }
  const readLog = () => {
    if (!fs.existsSync(LOG)) return []
    return fs.readFileSync(LOG, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l))
  }
  const latestRun = async () => JSON.parse(await ev(`JSON.stringify(state.flowRuns[0] || null)`))
  const check = (cond, label, extra) => {
    if (cond) console.log('✅', label)
    else throw new Error('❌ ' + label + (extra ? ' :: ' + extra : ''))
  }
  const clickRun = () => ev(`document.querySelector('#flowRun').click()`)
  const clickResume = () => ev(`document.querySelector('#flowResume').click()`)
  const waitIdle = (extra, label) => waitFor(`!state.flowRunning && ${extra}`, label)
  const setPrompt = async (nodeId, text) => {
    await ev(`(() => {
      const node = state.flow.nodes.find(n => n.id === ${JSON.stringify(nodeId)})
      const el = document.querySelector('#flowNodes .fnode[data-id="' + node.id + '"] .fprompt')
      el.value = ${JSON.stringify(text)}
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    })()`)
    await sleep(250)
  }
  const setMaxSteps = async (nodeId, value) => {
    await ev(`(() => {
      const node = state.flow.nodes.find(n => n.id === ${JSON.stringify(nodeId)})
      const el = document.querySelector('#flowNodes .fnode[data-id="' + node.id + '"] .fmaxsteps')
      el.value = ${JSON.stringify(String(value))}
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    })()`)
    await sleep(250)
  }

  let original = null

  const cleanup = async () => {
    try { await ev('window.hub.flowStop()') } catch {}
    for (let i = 0; i < 20; i++) {
      let running = false
      try { running = await ev('state.flowRunning') } catch { break }
      if (!running) break
      await sleep(250)
    }
    try {
      await ev(`(async () => {
        state.flow.nodes = []
        state.flow.edges = []
        removeFlowAsksWith(() => true)
        state.flowRunsOpen = false
        if (state.flowOpen) { renderCanvas(); renderFlowAsk() }
        renderFlowList()
        await saveFlowNow()
        return true
      })()`)
    } catch (err) { console.error('清空画布失败:', err.message) }
    if (original) {
      try {
        const names = await ev(`(async () => {
          const r = await window.hub.saveConfig(JSON.parse(${JSON.stringify(original)}))
          state.cfg = r.config
          applyState(r.state)
          renderAll()
          renderFlowList()
          return state.roster.map(a => a.name)
        })()`)
        console.log('成员已还原:', names)
      } catch (err) { console.error('还原配置失败:', err.message) }
    }
  }

  try {
    original = await ev(`JSON.stringify(state.cfg)`)

    await ev(`(async () => {
      const cfg = JSON.parse(JSON.stringify(state.cfg))
      cfg.providers = (cfg.providers || []).filter(p => p.id !== 'p-flowtest')
      cfg.agents = (cfg.agents || []).filter(a => a.id !== 'a-flowtest')
      cfg.providers.push({ id: 'p-flowtest', name: '流程测试通道', baseUrl: 'http://127.0.0.1:8799/v1', apiKey: '', models: ['flowtest'], imageModel: '', enableSearch: false })
      cfg.agents.push({ id: 'a-flowtest', name: '流程测试AI', color: '#8b7bff', providerId: 'p-flowtest', model: 'flowtest', permission: 'standard', system: '' })
      const r = await window.hub.saveConfig(cfg)
      state.cfg = r.config
      applyState(r.state)
      renderAll()
      return state.roster.map(a => a.name)
    })()`)
    console.log('临时成员已加入:', await ev(`state.roster.map(a => a.name)`))

    await ev(`(async () => {
      if (!state.flowOpen) openCanvas()
      if (state.flowRunsOpen) toggleFlowRuns(false)
      state.flow.nodes = []
      state.flow.edges = []
      renderCanvas()
      renderFlowList()
      await saveFlowNow()
      return true
    })()`)
    await sleep(400)
    const baseRuns = await ev(`state.flowRuns.length`)
    console.log('起始运行记录数:', baseRuns)

    await ev(`document.querySelector('#flowAddNode').click(); document.querySelector('#flowAddNode').click()`)
    await sleep(250)
    const ids = JSON.parse(await ev(`JSON.stringify(state.flow.nodes.map(n => n.id))`))
    const id1 = ids[0], id2 = ids[1]
    await ev(`(() => {
      const [a, b] = state.flow.nodes
      a.title = '节点 1'
      a.prompt = '第一步：先做甲'
      a.agentId = 'a-flowtest'
      b.title = '节点 2'
      b.prompt = '第二步：[fail-once:K2] 合并上游结果'
      b.agentId = 'a-flowtest'
      b.onError = 'stop'; b.retries = 1; b.timeoutSec = 0; b.maxSteps = 0
      state.flow.edges = [{ from: a.id, to: b.id }]
      renderFlowList()
      renderCanvas()
      return true
    })()`)
    await ev(`saveFlowNow()`)
    await sleep(350)
    check(await ev(`document.querySelectorAll('.fadv').length`) === 2, '节点渲染出了高级设置区')
    check(await ev(`document.querySelectorAll('.fadv-grid .fmaxsteps').length`) === 2, '节点高级设置包含最大步数输入')

    // 1) 第一次运行：节点 1 成功，节点 2 第一次失败
    fs.writeFileSync(LOG, '')
    await clickRun()
    await waitIdle(`state.flow.nodes[1].status === 'error' && state.flow.nodes[0].status === 'done' && state.flowRuns.length >= ${baseRuns + 1}`, '第一次运行失败')
    await sleep(800)
    check(!(await ev(`document.querySelector('#flowResume').hidden`)), '失败后出现「续跑」按钮')
    check((await ev(`state.flow.nodes[1].error`)).includes('模拟第一次失败'), '节点 2 显示失败原因', await ev(`state.flow.nodes[1].error`))
    check(readLog().length === 2, '第一次运行只请求了 2 次', readLog().length)

    await ev(`document.querySelector('#flowRunsBtn').click()`)
    await waitFor('state.flowRunsOpen === true', '打开运行记录')
    await sleep(600)
    check(await ev(`document.querySelector('#flowRunsList').children.length`) >= baseRuns + 1, '运行记录面板出现新记录')
    check((await ev(`document.querySelector('#flowRunsList').innerText`)).includes('失败'), '运行记录列表显示失败')
    check((await ev(`document.querySelector('#flowRunDetail').innerText`)).includes('模拟第一次失败'), '运行记录详情显示节点错误')
    await ev(`document.querySelector('#flowRunsClose').click()`)
    await sleep(200)

    // 2) 续跑：跳过节点 1，节点 2 再试一次成功
    await clickResume()
    await waitIdle(`state.flow.nodes.every(n => n.status === 'done') && !state.flow.nodes[1].error && state.flowRuns.length >= ${baseRuns + 2}`, '续跑成功')
    await sleep(800)
    let run = await latestRun()
    check(run && run.resume === true && run.status === 'done', '续跑产生一条 resume 记录')
    check(run.nodes[0].resumed === true && run.nodes[0].status === 'done', '续跑记录标注节点 1 沿用上次结果')
    check(run.nodes[1].status === 'done', '续跑记录里节点 2 完成')
    check(await ev(`document.querySelector('#flowResume').hidden`), '全部完成后续跑按钮隐藏')
    check(readLog().length === 3, '续跑只新增了一次节点 2 请求', readLog().length)
    check(readLog()[2].lastUser.includes('模拟产出：这一步已经完成。'), '续跑节点拿到了上游已完成的产出')

    // 3) 单节点重跑：只重跑叶子节点 2
    await ev(`(() => { const n = state.flow.nodes[1]; document.querySelector('#flowNodes .fnode[data-id="' + n.id + '"] .frun').click(); return true })()`)
    await waitIdle(`state.flow.nodes[1].status === 'done' && state.flowRuns.length >= ${baseRuns + 3}`, '单节点重跑完成')
    await sleep(800)
    run = await latestRun()
    check(run && run.mode === 'node' && run.nodes.length === 1 && run.nodes[0].nodeId === id2, '单节点重跑记录只包含节点 2')
    check(await ev(`state.flow.nodes[0].status === 'done'`), '节点 1 没有被重新执行')
    check(readLog().length === 4, '单节点重跑只新增了一次请求', readLog().length)

    // 4) 画布内 ask_user
    await setPrompt(id2, '第二步：[ask] 请求拍板')
    await waitFor(`state.flow.nodes[1].status === 'idle' && !document.querySelector('#flowResume').hidden`, 'ask 场景准备续跑')
    await clickResume()
    await waitFor('!!state.flowAsk', '画布内出现决策点')
    await sleep(200)
    const askText = await ev(`document.querySelector('#flowAsk').innerText`)
    check(askText.includes('需要拍板') && askText.includes('可以'), '画布内显示 ask_user 决策', askText)
    check(await ev(`!document.querySelector('#flowAsk').classList.contains('modal')`), '决策点不是弹窗')
    check(await ev(`state.flowOpen === true`), '等待决策时画布保持打开')
    await ev(`document.querySelector('#flowAsk [data-flow-opt]').click()`)
    await waitIdle(`state.flow.nodes[1].status === 'done' && !state.flowAsk && state.flowRuns.length >= ${baseRuns + 4}`, 'ask 后完成')
    await sleep(400)
    check((await ev(`[...document.querySelectorAll('#chat .card.decision')].pop()?.classList.contains('done')`)) === true, '对话里的决策卡片被联动标记完成')
    check(readLog().length === 6 && readLog()[5].toolCount === 1 && readLog()[5].tailTools.join('').includes('可以'), '决策答案确实送回了模型', JSON.stringify(readLog()[5]))

    // 5) 画布内命令确认
    await setPrompt(id2, '第二步：[cmd] 请求命令确认')
    await waitFor(`state.flow.nodes[1].status === 'idle' && !document.querySelector('#flowResume').hidden`, 'cmd 场景准备续跑')
    await clickResume()
    await waitFor('!!state.flowAsk', '画布内出现命令确认')
    await sleep(200)
    const confirmText = await ev(`document.querySelector('#flowAsk').innerText`)
    check(confirmText.includes('命令确认') && confirmText.includes('inline-confirm-ok'), '画布内显示命令确认', confirmText)
    await ev(`document.querySelector('#flowAsk [data-flow-allow="1"]').click()`)
    await waitIdle(`state.flow.nodes[1].status === 'done' && !state.flowAsk && state.flowRuns.length >= ${baseRuns + 5}`, '允许命令后完成')
    await sleep(400)
    check((await ev(`[...document.querySelectorAll('#chat .card.confirm')].pop()?.classList.contains('done')`)) === true, '对话里的命令卡片被联动标记完成')
    check(readLog().length === 8 && readLog()[7].toolCount === 1 && readLog()[7].tailTools.join('').includes('inline-confirm-ok'), '命令确实执行并回传了结果', JSON.stringify(readLog()[7]))

    // 6) 节点最大步数
    await setPrompt(id2, '第二步：[loop] 测试最大步数')
    await setMaxSteps(id2, 1)
    await waitFor(`state.flow.nodes[1].status === 'idle' && state.flow.nodes[1].maxSteps === 1 && !document.querySelector('#flowResume').hidden`, '最大步数场景准备续跑')
    check(await ev(`document.querySelectorAll('.fadv summary')[1].innerText.includes('1步')`), '高级设置摘要显示最大步数')
    await clickResume()
    await waitIdle(`state.flow.nodes[1].status === 'error' && state.flowRuns.length >= ${baseRuns + 6}`, '最大步数触发的失败')
    await sleep(400)
    check((await ev(`state.flow.nodes[1].error`)).includes('最大步数'), '最大步数用完后节点报错', await ev(`state.flow.nodes[1].error`))
    check(readLog().length === 9, '最大步数场景只发起了一次模型请求', readLog().length)
    run = await latestRun()
    check(run && run.status === 'error', '最大步数失败写入运行记录')
    check(!(await ev(`document.querySelector('#flowResume').hidden`)), '失败后「续跑」按钮仍可用')

    // 7) 重载后节点结果与运行记录持久化
    await sleep(900)
    await send('Page.reload')
    await waitFor(`typeof state !== 'undefined' && state.flow && state.flow.nodes.length === 2 && state.flowRuns.length >= ${baseRuns + 6}`, '重载后恢复画布与运行记录', 30000)
    check(await ev(`state.flow.nodes[0].status === 'done' && state.flow.nodes[1].status === 'error'`), '重载后节点结果仍在')
    check(await ev(`state.flow.nodes[1].maxSteps === 1`), '重载后节点高级设置仍在')
    await ev(`document.querySelector('#flowEntry').click()`)
    await waitFor('state.flowOpen === true', '重载后打开画布')
    await sleep(300)
    check(!(await ev(`document.querySelector('#flowResume').hidden`)), '重载后仍可续跑')
    await ev(`document.querySelector('#flowRunsBtn').click()`)
    await waitFor('state.flowRunsOpen === true', '重载后打开运行记录')
    await sleep(600)
    check(await ev(`document.querySelector('#flowRunsList').children.length`) >= baseRuns + 6, '重载后运行记录仍在')
    const persisted = await latestRun()
    check(persisted && persisted.status === 'error' && persisted.nodes && persisted.nodes.length === 2, '重载后最新运行记录可读', JSON.stringify(persisted && { status: persisted.status, nodes: persisted.nodes && persisted.nodes.length }))
    console.log('\n全部通过')
  } catch (err) {
    console.error('失败:', err.message)
    process.exitCode = 1
  } finally {
    await cleanup()
    try { ws.close() } catch {}
  }
})().catch(e => { console.error(e); process.exit(1) })
