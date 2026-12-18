'use strict'
/**
 * 画布执行引擎。
 *
 * 和旧引擎的区别：
 *   - 图调度：一个节点完成后才解锁下游；同一时间最多并行 4 个节点
 *   - 条件分支：branch 节点选一条出边，其他出边整条支路跳过
 *   - 汇合：有多条入边的节点等所有上游都结束后，只拿“被选中”的上游产出
 *   - 人工节点：approval / 手动分支通过 flow_prompt 在画布里等用户
 *   - 子流程：subflow 节点调用另一个画布，入口节点拿到父流程传入，终端节点拼成返回值
 *   - 运行边界：每个画布调用都有自己的调用栈、取消、子调用记录
 *
 * 节点输出有两个概念：
 *   output = 节点卡片/运行记录里展示的完整结果
 *   pass   = 传给下游的内容，受节点的“传给下游”设置影响
 */

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const metering = require('./metering')

const FLOW_MAX_PARALLEL = 4
const FLOW_MAX_DEPTH = 10
const NODE_TYPES = new Set(['agent', 'branch', 'approval', 'subflow'])
const OUTPUT_MODES = new Set(['full', 'summary', 'files', 'none'])
const FILE_RE = /(?:[A-Za-z]:[\\/])?[^\s`"'<>|:*?]+?\.(?:md|txt|docx?|pdf|png|jpe?g|webp|gif|svg|csv|xlsx?|pptx?|json|py|js|ts|html|css|zip|mp4)\b/gi

const uid = (p = 'x') => p + '-' + crypto.randomBytes(4).toString('hex')
const clampInt = (v, min, max, fallback) => {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

class FlowEngine {
  constructor(runtime) {
    this.rt = runtime
    this.invocation = null
    this.getFlow = null
    this.promptWaiters = new Map()
  }

  emit(ev) {
    this.rt.emit(ev)
  }

  nodeType(node) {
    return NODE_TYPES.has(node?.type) ? node.type : 'agent'
  }

  nodeOutputMode(node) {
    return OUTPUT_MODES.has(node?.outputMode) ? node.outputMode : 'full'
  }

  nodeNeedsAgent(node) {
    const type = this.nodeType(node)
    if (type === 'agent') return true
    if (type === 'branch') return (node.branchMode === 'manual' ? 'manual' : 'ai') === 'ai'
    return false
  }

  makeNodeScope(node) {
    const maxCost = Number(node?.maxCost)
    return {
      nodeId: node?.id || '',
      title: node?.title || '',
      usage: metering.emptyUsage(),
      limits: {
        maxCalls: clampInt(node?.maxCalls, 0, 1000000, 0),
        maxTokens: clampInt(node?.maxTokens, 0, 1e12, 0),
        maxCost: Number.isFinite(maxCost) && maxCost > 0 ? maxCost : 0
      },
      logs: [],
      attempt: 0
    }
  }

  nodeProvider(node, agent) {
    if (node?.providerId) {
      const list = Array.isArray(this.rt?.cfg?.providers) ? this.rt.cfg.providers : []
      return list.find(p => p.id === node.providerId) || null
    }
    return this.rt.provider(agent)
  }

  nodeModel(node, prov, agent) {
    if (node?.model) return node.model
    if (node?.providerId) return (prov?.models && prov.models[0]) || ''
    return agent?.model || (prov?.models && prov.models[0]) || ''
  }

  nodePermissionCap(node, inv) {
    return metering.stricter(inv?.permissionCap, node?.permission) || ''
  }

  /** 拓扑排序；有环返回 null（只用它校验，不按它执行） */
  flowOrder(nodes, edges) {
    const byId = new Map(nodes.map(n => [n.id, n]))
    const indeg = new Map(nodes.map(n => [n.id, 0]))
    const next = new Map(nodes.map(n => [n.id, []]))
    for (const e of edges || []) {
      if (!byId.has(e.from) || !byId.has(e.to) || e.from === e.to) continue
      next.get(e.from).push(e.to)
      indeg.set(e.to, (indeg.get(e.to) || 0) + 1)
    }
    const queue = nodes.filter(n => (indeg.get(n.id) || 0) === 0).map(n => n.id)
    const order = []
    while (queue.length) {
      const id = queue.shift()
      order.push(byId.get(id))
      for (const to of next.get(id)) {
        const v = indeg.get(to) - 1
        indeg.set(to, v)
        if (v === 0) queue.push(to)
      }
    }
    return order.length === nodes.length ? order : null
  }

  // ────────────────────────────── 顶层入口

  /**
   * @param {object} flow {id,name,nodes,edges}
   * @param {object} options {resume, onlyNodeId, getFlow(id)}
   */
  async runFlow(flow, options = {}) {
    if (this.invocation || this.rt._flowRunning) {
      this.emit({ type: 'flow_error', error: '已经有一个工作流在运行了' })
      return { ok: false, error: '已经有一个工作流在运行了' }
    }
    const nodes = Array.isArray(flow?.nodes) ? flow.nodes : []
    const edges = Array.isArray(flow?.edges) ? flow.edges : []
    if (!nodes.length) {
      this.emit({ type: 'flow_error', error: '画布上还没有节点' })
      return { ok: false, error: '画布上还没有节点' }
    }
    if (!this.flowOrder(nodes, edges)) {
      this.emit({ type: 'flow_error', error: '通路里存在循环，没法排出执行顺序' })
      return { ok: false, error: '通路里存在循环，没法排出执行顺序' }
    }

    const nodeMap = new Map(nodes.map(n => [n.id, n]))
    const onlyNodeId = options.onlyNodeId ? String(options.onlyNodeId) : ''
    const resume = !!options.resume && !onlyNodeId
    if (onlyNodeId && !nodeMap.has(onlyNodeId)) {
      this.emit({ type: 'flow_error', error: '要重跑的节点已经不在画布上了' })
      return { ok: false, error: '要重跑的节点已经不在画布上了' }
    }
    if (resume) {
      const left = nodes.filter(n => !['done', 'skipped'].includes(String(n.status || '')))
      if (!left.length) {
        this.emit({ type: 'flow_error', error: '没有需要继续执行的节点了' })
        return { ok: false, error: '没有需要继续执行的节点了' }
      }
    }

    this.getFlow = typeof options.getFlow === 'function' ? options.getFlow : null
    this.rt._flowRunning = true
    const inv = this.makeInvocation(flow, {
      topLevel: true,
      resume,
      onlyNodeId,
      depth: 0,
      callStack: [String(flow.id || '')],
      parent: null,
      initialInput: ''
    })
    inv.emitNode = (ev) => this.emit(ev)
    this.invocation = inv

    const mode = onlyNodeId ? 'node' : 'flow'
    const total = onlyNodeId ? 1 : (resume
      ? nodes.filter(n => !['done', 'skipped'].includes(String(n.status || ''))).length
      : nodes.length)
    // 让界面先切到这次运行的画布；它不进事件日志，避免每次运行都把整张画布存一份。
    this.emit({ type: 'flow_context', flow: JSON.parse(JSON.stringify(flow)), transient: true })
    this.emit({
      type: 'flow_start',
      flowId: String(flow.id || ''),
      flowName: String(flow.name || ''),
      total,
      resume,
      mode,
      nodeId: onlyNodeId || undefined
    })

    let result
    try {
      result = onlyNodeId
        ? await this.runSingleNode(flow, inv, onlyNodeId)
        : await this.executeFlowGraph(flow, inv, { resume })
    } catch (err) {
      result = { status: 'error', error: err?.message || String(err) }
    } finally {
      // 正常结束时不会有东西在等；保险起见，清掉这一轮遗留的等待
      try { this.cancelInvocation(inv, 'cleanup') } catch {}
      this.invocation = null
      this.getFlow = null
      this.rt._flowRunning = false
    }

    const stopped = result.status === 'stopped'
    const error = result.status === 'error' ? (result.error || '工作流执行失败') : ''
    const event = {
      type: 'flow_done',
      flowId: String(flow.id || ''),
      flowName: String(flow.name || ''),
      ok: !error && !stopped,
      error: error || undefined,
      stopped,
      mode,
      outputs: result.outputs || {},
      skipped: result.skipped || []
    }
    this.emit(event)
    return {
      ok: event.ok,
      error: event.error,
      stopped,
      outputs: event.outputs,
      skipped: event.skipped,
      mode
    }
  }

  stopFlow(reason = 'stopped') {
    if (!this.invocation) return
    this.cancelInvocation(this.invocation, reason)
  }

  answerPrompt(token, value) {
    const w = this.promptWaiters.get(String(token))
    if (!w) return false
    this.promptWaiters.delete(String(token))
    w.inv.prompts.delete(String(token))
    try { w.resolve(value) } catch {}
    return true
  }

  // ────────────────────────────── 一次画布调用

  makeInvocation(flow, opts = {}, parent = null) {
    return {
      id: uid('inv'),
      flowId: String(flow.id || ''),
      flowName: String(flow.name || '画布'),
      parent,
      depth: opts.depth || 0,
      callStack: Array.isArray(opts.callStack) ? [...opts.callStack] : [],
      initialInput: opts.initialInput || '',
      resume: !!opts.resume,
      onlyNodeId: opts.onlyNodeId || '',
      topLevel: !!opts.topLevel,
      permissionCap: opts.permissionCap || '',
      budgets: Array.isArray(opts.budgets) ? [...opts.budgets] : [],
      abort: false,
      abortReason: '',
      agents: new Set(),
      prompts: new Set(),
      children: new Set(),
      emitNode: () => {}
    }
  }

  cancelInvocation(inv, reason = 'stopped') {
    if (!inv || inv.abort) return
    inv.abort = true
    inv.abortReason = reason
    for (const child of [...inv.children]) this.cancelInvocation(child, reason)
    for (const agent of [...inv.agents]) this.rt.abortRun(agent)
    for (const token of [...inv.prompts]) {
      const w = this.promptWaiters.get(token)
      this.promptWaiters.delete(token)
      inv.prompts.delete(token)
      try { w?.resolve?.({ cancelled: true, reason }) } catch {}
      this.emit({ type: 'flow_prompt_cancel', token, reason })
    }
  }

  async waitAgentIdle(inv, agent, timeoutMs = 15 * 60 * 1000) {
    const started = Date.now()
    while (agent.status !== 'idle') {
      if (inv.abort) return false
      if (Date.now() - started > timeoutMs) return false
      await sleep(400)
    }
    return true
  }

  async askPrompt(inv, payload) {
    if (inv.abort) return { cancelled: true, reason: inv.abortReason }
    const token = uid('prompt')
    const p = new Promise(resolve => {
      this.promptWaiters.set(token, { inv, resolve })
      inv.prompts.add(token)
    })
    this.emit({
      type: 'flow_prompt',
      token,
      ...payload,
      flowId: inv.flowId,
      flowName: inv.flowName
    })
    return p
  }

  // ────────────────────────────── 图调度

  async executeFlowGraph(flow, inv, opts = {}) {
    const nodes = Array.isArray(flow?.nodes) ? flow.nodes : []
    const rawEdges = Array.isArray(flow?.edges) ? flow.edges : []
    if (!nodes.length) return { status: 'error', error: '画布里没有节点' }
    if (!this.flowOrder(nodes, rawEdges)) return { status: 'error', error: '通路里存在循环' }

    const nodeMap = new Map(nodes.map(n => [n.id, n]))
    const edges = rawEdges
      .filter(e => e && nodeMap.has(e.from) && nodeMap.has(e.to) && e.from !== e.to)
      .map((e, i) => ({ id: e.id || ('e' + i), from: String(e.from), to: String(e.to), state: 'pending' }))
    const outEdges = new Map(nodes.map(n => [n.id, []]))
    const inEdges = new Map(nodes.map(n => [n.id, []]))
    for (const e of edges) {
      outEdges.get(e.from).push(e)
      inEdges.get(e.to).push(e)
    }

    const st = new Map(nodes.map(n => [n.id, {
      node: n,
      type: this.nodeType(n),
      status: 'pending',
      output: '',
      pass: '',
      error: '',
      attempts: 0,
      elapsedMs: 0,
      branchTarget: '',
      branchTitle: '',
      children: null,
      childrenFlowName: '',
      cascade: false
    }]))

    const emitNode = inv.emitNode || (() => {})
    const readyQueue = []
    const running = new Map()
    const newlySkipped = []
    let failure = ''

    const restoreResolved = () => {
      if (!opts.resume) return
      for (const n of nodes) {
        const sourceStatus = String(n.status || '')
        if (sourceStatus !== 'done' && sourceStatus !== 'skipped') continue
        const s = st.get(n.id)
        if (sourceStatus === 'done' && s.type === 'branch') {
          const target = String(n.branchTarget || '')
          if (!(outEdges.get(n.id) || []).some(e => e.to === target)) continue
        }
        s.status = sourceStatus === 'done' ? 'done' : 'skipped'
        s.output = String(n.output || '')
        s.pass = n.pass != null ? String(n.pass) : (s.status === 'done' ? this.applyOutputMode(n, s.output) : '')
        s.error = String(n.error || '')
        s.attempts = Number(n.attempts) || 0
        s.elapsedMs = Number(n.elapsedMs) || 0
        s.branchTarget = s.type === 'branch' && s.status === 'done' ? String(n.branchTarget || '') : ''
        s.branchTitle = s.type === 'branch' && s.status === 'done' ? String(n.branchTitle || '') : ''
        s.cascade = s.status === 'skipped' ? !!n.cascade : false
      }
    }

    const resolveEdgesFor = (nodeId) => {
      const s = st.get(nodeId)
      for (const e of outEdges.get(nodeId) || []) {
        if (e.state !== 'pending') continue
        // 普通节点“失败后跳过”沿用旧行为：下游仍可继续（拿不到这条产出）。
        // 分支没选中的支路、以及被连带跳过的节点，才把下游一起断掉。
        if (s.status === 'skipped') e.state = (s.type !== 'branch' && !s.cascade) ? 'active' : 'inactive'
        else if (s.type === 'branch') e.state = (e.to === s.branchTarget ? 'active' : 'inactive')
        else e.state = 'active'
      }
    }

    const markSkipped = (nodeId, reason) => {
      const s = st.get(nodeId)
      if (!s || s.status !== 'pending') return
      s.status = 'skipped'
      s.error = reason
      s.cascade = true
      emitNode({
        type: 'flow_node', nodeId, status: 'skipped', error: reason,
        attempts: 0, elapsedMs: 0, cascade: true
      })
      newlySkipped.push({ nodeId, title: s.node.title || '', error: reason })
      resolveEdgesFor(nodeId)
      for (const e of outEdges.get(nodeId) || []) maybeAdvance(e.to)
    }

    const maybeAdvance = (nodeId) => {
      const s = st.get(nodeId)
      if (!s || s.status !== 'pending') return
      const ins = inEdges.get(nodeId) || []
      if (ins.some(e => e.state === 'pending')) return
      if (ins.length && ins.every(e => e.state === 'inactive')) {
        markSkipped(nodeId, '上游分支没有选中这个节点')
        return
      }
      s.status = 'ready'
      readyQueue.push(nodeId)
    }

    restoreResolved()
    for (const n of nodes) if (st.get(n.id).status !== 'pending') resolveEdgesFor(n.id)
    for (const n of nodes) if (st.get(n.id).status === 'pending') maybeAdvance(n.id)

    const buildEnv = (nodeId) => {
      const s = st.get(nodeId)
      const ins = inEdges.get(nodeId) || []
      const upstream = []
      for (const e of ins) {
        if (e.state !== 'active') continue
        const src = st.get(e.from)
        if (!src || src.status !== 'done') continue
        upstream.push({ title: src.node.title || '上游节点', text: src.pass || '', nodeId: e.from })
      }
      const isEntry = ins.length === 0
      if (isEntry && inv.initialInput) upstream.unshift({ title: '子流程输入', text: inv.initialInput, nodeId: '' })
      const upstreamText = upstream
        .map(u => `--- ${u.title} ---\n${u.text || '（没有文字产出）'}`)
        .join('\n\n')
      return {
        inv,
        upstream,
        upstreamText,
        isEntry,
        outgoingTargets: (outEdges.get(nodeId) || []).map(e => {
          const t = nodeMap.get(e.to)
          return { id: e.to, title: String(t?.title || '') }
        })
      }
    }

    const finishNode = (nodeId, res) => {
      const s = st.get(nodeId)
      if (!s) return
      const node = s.node
      if (res.status === 'done') {
        s.status = 'done'
        s.output = res.output != null ? String(res.output) : ''
        s.pass = res.pass != null ? String(res.pass) : this.applyOutputMode(node, s.output)
        s.error = ''
        s.attempts = Number(res.attempts) || 0
        s.elapsedMs = Number(res.elapsedMs) || 0
        s.branchTarget = String(res.branchTarget || '')
        s.branchTitle = String(res.branchTitle || '')
        s.children = res.children || null
        s.childrenFlowName = String(res.childrenFlowName || '')
        resolveEdgesFor(nodeId)
        for (const e of outEdges.get(nodeId) || []) maybeAdvance(e.to)
        return
      }
      if (res.status === 'skipped') {
        s.status = 'skipped'
        s.error = res.error || '节点被跳过'
        s.cascade = false
        s.branchTarget = ''
        s.branchTitle = ''
        s.attempts = Number(res.attempts) || 0
        s.elapsedMs = Number(res.elapsedMs) || 0
        s.children = res.children || null
        s.childrenFlowName = String(res.childrenFlowName || '')
        newlySkipped.push({ nodeId, title: node.title || '', error: s.error })
        resolveEdgesFor(nodeId)
        for (const e of outEdges.get(nodeId) || []) maybeAdvance(e.to)
        return
      }
      if (res.status === 'error') {
        s.status = 'error'
        s.error = res.error || '执行失败'
        s.output = String(res.output || '')
        s.branchTarget = ''
        s.branchTitle = ''
        s.attempts = Number(res.attempts) || 0
        s.elapsedMs = Number(res.elapsedMs) || 0
        s.children = res.children || null
        s.childrenFlowName = String(res.childrenFlowName || '')
        if (!inv.abort) {
          failure = `节点「${node.title || '未命名'}」：${s.error}`
          this.cancelInvocation(inv, 'error')
        }
        return
      }
      // stopped（被停止/被取消）
      s.status = 'stopped'
      s.children = res.children || null
      s.childrenFlowName = String(res.childrenFlowName || '')
    }

    while (true) {
      if (!inv.abort && !failure) {
        while (running.size < FLOW_MAX_PARALLEL && readyQueue.length) {
          const nodeId = readyQueue.shift()
          const s = st.get(nodeId)
          if (!s || s.status !== 'ready') continue
          s.status = 'running'
          const env = buildEnv(nodeId)
          const p = this.runNodeWithPolicy(s.node, env)
            .then(res => ({ nodeId, res }))
            .catch(err => ({ nodeId, res: { status: 'error', error: err?.message || String(err), retryable: false } }))
          running.set(nodeId, p)
        }
      }
      if (!running.size) break
      const done = await Promise.race([...running.values()])
      running.delete(done.nodeId)
      finishNode(done.nodeId, done.res)
    }

    const unresolved = [...st.values()].filter(s => s.status === 'pending' || s.status === 'ready')
    if (!failure && !inv.abort && unresolved.length) failure = '流程没有执行完（有节点无法到达）'

    const status = failure ? 'error' : (inv.abort ? 'stopped' : 'done')
    const outputMap = {}
    for (const [nodeId, s] of st) {
      if (s.status === 'done') outputMap[nodeId] = s.pass || ''
    }
    const terminalOutputs = []
    for (const n of nodes) {
      if ((outEdges.get(n.id) || []).length) continue
      const s = st.get(n.id)
      if (s.status === 'done') terminalOutputs.push({
        nodeId: n.id,
        title: n.title || '',
        text: s.pass || '',
        output: s.output || ''
      })
    }
    const skipped = []
    for (const [nodeId, s] of st) {
      if (s.status === 'skipped') skipped.push({ nodeId, title: s.node.title || '', error: s.error || '' })
    }
    return {
      status,
      error: failure || '',
      outputs: outputMap,
      terminalOutputs,
      skipped: skipped.length ? skipped : newlySkipped,
      abortReason: inv.abortReason
    }
  }

  // ────────────────────────────── 单节点重跑

  async runSingleNode(flow, inv, nodeId) {
    const nodes = Array.isArray(flow?.nodes) ? flow.nodes : []
    const rawEdges = Array.isArray(flow?.edges) ? flow.edges : []
    const nodeMap = new Map(nodes.map(n => [n.id, n]))
    const node = nodeMap.get(nodeId)
    if (!node) return { status: 'error', error: '要重跑的节点已经不在画布上了' }
    const edges = rawEdges.filter(e => e && nodeMap.has(e.from) && nodeMap.has(e.to) && e.from !== e.to)

    const upstream = []
    for (const e of edges) {
      if (e.to !== nodeId) continue
      const src = nodeMap.get(e.from)
      if (!src || String(src.status) !== 'done') continue
      if (this.nodeType(src) === 'branch' && String(src.branchTarget || '') !== nodeId) continue
      const text = src.pass != null ? String(src.pass) : this.applyOutputMode(src, String(src.output || ''))
      upstream.push({ title: src.title || '上游节点', text, nodeId: src.id })
    }
    const env = {
      inv,
      upstream,
      upstreamText: upstream.map(u => `--- ${u.title} ---\n${u.text || '（没有文字产出）'}`).join('\n\n'),
      isEntry: true,
      outgoingTargets: edges.filter(e => e.from === nodeId).map(e => {
        const t = nodeMap.get(e.to)
        return { id: e.to, title: String(t?.title || '') }
      })
    }

    const res = await this.runNodeWithPolicy(node, env)
    if (res.status === 'done') {
      return {
        status: 'done',
        error: '',
        outputs: { [nodeId]: res.pass != null ? res.pass : String(res.output || '') },
        skipped: [],
        terminalOutputs: [{ nodeId, title: node.title || '', text: res.pass || '', output: res.output || '' }]
      }
    }
    if (res.status === 'skipped') {
      return {
        status: 'done',
        error: '',
        outputs: {},
        skipped: [{ nodeId, title: node.title || '', error: res.error || '' }]
      }
    }
    if (res.status === 'stopped') return { status: 'stopped', error: '', outputs: {}, skipped: [] }
    return { status: 'error', error: res.error || '节点执行失败', outputs: {}, skipped: [] }
  }

  // ────────────────────────────── 节点策略：重试 / 跳过 / 超时

  async runNodeWithPolicy(node, env) {
    const inv = env.inv
    const type = this.nodeType(node)
    const needsAgent = this.nodeNeedsAgent(node)
    const agent = needsAgent && node.agentId ? this.rt.agents.get(node.agentId) : null
    const agentId = needsAgent ? (agent?.id || node.agentId || '') : ''
    const onError = ['stop', 'retry', 'skip'].includes(node.onError) ? node.onError : 'stop'
    const retries = clampInt(node.retries, 0, 10, 1)
    const startedAt = Date.now()
    const scope = this.makeNodeScope(node)
    let attempts = 0
    let lastError = ''

    const stoppedResult = (res = null) => {
      const elapsedMs = Date.now() - startedAt
      const stopError = inv.abortReason === 'error' ? '因其他节点失败而停止' : '运行已停止'
      if (attempts > 0) {
        inv.emitNode({
          type: 'flow_node', nodeId: node.id, status: 'stopped', attempt: attempts, agentId,
          attempts, elapsedMs, error: stopError,
          children: res?.children || undefined,
          childrenFlowName: res?.childrenFlowName || undefined,
          usage: scope.usage, logs: scope.logs
        })
      }
      return {
        status: 'stopped', attempts, elapsedMs, error: stopError,
        children: res?.children, childrenFlowName: res?.childrenFlowName,
        usage: scope.usage, logs: scope.logs
      }
    }

    while (true) {
      if (inv.abort) return stoppedResult()
      attempts++
      scope.attempt = attempts
      inv.emitNode({
        type: 'flow_node', nodeId: node.id, status: 'running', attempt: attempts, agentId,
        usage: scope.usage, logs: scope.logs
      })

      let res
      try {
        res = await this.runNodeOnce(node, env, scope)
      } catch (err) {
        res = { status: 'error', error: err?.message || String(err), retryable: true }
      }

      if (inv.abort) return stoppedResult(res)
      if (res.status === 'done') {
        const elapsedMs = Date.now() - startedAt
        inv.emitNode({
          type: 'flow_node', nodeId: node.id, status: 'done',
          output: res.output != null ? String(res.output) : '',
          pass: res.pass != null ? String(res.pass) : '',
          branchTarget: String(res.branchTarget || ''),
          branchTitle: String(res.branchTitle || ''),
          children: res.children || undefined,
          childrenFlowName: res.childrenFlowName || undefined,
          attempts, elapsedMs, agentId,
          usage: scope.usage, logs: scope.logs
        })
        return { ...res, attempts, elapsedMs, usage: scope.usage, logs: scope.logs }
      }
      if (res.status === 'stopped') return stoppedResult(res)

      lastError = res.error || '节点执行失败'
      const canRetry = res.retryable !== false
      if (onError === 'retry' && attempts <= retries && canRetry) {
        inv.emitNode({
          type: 'flow_node', nodeId: node.id, status: 'retry', attempt: attempts,
          error: lastError, attempts, elapsedMs: Date.now() - startedAt, agentId,
          usage: scope.usage, logs: scope.logs
        })
        await sleep(400)
        continue
      }
      if (onError === 'skip') {
        const elapsedMs = Date.now() - startedAt
        inv.emitNode({
          type: 'flow_node', nodeId: node.id, status: 'skipped', error: lastError,
          children: res.children || undefined,
          childrenFlowName: res.childrenFlowName || undefined,
          attempts, elapsedMs, agentId,
          usage: scope.usage, logs: scope.logs
        })
        return {
          status: 'skipped', error: lastError, children: res.children, childrenFlowName: res.childrenFlowName,
          attempts, elapsedMs, usage: scope.usage, logs: scope.logs
        }
      }
      const elapsedMs = Date.now() - startedAt
      inv.emitNode({
        type: 'flow_node', nodeId: node.id, status: 'error', error: lastError,
        children: res.children || undefined,
        childrenFlowName: res.childrenFlowName || undefined,
        attempts, elapsedMs, agentId,
        usage: scope.usage, logs: scope.logs
      })
      return {
        status: 'error', error: lastError, children: res.children, childrenFlowName: res.childrenFlowName,
        attempts, elapsedMs, usage: scope.usage, logs: scope.logs
      }
    }
  }

  async runNodeOnce(node, env, scope) {
    const type = this.nodeType(node)
    if (type === 'branch') return this.runBranchNode(node, env, scope)
    if (type === 'approval') return this.runApprovalNode(node, env)
    if (type === 'subflow') return this.runSubflowNode(node, env, scope)
    return this.runAgentNode(node, env, scope)
  }

  async runAgentNode(node, env, scope) {
    const agent = node.agentId ? this.rt.agents.get(node.agentId) : null
    if (!agent) return { status: 'error', error: '这个节点没有指定成员', retryable: false }
    const prov = this.nodeProvider(node, agent)
    if (!prov) {
      return {
        status: 'error',
        error: node.providerId ? '节点指定的 API 通道不存在，请重新选择' : `成员「${agent.name}」没有可用的 API 通道`,
        retryable: false
      }
    }
    if (!String(prov.baseUrl || '').trim()) {
      return { status: 'error', error: `通道「${prov.name || '未命名'}」缺少 API 地址`, retryable: false }
    }
    if (!this.nodeModel(node, prov, agent)) {
      return { status: 'error', error: '这个节点没有可用的模型，请在节点或成员里填一个模型名', retryable: false }
    }
    const task = this.buildAgentTask(node, env)
    const run = await this.runAgentTask(env.inv, agent, task, {
      timeoutSec: clampInt(node.timeoutSec, 0, 7200, 0),
      maxSteps: clampInt(node.maxSteps, 0, 100, 0),
      origin: `工作流 · ${node.title || '节点'}`,
      providerId: node.providerId || '',
      model: node.model || '',
      permissionCap: this.nodePermissionCap(node, env.inv),
      budgets: [...(env.inv.budgets || []), scope],
      logs: scope.logs,
      attempt: scope.attempt
    })
    if (run.status !== 'done') return run
    return {
      status: 'done',
      output: run.answer,
      pass: this.applyOutputMode(node, run.answer)
    }
  }

  async runBranchNode(node, env, scope) {
    const targets = env.outgoingTargets || []
    if (!targets.length) return { status: 'error', error: '分支节点没有出口', retryable: false }
    const titles = targets.map(t => String(t.title || '').trim())
    if (titles.some(t => !t)) return { status: 'error', error: '分支目标节点缺少标题', retryable: false }
    const dup = titles.filter((t, i, a) => a.indexOf(t) !== i)
    if (dup.length) return { status: 'error', error: `分支目标标题重复：${[...new Set(dup)].join('、')}`, retryable: false }
    const titleToTarget = new Map(targets.map((t, i) => [titles[i], t]))
    const mode = node.branchMode === 'manual' ? 'manual' : 'ai'

    // 只有一个出口时不需要决策，直接当“通道路过”用
    if (targets.length === 1) {
      const t = targets[0]
      const label = titles[0]
      const pass = this.buildBranchPass(env.upstreamText, label, '（只有一个出口，自动选择）')
      return {
        status: 'done',
        output: `自动选择分支：${label}`,
        pass: this.applyOutputMode(node, pass),
        branchTarget: t.id,
        branchTitle: label
      }
    }

    if (mode === 'manual') {
      const ans = await this.askPrompt(env.inv, {
        kind: 'branch',
        nodeId: node.id,
        nodeTitle: node.title || '',
        prompt: String(node.prompt || '').trim() || '请选择接下来要走的分支',
        content: env.upstreamText,
        options: targets.map((t, i) => ({ id: t.id, title: titles[i] })),
        allowEdit: false
      })
      if (ans && ans.cancelled) return { status: 'stopped' }
      const raw = ans && typeof ans === 'object' ? (ans.choice ?? ans.value ?? ans.id) : ans
      const target = targets.find(t => t.id === raw) || titleToTarget.get(String(raw || '').trim())
      if (!target) return { status: 'error', error: '没有选择有效的分支', retryable: true }
      const label = target.title || target.id
      const pass = this.buildBranchPass(env.upstreamText, label, '（用户手动选择）')
      return {
        status: 'done',
        output: `手动选择分支：${label}`,
        pass: this.applyOutputMode(node, pass),
        branchTarget: target.id,
        branchTitle: label
      }
    }

    const agent = node.agentId ? this.rt.agents.get(node.agentId) : null
    if (!agent) return { status: 'error', error: '分支节点没有指定成员', retryable: false }
    const prov = this.nodeProvider(node, agent)
    if (!prov) {
      return {
        status: 'error',
        error: node.providerId ? '节点指定的 API 通道不存在，请重新选择' : `成员「${agent.name}」没有可用的 API 通道`,
        retryable: false
      }
    }
    if (!String(prov.baseUrl || '').trim()) {
      return { status: 'error', error: `通道「${prov.name || '未命名'}」缺少 API 地址`, retryable: false }
    }
    if (!this.nodeModel(node, prov, agent)) {
      return { status: 'error', error: '这个节点没有可用的模型，请在节点或成员里填一个模型名', retryable: false }
    }
    const options = targets.map((t, i) => ({ id: t.id, title: titles[i] }))
    const task = this.buildBranchTask(node, env, titles)
    const run = await this.runAgentTask(env.inv, agent, task, {
      timeoutSec: clampInt(node.timeoutSec, 0, 7200, 0),
      maxSteps: clampInt(node.maxSteps, 0, 100, 0),
      origin: `工作流分支 · ${node.title || '节点'}`,
      providerId: node.providerId || '',
      model: node.model || '',
      permissionCap: this.nodePermissionCap(node, env.inv),
      budgets: [...(env.inv.budgets || []), scope],
      logs: scope.logs,
      attempt: scope.attempt
    })
    if (run.status !== 'done') return run
    const chosen = this.parseBranchChoice(run.answer, options)
    if (!chosen) {
      return {
        status: 'error',
        error: `没能从回复里识别出分支选择（可选：${titles.join(' / ')}）`,
        retryable: true
      }
    }
    const pass = this.buildBranchPass(env.upstreamText, chosen.title, run.answer)
    return {
      status: 'done',
      output: run.answer,
      pass: this.applyOutputMode(node, pass),
      branchTarget: chosen.id,
      branchTitle: chosen.title
    }
  }

  async runApprovalNode(node, env) {
    const ans = await this.askPrompt(env.inv, {
      kind: 'approval',
      nodeId: node.id,
      nodeTitle: node.title || '',
      prompt: String(node.prompt || '').trim() || '请确认是否继续',
      content: env.upstreamText,
      allowEdit: node.allowEdit !== false
    })
    if (ans && ans.cancelled) return { status: 'stopped' }
    const approved = ans === true || (ans && typeof ans === 'object' && ans.approved === true)
    if (!approved) return { status: 'error', error: '审批未通过', retryable: false }
    const content = ans && typeof ans === 'object' && ans.text != null ? String(ans.text) : env.upstreamText
    return {
      status: 'done',
      output: content,
      pass: this.applyOutputMode(node, content)
    }
  }

  async runSubflowNode(node, env, scope) {
    const inv = env.inv
    const subflowId = String(node.subflowId || '')
    if (!subflowId) return { status: 'error', error: '没有选择子流程', retryable: false }
    if (!this.getFlow) return { status: 'error', error: '当前环境无法读取子流程', retryable: false }
    const childFlow = this.getFlow(subflowId)
    if (!childFlow) return { status: 'error', error: '子流程不存在或不属于当前工作区', retryable: false }
    if (inv.callStack.includes(subflowId)) {
      return {
        status: 'error',
        error: `检测到子流程循环引用：${[...inv.callStack, subflowId].join(' → ')}`,
        retryable: false
      }
    }
    if (inv.depth + 1 > FLOW_MAX_DEPTH) {
      return { status: 'error', error: `子流程嵌套太深（最多 ${FLOW_MAX_DEPTH} 层）`, retryable: false }
    }
    const childNodes = Array.isArray(childFlow.nodes) ? childFlow.nodes : []
    const childEdges = Array.isArray(childFlow.edges) ? childFlow.edges : []
    if (!childNodes.length) return { status: 'error', error: '子流程里没有节点', retryable: false }
    if (!this.flowOrder(childNodes, childEdges)) return { status: 'error', error: '子流程通路里存在循环', retryable: false }

    const childInv = this.makeInvocation(childFlow, {
      depth: inv.depth + 1,
      callStack: [...inv.callStack, subflowId],
      initialInput: this.buildSubflowInput(node, env),
      parent: inv,
      topLevel: false,
      permissionCap: this.nodePermissionCap(node, inv),
      budgets: [...(inv.budgets || []), scope]
    }, inv)
    const collector = this.makeChildCollector(childFlow)
    childInv.emitNode = (ev) => this.collectChildEvent(collector, ev)
    inv.children.add(childInv)

    const timeoutSec = clampInt(node.timeoutSec, 0, 7200, 0)
    let timer = null
    let settled = false
    let timedOut = false
    let childResult
    try {
      if (timeoutSec > 0) {
        timer = setTimeout(() => {
          if (settled) return
          timedOut = true
          this.cancelInvocation(childInv, 'timeout')
        }, timeoutSec * 1000)
      }
      childResult = await this.executeFlowGraph(childFlow, childInv, { resume: false })
    } catch (err) {
      childResult = { status: 'error', error: err?.message || String(err) }
    } finally {
      settled = true
      if (timer) clearTimeout(timer)
      inv.children.delete(childInv)
    }

    const children = this.finalizeChildCollector(collector)
    const childrenFlowName = childFlow.name || subflowId
    if (inv.abort) return { status: 'stopped', children, childrenFlowName }
    if (timedOut) return { status: 'error', error: `子流程超时（${timeoutSec} 秒）`, retryable: true, children, childrenFlowName }
    if (childResult.status === 'error') {
      return {
        status: 'error',
        error: `子流程「${childrenFlowName}」失败：${childResult.error || '未知错误'}`,
        retryable: true,
        children,
        childrenFlowName
      }
    }
    if (childResult.status === 'stopped') {
      return { status: 'error', error: `子流程「${childrenFlowName}」被中断`, retryable: true, children, childrenFlowName }
    }

    const terminals = Array.isArray(childResult.terminalOutputs) ? childResult.terminalOutputs : []
    if (!terminals.length) {
      return { status: 'error', error: `子流程「${childrenFlowName}」没有可用的终端产出`, retryable: true, children, childrenFlowName }
    }
    let output = ''
    if (terminals.length === 1) {
      output = String(terminals[0].text || '')
    } else {
      output = `【子流程：${childrenFlowName}】\n\n` + terminals
        .map(t => `--- ${t.title || '终端节点'} ---\n${t.text || '（没有文字产出）'}`)
        .join('\n\n')
    }
    return {
      status: 'done',
      output,
      pass: this.applyOutputMode(node, output),
      children,
      childrenFlowName
    }
  }

  // ────────────────────────────── 成员执行 / 输出

  async runAgentTask(inv, agent, text, opts = {}) {
    if (inv.abort) return { status: 'stopped' }
    const ready = await this.waitAgentIdle(inv, agent)
    if (inv.abort) return { status: 'stopped' }
    if (!ready) {
      return {
        status: 'error',
        error: `成员「${agent.name}」一直没空闲（可能还在处理别的任务）`,
        retryable: false
      }
    }

    const maxSteps = clampInt(opts.maxSteps, 0, 100, 0)
    const prevMaxSteps = agent.maxSteps
    const effectiveMaxSteps = maxSteps > 0 ? maxSteps : prevMaxSteps
    if (maxSteps > 0) agent.maxSteps = maxSteps

    const timeoutSec = clampInt(opts.timeoutSec, 0, 7200, 0)
    const from = Array.isArray(agent.history) ? agent.history.length : 0
    let timedOut = false
    let settled = false
    let timer = null
    let runError = ''
    agent._limitError = ''
    inv.agents.add(agent)
    try {
      const p = this.rt.run(agent, text, {
        origin: opts.origin || '工作流',
        overrides: { providerId: opts.providerId || '', model: opts.model || '' },
        permissionCap: opts.permissionCap || '',
        budgets: Array.isArray(opts.budgets) ? opts.budgets : [],
        logs: opts.logs || null,
        attempt: opts.attempt || 1,
        flow: true
      })
      if (timeoutSec > 0) {
        timer = setTimeout(() => {
          if (settled) return
          timedOut = true
          this.rt.abortRun(agent)
        }, timeoutSec * 1000)
      }
      await p
    } catch (err) {
      runError = err?.message || String(err)
    } finally {
      settled = true
      if (timer) clearTimeout(timer)
      inv.agents.delete(agent)
      agent.maxSteps = prevMaxSteps
    }

    if (inv.abort) return { status: 'stopped' }
    if (timedOut) return { status: 'error', error: `节点超时（${timeoutSec} 秒）`, retryable: true }
    if (agent._killed) return { status: 'error', error: '成员被手动停止', retryable: false }
    if (agent._limitError) return { status: 'error', error: agent._limitError, retryable: false, limitHit: true }
    if (runError) return { status: 'error', error: runError, retryable: true }
    if (agent._lastRunError) return { status: 'error', error: `执行出错：${agent._lastRunError}`, retryable: true }
    if (agent._maxStepsHit) {
      return { status: 'error', error: `达到最大步数（${effectiveMaxSteps}）仍未完成`, retryable: true }
    }

    let answer = ''
    const history = Array.isArray(agent.history) ? agent.history : []
    for (let i = history.length - 1; i >= from; i--) {
      const m = history[i]
      if (m && m.role === 'assistant' && m.content) {
        answer = String(m.content)
        break
      }
    }
    if (!answer.trim()) return { status: 'error', error: '没有产出', retryable: true }
    return { status: 'done', answer }
  }

  buildAgentTask(node, env) {
    const prompt = String(node.prompt || '').trim() || `请完成节点「${node.title || '未命名'}」`
    let task
    if (env.isEntry && env.inv.initialInput && env.upstream.length === 1) {
      task = [
        prompt,
        '',
        '【子流程输入】',
        env.upstream[0].text || '（空）',
        '',
        '请根据子流程输入完成本节点任务，输出最终结果。'
      ].join('\n')
    } else if (env.upstream.length) {
      task = [
        prompt,
        '',
        '【上游节点的产出，请合并进你的结果】',
        ...env.upstream.map(u => `--- ${u.title} ---\n${u.text || '（无文字产出）'}`),
        '',
        '请把这些内容综合起来完成本节点任务，输出最终结果。'
      ].join('\n')
    } else {
      task = prompt
    }
    const instruction = this.formatInstruction(node)
    if (instruction) task += '\n\n' + instruction
    return task
  }

  buildBranchTask(node, env, titles) {
    const prompt = String(node.prompt || '').trim() || '请根据上游内容判断应该走下面的哪个分支。'
    const parts = [prompt]
    if (env.isEntry && env.inv.initialInput && env.upstream.length === 1) {
      parts.push('', '【子流程输入】', env.upstream[0].text || '（空）')
    } else if (env.upstream.length) {
      parts.push('', '【上游节点的产出，请合并进你的结果】',
        ...env.upstream.map(u => `--- ${u.title} ---\n${u.text || '（无文字产出）'}`))
    }
    parts.push('', '【可选分支】', ...titles.map(t => `- ${t}`))
    parts.push(
      '',
      '请只选择一个分支。先简短说明理由，最后单独一行输出：',
      '【选择】<分支标题>',
      '其中 <分支标题> 必须和上面某个选项完全一致。'
    )
    return parts.join('\n')
  }

  buildSubflowInput(node, env) {
    const parts = []
    const prompt = String(node.prompt || '').trim()
    if (prompt) parts.push(prompt)
    if (env.upstreamText) parts.push(env.upstreamText)
    return parts.join('\n\n')
  }

  buildBranchPass(upstreamText, title, decisionText) {
    const parts = []
    if (upstreamText) parts.push(upstreamText)
    parts.push(`【分支选择】${title}`)
    if (decisionText) parts.push(String(decisionText))
    return parts.join('\n\n')
  }

  parseBranchChoice(answer, options) {
    const s = String(answer || '')
    const clean = (v) => String(v || '')
      .replace(/^[\s`"'“”‘’]+|[\s`"'“”‘’。.,，;；:：!?！？]+$/g, '')
      .trim()
    const pairs = options.map(o => ({ id: o.id, title: clean(o.title) }))

    const markerRe = /【选择】\s*([^\r\n]*)/g
    let last = null
    let m
    while ((m = markerRe.exec(s))) last = m[1]
    if (last != null) {
      const picked = clean(last)
      const exact = pairs.find(p => p.title === picked)
      if (exact) return exact
      const starts = pairs.filter(p => picked.startsWith(p.title))
      if (starts.length) {
        starts.sort((a, b) => b.title.length - a.title.length)
        return starts[0]
      }
    }

    const lines = s.split(/\r?\n/).map(clean).filter(Boolean)
    for (let i = lines.length - 1; i >= 0; i--) {
      const exact = pairs.find(p => p.title === lines[i])
      if (exact) return exact
    }
    const lastLine = lines[lines.length - 1] || ''
    const inLast = pairs.filter(p => lastLine.includes(p.title))
    if (inLast.length === 1) return inLast[0]
    const inAll = pairs.filter(p => s.includes(p.title))
    if (inAll.length === 1) return inAll[0]
    return null
  }

  formatInstruction(node) {
    const mode = this.nodeOutputMode(node)
    if (mode === 'summary') {
      return '最后请单独用一行「【摘要】」开头，写一段不超过 300 字的总结。下游只会收到这段摘要，所以它要能独立说明结果。'
    }
    if (mode === 'files') {
      return '最后请单独用一行「【文件】」开头，逐行列出你写入或生成的工作区文件相对路径。下游只会收到这份文件清单。'
    }
    return ''
  }

  applyOutputMode(node, text) {
    const mode = this.nodeOutputMode(node)
    const s = String(text || '')
    if (mode === 'none') return ''
    if (mode === 'summary') return this.summarizeText(s)
    if (mode === 'files') return this.fileRefsText(s)
    return s
  }

  summarizeText(text) {
    const s = String(text || '')
    const marker = /(?:^|\n)\s*(?:\*\*)?【摘要】(?:\*\*)?\s*/g
    let last = null
    let m
    while ((m = marker.exec(s))) last = m
    if (last) {
      let rest = s.slice(last.index + last[0].length)
      const stop = rest.search(/\n\s*(?:【|#{1,6}\s)/)
      if (stop >= 0) rest = rest.slice(0, stop)
      rest = rest.trim()
      if (rest) return this.truncateText(rest, 800)
    }
    const first = s.trim().split(/\r?\n\s*\r?\n/).find(x => x.trim()) || s.trim()
    return this.truncateText(first, 600)
  }

  truncateText(text, max) {
    const s = String(text || '').trim()
    if (s.length <= max) return s
    const head = s.slice(0, max)
    let cut = -1
    for (const ch of ['。', '！', '？', '.', '!', '?', '\n']) {
      const i = head.lastIndexOf(ch)
      if (i > cut) cut = i
    }
    if (cut > max * 0.45) return head.slice(0, cut + 1).trimEnd() + '…'
    return head.trimEnd() + '…'
  }

  fileRefsText(text) {
    const src = String(text || '')
    const ws = this.rt.workspace ? path.resolve(this.rt.workspace) : ''
    if (!ws) return ''
    const found = []
    const seen = new Set()

    const add = (candidate) => {
      let raw = String(candidate || '').trim()
      raw = raw.replace(/^[\s>*+\-•\d.、)）]+/, '').trim()
      raw = raw.replace(/^[`'"]+|[`'"]+$/g, '').trim()
      raw = raw.replace(/[，。；;：:）)】\]]+$/, '').trim()
      if (!raw || raw.length > 500) return
      if (/^(?:https?:|file:\/\/)/i.test(raw)) raw = raw.replace(/^file:\/\//i, '')
      let full
      try {
        full = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(ws, raw)
      } catch {
        return
      }
      const rel = path.relative(ws, full)
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return
      try {
        if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return
      } catch {
        return
      }
      const key = rel.replace(/\\/g, '/')
      if (seen.has(key)) return
      seen.add(key)
      found.push(key)
    }

    const collectFrom = (chunk) => {
      const re = new RegExp(FILE_RE.source, 'gi')
      let m
      while ((m = re.exec(chunk))) add(m[0])
    }

    const marker = '【文件】'
    const idx = src.lastIndexOf(marker)
    if (idx >= 0) {
      const section = src.slice(idx + marker.length)
      const stop = section.search(/\n\s*(?:【|#{1,6}\s)/)
      collectFrom(stop >= 0 ? section.slice(0, stop) : section)
    }
    collectFrom(src)
    if (!found.length) return ''
    return '涉及文件：\n' + found.map(f => '- ' + f).join('\n')
  }

  // ────────────────────────────── 子流程运行记录

  makeChildCollector(flow) {
    const nodes = Array.isArray(flow?.nodes) ? flow.nodes : []
    const map = new Map()
    const order = []
    for (const n of nodes) {
      const type = this.nodeType(n)
      const needsAgent = this.nodeNeedsAgent(n)
      const agentId = needsAgent ? (n.agentId || '') : ''
      const agent = agentId ? this.rt.agents.get(agentId) : null
      map.set(n.id, {
        nodeId: n.id,
        title: n.title || '',
        type,
        agentId,
        agentName: agent?.name || '',
        status: 'idle',
        output: '',
        error: '',
        attempts: 0,
        elapsedMs: 0,
        branchTarget: '',
        branchTitle: '',
        children: null,
        childrenFlowName: '',
        usage: metering.emptyUsage(),
        logs: []
      })
      order.push(n.id)
    }
    return { map, order }
  }

  collectChildEvent(collector, ev) {
    const c = collector.map.get(ev.nodeId)
    if (!c) return
    if (ev.agentId) c.agentId = ev.agentId
    if (ev.usage) c.usage = ev.usage
    if (Array.isArray(ev.logs)) c.logs = ev.logs
    if (ev.status === 'running') {
      c.status = 'running'
      c.attempts = Math.max(c.attempts || 0, Number(ev.attempt) || 1)
      c.error = ''
    } else if (ev.status === 'retry') {
      c.status = 'running'
      c.attempts = Math.max(c.attempts || 0, Number(ev.attempt) || 1)
      c.error = ev.error || c.error
    } else if (ev.status === 'done') {
      c.status = 'done'
      c.output = String(ev.output || '')
      c.error = ''
      c.attempts = Number(ev.attempts) || c.attempts || 1
      c.elapsedMs = Number(ev.elapsedMs) || 0
      c.branchTarget = String(ev.branchTarget || '')
      c.branchTitle = String(ev.branchTitle || '')
      c.children = ev.children || null
      c.childrenFlowName = String(ev.childrenFlowName || '')
    } else if (ev.status === 'error') {
      c.status = 'error'
      c.output = String(ev.output || '')
      c.error = String(ev.error || '执行失败')
      c.attempts = Number(ev.attempts) || c.attempts || 1
      c.elapsedMs = Number(ev.elapsedMs) || 0
      c.children = ev.children || null
      c.childrenFlowName = String(ev.childrenFlowName || '')
    } else if (ev.status === 'skipped') {
      c.status = 'skipped'
      c.output = ''
      c.error = String(ev.error || '')
      c.attempts = Number(ev.attempts) || c.attempts || 0
      c.elapsedMs = Number(ev.elapsedMs) || 0
      c.children = ev.children || null
      c.childrenFlowName = String(ev.childrenFlowName || '')
    } else if (ev.status === 'stopped') {
      c.status = 'stopped'
      c.output = ''
      c.error = String(ev.error || '运行已停止')
      c.attempts = Number(ev.attempts) || c.attempts || 0
      c.elapsedMs = Number(ev.elapsedMs) || 0
      c.children = ev.children || null
      c.childrenFlowName = String(ev.childrenFlowName || '')
    }
  }

  finalizeChildCollector(collector) {
    const out = []
    for (const id of collector.order) {
      const c = collector.map.get(id)
      if (!c) continue
      if (c.status === 'running') {
        c.status = 'idle'
        c.error = ''
      }
      out.push(c)
    }
    return out
  }
}

module.exports = { FlowEngine }
