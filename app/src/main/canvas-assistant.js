'use strict'
/**
 * 给聊天里的 AI 用的画布工具实现。
 *
 * 这里只做「画布」本身：读、建、改、运行。权限和工具开关由 runtime 管。
 * 画布数据来自当前工作区；所有修改都会清掉相关运行结果，避免旧结果冒充新结果。
 */
const crypto = require('crypto')
const db = require('./db')

const NODE_TYPES = new Set(['agent', 'branch', 'approval', 'subflow'])
const PERMISSIONS = new Set(['read', 'standard', 'full'])
const OUTPUT_MODES = new Set(['full', 'summary', 'files', 'none'])
const ON_ERROR = new Set(['stop', 'retry', 'skip'])
const RUNTIME_FIELDS = [
  'status', 'output', 'pass', 'error', 'attempts', 'elapsedMs', 'attempt',
  'branchTarget', 'branchTitle', 'cascade'
]
const RESULT_TEXT_LIMIT = 6000

function clone(v) {
  return JSON.parse(JSON.stringify(v))
}

function genId(prefix = 'n') {
  return `${prefix}-${crypto.randomBytes(4).toString('hex')}`
}

function intIn(v, min, max, fallback) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

function isNum(v) {
  return v !== null && v !== '' && Number.isFinite(Number(v))
}

function text(v, fallback = '') {
  return v == null ? fallback : String(v)
}

function trimText(s, max = RESULT_TEXT_LIMIT) {
  const v = String(s || '')
  return v.length > max ? v.slice(0, max) + '…（已截断）' : v
}

function agentProvider(rt, agent) {
  const list = Array.isArray(rt.cfg?.providers) ? rt.cfg.providers : []
  return list.find(p => p.id === agent?.providerId) || null
}

function agentSummary(rt) {
  return [...rt.agents.values()].map(a => {
    const prov = agentProvider(rt, a)
    return {
      id: a.id,
      name: a.name,
      model: a.model || '',
      permission: a.permission || 'standard',
      providerId: a.providerId || '',
      canImage: !!(prov && prov.imageModel),
      busy: a.status !== 'idle'
    }
  })
}

function providerSummary(rt) {
  const list = Array.isArray(rt.cfg?.providers) ? rt.cfg.providers : []
  return list.map(p => ({
    id: p.id,
    name: p.name || '',
    models: Array.isArray(p.models) ? p.models : [],
    imageModel: p.imageModel || '',
    enableSearch: !!p.enableSearch
  }))
}

function resolveCanvas(rt, ref) {
  const s = String(ref || '').trim()
  if (s) {
    const byId = db.getCanvas(s)
    if (byId && byId.workspaceId === rt.activeWsId) return byId
    const named = db.listCanvases(rt.activeWsId).filter(c => c.name === s)
    if (named.length === 1) return db.getCanvas(named[0].id)
    if (named.length > 1) throw new Error(`有多个画布都叫「${s}」，请改用 canvas_list 里的画布 id`)
    throw new Error(`找不到画布「${s}」`)
  }
  if (rt.activeCanvasId) {
    const active = db.getCanvas(rt.activeCanvasId)
    if (active && active.workspaceId === rt.activeWsId) return active
  }
  throw new Error('没有指定画布，当前也没有选中的画布')
}

function cleanNode(node) {
  const out = clone(node)
  for (const k of RUNTIME_FIELDS) delete out[k]
  return out
}

function normalizeNode(raw, existing, index, idSet) {
  if (raw != null && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw new Error(`节点 ${index + 1} 的格式不对`)
  }
  const src = raw && typeof raw === 'object' ? raw : {}
  const base = existing ? clone(existing) : {}
  for (const k of RUNTIME_FIELDS) delete base[k]
  const has = (k) => Object.prototype.hasOwnProperty.call(src, k)
  const pick = (k) => (has(k) ? src[k] : base[k])

  let type = pick('type')
  if (type == null || type === '') type = base.type || 'agent'
  if (!NODE_TYPES.has(type)) {
    throw new Error(`节点「${text(pick('title') || base.title || index + 1)}」的类型无效：${type}`)
  }

  let id = String(pick('id') || '').trim()
  if (!id) {
    do { id = genId('n') } while (idSet.has(id))
  }
  if (idSet.has(id)) throw new Error(`节点 id 重复：${id}`)
  idSet.add(id)

  const permissionRaw = pick('permission')
  const permission = PERMISSIONS.has(permissionRaw)
    ? permissionRaw
    : (PERMISSIONS.has(base.permission) ? base.permission : '')
  const branchRaw = pick('branchMode')
  const branchMode = branchRaw === 'manual'
    ? 'manual'
    : (branchRaw === 'ai' ? 'ai' : (base.branchMode === 'manual' ? 'manual' : 'ai'))
  const outputRaw = pick('outputMode')
  const outputMode = OUTPUT_MODES.has(outputRaw)
    ? outputRaw
    : (OUTPUT_MODES.has(base.outputMode) ? base.outputMode : 'full')
  const errorRaw = pick('onError')
  const onError = ON_ERROR.has(errorRaw)
    ? errorRaw
    : (ON_ERROR.has(base.onError) ? base.onError : 'stop')
  const allowRaw = pick('allowEdit')
  const allowEdit = allowRaw === undefined ? base.allowEdit !== false : allowRaw !== false

  const node = {
    ...base,
    id,
    title: text(pick('title'), `节点 ${index + 1}`),
    prompt: text(pick('prompt')),
    agentId: text(pick('agentId')),
    providerId: text(pick('providerId')),
    model: text(pick('model')),
    permission,
    type,
    branchMode,
    subflowId: text(pick('subflowId')),
    outputMode,
    allowEdit,
    onError,
    retries: intIn(pick('retries'), 0, 10, base.retries != null ? intIn(base.retries, 0, 10, 1) : 1),
    timeoutSec: intIn(pick('timeoutSec'), 0, 7200, base.timeoutSec != null ? intIn(base.timeoutSec, 0, 7200, 0) : 0),
    maxSteps: intIn(pick('maxSteps'), 0, 100, base.maxSteps != null ? intIn(base.maxSteps, 0, 100, 0) : 0),
    maxCalls: intIn(pick('maxCalls'), 0, 1000000, base.maxCalls != null ? intIn(base.maxCalls, 0, 1000000, 0) : 0),
    maxTokens: intIn(pick('maxTokens'), 0, 1e12, base.maxTokens != null ? intIn(base.maxTokens, 0, 1e12, 0) : 0),
    maxCost: isNum(pick('maxCost')) && Number(pick('maxCost')) > 0 ? Number(pick('maxCost')) : 0
  }

  const x = pick('x')
  const y = pick('y')
  if (isNum(x) && isNum(y)) {
    node.x = Number(x)
    node.y = Number(y)
  } else {
    delete node.x
    delete node.y
  }
  return node
}

function normalizeNodes(rawNodes, existingNodes) {
  if (!Array.isArray(rawNodes)) throw new Error('nodes 必须是数组')
  const existingById = new Map((existingNodes || []).map(n => [String(n.id), n]))
  const idSet = new Set()
  const out = []
  rawNodes.forEach((raw, i) => {
    const rawId = raw && typeof raw === 'object' && raw.id != null ? String(raw.id) : ''
    const existing = rawId ? existingById.get(rawId) : null
    out.push(normalizeNode(raw, existing, i, idSet))
  })
  return out
}

function normalizeEdges(rawEdges, nodeIds) {
  if (!Array.isArray(rawEdges)) throw new Error('edges 必须是数组')
  const seen = new Set()
  const out = []
  for (let i = 0; i < rawEdges.length; i++) {
    const e = rawEdges[i]
    if (!e || typeof e !== 'object') throw new Error(`edges[${i}] 格式不对`)
    const from = text(e.from).trim()
    const to = text(e.to).trim()
    if (!from || !to) throw new Error(`edges[${i}] 缺少 from 或 to`)
    if (!nodeIds.has(from) || !nodeIds.has(to)) {
      throw new Error(`edges[${i}] 引用了不存在的节点：${from} → ${to}`)
    }
    if (from === to) throw new Error(`edges[${i}] 不能自己连自己：${from}`)
    const key = from + '\u0000' + to
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ from, to })
  }
  return out
}

function hasPosition(n) {
  return isNum(n.x) && isNum(n.y)
}

function layoutNodes(nodes, edges) {
  const indeg = new Map(nodes.map(n => [n.id, 0]))
  const next = new Map(nodes.map(n => [n.id, []]))
  for (const e of edges) {
    if (!indeg.has(e.to)) continue
    indeg.set(e.to, indeg.get(e.to) + 1)
    next.get(e.from).push(e.to)
  }
  const queue = nodes.filter(n => indeg.get(n.id) === 0).map(n => n.id)
  const level = new Map()
  for (const id of queue) level.set(id, 0)
  while (queue.length) {
    const id = queue.shift()
    for (const v of next.get(id) || []) {
      const lv = level.get(id) + 1
      level.set(v, Math.max(level.get(v) || 0, lv))
      indeg.set(v, indeg.get(v) - 1)
      if (indeg.get(v) === 0) queue.push(v)
    }
  }
  const maxLevel = Math.max(0, ...[...level.values()])
  let leftover = maxLevel + 1
  for (const n of nodes) if (!level.has(n.id)) level.set(n.id, leftover++)
  const groups = new Map()
  for (const n of nodes) {
    const l = level.get(n.id)
    if (!groups.has(l)) groups.set(l, [])
    groups.get(l).push(n)
  }
  const sortedLevels = [...groups.keys()].sort((a, b) => a - b)
  for (const l of sortedLevels) {
    const list = groups.get(l)
    list.forEach((n, row) => {
      n.x = 80 + l * 340
      n.y = 80 + row * 360
    })
  }
  return nodes
}

function placeMissing(nodes) {
  if (!nodes.length) return nodes
  const missing = nodes.filter(n => !hasPosition(n))
  if (!missing.length) return nodes
  const placed = nodes.filter(hasPosition)
  if (!placed.length) return layoutNodes(nodes, [])
  // 更新已有画布时，不把原有节点全部重排：新节点放到已有内容的右边。
  const maxX = Math.max(...placed.map(n => Number(n.x)))
  missing.forEach((n, i) => {
    n.x = maxX + 340 + (i % 2) * 340
    n.y = 80 + Math.floor(i / 2) * 360
  })
  return nodes
}

function layoutIfNeeded(nodes, edges) {
  if (!nodes.length) return nodes
  const missing = nodes.some(n => !hasPosition(n))
  if (!missing) return nodes
  if (nodes.every(n => !hasPosition(n))) return layoutNodes(nodes, edges)
  return placeMissing(nodes)
}

function hasCycle(nodes, edges) {
  const indeg = new Map(nodes.map(n => [n.id, 0]))
  const next = new Map(nodes.map(n => [n.id, []]))
  for (const e of edges) {
    if (!indeg.has(e.to)) continue
    indeg.set(e.to, indeg.get(e.to) + 1)
    next.get(e.from).push(e.to)
  }
  const q = nodes.filter(n => indeg.get(n.id) === 0).map(n => n.id)
  let seen = 0
  while (q.length) {
    const id = q.shift()
    seen++
    for (const v of next.get(id) || []) {
      indeg.set(v, indeg.get(v) - 1)
      if (indeg.get(v) === 0) q.push(v)
    }
  }
  return seen !== nodes.length
}

function validate(rt, flow) {
  const nodes = Array.isArray(flow?.nodes) ? flow.nodes : []
  const edges = Array.isArray(flow?.edges) ? flow.edges : []
  const problems = []
  const add = (s) => { if (!problems.includes(s)) problems.push(s) }
  const byId = new Map(nodes.map(n => [n.id, n]))
  const out = new Map(nodes.map(n => [n.id, []]))
  for (const e of edges) {
    if (out.has(e.from) && byId.has(e.to)) out.get(e.from).push(byId.get(e.to))
  }
  if (hasCycle(nodes, edges)) add('通路存在循环，运行会失败；请先断开循环')

  for (const n of nodes) {
    const type = NODE_TYPES.has(n.type) ? n.type : 'agent'
    const title = n.title || '未命名'
    if (type === 'agent') {
      if (!n.agentId || !rt.agents.has(n.agentId)) add(`节点「${title}」还没分配一个存在的成员`)
      if (!String(n.prompt || '').trim()) add(`节点「${title}」还没写要做的事（prompt 为空）`)
    } else if (type === 'branch') {
      const mode = n.branchMode === 'manual' ? 'manual' : 'ai'
      if (mode === 'ai' && (!n.agentId || !rt.agents.has(n.agentId))) add(`分支「${title}」还没指定一个存在的判断成员`)
      const targets = out.get(n.id) || []
      if (!targets.length) add(`分支「${title}」还没有连出分支`)
      const titles = targets.map(t => String(t.title || '').trim())
      if (titles.some(t => !t)) add(`分支「${title}」有目标节点还没有标题`)
      const dup = titles.filter((t, i, a) => a.indexOf(t) !== i)
      if (dup.length) add(`分支「${title}」的目标标题重复：${[...new Set(dup)].join('、')}`)
    } else if (type === 'subflow') {
      if (!n.subflowId) add(`子流程「${title}」还没选择要调用的画布`)
      else if (n.subflowId === flow.id) add(`子流程「${title}」不能调用当前画布`)
      else {
        const sub = (() => { try { return db.getCanvas(n.subflowId) } catch { return null } })()
        if (!sub || sub.workspaceId !== rt.activeWsId) add(`子流程「${title}」指向的画布不存在`)
      }
    }
  }
  return problems
}

function walkSubflows(rt, flow, visit, seen = new Set()) {
  if (!flow || seen.has(flow.id)) return
  seen.add(flow.id)
  visit(flow)
  for (const n of flow.nodes || []) {
    if ((n.type || 'agent') !== 'subflow' || !n.subflowId) continue
    let sub = null
    try { sub = db.getCanvas(n.subflowId) } catch {}
    if (sub && sub.workspaceId === rt.activeWsId) walkSubflows(rt, sub, visit, seen)
  }
}

function collectUsedAgents(rt, flow) {
  const ids = new Set()
  walkSubflows(rt, flow, f => {
    for (const n of f.nodes || []) {
      if ((n.type || 'agent') === 'agent' || ((n.type || 'agent') === 'branch' && n.branchMode !== 'manual')) {
        if (n.agentId) ids.add(String(n.agentId))
      }
    }
  })
  return ids
}

function hasManualNodes(rt, flow) {
  let found = false
  walkSubflows(rt, flow, f => {
    if (found) return
    for (const n of f.nodes || []) {
      const t = n.type || 'agent'
      if (t === 'approval' || (t === 'branch' && n.branchMode === 'manual')) {
        found = true
        return
      }
    }
  })
  return found
}

function cleanFlowForSpec(flow) {
  return {
    ...flow,
    nodes: (flow.nodes || []).map(cleanNode),
    edges: (flow.edges || []).map(e => ({ from: e.from, to: e.to }))
  }
}

function describeUpdate(oldFlow, nextFlow, structureChanged) {
  const lines = []
  if (oldFlow.name !== nextFlow.name) lines.push(`画布名：「${oldFlow.name}」→「${nextFlow.name}」`)
  if (structureChanged) {
    const oldNodes = new Map((oldFlow.nodes || []).map(n => [n.id, n]))
    const newNodes = new Map((nextFlow.nodes || []).map(n => [n.id, n]))
    const added = [...newNodes.values()].filter(n => !oldNodes.has(n.id)).map(n => n.title || n.id)
    const removed = [...oldNodes.values()].filter(n => !newNodes.has(n.id)).map(n => n.title || n.id)
    const changed = [...newNodes.values()].filter(n => {
      if (!oldNodes.has(n.id)) return false
      return JSON.stringify(cleanNode(n)) !== JSON.stringify(cleanNode(oldNodes.get(n.id)))
    }).map(n => n.title || n.id)
    lines.push(`节点：${oldNodes.size} → ${newNodes.size}；通路：${(oldFlow.edges || []).length} → ${(nextFlow.edges || []).length}`)
    if (added.length) lines.push(`新增：${added.slice(0, 8).join('、')}${added.length > 8 ? ' 等' : ''}`)
    if (removed.length) lines.push(`删除：${removed.slice(0, 8).join('、')}${removed.length > 8 ? ' 等' : ''}`)
    if (changed.length) lines.push(`改动：${changed.slice(0, 8).join('、')}${changed.length > 8 ? ' 等' : ''}`)
    lines.push('修改结构会清空已有运行结果。')
  }
  return lines.join('\n')
}

function summarizeCanvas(canvas) {
  return {
    id: canvas.id,
    name: canvas.name,
    workspaceId: canvas.workspaceId,
    nodeCount: Array.isArray(canvas.nodes) ? canvas.nodes.length : 0,
    edgeCount: Array.isArray(canvas.edges) ? canvas.edges.length : 0,
    createdAt: canvas.createdAt,
    updatedAt: canvas.updatedAt
  }
}

function list(rt) {
  const canvases = db.listCanvases(rt.activeWsId).map(c => ({
    ...c,
    current: c.id === rt.activeCanvasId
  }))
  const currentCanvasId = canvases.some(c => c.id === rt.activeCanvasId) ? rt.activeCanvasId : ''
  return {
    canvases,
    agents: agentSummary(rt),
    providers: providerSummary(rt),
    currentCanvasId
  }
}

function get(rt, ref, options = {}) {
  const doc = resolveCanvas(rt, ref)
  const includeResults = !!options.includeResults
  const canvas = cleanFlowForSpec(doc)
  if (includeResults) {
    canvas.nodes = (doc.nodes || []).map(n => ({
      ...cleanNode(n),
      status: n.status || 'idle',
      output: trimText(n.output),
      pass: trimText(n.pass),
      error: trimText(n.error),
      attempts: Number(n.attempts) || 0,
      elapsedMs: Number(n.elapsedMs) || 0
    }))
  }
  return {
    canvas,
    problems: validate(rt, doc)
  }
}

function create(rt, spec = {}) {
  if (rt._flowRunning) throw new Error('工作流运行中，等它结束再新建画布')
  const s = spec && typeof spec === 'object' ? spec : {}
  const nodes = normalizeNodes(Array.isArray(s.nodes) ? s.nodes : [], [])
  const ids = new Set(nodes.map(n => n.id))
  const edges = normalizeEdges(Array.isArray(s.edges) ? s.edges : [], ids)
  layoutIfNeeded(nodes, edges)
  const flowData = { nodes, edges }
  const canvas = db.createCanvas({
    workspaceId: rt.activeWsId,
    name: text(s.name, '未命名画布'),
    data: flowData
  })
  const problems = validate(rt, canvas)
  rt.emit({ type: 'flow_saved', action: 'created', canvas: clone(canvas), transient: true })
  return { canvas: summarizeCanvas(canvas), problems }
}

async function update(rt, agent, spec = {}) {
  if (rt._flowRunning) throw new Error('工作流运行中，等它结束再修改画布')
  const s = spec && typeof spec === 'object' ? spec : {}
  const old = resolveCanvas(rt, s.id)
  const nodesProvided = Array.isArray(s.nodes)
  const edgesProvided = Array.isArray(s.edges)
  const structureChanged = nodesProvided || edgesProvided
  let name = old.name
  if (s.name !== undefined) {
    name = String(s.name || '').trim()
    if (!name) throw new Error('画布名不能为空')
  }

  let nodes = old.nodes || []
  let edges = old.edges || []
  if (structureChanged) {
    const baseNodes = nodesProvided ? normalizeNodes(s.nodes, old.nodes || []) : normalizeNodes(old.nodes || [], old.nodes || [])
    const ids = new Set(baseNodes.map(n => n.id))
    const baseEdges = edgesProvided ? normalizeEdges(s.edges, ids) : normalizeEdges(old.edges || [], ids)
    layoutIfNeeded(baseNodes, baseEdges)
    nodes = baseNodes
    edges = baseEdges
  }

  if (!structureChanged && old.name === name) {
    return { ok: true, noChange: true, canvas: summarizeCanvas(old), problems: validate(rt, old) }
  }

  const next = {
    ...old,
    name,
    nodes,
    edges
  }
  const problems = validate(rt, next)
  const detail = describeUpdate(old, next, structureChanged)
  if (agent.permission !== 'full') {
    const allowed = await rt.confirmAction(agent, {
      kind: 'canvas_update',
      title: '想修改画布',
      detail,
      allowLabel: '确认修改',
      denyLabel: '取消'
    })
    if (!allowed) return { ok: false, denied: true, error: '用户取消了修改画布' }
  }
  const saved = db.saveCanvas(next)
  rt.emit({ type: 'flow_saved', action: 'updated', canvas: clone(saved), transient: true })
  return { ok: true, canvas: summarizeCanvas(saved), problems }
}

async function run(rt, agent, ref, options = {}) {
  if (rt._flowRunning) throw new Error('已经有一个工作流在运行了')
  const flow = resolveCanvas(rt, ref)
  if (!Array.isArray(flow.nodes) || !flow.nodes.length) throw new Error('画布上还没有节点，无法运行')
  const problems = validate(rt, flow)
  if (problems.length) throw new Error('画布还不能运行：\n' + problems.join('\n'))
  if (hasManualNodes(rt, flow)) {
    throw new Error('这张画布包含人工确认或手动分支节点，从对话里运行会卡在画布确认上；请打开画布手动运行')
  }
  const used = collectUsedAgents(rt, flow)
  if (used.has(agent.id)) throw new Error('这张画布用到了当前正在对话的成员；请换一个不参与这张画布的成员来运行，避免自己调用自己')
  const busy = [...used].map(id => rt.agents.get(id)).filter(a => a && a.status !== 'idle')
  if (busy.length) throw new Error(`成员 ${busy.map(a => a.name).join('、')} 现在还在忙，等它们空闲后再运行`)

  const resume = !!options.resume
  if (resume) {
    const pending = flow.nodes.filter(n => !['done', 'skipped'].includes(String(n.status || '')))
    if (!pending.length) throw new Error('没有需要继续执行的节点了')
    for (const n of pending) {
      n.status = 'idle'; n.output = ''; n.pass = ''; n.error = ''
      n.attempts = 0; n.elapsedMs = 0; n.attempt = 0
      n.branchTarget = ''; n.branchTitle = ''; n.cascade = false
    }
  } else {
    for (const n of flow.nodes) {
      n.status = 'idle'; n.output = ''; n.pass = ''; n.error = ''
      n.attempts = 0; n.elapsedMs = 0; n.attempt = 0
      n.branchTarget = ''; n.branchTitle = ''; n.cascade = false
    }
  }
  if (agent.permission !== 'full') {
    const names = [...used].map(id => rt.agents.get(id)?.name || id)
    const allowed = await rt.confirmAction(agent, {
      kind: 'canvas_run',
      title: '想运行画布',
      detail:
        `画布「${flow.name}」· ${flow.nodes.length} 个节点${resume ? ' · 续跑' : ''}\n` +
        `会真实调用成员：${names.join('、') || '（无）'}\n` +
        '运行会产生 API 调用，并可能产生费用。',
      allowLabel: '运行',
      denyLabel: '取消'
    })
    if (!allowed) return { ok: false, denied: true, error: '用户取消了运行画布' }
  }

  const saved = db.saveCanvas(flow)
  rt.activeCanvasId = saved.id
  const wsId = rt.activeWsId
  const getFlow = (id) => {
    try {
      const c = db.getCanvas(id)
      return c && c.workspaceId === wsId ? c : null
    } catch { return null }
  }
  const result = await rt.runFlow(saved, { resume, getFlow })
  const outputs = []
  for (const n of flow.nodes) {
    if (result.outputs && Object.prototype.hasOwnProperty.call(result.outputs, n.id)) {
      outputs.push({ nodeId: n.id, title: n.title || '', text: trimText(result.outputs[n.id]) })
    }
  }
  return {
    ok: !!result.ok,
    status: result.stopped ? 'stopped' : (result.error ? 'error' : 'done'),
    error: result.error || '',
    stopped: !!result.stopped,
    outputs,
    skipped: Array.isArray(result.skipped) ? result.skipped : []
  }
}

module.exports = {
  list,
  get,
  create,
  update,
  run,
  // 以下给单元测试用
  _normalizeNodes: normalizeNodes,
  _normalizeEdges: normalizeEdges,
  _validate: validate,
  _layoutIfNeeded: layoutIfNeeded
}
