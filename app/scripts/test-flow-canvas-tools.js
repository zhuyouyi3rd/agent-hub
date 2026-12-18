'use strict'
/**
 * 画布助手（AI 调画布）离线测试：
 * - 对话/工作流/只读权限下，工具列表是否正确
 * - 画布节点规范化、校验、自动排版
 * - 创建/修改/运行画布（用假 db 和假 runFlow，不联网）
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Runtime } = require('../src/main/runtime')
const canvasAssistant = require('../src/main/canvas-assistant')
const db = require('../src/main/db')
const llm = require('../src/main/llm')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-canvas-'))
const originalChat = llm.chat

function agent(id, extra = {}) {
  return {
    id, name: id, color: '#4aa8ff', providerId: 'p1', model: 'agent-model', permission: 'standard',
    status: 'idle', history: [], trail: [], inbox: [], snapshots: [], maxSteps: 6,
    _killed: false, _lastRunError: '', _limitError: '', _maxStepsHit: false, _handedOff: false,
    ...extra
  }
}

function makeRuntime(providers, agents, autoConfirm = false) {
  const events = []
  let rt
  rt = new Runtime((e) => {
    events.push(e)
    if (autoConfirm && e.type === 'confirm') {
      queueMicrotask(() => { try { rt.confirmAnswer(e.agentId, true) } catch {} })
    }
  })
  rt.persistEvent = () => {}
  rt.scheduleSave = () => {}
  rt.cfg = { providers, agents: [], temperature: 0.7, computerUse: false, maxSteps: 6 }
  rt.agents = new Map(agents.map(a => [a.id, a]))
  rt.workspace = tmp
  rt.rootWorkspace = tmp
  rt.activeWsId = 'ws-test'
  return { rt, events }
}

function toolNames(call) {
  return (call?.tools || []).map(t => t.function && t.function.name).filter(Boolean)
}

const small = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
const finalReply = () => ({ role: 'assistant', content: '完成', usage: small })

function makeFakeCanvasDb() {
  const store = new Map()
  let seq = 0
  const originals = {
    getCanvas: db.getCanvas,
    listCanvases: db.listCanvases,
    createCanvas: db.createCanvas,
    saveCanvas: db.saveCanvas
  }
  db.getCanvas = (id) => store.get(String(id)) || null
  db.listCanvases = (workspaceId) => [...store.values()]
    .filter(c => c.workspaceId === workspaceId)
    .map(c => ({
      id: c.id, name: c.name, workspaceId: c.workspaceId,
      nodeCount: (c.nodes || []).length, edgeCount: (c.edges || []).length,
      createdAt: c.createdAt, updatedAt: c.updatedAt
    }))
  db.createCanvas = ({ workspaceId, name, data }) => {
    const id = 'f-test-' + (++seq)
    const now = Date.now()
    const doc = { ...(data || {}), id, workspaceId, name, createdAt: now, updatedAt: now }
    store.set(id, doc)
    return JSON.parse(JSON.stringify(doc))
  }
  db.saveCanvas = (canvas) => {
    const old = store.get(canvas.id)
    if (!old) throw new Error('画布不存在')
    const doc = { ...canvas, id: canvas.id, workspaceId: old.workspaceId, updatedAt: Date.now() }
    store.set(canvas.id, doc)
    return JSON.parse(JSON.stringify(doc))
  }
  return { store, restore: () => Object.assign(db, originals) }
}

;(async () => {
  let failed = 0
  const ok = (cond, label, extra) => {
    if (cond) console.log('✅', label)
    else { failed++; console.error('❌', label, extra ?? '') }
  }
  let fake = null
  try {
    const providers = [{ id: 'p1', name: '测试通道', baseUrl: 'https://p1.test/v1', apiKey: 'test-only-key', models: ['agent-model'], enableSearch: false }]

    // ── 1. 工具在对话里可用，在只读/工作流节点里按规则收窄
    {
      const calls = []
      llm.chat = async (args) => { calls.push(args); return finalReply() }
      const { rt } = makeRuntime(providers, [agent('a1')])
      await rt.run(rt.agents.get('a1'), '看看画布', { origin: '看看画布' })
      const names = toolNames(calls[0])
      ok(names.includes('canvas_list') && names.includes('canvas_get') && names.includes('canvas_create') && names.includes('canvas_update') && names.includes('canvas_run'), '对话标准成员拿到完整画布工具', names)
    }
    {
      const calls = []
      llm.chat = async (args) => { calls.push(args); return finalReply() }
      const { rt } = makeRuntime(providers, [agent('a1', { permission: 'read' })])
      await rt.run(rt.agents.get('a1'), '看看画布', { origin: '看看画布' })
      const names = toolNames(calls[0])
      ok(names.includes('canvas_list') && names.includes('canvas_get') && !names.includes('canvas_create') && !names.includes('canvas_update') && !names.includes('canvas_run'), '只读成员只能查看画布', names)
    }
    {
      const calls = []
      llm.chat = async (args) => { calls.push(args); return finalReply() }
      const { rt, events } = makeRuntime(providers, [agent('a1')])
      await rt.runFlow({ id: 'f1', name: '流程', nodes: [{ id: 'n1', title: 'A', prompt: '做事', agentId: 'a1' }], edges: [] })
      const names = toolNames(calls[0])
      const context = events.find(e => e.type === 'flow_context')
      ok(names.length > 0 && !names.some(n => n.startsWith('canvas_')), '工作流节点里不提供画布工具', names)
      ok(!!context && context.flow?.id === 'f1' && context.transient === true, '运行前发出临时的 flow_context 画布快照', context && context.type)
      ok(!rt.logs.some(e => e.type === 'flow_context'), 'flow_context 不进入事件日志', rt.logs.length)
    }
    {
      const { rt } = makeRuntime(providers, [agent('a1')])
      const ctxRead = { permission: 'read', flow: false, provider: providers[0] }
      ok(rt.toolDeniedReason(ctxRead, 'canvas_create').includes('只读'), '只读权限在运行时拒绝画布写工具')
      const ctxFlow = { permission: 'standard', flow: true, provider: providers[0] }
      ok(rt.toolDeniedReason(ctxFlow, 'canvas_list').includes('工作流节点'), '工作流节点里运行时也拒绝画布工具')
    }

    // ── 2. 画布节点规范化 / 校验 / 自动排版
    {
      const old = {
        id: 'n1', title: '旧标题', type: 'agent', agentId: 'a1', prompt: '旧任务',
        providerId: 'p1', model: 'm1', permission: 'read', maxCalls: 3, x: 120, y: 90,
        status: 'done', output: '旧产出', pass: '旧传给下游', error: '', attempts: 2, elapsedMs: 50
      }
      const nodes = canvasAssistant._normalizeNodes([{ id: 'n1', title: '新标题' }], [old])
      ok(nodes[0].title === '新标题' && nodes[0].prompt === '旧任务' && nodes[0].agentId === 'a1', '修改节点时保留未提交的配置字段', nodes[0])
      ok(nodes[0].model === 'm1' && nodes[0].permission === 'read' && nodes[0].maxCalls === 3 && nodes[0].x === 120 && nodes[0].y === 90, '修改节点时保留通道/模型/权限/额度/坐标', nodes[0])
      ok(!('status' in nodes[0]) && !('output' in nodes[0]) && !('pass' in nodes[0]) && !('attempts' in nodes[0]), '修改节点时清掉旧运行结果', nodes[0])
    }
    {
      const nodes = canvasAssistant._normalizeNodes([
        { id: 'n1', title: 'A', type: 'agent', agentId: 'a1', prompt: 'a' },
        { id: 'n2', title: 'B', type: 'agent', agentId: 'a1', prompt: 'b' },
        { id: 'n3', title: 'C', type: 'agent', agentId: 'a1', prompt: 'c' },
        { id: 'n4', title: 'D', type: 'agent', agentId: 'a1', prompt: 'd' }
      ], [])
      const edges = canvasAssistant._normalizeEdges([
        { from: 'n1', to: 'n2' }, { from: 'n1', to: 'n3' }, { from: 'n2', to: 'n4' }, { from: 'n3', to: 'n4' }
      ], new Set(nodes.map(n => n.id)))
      const laid = canvasAssistant._layoutIfNeeded(nodes, edges)
      const byId = new Map(laid.map(n => [n.id, n]))
      ok(laid.every(n => Number.isFinite(n.x) && Number.isFinite(n.y)), '没有坐标时自动排版')
      ok(byId.get('n1').x < byId.get('n2').x && byId.get('n2').x < byId.get('n4').x, '自动排版按通路分列', [...byId.values()].map(n => [n.id, n.x, n.y]))
      let edgeErr = ''
      try { canvasAssistant._normalizeEdges([{ from: 'n1', to: 'missing' }], new Set(['n1'])) } catch (err) { edgeErr = String(err.message || err) }
      ok(/不存在/.test(edgeErr), '拒绝指向不存在节点的通路', edgeErr)
    }
    {
      const rt = { agents: new Map([['a1', {}]]), activeWsId: 'w' }
      const flow = {
        id: 'f', nodes: [
          { id: 'n1', title: 'A', type: 'agent', agentId: 'a1', prompt: '' },
          { id: 'n2', title: 'B', type: 'branch', branchMode: 'ai', agentId: 'a1' },
          { id: 'n3', title: 'C', type: 'agent', agentId: 'missing', prompt: 'x' }
        ], edges: []
      }
      const problems = canvasAssistant._validate(rt, flow)
      ok(problems.some(p => /prompt/.test(p)) && problems.some(p => /分支/.test(p)) && problems.some(p => /存在的成员/.test(p)), '校验缺提示词、空分支、未知成员', problems)
      const cyc = canvasAssistant._validate(rt, {
        id: 'f', nodes: [
          { id: 'n1', title: 'A', type: 'agent', agentId: 'a1', prompt: 'a' },
          { id: 'n2', title: 'B', type: 'agent', agentId: 'a1', prompt: 'b' }
        ], edges: [{ from: 'n1', to: 'n2' }, { from: 'n2', to: 'n1' }]
      })
      ok(cyc.some(p => /循环/.test(p)), '校验能发现循环通路', cyc)
    }

    // ── 3. 真 Runtime + LLM 工具调用：list → create → update → run → 收尾
    {
      const fakeRun = makeFakeCanvasDb()
      try {
        const llmCalls = []
        let callNo = 0
        const toolCall = (name, args) => ({
          role: 'assistant', content: '',
          tool_calls: [{ id: 'call_canvas_' + (++callNo), type: 'function', function: { name, arguments: JSON.stringify(args || {}) } }],
          usage: small
        })
        let runArgs = null
        const { rt, events } = makeRuntime(providers, [
          agent('a1', { maxSteps: 8, name: '画布助手' }),
          agent('a2', { name: '写作成员' })
        ], true)
        rt.runFlow = async (flow, options) => {
          runArgs = { flow: JSON.parse(JSON.stringify(flow)), options }
          return { ok: true, outputs: { n1: '写作完成，这是节点产出' }, skipped: [], error: '', stopped: false }
        }
        llm.chat = async (args) => {
          llmCalls.push(args)
          const step = llmCalls.length
          const tools = args.messages.filter(m => m.role === 'tool')
          const last = tools.length ? JSON.parse(tools[tools.length - 1].content) : null
          if (step === 1) return toolCall('canvas_list', {})
          if (step === 2) {
            return toolCall('canvas_create', {
              name: 'AI 画布',
              nodes: [{ id: 'n1', title: '写作', type: 'agent', agentId: 'a2', prompt: '只写一段散文' }],
              edges: []
            })
          }
          if (step === 3) return toolCall('canvas_update', { id: last.canvas.id, name: 'AI 画布（改）' })
          if (step === 4) return toolCall('canvas_run', { id: last.canvas.id })
          return { role: 'assistant', content: '画布操作已完成。', usage: small }
        }
        await rt.run(rt.agents.get('a1'), '请用画布工具测试', { origin: '请用画布工具测试' })
        const saved = fakeRun.store.get([...fakeRun.store.keys()][0])
        const toolMessages = llmCalls[llmCalls.length - 1].messages.filter(m => m.role === 'tool')
        ok(llmCalls.length === 5, 'AI 按顺序完成 list → create → update → run → 收尾', llmCalls.length)
        ok(saved && saved.name === 'AI 画布（改）' && saved.nodes.length === 1, 'AI 画布工具真的写入/改了画布', saved && saved.name)
        ok(toolMessages.length === 4 && toolMessages[0].content.includes('canvases') && toolMessages[0].content.includes('agents'), '工具结果被正确交回模型', toolMessages.length)
        ok(events.filter(e => e.type === 'flow_saved').length === 2 && events.some(e => e.type === 'flow_saved' && e.action === 'created') && events.some(e => e.type === 'flow_saved' && e.action === 'updated'), '创建/修改都发出 flow_saved 给界面', events.filter(e => e.type === 'flow_saved').map(e => e.action))
        ok(events.filter(e => e.type === 'confirm').length === 2 && events.filter(e => e.type === 'confirm').every(e => e.kind === 'canvas_update' || e.kind === 'canvas_run'), '修改/运行都经过统一确认', events.filter(e => e.type === 'confirm').map(e => e.kind))
        ok(events.some(e => e.type === 'confirm' && e.detail && e.allowLabel), '确认卡片带操作详情和按钮文案', events.find(e => e.type === 'confirm'))
        ok(runArgs && runArgs.flow.id === saved.id && runArgs.flow.nodes[0].status === 'idle', '运行工具把画布交给控制台运行', runArgs && runArgs.flow && runArgs.flow.id)
        ok(rt.agents.get('a1').history.some(m => m.role === 'tool' && String(m.content).includes('写作完成')), '节点产出回到助手对话历史', rt.agents.get('a1').history.length)
      } finally {
        llm.chat = originalChat
        fakeRun.restore()
      }
    }

    // ── 4. 创建 / 修改 / 运行 画布（假 db + 假 runFlow）
    {
      fake = makeFakeCanvasDb()
      const events = []
      const confirms = []
      let lastRun = null
      const a1 = agent('a1')
      const a2 = agent('a2')
      const a3 = agent('a3')
      const rt = {
        cfg: { providers }, agents: new Map([['a1', a1], ['a2', a2], ['a3', a3]]),
        activeWsId: 'ws-test', activeCanvasId: '', _flowRunning: false,
        emit: (e) => events.push(e),
        confirmAction: async (agent, opts) => { confirms.push({ agentId: agent.id, ...opts }); return true },
        runFlow: async (flow, options) => {
          lastRun = { flow: JSON.parse(JSON.stringify(flow)), options }
          return { ok: true, outputs: { n1: '散文全文', n2: '插画 image-1.png' }, skipped: [], error: '', stopped: false }
        }
      }
      const created = canvasAssistant.create(rt, {
        name: '散文配图',
        nodes: [
          { id: 'n1', title: '写散文', type: 'agent', agentId: 'a2', prompt: '只写散文' },
          { id: 'n2', title: '配插画', type: 'agent', agentId: 'a3', prompt: '只配插画' }
        ],
        edges: []
      })
      ok(created.canvas.id && created.canvas.nodeCount === 2 && created.problems.length === 0, '可以新建画布', created)
      const createdCanvas = fake.store.get(created.canvas.id)
      ok(createdCanvas.nodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y)), '新建画布的节点自动排版', createdCanvas.nodes)
      ok(events.some(e => e.type === 'flow_saved' && e.action === 'created' && e.canvas?.id === created.canvas.id), '新建后通知界面刷新画布列表')

      // 给节点塞一个旧运行结果，验证结构修改会清掉它
      createdCanvas.nodes[0].status = 'done'
      createdCanvas.nodes[0].output = '旧产出'
      const before = createdCanvas.nodes.map(n => ({ ...n }))
      const updated = await canvasAssistant.update(rt, a1, {
        id: created.canvas.id,
        nodes: [
          { ...before[0], title: '写散文（改）' },
          { ...before[1] },
          { id: 'n3', title: 'Word 交付', type: 'agent', agentId: 'a3', prompt: '合并散文和插画' }
        ],
        edges: [
          { from: 'n1', to: 'n3' }, { from: 'n2', to: 'n3' }
        ]
      })
      ok(updated.ok && confirms.length === 1 && confirms[0].kind === 'canvas_update', '修改画布前按标准权限请用户确认', confirms)
      const updatedCanvas = fake.store.get(created.canvas.id)
      ok(updatedCanvas.nodes.length === 3 && updatedCanvas.nodes[0].status === undefined && updatedCanvas.nodes[0].output === undefined, '整张替换节点并清掉结构修改后的运行结果', updatedCanvas.nodes.map(n => ({ id: n.id, title: n.title, status: n.status })))
      ok(updatedCanvas.nodes.some(n => n.id === 'n3' && Number.isFinite(n.x)) && updatedCanvas.edges.length === 2, '新增节点和通路保存成功', updatedCanvas)

      // 只改名字：应该保留运行结果
      updatedCanvas.nodes[0].status = 'done'
      updatedCanvas.nodes[0].output = '保留结果'
      const renamed = await canvasAssistant.update(rt, a1, { id: created.canvas.id, name: '散文配图（改名）' })
      const afterRename = fake.store.get(created.canvas.id)
      ok(renamed.ok && afterRename.name === '散文配图（改名）' && afterRename.nodes[0].status === 'done' && afterRename.nodes[0].output === '保留结果', '只改画布名时保留已有运行结果', afterRename)

      // 运行：当前画布有两个节点，假 runFlow 返回结果
      const run = await canvasAssistant.run(rt, a1, created.canvas.id, {})
      ok(run.ok && run.status === 'done' && run.outputs.length === 2 && run.outputs[0].text === '散文全文', '运行画布并返回节点产出', run)
      ok(rt.activeCanvasId === created.canvas.id && lastRun?.flow?.id === created.canvas.id, '运行前把画布设为当前并交给 flowEngine', { active: rt.activeCanvasId, run: lastRun?.flow?.id })
      const listed = canvasAssistant.list(rt)
      const fetched = canvasAssistant.get(rt, '')
      ok(listed.currentCanvasId === created.canvas.id && listed.canvases.find(c => c.id === created.canvas.id)?.current === true, '画布列表带当前画布标记', listed.currentCanvasId)
      ok(fetched.canvas.id === created.canvas.id, 'canvas_get 不传 id 时读取当前画布', fetched.canvas.id)
      ok(confirms.some(c => c.kind === 'canvas_run'), '运行画布前按标准权限请用户确认', confirms.map(c => c.kind))
      ok(lastRun?.flow?.nodes?.every(n => !n.status || n.status === 'idle'), '从头运行时清掉节点旧状态', lastRun?.flow?.nodes)

      // 自己运行包含自己的画布：拒绝
      const selfCanvas = canvasAssistant.create(rt, {
        name: '自调用',
        nodes: [{ id: 'n1', title: '自己', type: 'agent', agentId: 'a1', prompt: '做' }],
        edges: []
      })
      let selfErr = ''
      try { await canvasAssistant.run(rt, a1, selfCanvas.canvas.id, {}) } catch (err) { selfErr = String(err.message || err) }
      ok(/自己|当前正在对话/.test(selfErr), '拒绝运行包含当前对话成员的画布', selfErr)

      // 人工确认节点不能从对话里运行
      const manualCanvas = canvasAssistant.create(rt, {
        name: '人工确认画布',
        nodes: [{ id: 'n1', title: '确认', type: 'approval', prompt: '确认' }],
        edges: []
      })
      let manualErr = ''
      try { await canvasAssistant.run(rt, a1, manualCanvas.canvas.id, {}) } catch (err) { manualErr = String(err.message || err) }
      ok(/人工确认|手动分支/.test(manualErr), '拒绝从对话里运行含人工确认的画布', manualErr)
    }
  } catch (err) {
    failed++
    console.error('❌ 测试异常', err?.stack || err)
  } finally {
    llm.chat = originalChat
    if (fake) fake.restore()
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  }
  if (failed) {
    console.error(`\n失败 ${failed} 项`)
    process.exit(1)
  }
  console.log('\n全部通过')
})().catch(err => { console.error(err?.stack || err); process.exit(1) })
