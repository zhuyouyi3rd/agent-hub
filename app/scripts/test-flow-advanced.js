'use strict'
/**
 * 第 2 项编排能力的离线内核测试：
 * - 并行分支 + 汇合
 * - 条件分支（AI 判断 / 手动选择）
 * - 人工确认（可修改内容）
 * - 子流程（入口输入 / 终端输出 / 递归保护 / 运行记录树）
 * - 节点传给下游（摘要、文件）
 * - 带分支的续跑
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Runtime } = require('../src/main/runtime')

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const agent = (id, name) => ({
  id, name, color: '#4aa8ff', model: 'm', status: 'idle', history: [],
  trail: [], inbox: [], maxSteps: 14, _lastRunError: '', _maxStepsHit: false, _killed: false
})

function makeRuntime(opts = {}) {
  const events = []
  const calls = []
  let rt
  rt = new Runtime((e) => {
    events.push(e)
    if (e.type === 'flow_prompt' && opts.onPrompt) {
      setImmediate(async () => {
        try { await opts.onPrompt(rt, e) } catch (err) { console.error('onPrompt', err) }
      })
    }
  })
  rt.persistEvent = () => {}
  rt.scheduleSave = () => {}
  const ids = ['a1', 'a2', 'a3', 'a4']
  const names = ['甲', '乙', '丙', '丁']
  rt.agents = new Map(ids.map((id, i) => [id, agent(id, names[i])]))
  rt.provider = () => ({ name: '测试通道', baseUrl: 'test://mock' })
  if (opts.workspace) rt.workspace = opts.workspace
  rt.run = async (ag, text) => {
    calls.push({ id: ag.id, name: ag.name, text })
    ag.status = 'running'
    try {
      if (opts.onRun) await opts.onRun(ag, text, calls)
      else if (opts.delay) await sleep(opts.delay)
      const answer = opts.answer ? opts.answer(ag, text, calls) : `产出<${ag.name}>`
      ag.history.push({ role: 'assistant', content: answer })
    } finally {
      ag.status = 'idle'
    }
  }
  return { rt, events, calls }
}

const node = (id, title, prompt, agentId, extra = {}) => ({ id, title, prompt, agentId, ...extra })
const branchNode = (id, title, prompt, agentId, mode = 'ai') => ({ id, title, prompt, agentId, type: 'branch', branchMode: mode })

;(async () => {
  let failed = 0
  const ok = (cond, label, extra) => {
    if (cond) console.log('✅', label)
    else { failed++; console.error('❌', label, extra ?? '') }
  }

  // 1) 并行分支 + 汇合
  {
    let active = 0, maxActive = 0
    const { rt, calls } = makeRuntime({
      onRun: async () => {
        active++
        maxActive = Math.max(maxActive, active)
        await sleep(80)
        active--
      }
    })
    const flow = {
      nodes: [
        node('n1', '甲任务', '写甲', 'a1'),
        node('n2', '乙任务', '写乙', 'a2'),
        node('n3', '汇合', '合并', 'a3')
      ],
      edges: [{ from: 'n1', to: 'n3' }, { from: 'n2', to: 'n3' }]
    }
    const r = await rt.runFlow(flow)
    ok(r.ok === true, '并行流程执行成功', r)
    ok(maxActive >= 2, '两个入口节点真的并行执行', maxActive)
    ok(calls.length === 3, '三个节点各执行一次', calls.length)
    const merge = calls.find(c => c.name === '丙')
    ok((merge?.text || '').includes('产出<甲>') && (merge?.text || '').includes('产出<乙>'), '汇合节点拿到两条分支的产出', merge?.text)
  }

  // 2) AI 条件分支：只走选中的支路
  {
    const { rt, events, calls } = makeRuntime({
      answer: (ag, text) => text.includes('【可选分支】')
        ? '理由：内容符合要求。\n【选择】通过'
        : `产出<${ag.name}>`
    })
    const flow = {
      nodes: [
        branchNode('b', '是否通过', '根据上游判断', 'a1', 'ai'),
        node('yes', '通过', '继续', 'a2'),
        node('no', '不通过', '返工', 'a3')
      ],
      edges: [{ from: 'b', to: 'yes' }, { from: 'b', to: 'no' }]
    }
    const r = await rt.runFlow(flow)
    ok(r.ok === true, 'AI 分支流程执行成功', r)
    ok(calls.map(c => c.name).join('>') === '甲>乙', '没选中的分支没有执行', calls.map(c => c.name))
    const doneB = events.find(e => e.type === 'flow_node' && e.nodeId === 'b' && e.status === 'done')
    ok(doneB?.branchTarget === 'yes' && doneB?.branchTitle === '通过', '分支节点记录了选择', doneB)
    const yesTask = calls.find(c => c.name === '乙')?.text || ''
    ok(yesTask.includes('【分支选择】通过'), '选中的下游拿到分支结果', yesTask)
    ok((r.skipped || []).some(s => s.nodeId === 'no'), '未走的分支被标记跳过', r.skipped)
  }

  // 3) 手动分支
  {
    const { rt, calls } = makeRuntime({
      onPrompt: (rt, e) => {
        const choose = e.options.find(o => o.title === '继续')
        rt.answerFlowPrompt(e.token, { choice: choose.id })
      }
    })
    const flow = {
      nodes: [
        branchNode('b', '选一条路', '你来选', '', 'manual'),
        node('next', '继续', '做下一步', 'a1'),
        node('other', '另一条', '别的活', 'a2')
      ],
      edges: [{ from: 'b', to: 'next' }, { from: 'b', to: 'other' }]
    }
    const r = await rt.runFlow(flow)
    ok(r.ok === true, '手动分支流程执行成功', r)
    ok(calls.length === 1 && calls[0].name === '甲', '手动分支只执行选中的节点', calls.map(c => c.name))
  }

  // 4) 人工确认节点：可以修改上游内容
  {
    const { rt, calls } = makeRuntime({
      onPrompt: (rt, e) => {
        rt.answerFlowPrompt(e.token, { approved: true, text: '确认过的内容：' + e.content })
      }
    })
    const flow = {
      nodes: [
        node('n1', '起草', '写一版', 'a1'),
        { id: 'n2', title: '人工确认', prompt: '请检查', agentId: '', type: 'approval', allowEdit: true },
        node('n3', '定稿', '整理定稿', 'a2')
      ],
      edges: [{ from: 'n1', to: 'n2' }, { from: 'n2', to: 'n3' }]
    }
    const r = await rt.runFlow(flow)
    ok(r.ok === true, '人工确认流程执行成功', r)
    ok(calls.length === 2, '人工确认节点不消耗成员', calls.length)
    const finalTask = calls.find(c => c.name === '乙')?.text || ''
    ok(finalTask.includes('确认过的内容：'), '修改后的内容传给了下游', finalTask)
    ok((finalTask || '').includes('产出<甲>'), '上游原文也在确认内容里', finalTask)
  }

  // 5) 子流程：入口拿到输入，终端产出返回，运行记录带内部节点
  {
    const child = {
      id: 'child-1', name: '子流程甲',
      nodes: [
        node('c1', '子流程入口', '处理子任务', 'a1'),
        node('c2', '子流程出口', '整理结果', 'a2')
      ],
      edges: [{ from: 'c1', to: 'c2' }]
    }
    const parent = {
      id: 'parent-1', name: '父流程',
      nodes: [
        node('p1', '父级准备', '准备材料', 'a1'),
        { id: 'p2', title: '调用子流程', prompt: '请按父级输入处理', agentId: '', type: 'subflow', subflowId: 'child-1' }
      ],
      edges: [{ from: 'p1', to: 'p2' }]
    }
    const { rt, events, calls } = makeRuntime({
      answer: (ag, text) => `产出<${ag.name}>`
    })
    const r = await rt.runFlow(parent, { getFlow: (id) => id === 'child-1' ? child : null })
    ok(r.ok === true, '子流程执行成功', r)
    const childEntry = calls.find(c => c.text.includes('【子流程输入】'))
    ok(childEntry?.text.includes('请按父级输入处理'), '子流程入口拿到父节点说明', childEntry?.text)
    ok(childEntry?.text.includes('产出<甲>'), '子流程入口拿到父级上游产出', childEntry?.text)
    const subDone = events.find(e => e.type === 'flow_node' && e.nodeId === 'p2' && e.status === 'done')
    ok(subDone?.output.includes('产出<乙>'), '子流程终端产出返回给父节点', subDone)
    ok(Array.isArray(subDone?.children) && subDone.children.length === 2, '子流程带有完整的内部节点记录', subDone?.children)
    ok(subDone?.childrenFlowName === '子流程甲', '子流程记录带画布名', subDone?.childrenFlowName)
  }

  // 6) 子流程递归保护
  {
    const flow = {
      id: 'self-1', name: '自己调用自己',
      nodes: [
        { id: 's1', title: '递归', prompt: '', agentId: '', type: 'subflow', subflowId: 'self-1' }
      ],
      edges: []
    }
    const { rt } = makeRuntime()
    const r = await rt.runFlow(flow, { getFlow: () => flow })
    ok(r.ok === false && /循环引用/.test(r.error || ''), '检测到直接递归子流程', r)
  }

  // 7) 节点传给下游：只传摘要 / 只传文件
  {
    const { rt, calls } = makeRuntime({
      answer: () => '完整正文在这里。\n【摘要】这是给下游的摘要。'
    })
    const flow = {
      nodes: [
        node('n1', '长文', '写详细内容', 'a1', { outputMode: 'summary' }),
        node('n2', '下游', '基于摘要继续', 'a2')
      ],
      edges: [{ from: 'n1', to: 'n2' }]
    }
    const r = await rt.runFlow(flow)
    ok(r.ok === true, '摘要模式流程执行成功', r)
    const next = calls.find(c => c.name === '乙')?.text || ''
    ok(next.includes('这是给下游的摘要。'), '下游收到摘要', next)
    ok(!next.includes('完整正文在这里。'), '下游没有收到完整正文', next)
  }
  {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-flow-'))
    try {
      fs.mkdirSync(path.join(temp, 'notes'), { recursive: true })
      fs.writeFileSync(path.join(temp, 'notes', 'a.md'), '# a\n')
      const { rt, calls } = makeRuntime({
        workspace: temp,
        answer: () => '我写好了。\n【文件】\nnotes/a.md'
      })
      const flow = {
        nodes: [
          node('n1', '写文件', '产出文件', 'a1', { outputMode: 'files' }),
          node('n2', '下游', '使用文件', 'a2')
        ],
        edges: [{ from: 'n1', to: 'n2' }]
      }
      const r = await rt.runFlow(flow)
      ok(r.ok === true, '文件模式流程执行成功', r)
      const next = calls.find(c => c.name === '乙')?.text || ''
      ok(next.includes('涉及文件：') && next.includes('notes/a.md'), '下游收到真实存在的文件清单', next)
      ok(!next.includes('我写好了。'), '文件模式不带整段正文', next)
    } finally {
      try { fs.rmSync(temp, { recursive: true, force: true }) } catch {}
    }
  }

  // 8) 带分支的续跑：已选的支路继续，未选的支路被跳过
  {
    const { rt, calls } = makeRuntime()
    const flow = {
      id: 'resume-branch',
      nodes: [
        { ...branchNode('b', '已选分支', '旧判断', '', 'ai'), status: 'done', output: '旧判断', pass: '【分支选择】走这边', branchTarget: 'yes', branchTitle: '走这边' },
        node('yes', '走这边', '继续执行', 'a1'),
        node('no', '不走这边', '不该执行', 'a2')
      ],
      edges: [{ from: 'b', to: 'yes' }, { from: 'b', to: 'no' }]
    }
    const r = await rt.runFlow(flow, { resume: true })
    ok(r.ok === true, '带分支的续跑成功', r)
    ok(calls.length === 1 && calls[0].name === '甲', '续跑只执行已选支路', calls.map(c => c.name))
    ok((calls[0]?.text || '').includes('【分支选择】走这边'), '已选分支的产出传给下游', calls[0]?.text)
  }

  // 9) 嵌套子流程：子流程里再调子流程，运行记录要有树
  {
    const grandchild = {
      id: 'grand-1', name: '孙流程',
      nodes: [node('g1', '孙级出口', '整理孙级结果', 'a2')],
      edges: []
    }
    const child = {
      id: 'child-2', name: '二级子流程',
      nodes: [
        node('c1', '二级入口', '处理二级输入', 'a1'),
        { id: 'c2', title: '调用孙流程', prompt: '继续调用', agentId: '', type: 'subflow', subflowId: 'grand-1' }
      ],
      edges: [{ from: 'c1', to: 'c2' }]
    }
    const parent = {
      id: 'parent-2', name: '父流程',
      nodes: [{ id: 'p1', title: '调用二级子流程', prompt: '一级调用', agentId: '', type: 'subflow', subflowId: 'child-2' }],
      edges: []
    }
    const map = { 'grand-1': grandchild, 'child-2': child }
    const { rt, events } = makeRuntime()
    const r = await rt.runFlow(parent, { getFlow: (id) => map[id] || null })
    ok(r.ok === true, '嵌套子流程执行成功', r)
    const doneP = events.find(e => e.type === 'flow_node' && e.nodeId === 'p1' && e.status === 'done')
    ok(Array.isArray(doneP?.children) && doneP.children.length === 2, '父级子流程记录里有两个子节点', doneP?.children)
    const nested = doneP?.children?.find(c => c.nodeId === 'c2')
    ok(nested?.children?.length === 1 && nested?.childrenFlowName === '孙流程', '子流程里再调子流程也带内部记录', nested)
    ok(nested?.children?.[0]?.nodeId === 'g1', '孙级节点记录到了最内层', nested?.children)
  }

  // 10) 人工确认拒绝：默认停止；设置“失败时跳过”时下游继续
  {
    const { rt, calls } = makeRuntime({
      onPrompt: (rt, e) => rt.answerFlowPrompt(e.token, { approved: false })
    })
    const flow = {
      nodes: [
        { id: 'n1', title: '人工确认', prompt: '确认一下', agentId: '', type: 'approval' },
        node('n2', '下游', '继续', 'a1')
      ],
      edges: [{ from: 'n1', to: 'n2' }]
    }
    const r = await rt.runFlow(flow)
    ok(r.ok === false && /审批未通过/.test(r.error || ''), '人工确认拒绝后停止', r)
    ok(calls.length === 0, '被拒绝时不执行下游', calls.length)
  }
  {
    const { rt, calls } = makeRuntime({
      onPrompt: (rt, e) => rt.answerFlowPrompt(e.token, { approved: false })
    })
    const flow = {
      nodes: [
        { id: 'n1', title: '人工确认', prompt: '确认一下', agentId: '', type: 'approval', onError: 'skip' },
        node('n2', '下游', '继续', 'a1')
      ],
      edges: [{ from: 'n1', to: 'n2' }]
    }
    const r = await rt.runFlow(flow)
    ok(r.ok === true, '人工确认拒绝且设置为跳过时流程继续', r)
    ok(calls.length === 1 && calls[0].name === '甲', '跳过人工确认后下游照常执行', calls.map(c => c.name))
  }

  console.log(failed ? `\n${failed} 项失败` : '\n全部通过')
  process.exit(failed ? 1 : 0)
})().catch(err => {
  console.error(err)
  process.exit(1)
})
