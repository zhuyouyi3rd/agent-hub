'use strict'
/**
 * 工作流执行内核的离线测试：
 * - 通路拓扑顺序
 * - 多个上游节点的产出合并进下游
 * - 环路检测
 * - 停止
 * 用假成员 + 假 run() 驱动，不联网、不碰数据库。
 */
const { Runtime } = require('../src/main/runtime')

function makeRuntime() {
  const events = []
  const calls = []
  const rt = new Runtime((e) => events.push(e))
  rt.persistEvent = () => {}
  rt.scheduleSave = () => {}
  rt.agents = new Map([
    ['a1', { id: 'a1', name: '甲', status: 'idle', history: [], color: '#111', model: 'm' }],
    ['a2', { id: 'a2', name: '乙', status: 'idle', history: [], color: '#222', model: 'm' }],
    ['a3', { id: 'a3', name: '丙', status: 'idle', history: [], color: '#333', model: 'm' }]
  ])
  rt.provider = () => ({ name: '测试通道', baseUrl: 'test://mock' })
  rt.run = async (agent, text) => {
    calls.push({ agent: agent.name, text })
    agent.history.push({ role: 'assistant', content: `产出<${agent.name}>` })
  }
  return { rt, events, calls }
}

const node = (id, title, prompt, agentId) => ({ id, title, prompt, agentId })
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

;(async () => {
  let failed = 0
  const ok = (cond, label, extra) => {
    if (cond) console.log('✅', label)
    else { failed++; console.error('❌', label, extra ?? '') }
  }

  // 1) 两个上游汇入一个下游，且按通路顺序执行
  {
    const { rt, calls } = makeRuntime()
    const flow = {
      nodes: [
        node('n1', '写方案', '给出两个方案', 'a1'),
        node('n2', '补风险', '补充风险点', 'a2'),
        node('n3', '合并', '合并成最终建议', 'a3')
      ],
      edges: [
        { from: 'n1', to: 'n3' },
        { from: 'n2', to: 'n3' }
      ]
    }
    const r = await rt.runFlow(flow)
    ok(r.ok === true, '合并流程执行成功', r)
    ok(calls.length === 3, '执行了 3 个节点', calls.length)
    ok(calls[2]?.agent === '丙', '最后执行的是下游合并节点', calls.map(c => c.agent))
    const merged = calls[2]?.text || ''
    ok(merged.includes('产出<甲>'), '下游任务包含上游甲产出', merged)
    ok(merged.includes('产出<乙>'), '下游任务包含上游乙产出', merged)
    ok(merged.includes('写方案') && merged.includes('补风险'), '下游任务标注了上游节点名', merged)
  }

  // 2) 链式顺序：A -> B -> C，C 只该拿到 B 的产出（B 的产出已含 A）
  {
    const { rt, calls } = makeRuntime()
    const flow = {
      nodes: [
        node('n1', 'A', '第一步', 'a1'),
        node('n2', 'B', '第二步', 'a2'),
        node('n3', 'C', '第三步', 'a3')
      ],
      edges: [{ from: 'n1', to: 'n2' }, { from: 'n2', to: 'n3' }]
    }
    const r = await rt.runFlow(flow)
    ok(r.ok === true, '链式流程执行成功', r)
    ok(calls.map(c => c.agent).join('>') === '甲>乙>丙', '按 A→B→C 顺序执行', calls.map(c => c.agent))
    ok((calls[1]?.text || '').includes('产出<甲>'), 'B 收到 A 的产出')
    ok((calls[2]?.text || '').includes('产出<乙>'), 'C 收到 B 的产出')
  }

  // 3) 环路不能执行
  {
    const { rt, calls, events } = makeRuntime()
    const flow = {
      nodes: [node('n1', 'A', 'a', 'a1'), node('n2', 'B', 'b', 'a2')],
      edges: [{ from: 'n1', to: 'n2' }, { from: 'n2', to: 'n1' }]
    }
    const r = await rt.runFlow(flow)
    ok(r.ok === false && /循环/.test(r.error || ''), '检测到环路并报错', r)
    ok(calls.length === 0, '有环时不执行任何节点', calls.length)
    ok(events.some(e => e.type === 'flow_error'), '发出了 flow_error 事件')
  }

  // 4) 节点没有指定成员
  {
    const { rt, calls, events } = makeRuntime()
    const flow = { nodes: [node('n1', 'A', 'a', 'missing')], edges: [] }
    const r = await rt.runFlow(flow)
    ok(r.ok === false && /没有指定成员/.test(r.error || ''), '缺少成员时报错', r)
    ok(calls.length === 0, '缺少成员时不执行', calls.length)
    ok(events.some(e => e.type === 'flow_node' && e.status === 'error'), '对应节点发出 error 状态')
  }

  // 5) 停止：执行中按停止，后续节点不再执行
  {
    const { rt, calls, events } = makeRuntime()
    rt.run = async (agent, text) => {
      calls.push({ agent: agent.name, text })
      rt.stopFlow()
      agent.history.push({ role: 'assistant', content: `产出<${agent.name}>` })
    }
    const flow = {
      nodes: [
        node('n1', 'A', 'a', 'a1'),
        node('n2', 'B', 'b', 'a2'),
        node('n3', 'C', 'c', 'a3')
      ],
      edges: [{ from: 'n1', to: 'n2' }, { from: 'n2', to: 'n3' }]
    }
    const r = await rt.runFlow(flow)
    ok(r.stopped === true, '返回 stopped=true', r)
    ok(calls.length === 1, '停止后不再执行后续节点', calls.length)
    const done = events.find(e => e.type === 'flow_done')
    ok(!!done && done.stopped === true, '发出 flow_done(stopped) 事件', done)
  }

  // 6) 节点状态事件顺序 running → done
  {
    const { rt, events } = makeRuntime()
    await rt.runFlow({ nodes: [node('n1', 'A', 'a', 'a1')], edges: [] })
    const seq = events.filter(e => e.type === 'flow_node' && e.nodeId === 'n1').map(e => e.status)
    ok(seq.join(',') === 'running,done', '节点状态按 running → done 发出', seq)
  }

  // 7) 失败重试：前两次失败，第三次成功
  {
    const { rt, calls, events } = makeRuntime()
    let fails = 2
    rt.run = async (agent, text) => {
      calls.push({ agent: agent.name, text })
      if (fails > 0) { fails--; return }
      agent.history.push({ role: 'assistant', content: '重试后成功' })
    }
    const flow = {
      nodes: [node('n1', '会失败', '试着重试', 'a1')],
      edges: []
    }
    flow.nodes[0].onError = 'retry'
    flow.nodes[0].retries = 2
    const r = await rt.runFlow(flow)
    ok(r.ok === true, '重试后流程成功', r)
    ok(calls.length === 3, 'retry=2 一共执行 3 次', calls.length)
    ok(events.filter(e => e.type === 'flow_node' && e.status === 'retry').length === 2, '发出 2 次 retry 事件')
    const done = events.find(e => e.type === 'flow_node' && e.status === 'done')
    ok(done && done.attempts === 3, 'done 事件带 attempts=3', done)
  }

  // 8) 失败跳过：坏节点跳过，下游继续
  {
    const { rt, calls, events } = makeRuntime()
    rt.run = async (agent, text) => {
      calls.push({ agent: agent.name, text })
      if (agent.name === '乙') agent.history.push({ role: 'assistant', content: '乙做好了' })
    }
    const flow = {
      nodes: [
        node('n1', '会失败', '第一步', 'a1'),
        node('n2', '下游', '第二步', 'a2')
      ],
      edges: [{ from: 'n1', to: 'n2' }]
    }
    flow.nodes[0].onError = 'skip'
    const r = await rt.runFlow(flow)
    ok(r.ok === true, '有节点跳过时流程仍算完成', r)
    ok(r.skipped?.length === 1 && r.skipped[0].nodeId === 'n1', 'flow_done 带 skipped', r.skipped)
    ok(calls.length === 2, '下游节点继续执行', calls.length)
    ok(!calls[1].text.includes('上游节点的产出'), '被跳过的上游没有把产出传给下游', calls[1].text)
    ok(events.some(e => e.type === 'flow_node' && e.nodeId === 'n1' && e.status === 'skipped'), '发出 skipped 状态')
  }

  // 9) 重试耗尽后停止；下游不跑
  {
    const { rt, calls, events } = makeRuntime()
    rt.run = async (agent, text) => { calls.push({ agent: agent.name, text }) }
    const flow = {
      nodes: [
        node('n1', '坏节点', '第一步', 'a1'),
        node('n2', '下游', '第二步', 'a2')
      ],
      edges: [{ from: 'n1', to: 'n2' }]
    }
    flow.nodes[0].onError = 'retry'
    flow.nodes[0].retries = 1
    const r = await rt.runFlow(flow)
    ok(r.ok === false, '重试耗尽后返回失败', r)
    ok(calls.length === 2, '重试 1 次即总共 2 次尝试', calls.length)
    const done = events.find(e => e.type === 'flow_node' && e.status === 'error')
    ok(done && done.attempts === 2, 'error 事件带 attempts=2', done)
  }

  // 10) 单节点重跑：只用保存的上游产出，不执行其他节点
  {
    const { rt, calls, events } = makeRuntime()
    rt.run = async (agent, text) => {
      calls.push({ agent: agent.name, text })
      agent.history.push({ role: 'assistant', content: '新产出' })
    }
    const flow = {
      nodes: [
        { ...node('n1', '上游', '上一步', 'a1'), status: 'done', output: '上游旧产出' },
        { ...node('n2', '重跑我', '第二步', 'a2'), status: 'idle', output: '' },
        { ...node('n3', '下游', '第三步', 'a3'), status: 'done', output: '下游旧产出' }
      ],
      edges: [{ from: 'n1', to: 'n2' }, { from: 'n2', to: 'n3' }]
    }
    const r = await rt.runFlow(flow, { onlyNodeId: 'n2' })
    ok(r.ok === true && r.mode === 'node', '单节点重跑成功且 mode=node', r)
    ok(calls.length === 1 && calls[0].agent === '乙', '只执行了目标节点', calls)
    ok(calls[0].text.includes('上游旧产出'), '目标节点拿到已保存的上游产出', calls[0].text)
    ok(events.some(e => e.type === 'flow_node' && e.nodeId === 'n2' && e.status === 'done'), '目标节点发出 done 事件')
  }

  // 11) 续跑：跳过 done / skipped，只执行剩余节点，并复用上游产出
  {
    const { rt, calls, events } = makeRuntime()
    rt.run = async (agent, text) => {
      calls.push({ agent: agent.name, text })
      agent.history.push({ role: 'assistant', content: `${agent.name}新产出` })
    }
    const flow = {
      nodes: [
        { ...node('n1', '已完成', '第一步', 'a1'), status: 'done', output: 'A 的产出' },
        { ...node('n2', '要续跑', '第二步', 'a2'), status: 'error', error: '上次失败' },
        { ...node('n3', '后续', '第三步', 'a3'), status: 'idle' }
      ],
      edges: [{ from: 'n1', to: 'n2' }, { from: 'n2', to: 'n3' }]
    }
    const r = await rt.runFlow(flow, { resume: true })
    ok(r.ok === true, '续跑成功', r)
    ok(calls.map(c => c.agent).join('>') === '乙>丙', '只执行 n2 和 n3', calls.map(c => c.agent))
    ok(calls[0].text.includes('A 的产出'), '续跑节点复用已完成上游的产出', calls[0].text)
    ok(calls[1].text.includes('乙新产出'), '续跑节点的产出继续传给下游', calls[1].text)
    ok(events.some(e => e.type === 'flow_start' && e.resume === true), 'flow_start 标记 resume')
  }

  // 12) 单节点超时：中断当前轮，返回超时
  {
    const { rt, calls } = makeRuntime()
    rt.run = async (agent, text) => {
      calls.push({ agent: agent.name, text })
      const started = Date.now()
      while (!agent._killed && Date.now() - started < 2000) await sleep(20)
    }
    const flow = {
      nodes: [{ ...node('n1', '超时节点', '慢慢做', 'a1'), timeoutSec: 1 }],
      edges: []
    }
    const started = Date.now()
    const r = await rt.runFlow(flow)
    const cost = Date.now() - started
    ok(r.ok === false && /超时/.test(r.error || ''), '节点超时后返回超时错误', r)
    ok(calls.length === 1, '超时后没有重试（默认策略 stop）', calls.length)
    ok(cost < 1700, '超时并尽快返回', cost + 'ms')
  }

  // 13) 达到节点最大步数：视为失败
  {
    const { rt } = makeRuntime()
    rt.run = async (agent) => {
      agent._maxStepsHit = true
      agent.history.push({ role: 'assistant', content: '只有中间产物' })
    }
    const flow = {
      nodes: [{ ...node('n1', '步数上限', '做很久', 'a1'), maxSteps: 2 }],
      edges: []
    }
    const r = await rt.runFlow(flow)
    ok(r.ok === false && /最大步数/.test(r.error || ''), '达到最大步数时报错', r)
  }

  console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`)
  process.exit(failed === 0 ? 0 : 1)
})().catch(e => { console.error(e); process.exit(1) })
