'use strict'
/**
 * 节点级权限 / 模型 / 额度 / 用量日志 的离线测试。
 * 不走网络：把 llm.chat 和 llm.generateImage 换成假的，只验证运行时与画布内核的接线。
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Runtime } = require('../src/main/runtime')
const metering = require('../src/main/metering')
const llm = require('../src/main/llm')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-cost-'))
const originalChat = llm.chat
const originalImage = llm.generateImage

function agent(id, extra = {}) {
  return {
    id, name: id, color: '#4aa8ff', providerId: 'p1', model: 'agent-model', permission: 'standard',
    status: 'idle', history: [], trail: [], inbox: [], snapshots: [], maxSteps: 6,
    _killed: false, _lastRunError: '', _limitError: '', _maxStepsHit: false, _handedOff: false,
    ...extra
  }
}

function makeRuntime(providers, agents) {
  const events = []
  const rt = new Runtime((e) => events.push(e))
  rt.persistEvent = () => {}
  rt.scheduleSave = () => {}
  rt.cfg = { providers, agents: [], temperature: 0.7, computerUse: false, maxSteps: 6 }
  rt.agents = new Map(agents.map(a => [a.id, a]))
  rt.workspace = tmp
  rt.rootWorkspace = tmp
  rt.activeWsId = 'ws-test'
  return { rt, events, agents }
}

function node(id, title, extra = {}) {
  return { id, title, prompt: '完成节点任务', agentId: 'a1', ...extra }
}

function finalEvent(events, nodeId) {
  return events.filter(e => e.type === 'flow_node' && e.nodeId === nodeId && ['done', 'error', 'skipped'].includes(e.status)).pop()
}

function toolsOf(call) {
  return (call.tools || []).map(t => t.function && t.function.name).filter(Boolean)
}

;(async () => {
  let failed = 0
  const ok = (cond, label, extra) => {
    if (cond) console.log('✅', label)
    else { failed++; console.error('❌', label, extra ?? '') }
  }
  try {
    // ── 0. 纯函数：权限只能收紧、token/费用按单价估算
    ok(metering.effectivePermission('read', 'full') === 'read', '节点权限不能放大只读成员')
    ok(metering.effectivePermission('full', 'standard') === 'standard', '节点权限可以收紧已放开成员')
    const usage = metering.normalizeUsage({ prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 })
    const pricey = { inputPrice: 2, outputPrice: 8, modelPrices: { cheap: { input: 1, output: 4 } } }
    ok(Math.abs(metering.tokenCost(pricey, 'cheap', 1000, 500) - 0.003) < 1e-12, '模型单独单价按输入/输出计算')
    ok(Math.abs(metering.tokenCost(pricey, 'other', 1000, 500) - 0.006) < 1e-12, '未覆盖模型使用通道默认价')
    ok(usage && usage.totalTokens === 1500, 'usage 标准化')

    const providers = [
      { id: 'p1', name: '通道一', baseUrl: 'https://p1.test/v1', apiKey: 'test-only-key-1', models: ['agent-model'], enableSearch: false },
      { id: 'p2', name: '通道二', baseUrl: 'https://p2.test/v1', apiKey: 'test-only-key-2', models: ['cheap-model'], enableSearch: false, inputPrice: 1, outputPrice: 4 }
    ]
    const finalReply = (usage) => ({ role: 'assistant', content: '已经完成', usage })
    const small = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }

    // ── 1. 节点通道/模型覆盖 + 只读权限 + token/费用统计 + 日志
    {
      const { rt, events } = makeRuntime(providers, [agent('a1', { permission: 'full' })])
      const calls = []
      llm.chat = async (args) => { calls.push(args); return finalReply(small) }
      const r = await rt.runFlow({ id: 'f1', name: '权限模型', nodes: [node('n1', '只读节点', { providerId: 'p2', model: 'cheap-model', permission: 'read' })], edges: [] })
      const ev = finalEvent(events, 'n1')
      const names = toolsOf(calls[0] || {})
      ok(r.ok === true, '节点覆盖模型可运行')
      ok(calls.length === 1, '只发起一次模型调用', calls.length)
      ok(/p2\.test/.test(calls[0]?.baseUrl || '') && calls[0]?.model === 'cheap-model', '节点覆盖通道和模型', calls[0] && { baseUrl: calls[0].baseUrl, model: calls[0].model })
      ok(names.includes('read_file') && names.includes('list_files') && !names.includes('write_file') && !names.includes('run_command'), '节点只读权限只暴露读工具', names)
      ok(!names.includes('handoff') && !names.includes('generate_image'), '工作流节点没有 handoff，只读节点不能画图', names)
      ok(ev?.status === 'done' && ev.usage?.llmCalls === 1 && ev.usage?.totalTokens === 15, '节点事件带 token 用量', ev && ev.usage)
      ok(Math.abs((ev?.usage?.cost || 0) - 0.00003) < 1e-12, '节点事件带按模型单价算出的费用', ev?.usage)
      ok(Array.isArray(ev?.logs) && ev.logs.length === 1 && ev.logs[0].model === 'cheap-model', '节点事件带模型调用日志', ev?.logs)
      ok(rt.agents.get('a1').permission === 'full' && rt.agents.get('a1').model === 'agent-model', '节点覆盖不污染成员配置')
      ok(!JSON.stringify(events).includes('test-only-key-1') && !JSON.stringify(events).includes('test-only-key-2'), '运行事件不包含 API Key')
    }

    // ── 2. 节点权限不能超过成员权限（即使节点设置放开）
    {
      const { rt, events } = makeRuntime(providers, [agent('a1', { permission: 'read' })])
      const calls = []
      llm.chat = async (args) => { calls.push(args); return finalReply(small) }
      await rt.runFlow({ id: 'f2', name: '只读成员', nodes: [node('n2', '试图放开', { permission: 'full' })], edges: [] })
      const names = toolsOf(calls[0] || {})
      const ev = finalEvent(events, 'n2')
      ok(!names.includes('write_file') && !names.includes('run_command'), '成员的只读权限把节点的放开收紧回来', names)
      ok(ev?.usage?.llmCalls === 1, '收紧权限后仍能完成节点')
    }

    // ── 2b. 模型即使硬调用未暴露工具，也只读权限在运行时拒绝它
    {
      const { rt, events } = makeRuntime(providers, [agent('a1', { permission: 'full' })])
      const calls = []
      let seq = 0
      llm.chat = async (args) => {
        calls.push(args)
        seq++
        if (seq === 1) {
          return {
            role: 'assistant', content: '',
            tool_calls: [{
              id: 'w1', type: 'function',
              function: { name: 'write_file', arguments: JSON.stringify({ path: 'guard-test.txt', content: 'should not exist' }) }
            }],
            usage: small
          }
        }
        return finalReply(small)
      }
      await rt.runFlow({
        id: 'f2b', name: '只读硬拦截',
        nodes: [node('n2b', '硬拦截节点', { permission: 'read' })],
        edges: []
      })
      const ev = finalEvent(events, 'n2b')
      ok(calls.length === 2 && ev?.status === 'done', '只读节点被硬调用写工具后继续走模型收尾', ev && { status: ev.status, calls: calls.length })
      ok(!fs.existsSync(path.join(tmp, 'guard-test.txt')), '运行时拒绝未暴露的 write_file，文件没有写入')
      ok((ev?.logs || []).some(l => l.type === 'tool' && l.name === 'write_file' && l.ok === false && /只读/.test(l.error || '')), '拒绝记录进入调用日志', ev?.logs)
    }

    // ── 3. 调用次数上限（模型请求数，重试也不绕过）
    {
      const { rt, events } = makeRuntime(providers, [agent('a1', { permission: 'full' })])
      const calls = []
      let seq = 0
      llm.chat = async (args) => {
        calls.push(args)
        seq++
        if (seq === 1) {
          return {
            role: 'assistant', content: '',
            tool_calls: [{ id: 't1', type: 'function', function: { name: 'say', arguments: JSON.stringify({ text: '说一句' }) } }],
            usage: small
          }
        }
        return finalReply(small)
      }
      await rt.runFlow({
        id: 'f3', name: '调用上限',
        nodes: [node('n3', '调用上限节点', { maxCalls: 1, onError: 'retry', retries: 2 })],
        edges: []
      })
      const ev = finalEvent(events, 'n3')
      ok(calls.length === 1, '达到调用上限后不再发起模型请求', calls.length)
      ok(ev?.status === 'error' && /调用次数/.test(ev.error || '') && /上限/.test(ev.error || ''), '调用次数超限给出明确错误', ev?.error)
      ok(ev?.attempts === 1, '额度错误不重试', ev?.attempts)
      ok(ev?.usage?.llmCalls === 1 && ev?.usage?.totalTokens === 15, '超限节点仍记录已发生的用量', ev?.usage)
      ok(Array.isArray(ev?.logs) && ev.logs.some(l => l.type === 'tool' && l.name === 'say') && ev.logs.some(l => l.type === 'llm'), '调用日志包含模型和工具', ev?.logs)
    }

    // ── 4. Token 上限（单次请求超出即停止）
    {
      const { rt, events } = makeRuntime(providers, [agent('a1', { permission: 'full' })])
      const calls = []
      llm.chat = async (args) => {
        calls.push(args)
        return finalReply({ prompt_tokens: 80, completion_tokens: 50, total_tokens: 130 })
      }
      await rt.runFlow({
        id: 'f4', name: 'token 上限',
        nodes: [node('n4', 'token 上限节点', { maxTokens: 100, onError: 'retry', retries: 2 })],
        edges: []
      })
      const ev = finalEvent(events, 'n4')
      ok(calls.length === 1, 'Token 超额后停止调用', calls.length)
      ok(ev?.status === 'error' && /Token/.test(ev.error || ''), 'Token 超额错误够清楚', ev?.error)
      ok(ev?.attempts === 1, 'Token 超额不重试', ev?.attempts)
      ok(ev?.usage?.totalTokens === 130, 'Token 超额仍记录已发生用量', ev?.usage)
    }

    // ── 5. 费用上限（按设置里的单价计算）
    {
      const expensive = { ...providers[0], inputPrice: 2, outputPrice: 8 }
      const { rt, events } = makeRuntime([expensive], [agent('a1', { permission: 'full' })])
      const calls = []
      llm.chat = async (args) => {
        calls.push(args)
        return finalReply({ prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 })
      }
      await rt.runFlow({
        id: 'f5', name: '费用上限',
        nodes: [node('n5', '费用上限节点', { maxCost: 0.0001 })],
        edges: []
      })
      const ev = finalEvent(events, 'n5')
      ok(calls.length === 1, '费用超额后停止调用', calls.length)
      ok(ev?.status === 'error' && /费用/.test(ev.error || ''), '费用超额错误够清楚', ev?.error)
      ok(Math.abs((ev?.usage?.cost || 0) - 0.01) < 1e-12, '费用按通道单价计算', ev?.usage)
    }

    // ── 6. 子流程：权限上限下传 + 父节点额度汇总与拦截
    {
      const { rt, events } = makeRuntime(providers, [
        agent('a1', { permission: 'full' }),
        agent('a2', { permission: 'full' })
      ])
      const calls = []
      llm.chat = async (args) => { calls.push(args); return finalReply(small) }
      const child = {
        id: 'child', name: '子流程',
        nodes: [
          node('c1', '子一', { agentId: 'a1' }),
          node('c2', '子二', { agentId: 'a2' })
        ],
        edges: [{ from: 'c1', to: 'c2' }]
      }
      const parent = {
        id: 'parent', name: '父流程',
        nodes: [{
          id: 's1', title: '整组限额', prompt: '整理', type: 'subflow', subflowId: 'child',
          permission: 'read', maxTokens: 20
        }],
        edges: []
      }
      await rt.runFlow(parent, { getFlow: (id) => (id === 'child' ? child : null) })
      const ev = finalEvent(events, 's1')
      const children = Array.isArray(ev?.children) ? ev.children : []
      ok(calls.length === 2, '父级 Token 上限拦住子流程继续调用', calls.length)
      ok(ev?.status === 'error' && ev?.usage?.totalTokens === 30, '子流程节点汇总内部用量', ev && { error: ev.error, usage: ev.usage })
      ok(children.find(c => c.nodeId === 'c1')?.status === 'done' && children.find(c => c.nodeId === 'c2')?.status === 'error', '子流程内部节点状态保留', children.map(c => ({ id: c.nodeId, status: c.status })))
      ok(calls.every(c => !toolsOf(c).includes('write_file') && !toolsOf(c).includes('run_command')), '子流程权限上限对整个子调用生效', calls.map(toolsOf))
    }

    // ── 7. 绘图费用进入节点用量
    {
      const { rt } = makeRuntime([{ ...providers[0], imageModel: 'img-model', imagePrice: 0.25 }], [agent('a1', { permission: 'full' })])
      llm.generateImage = async () => 'data:image/png;base64,AAAA'
      const usage = metering.emptyUsage()
      const logs = []
      const scope = { title: '绘图节点', usage, limits: { maxCalls: 0, maxTokens: 0, maxCost: 0 }, logs }
      const ctx = { provider: rt.cfg.providers[0], budgets: [scope], logs, attempt: 1 }
      const tool = rt.toolCtx(rt.agents.get('a1'), ctx)
      await tool.generateImage('画一个圆')
      ok(usage.imageCalls === 1 && Math.abs(usage.imageCost - 0.25) < 1e-12 && usage.cost === usage.imageCost, '绘图调用计入费用', usage)
      ok(logs.some(l => l.type === 'image' && l.cost === 0.25), '绘图日志进入运行日志', logs)
    }
    // ── 8. 停止运行：已经发生的用量和日志不能丢
    {
      const { rt, events } = makeRuntime(providers, [agent('a1', { permission: 'full' })])
      rt.run = async (agent, text, meta) => {
        const scope = meta.budgets[0]
        scope.usage.llmCalls = 1
        scope.usage.inputTokens = 20
        scope.usage.outputTokens = 22
        scope.usage.totalTokens = 42
        scope.usage.tokenCost = 0.0001
        scope.usage.cost = 0.0001
        meta.logs.push({
          type: 'llm', at: Date.now(), attempt: meta.attempt || 1, provider: '通道一', providerId: 'p1',
          model: 'demo', llmCalls: 1, inputTokens: 20, outputTokens: 22, totalTokens: 42,
          cost: 0.0001, tokenCost: 0.0001, elapsedMs: 10
        })
        rt.stopFlow()
      }
      const r = await rt.runFlow({
        id: 'f8', name: '停止用量',
        nodes: [node('n8', '停止节点', { maxCalls: 3 })],
        edges: []
      })
      const ev = events.find(e => e.type === 'flow_node' && e.nodeId === 'n8' && e.status === 'stopped')
      ok(r.stopped === true, '停止返回 stopped=true', r)
      ok(ev?.usage?.llmCalls === 1 && ev?.usage?.totalTokens === 42, '停止事件保留已经发生的用量', ev?.usage)
      ok(Array.isArray(ev?.logs) && ev.logs.length === 1, '停止事件保留已经产生的日志', ev?.logs)
    }
  } catch (err) {
    failed++
    console.error('❌ 测试异常', err?.stack || err)
  } finally {
    llm.chat = originalChat
    llm.generateImage = originalImage
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  }
  if (failed) {
    console.error(`\n失败 ${failed} 项`)
    process.exit(1)
  }
  console.log('\n全部通过')
})().catch(err => { console.error(err?.stack || err); process.exit(1) })
