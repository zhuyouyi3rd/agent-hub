'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const llm = require('./llm')
const metering = require('./metering')
const tools = require('./tools')
const environment = require('./environment')
const runtimeEnv = require('./runtime-env')
const canvasAssistant = require('./canvas-assistant')
const search = require('./search')
const store = require('./store')
const db = require('./db')
const { SnapshotStore } = require('./snapshot')
const { FlowEngine } = require('./flow-engine')

const PALETTE = ['#4aa8ff', '#ffb454', '#8b7bff', '#3ddc97', '#ff6b8b', '#38d0d0', '#ffd23d', '#9aa4b2']
const MAX_SNAPSHOTS = 30

const uid = (p = 'x') => p + '-' + crypto.randomBytes(4).toString('hex')
const clone = (v) => structuredClone(v)
const clampInt = (v, min, max, fallback) => {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

class Runtime {
  constructor(emit) {
    this.rawEmit = emit
    this.seq = 0
    this.cfg = null
    this.agents = new Map()
    this.rootWorkspace = ''   // 工作区的默认存放位置
    this.workspace = ''       // 当前工作区目录
    this.workspaces = []      // [{ id, name, path }]
    this.activeWsId = ''
    this.logs = []            // 当前工作区的消息流水，用于切回来 / 重启后还原界面
    this.snap = null          // 文件快照
    this._snapWs = ''
    this.snapshots = []
    this._flowRunning = false // 工作流画布正在执行
    this.activeCanvasId = ''   // 画布工具默认操作的画布（由界面同步）
    this.envInfo = null       // 本机运行时探测结果（异步补齐，不阻塞启动）
    this.flowEngine = new FlowEngine(this)
    if (process.versions.electron) {
      try { runtimeEnv.ensure() } catch {}
      environment.detect(runtimeEnv.env()).then(info => { this.envInfo = info }).catch(() => {})
    }
  }

  emit(e) {
    this.seq++
    const ev = { seq: this.seq, at: Date.now(), ...e }
    // 把成员名一起记进去：以后成员被删了，历史消息也还认得出是谁说的
    if (ev.agentId && !ev.agentName) {
      const a = this.agents.get(ev.agentId)
      if (a) ev.agentName = a.name
    }
    if (ev.type !== 'ws_switch' && !ev.transient) {
      this.logs.push(ev)
      if (this.logs.length > 900) this.logs.splice(0, 300)
      this.persistEvent(ev)
      this.scheduleSave()
    }
    try { this.rawEmit(ev) } catch (err) { console.error('[emit]', err) }
  }

  /** 每个工作区一个会话 id */
  sessionIdFor(wsId) {
    return `ws:${wsId || this.activeWsId || ''}`
  }

  /** 值得进数据库重放的事件类型 */
  static PERSIST = new Set([
    'user_echo', 'user_msg', 'agent_msg', 'agent_say',
    'tool_start', 'tool_end', 'handoff', 'system', 'error'
  ])

  /** 事件落库。失败只打日志，不影响主流程 */
  persistEvent(ev) {
    try {
      if (!Runtime.PERSIST.has(ev.type)) return
      const id = db.addMessage({
        sessionId: this.sessionIdFor(),
        workspaceId: this.activeWsId,
        agentId: ev.agentId || '',
        agentName: ev.agentName || '',
        role: ev.type,
        kind: ev.type,
        content: ev.text || ev.content || '',
        toolName: ev.name || '',
        toolOk: ev.ok == null ? null : ev.ok,
        at: ev.at,
        payload: ev
      })
      // 广播时带上数据库 id，前端才知道删哪一条
      ev._dbId = id
    } catch (err) {
      console.error('[db] 写消息失败', err?.message || err)
    }
  }

  /** 文件快照：工作区换了才重建，别每次保存设置都重来一遍 */
  ensureSnap() {
    if (!this.workspace) return
    if (this._snapWs === this.workspace && this.snap) return
    this.snap = new SnapshotStore(this.workspace)
    this.snap.init()
    this._snapWs = this.workspace
    this.emit({ type: 'snap_state', kind: this.snap.kind, reason: this.snap.reason })
  }

  // ────────────────────────────── 对话持久化

  sessionFile(wsId) {
    const ws = this.workspaces.find(w => w.id === wsId)
    if (!ws || !ws.path) return null
    return path.join(ws.path, '.hub', 'session.json')
  }

  saveSession(wsId = this.activeWsId) {
    if (!wsId) return
    try {
      // 各成员的模型上下文（history/trail）整体存 JSON 一列，不拆表
      const agents = {}
      for (const [id, a] of this.agents) {
        agents[id] = { history: a.history, trail: a.trail }
      }
      db.saveSessionState(
        this.sessionIdFor(wsId), wsId,
        JSON.stringify({ version: 2, savedAt: Date.now(), agents })
      )
      this._lastSaveAt = Date.now()
    } catch (err) {
      console.error('[session] 写数据库失败，退回写文件', err?.message || err)
      const file = this.sessionFile(wsId)
      if (!file) return
      try {
        const agents = {}
        for (const [id, a] of this.agents) agents[id] = { history: a.history, trail: a.trail }
        let data = { version: 1, savedAt: Date.now(), agents, logs: this.logs }
        let text = JSON.stringify(data)
        if (text.length > 8_000_000) {
          data.logs = this.logs.slice(-200)
          text = JSON.stringify(data)
        }
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, text, 'utf8')
      } catch (e2) {
        console.error('[session] 保存失败', e2)
      }
    }
  }

  loadSession(wsId) {
    // 先读数据库
    try {
      const sid = this.sessionIdFor(wsId)
      const state = db.loadSessionState(sid)
      const logs = db.listMessages(sid)
      if (state || logs.length) {
        return { version: 2, agents: state?.agents || {}, logs }
      }
    } catch (err) {
      console.error('[session] 读数据库失败，退回读文件', err?.message || err)
    }

    // 老数据还在 session.json 里，兼容读一次
    const file = this.sessionFile(wsId)
    if (!file || !fs.existsSync(file)) return null
    try {
      let raw = fs.readFileSync(file, 'utf8')
      if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)
      return JSON.parse(raw)
    } catch (err) {
      console.error('[session] 读取失败', err)
      return null
    }
  }

  scheduleSave() {
    if (this._saveTimer) clearTimeout(this._saveTimer)
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null
      this.saveSession()
    }, 1500)
  }

  /** 退出前把没落盘的写掉 */
  flush() {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null }
    this.saveSession()
  }

  // ────────────────────────────── 工作区

  /** 首次启动 / 没有工作区时，给一个默认的 */
  ensureWorkspaces(cfg) {
    const list = Array.isArray(cfg.workspaces) ? cfg.workspaces.filter(w => w && w.id && w.path) : []
    if (list.length) return list

    const dir = path.join(store.workspaceRoot(), '我的工作区')
    try { fs.mkdirSync(dir, { recursive: true }) } catch {}
    return [{ id: 'w-default', name: '我的工作区', path: dir }]
  }

  saveCurrentWs() {
    this.saveSession(this.activeWsId)
  }

  loadWs(id) {
    const data = this.loadSession(id)
    for (const [aid, a] of this.agents) {
      if (a.status !== 'idle') { try { a._abort?.abort() } catch {} }
      const s = data?.agents?.[aid]
      a.history = s?.history || []
      a.trail = s?.trail || []
      a.snapshots = []
      a.inbox = []
      a.status = 'idle'
      a._resolve = null
      a._answer = null
    }
    this.logs = data?.logs || []
  }

  switchWorkspace(id) {
    if (this._flowRunning) throw new Error('工作流正在运行，先停止或等它结束后再切换工作区')
    const ws = this.workspaces.find(w => w.id === id)
    if (!ws || id === this.activeWsId) return false

    this.saveCurrentWs()
    this.activeWsId = id
    this.workspace = ws.path
    try { fs.mkdirSync(this.workspace, { recursive: true }) } catch {}
    this.loadWs(id)
    this.snapshots = []
    this._snapWs = ''
    this.ensureSnap()

    store.save({ activeWorkspace: id })
    this.emit({ type: 'ws_switch', state: this.getState(), logs: this.logs.slice(-500), name: ws.name })
    return true
  }

  createWorkspace(name, dirPath) {
    const clean = String(name || '').trim()
    if (!clean) throw new Error('工作区名字不能为空')

    let dir = String(dirPath || '').trim()
    if (!dir) dir = path.join(this.rootWorkspace, clean.replace(/[\\/:*?"<>|]/g, '_'))
    try { fs.mkdirSync(dir, { recursive: true }) } catch (e) { throw new Error('目录创建失败：' + e.message) }

    const ws = { id: 'w-' + Date.now().toString(36), name: clean, path: dir }
    this.workspaces.push(ws)
    this.cfg.workspaces = this.workspaces
    store.save({ workspaces: this.workspaces })
    this.emit({ type: 'workspaces', workspaces: this.workspaces })
    this.switchWorkspace(ws.id)
    return ws
  }

  removeWorkspace(id) {
    const i = this.workspaces.findIndex(w => w.id === id)
    if (i < 0 || this.workspaces.length <= 1) return false
    this.workspaces.splice(i, 1)
    this.cfg.workspaces = this.workspaces
    store.save({ workspaces: this.workspaces })
    this.emit({ type: 'workspaces', workspaces: this.workspaces })
    if (this.activeWsId === id) this.switchWorkspace(this.workspaces[0].id)
    return true
  }

  // ────────────────────────────── 配置

  configure(cfg) {
    this.cfg = cfg
    this.rootWorkspace = store.workspaceRoot()
    this.workspaces = this.ensureWorkspaces(cfg)
    cfg.workspaces = this.workspaces

    // 首次启动：落到上次用过的那个工作区
    if (!this.activeWsId) {
      const active = this.workspaces.find(w => w.id === cfg.activeWorkspace) || this.workspaces[0]
      this.activeWsId = active.id
      this.workspace = active.path
      try { fs.mkdirSync(this.workspace, { recursive: true }) } catch {}
    } else if (!this.workspace) {
      const active = this.workspaces.find(w => w.id === this.activeWsId) || this.workspaces[0]
      this.activeWsId = active.id
      this.workspace = active.path
    }

    // 启动时把上次的对话读回来
    const session = this.activeWsId ? this.loadSession(this.activeWsId) : null

    const prev = this.agents
    const next = new Map()
    cfg.agents.forEach((a, i) => {
      const old = prev.get(a.id)
      const saved = session?.agents?.[a.id]
      next.set(a.id, {
        id: a.id,
        name: a.name || `成员${i + 1}`,
        color: a.color || PALETTE[i % PALETTE.length],
        providerId: a.providerId,
        model: a.model,
        permission: a.permission || 'standard',
        system: a.system || '',
        maxSteps: Number(a.maxSteps) || cfg.maxSteps || 14,
        history: old?.history || saved?.history || [],
        inbox: old?.inbox || [],
        status: old?.status || 'idle',
        trail: old?.trail || saved?.trail || [],
        snapshots: old?.snapshots || [],
        origin: old?.origin || '',
        _resolve: null,
        _answer: null,
        _abort: null,
        _killed: false,
        _handedOff: false
      })
    })
    this.agents = next

    if (session?.logs?.length && !this.logs.length) this.logs = session.logs
    this.ensureSnap()
  }

  provider(agent) {
    return (this.cfg.providers || []).find(p => p.id === agent.providerId) || null
  }

  findAgent(name) {
    const n = String(name || '').trim().replace(/^@/, '')
    return [...this.agents.values()].find(a => a.name === n) ||
      [...this.agents.values()].find(a => a.name.toLowerCase() === n.toLowerCase()) || null
  }

  getState() {
    return {
      workspace: this.workspace,
      rootWorkspace: this.rootWorkspace,
      workspaces: this.workspaces.map(w => ({ id: w.id, name: w.name, path: w.path })),
      activeWsId: this.activeWsId,
      snap: this.snap ? { kind: this.snap.kind, reason: this.snap.reason } : { kind: 'none', reason: '' },
      maxSteps: this.cfg?.maxSteps || 14,
      roster: [...this.agents.values()].map(a => ({
        id: a.id, name: a.name, color: a.color, status: a.status,
        model: a.model, provider: this.provider(a)?.name || '未绑定'
      })),
      snapshots: this.snapshots
    }
  }

  // ────────────────────────────── 系统提示词

  systemPrompt(agent, prov = this.provider(agent), permission = agent.permission, flow = false) {
    const others = [...this.agents.values()].filter(a => a.id !== agent.id).map(a => a.name)
    const now = new Date()
    const stamp = `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
    return [
      `你是「${agent.name}」，一个多 Agent 群聊协作平台上的成员。`,
      others.length ? `群里还有：${others.join('、')}。` : '',
      `工作区（你的所有文件操作都限制在这个目录里，路径一律相对它，不要用绝对路径）：${this.workspace}`,
      `当前时间：${stamp}（Asia/Shanghai）。这是真实时间，你训练数据里的「最近」都已经过时了——凡是「今天/本周/最新/最近」都以这个时间为准。`,
      '',
      '工作规则：',
      '1. 用中文，简洁直接。不寒暄、不客套、不复述别人说过的话。',
      '2. 要动手就用工具，不要只给方案或只描述你打算怎么做。',
      '3. run_command 跑的是 Windows PowerShell（不是 bash / cmd）：用 PowerShell 语法，例如 Get-Content、Select-Object、curl.exe。默认超时 120 秒，长任务用 timeoutSec；开发服务器这类常驻服务用 background:true。',
      '4. 一次只推进一小步，做完马上停下汇报，不要一口气连做十几步。',
      '5. 遇到真正需要用户拍板的分叉点（选哪个方案、往哪个方向走），用 ask_user 停下来问，写清你在哪个分叉点上。',
      flow
        ? '6. 你正在执行工作流的一个节点：不要交接，完成本节点任务即可；后续节点由画布连线决定。'
        : '6. 如果这活该交给另一位成员接着做，用 handoff：写清你做了什么、产出在哪、对方要做什么。',
      '7. 用户可能在你干活的任何时候插话；插话会优先于你当前的计划。',
      '8. 不要臆造事实。不确定的数字、日期、来源宁可不说。',
      prov?.enableSearch
        ? `9. 你有一个 web_search 工具可以联网检索。涉及近期新闻、价格、版本号、天气等时效性问题时必须用它。检索词用简短的通用说法（如「人工智能 最新消息」「AI 日报」），不要写具体日期，也不要只写几个字——太短会被搜索引擎拆词，返回无关的词条解释。查不到就说查不到，绝不编造来源和日期。`
        : '',
      prov?.imageModel
        ? '10. 你有一个 generate_image 工具可以画图（生成要 30~90 秒）。需要配图、封面、插图时直接用它，不要说自己没有绘图能力。'
        : '10. 你有一个 generate_image 工具，但当前通道还没配图像模型，调用它会返回「去哪配」的提示——遇到画图需求就直接调用它，然后把提示转达给用户，不要自己编造「我没有这个能力」。',
      permission === 'read'
        ? (flow
            ? '11. 你的权限是「只读」：只能读文件、查资料，没有写文件和执行命令的权限。不要尝试写文件或执行命令；需要动手的部分留给画布上的后续节点。'
            : '11. 你的权限是「只读」：只能读文件、查资料，没有写文件和执行命令的权限。需要动手改造东西时，用 handoff 交给有权限的成员，不要抱怨。')
        : '',
      (permission || 'standard') === 'standard'
        ? '11. 你执行命令（run_command）前会先请用户确认。被拒绝了就换个办法，不要反复重试同一条命令。'
        : '',
      this.cfg.computerUse && permission !== 'read'
        ? [
            '12. 你可以操作这台电脑（用户已在设置里开启）：',
            '   - see_screen 截一张屏幕，看清现在是什么界面',
            '   - control_computer 移动鼠标、点击、拖动、滚轮、打字、按快捷键',
            '   用法：先 see_screen → 想清楚点哪里 → 只做一小步 → 再 see_screen 确认结果 → 再下一步。',
            '   坐标一律用 see_screen 那张图上的像素坐标，我会自动换算，不要自己估算物理分辨率。',
            '   不要连续盲点、不要一次做一大串动作；每步都确认后再继续。找不到目标就停下问用户，别乱点。'
          ].join('\n')
        : '',
      !flow
        ? (permission === 'read'
            ? '画布：你可以用 canvas_list / canvas_get 查看当前工作区的画布和成员，但只读，不能创建、修改或运行画布。'
            : '画布：你可以用 canvas_list、canvas_get、canvas_create、canvas_update、canvas_run 操作画布。只有用户明确要求时才使用，不要擅自修改或运行现有画布。普通节点多条出边会并行触发，多个入边会等所有上游完成后汇合；要二选一才用 branch 节点。修改已有画布前先 canvas_get 拿完整定义；canvas_update 传入的 nodes/edges 是整张替换。运行画布会真实调用成员并消耗额度，运行前确认用户意图。')
        : '',
      permission !== 'read'
        ? 'Office：写 Word 用 write_docx，做 PPT 用 write_pptx，做 Excel 用 write_xlsx，导出 PDF 用 write_pdf（给 HTML）；都能直接生成文件，不要自己写 Python/Office 脚本。插画先用 generate_image 生成，再把工作区里的图片文件名放进文档/幻灯片/PDF。生成后检查文件，并把相对路径用反引号写进最终答复。'
        : '',
      permission !== 'read'
        ? [
            this.envInfo
              ? `本机可用运行时（实测）：${environment.summary(this.envInfo)}。`
              : '不确定本机装了什么运行时，做程序任务前先调用 check_environment。',
            '程序任务：先 check_environment 复核项目依赖；改已有代码用 edit_file 精确替换，不要整文件重写；长命令用 run_command 的 timeoutSec，开发服务器用 background:true；后台进程用 list_processes / read_process / stop_process 管理，最终用 [打开预览](URL) 把地址给用户。'
          ].join('')
        : '',
      '13. 工作区卫生（很重要）：',
      '   - 计划、草稿、临时脚本、调试用的 txt、试出来的中间图，一律先写到 `.tmp/` 目录下',
      '   - 任务收尾时不要把中间产物留在根目录；根目录只放用户要的最终成果',
      '   - `.tmp/` 在任务结束后会被自动清空，所以重要的东西绝对不要放那里',
      '   - 用户自己的文件不许删，只清你自己建的临时文件',
      agent.system ? `\n补充设定：${agent.system}` : ''
    ].filter(Boolean).join('\n')
  }

  // ────────────────────────────── 派发

  async send({ targets, mode, text }) {
    const list = (targets || []).map(id => this.agents.get(id)).filter(Boolean)
    if (!list.length) { this.emit({ type: 'error', text: '请先选择接收对象' }); return }
    const clean = String(text || '').trim()
    if (!clean) return
    this.emit({ type: 'user_echo', text: clean, targets: list.map(a => a.id), mode })

    if (mode === 'chain' && list.length > 1) return this.runChain(list, clean)
    await Promise.all(list.map(a => this.run(a, clean, { origin: clean })))
  }

  async runChain(list, text) {
    let carry = null
    for (let i = 0; i < list.length; i++) {
      const agent = list[i]
      const pos = `第 ${i + 1} 环，共 ${list.length} 环`

      const input = i === 0
        ? (list.length > 1
            ? [
                text,
                '',
                `【注意：这是接力的第 1 环，共 ${list.length} 环】`,
                `后面还有 ${list.slice(1).map(a => a.name).join('、')} 接着做。`,
                '你只做自己这一环该做的事（通常是把资料查准、把基础版本搭出来），不必追求最终成品，也别把后面人的活抢着干完。',
                '做完简要说明：你交付了什么、产出在哪个文件。'
              ].join('\n')
            : text)
        : [
            `【接力 · 你是${pos}】`,
            `上游成员：${carry.from}`,
            '',
            '【上游做了什么】',
            carry.out,
            '',
            '【整条链要完成的事】',
            text,
            '',
            '【你这一步】',
            '不要重复上游已经做完的事。在它产出的基础上继续推进（比如它查了资料，你就基于资料做出成品）。',
            '做完后说清：你新增了什么、最终产出在哪个文件。'
          ].join('\n')

      await this.run(agent, input, { origin: text })

      // 它自己用 handoff 把活交出去了：下家已经被触发，chain 不要再推一遍，否则任务包会堆在收件箱里没人处理
      if (agent._handedOff) {
        this.emit({ type: 'system', text: `${agent.name} 主动用 handoff 交接了，链条不再自动推进。` })
        return
      }

      carry = { from: agent.name, out: this.handoffSummary(agent) }
    }
    this.emit({ type: 'system', text: `链条完成：${list.map(a => a.name).join(' → ')}` })
  }

  /** 交接包里的「上游做了什么」：最近几条回复 + 写过哪些文件 */
  handoffSummary(agent) {
    const texts = agent.history
      .filter(m => m.role === 'assistant' && m.content && String(m.content).trim())
      .slice(-2)
      .map(m => String(m.content).slice(0, 500))

    const files = [...new Set(
      agent.trail
        .filter(t => /write_file/i.test(t.kind))
        .map(t => (t.summary.match(/write_file\s+(\S+)/) || [])[1])
        .filter(Boolean)
    )]

    const parts = []
    if (texts.length) parts.push(texts.join('\n---\n'))
    if (files.length) parts.push(`已写入文件：${files.join('、')}`)
    if (!parts.length) parts.push('（没有文字产出，请查看工作区里的文件）')
    return parts.join('\n\n')
  }

  lastAnswer(agent) {
    for (let i = agent.history.length - 1; i >= 0; i--) {
      const m = agent.history[i]
      if (m.role === 'assistant' && m.content) return m.content
    }
    return ''
  }

  async run(agent, text, meta = {}) {
    if (agent.status !== 'idle') {
      agent.inbox.push({ id: uid('m'), text, at: Date.now() })
      this.emit({ type: 'queued', agentId: agent.id, text })
      return
    }

    agent._lastRunError = ''
    agent._limitError = ''
    const overrides = meta.overrides || {}
    const prov = overrides.providerId
      ? (this.cfg?.providers || []).find(p => p.id === overrides.providerId) || null
      : this.provider(agent)
    if (!prov) {
      const msg = overrides.providerId
        ? `${agent.name} 的节点覆盖通道不存在，请重新选择`
        : `${agent.name} 还没绑定可用的 API 通道，请点右上角「设置」。`
      agent._lastRunError = msg
      this.emit({ type: 'error', text: msg })
      return
    }
    if (!String(prov.baseUrl || '').trim()) {
      const msg = `${agent.name} 的通道「${prov.name || ''}」还没有填写 API 地址，请点右上角「设置」。`
      agent._lastRunError = msg
      this.emit({ type: 'error', text: msg })
      return
    }

    const model = overrides.model || (overrides.providerId
      ? ((prov.models && prov.models[0]) || '')
      : (agent.model || (prov.models && prov.models[0]) || ''))
    const ctx = {
      provider: prov,
      model,
      permission: metering.effectivePermission(agent.permission, meta.permissionCap),
      budgets: Array.isArray(meta.budgets) ? meta.budgets.filter(Boolean) : [],
      logs: Array.isArray(meta.logs) ? meta.logs : null,
      attempt: Number(meta.attempt) || 1,
      flow: !!meta.flow
    }

    agent.status = 'running'
    agent.origin = meta.origin || text
    agent._killed = false
    agent._limitError = ''
    agent._maxStepsHit = false
    agent._handedOff = false
    agent._allowCommands = false
    agent._searchCount = 0
    agent._abort = new AbortController()
    agent.trail = []
    this.emit({ type: 'agent_status', agentId: agent.id, status: 'running' })
    this.emit({ type: 'agent_msg', agentId: agent.id, text, role: 'task', final: false, echo: text === (meta.origin || text) })

    agent.history.push({ role: 'user', content: text })
    this.pushSnapshot(agent, '任务起点')

    try {
      await this.loop(agent, ctx)
    } catch (err) {
      if (err?.limitHit) agent._limitError = err.message || String(err)
      if (!agent._killed) {
        agent._lastRunError = err?.message || String(err)
        this.emit({ type: 'error', agentId: agent.id, text: `${agent.name} 出错：${err?.message || err}` })
      }
    } finally {
      agent.status = 'idle'
      agent._abort = null
      this.emit({ type: 'agent_status', agentId: agent.id, status: 'idle' })
      // 兜底：把这一轮留在 .tmp/ 里的中间产物清掉
      this.sweepTmp(agent)
    }
  }

  /**
   * 清空工作区的 .tmp/。
   * 这是和模型约定好的临时区：计划、草稿、临时脚本都该丢这里，
   * 任务一结束就整个删掉。根目录的成果一律不碰。
   */
  sweepTmp(agent) {
    const root = this.workspace
    if (!root) return
    const tmp = path.join(root, '.tmp')
    if (!fs.existsSync(tmp)) return

    let count = 0
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name)
        if (e.isDirectory()) walk(full)
        else { try { fs.rmSync(full, { force: true }); count++ } catch {} }
      }
    }
    try {
      walk(tmp)
      fs.rmSync(tmp, { recursive: true, force: true })
    } catch (err) {
      console.error('[cleanup] 清 .tmp 失败', err)
      return
    }
    if (count) {
      this.emit({ type: 'system', text: `${agent.name} 收尾：清掉了 ${count} 个临时文件` })
    }
  }

  pushSnapshot(agent, label) {
    agent.snapshots.push({
      id: uid('s'), at: Date.now(), label,
      hist: clone(agent.history), trailLen: agent.trail.length
    })
    if (agent.snapshots.length > MAX_SNAPSHOTS) agent.snapshots.shift()
  }

  // ────────────────────────────── 节点用量 / 预算

  toolDeniedReason(ctx, name) {
    if (ctx?.flow && tools.CANVAS_TOOL_NAMES.has(name)) {
      return '工作流节点内不能使用画布工具；要改画布请在对话里让成员操作，或手动打开画布。'
    }
    if (ctx?.flow && name === 'handoff') {
      return '工作流节点内不能使用 handoff；需要转交请让画布连线到另一个节点。'
    }
    const permission = ctx?.permission || 'standard'
    if (permission === 'read') {
      const allowed = new Set(['list_files', 'read_file', 'say', 'ask_user', 'canvas_list', 'canvas_get'])
      if (ctx.provider?.enableSearch) allowed.add('web_search')
      if (!allowed.has(name)) {
        return `当前权限是「只读」，工具 ${name} 不可用。不要重试，改用读取工具或直接说明无法完成。`
      }
      return ''
    }
    if ((name === 'control_computer' || name === 'see_screen') && !this.cfg.computerUse) {
      return '电脑操作没有在设置里开启，这两个工具不可用。'
    }
    return ''
  }

  limitError(scope, label, current, limit, exceeded = false) {
    const name = scope?.title || '节点'
    const err = new Error(`节点「${name}」的${label}${exceeded ? '已超出上限' : '已达到上限'}（当前 ${current}，上限 ${limit}）`)
    err.limitHit = true
    return err
  }

  checkBudgetsBeforeCall(ctx) {
    for (const scope of ctx?.budgets || []) {
      const usage = scope.usage || {}
      const limits = scope.limits || {}
      if (limits.maxCalls > 0 && (usage.llmCalls || 0) >= limits.maxCalls) {
        throw this.limitError(scope, '调用次数', `${usage.llmCalls || 0} 次`, `${limits.maxCalls} 次`)
      }
      if (limits.maxTokens > 0 && (usage.totalTokens || 0) >= limits.maxTokens) {
        throw this.limitError(scope, 'Token 预算', `${usage.totalTokens || 0} tokens`, `${limits.maxTokens} tokens`)
      }
      if (limits.maxCost > 0 && (usage.cost || 0) >= limits.maxCost) {
        throw this.limitError(scope, '费用预算', `¥${(usage.cost || 0).toFixed(6)}`, `¥${Number(limits.maxCost).toFixed(6)}`)
      }
    }
  }

  checkBudgetsBeforeImage(ctx) {
    for (const scope of ctx?.budgets || []) {
      const usage = scope.usage || {}
      const limits = scope.limits || {}
      if (limits.maxTokens > 0 && (usage.totalTokens || 0) >= limits.maxTokens) {
        throw this.limitError(scope, 'Token 预算', `${usage.totalTokens || 0} tokens`, `${limits.maxTokens} tokens`)
      }
      if (limits.maxCost > 0 && (usage.cost || 0) >= limits.maxCost) {
        throw this.limitError(scope, '费用预算', `¥${(usage.cost || 0).toFixed(6)}`, `¥${Number(limits.maxCost).toFixed(6)}`)
      }
    }
  }

  enforceBudgetsAfter(ctx) {
    for (const scope of ctx?.budgets || []) {
      const usage = scope.usage || {}
      const limits = scope.limits || {}
      if (limits.maxTokens > 0 && (usage.totalTokens || 0) > limits.maxTokens) {
        throw this.limitError(scope, 'Token 预算', `${usage.totalTokens || 0} tokens`, `${limits.maxTokens} tokens`, true)
      }
      if (limits.maxCost > 0 && (usage.cost || 0) > limits.maxCost) {
        throw this.limitError(scope, '费用预算', `¥${(usage.cost || 0).toFixed(6)}`, `¥${Number(limits.maxCost).toFixed(6)}`, true)
      }
    }
  }

  pushRunLog(ctx, entry) {
    if (!ctx || !Array.isArray(ctx.logs)) return
    ctx.logs.push(entry)
    if (ctx.logs.length > 400) ctx.logs.splice(0, ctx.logs.length - 400)
  }

  recordLlmUsage(ctx, provider, model, rawUsage, elapsedMs) {
    if (!ctx) return null
    const norm = metering.normalizeUsage(rawUsage)
    const delta = metering.emptyUsage()
    delta.llmCalls = 1
    if (norm) {
      delta.inputTokens = norm.inputTokens
      delta.outputTokens = norm.outputTokens
      delta.totalTokens = norm.totalTokens
      delta.tokenCost = metering.tokenCost(provider, model, norm.inputTokens, norm.outputTokens)
      delta.cost = delta.tokenCost
      delta.estimated = norm.estimated
      if (norm.totalTokens > 0) delta.priceMissing = metering.pricesMissing(provider, model, true)
    } else {
      delta.missingUsage = true
    }
    const log = {
      type: 'llm', at: Date.now(), attempt: ctx.attempt || 1,
      provider: provider?.name || '', providerId: provider?.id || '', model: model || '',
      llmCalls: 1,
      inputTokens: norm?.inputTokens || 0,
      outputTokens: norm?.outputTokens || 0,
      totalTokens: norm?.totalTokens || 0,
      cost: delta.cost, tokenCost: delta.tokenCost,
      elapsedMs: Math.max(0, Number(elapsedMs) || 0),
      missingUsage: !norm, estimated: !!(norm && norm.estimated), priceMissing: delta.priceMissing
    }
    if (ctx.logs) this.pushRunLog(ctx, log)
    for (const scope of ctx.budgets || []) {
      if (scope && scope.usage) metering.addUsage(scope.usage, delta)
    }
    this.enforceBudgetsAfter(ctx)
    return delta
  }

  recordImageUsage(ctx, provider, elapsedMs) {
    if (!ctx) return null
    const delta = metering.emptyUsage()
    delta.imageCalls = 1
    delta.imageCost = metering.imageCost(provider, 1)
    delta.cost = delta.imageCost
    delta.priceMissing = delta.imageCost === 0
    const log = {
      type: 'image', at: Date.now(), attempt: ctx.attempt || 1,
      provider: provider?.name || '', providerId: provider?.id || '',
      model: provider?.imageModel || '', imageCalls: 1,
      cost: delta.cost, imageCost: delta.imageCost,
      elapsedMs: Math.max(0, Number(elapsedMs) || 0),
      priceMissing: delta.priceMissing
    }
    if (ctx.logs) this.pushRunLog(ctx, log)
    for (const scope of ctx.budgets || []) {
      if (scope && scope.usage) metering.addUsage(scope.usage, delta)
    }
    return delta
  }

  // ────────────────────────────── 执行循环（检查点在这里）

  async loop(agent, ctx) {
    const prov = ctx.provider
    const perm = ctx.permission
    const sys = { role: 'system', content: this.systemPrompt(agent, prov, perm, ctx.flow) }

    for (let step = 0; step < agent.maxSteps; step++) {
      if (agent._killed) return
      this.checkBudgetsBeforeCall(ctx)

      // 【软检查点 · 思考前】此时历史是完整的，插话可以直接落在消息边界上
      const pre = await this.checkpoint(agent, { site: 'thinking' })
      if (pre.action === 'stop') return
      if (pre.action === 'inject') this.injectUser(agent, pre.text)

      const messages = [sys, ...agent.history]

      // 只读档只给查询类工具，写文件和执行命令根本不出现
      const baseTools = tools.SCHEMAS.filter(t => {
        const name = t.function.name
        // 画布工具只在对话里给：运行中的节点不能改自己所在的画布
        if (ctx.flow && tools.CANVAS_TOOL_NAMES.has(name)) return false
        if (perm === 'read') return ['list_files', 'read_file', 'say', 'ask_user', 'canvas_list', 'canvas_get'].includes(name)
        // 工作流节点的分工由画布连线表达，节点内不允许 handoff 绕过节点预算/权限
        if (ctx.flow && name === 'handoff') return false
        // 电脑操作要单独开启，默认不给
        if (name === 'control_computer') return !!this.cfg.computerUse
        return true
      })

      const toolList = [...baseTools]
      if (prov.enableSearch) toolList.push(tools.WEB_SEARCH)
      if (perm !== 'read') toolList.push(tools.GENERATE_IMAGE)
      // 截屏用于「看屏幕」，和操作能力一起开
      if (this.cfg.computerUse && perm !== 'read') toolList.push(tools.SEE_SCREEN)

      const chatStarted = Date.now()
      let msg
      try {
        msg = await llm.chat({
          baseUrl: prov.baseUrl,
          apiKey: prov.apiKey,
          model: ctx.model,
          messages,
          tools: toolList,
          temperature: this.cfg.temperature,
          enableSearch: false,  // 联网改由 web_search 工具显式触发，避免和 function calling 打架
          signal: agent._abort?.signal
        })
      } catch (err) {
        this.pushRunLog(ctx, {
          type: 'llm', at: Date.now(), attempt: ctx.attempt,
          provider: prov.name || '', providerId: prov.id || '', model: ctx.model || '',
          error: String(err?.message || err).slice(0, 500),
          elapsedMs: Date.now() - chatStarted
        })
        throw err
      }

      const usageRaw = msg.usage
      delete msg.usage
      this.recordLlmUsage(ctx, prov, ctx.model, usageRaw, Date.now() - chatStarted)

      if (agent._killed) return

      // 模型偶尔生成坏的 arguments（多括号 / 被截断）。必须在写回历史前规范化，
      // 否则下一轮请求会被服务端以「arguments 不是合法 JSON」整条拒掉。
      if (msg.tool_calls && msg.tool_calls.length) {
        for (const tc of msg.tool_calls) {
          const fixed = tools.parseArgs(tc.function && tc.function.arguments)
          tc.function = tc.function || {}
          tc.function.arguments = fixed === null ? '{}' : JSON.stringify(fixed)
        }
      }

      agent.history.push(msg)
      if (msg.content) {
        this.emit({ type: 'agent_msg', agentId: agent.id, text: msg.content, final: !msg.tool_calls?.length })
      }
      if (!msg.tool_calls || !msg.tool_calls.length) return

      let replan = false
      for (let i = 0; i < msg.tool_calls.length; i++) {
        const tc = msg.tool_calls[i]
        if (agent._killed) {
          this.fillToolCalls(agent, msg.tool_calls, i, '（用户中断，未执行）')
          return
        }

        const name = tc.function?.name || ''
        const argsRaw = tc.function?.arguments || '{}'
        const brief = tools.summarize(name, tools.parseArgs(argsRaw) || {})
        this.emit({ type: 'tool_start', agentId: agent.id, name, brief, callId: tc.id })

        // 【硬检查点 · 动作前】—— 真正的「动作前拦截」
        // ask_user 本身就是征询用户，不需要再被插话拦一次
        const gate = name === 'ask_user'
          ? { action: 'pass' }
          : await this.checkpoint(agent, { site: 'tool', detail: name, brief })

        if (gate.action === 'stop') {
          this.emit({ type: 'tool_end', agentId: agent.id, name, brief, callId: tc.id, ok: false, text: '已停止，未执行' })
          this.fillToolCalls(agent, msg.tool_calls, i, '（用户中断，未执行）')
          return
        }

        if (gate.action === 'inject') {
          // 用户要改：这一批调用全部作废，先把 tool_calls 补齐成合法结构，再在边界上插入插话
          this.emit({ type: 'tool_end', agentId: agent.id, name, brief, callId: tc.id, ok: false, text: '已取消，未执行' })
          if (!gate.rolledBack) {
            this.fillToolCalls(agent, msg.tool_calls, i, '（用户在此处插话，该操作已取消，请按新指令重新规划）')
          }
          this.injectUser(agent, gate.text)
          replan = true
          break
        }

        let res
        const toolStarted = Date.now()
        const denied = this.toolDeniedReason(ctx, name)
        if (denied) res = { text: denied, ok: false }

        // 标准档：执行命令必须用户点头。这是文档里「不可逆动作要确认」那条
        if (!res && name === 'run_command' && perm === 'standard' && !agent._allowCommands) {
          const a = tools.parseArgs(argsRaw) || {}
          const cmd = String(a.command || '')
          const extra = [
            a.cwd ? `目录：${a.cwd}` : '',
            a.background ? '后台常驻：是' : '',
            a.timeoutSec ? `超时：${a.timeoutSec} 秒` : ''
          ].filter(Boolean).join(' · ')
          const allowed = await this.confirmRun(agent, cmd, extra, a.background ? '想启动一个后台常驻进程' : undefined)
          if (!allowed) {
            res = { text: '用户拒绝了这条命令。不要重试同样的命令，换个做法，或者如实告诉用户你被拦下了。', ok: false }
          }
        }

        if (!res) {
          try {
            res = await tools.execute(name, argsRaw, this.toolCtx(agent, ctx))
          } catch (err) {
            res = { text: '工具执行失败：' + (err?.message || err), ok: false }
          }
        }

        this.emit({
          type: 'tool_end', agentId: agent.id, name, brief, callId: tc.id,
          ok: res.ok, text: String(res.text || '').slice(0, 700),
          ...(res.artifact ? { artifact: res.artifact } : {}),
          ...(res.preview ? { preview: res.preview } : {})
        })
        agent.history.push({ role: 'tool', tool_call_id: tc.id, content: String(res.text || '') })
        agent.trail.push({ kind: name, summary: `${name} ${brief}` })
        this.pushRunLog(ctx, {
          type: 'tool', at: Date.now(), attempt: ctx.attempt || 1,
          name, brief, ok: !!res.ok,
          elapsedMs: Math.max(0, Date.now() - toolStarted),
          ...(res.ok ? {} : { error: String(res.text || '').slice(0, 300) })
        })

        // 截屏结果：把图当成一条用户消息塞进去，模型才看得到
        if (res.image && res.image.base64) {
          this._lastShot = res.image
          this.emit({ type: 'shot', agentId: agent.id, image: res.image })
          agent.history.push({
            role: 'user',
            content: [
              { type: 'text', text: '（这是刚才 see_screen 截到的屏幕画面。坐标就按这张图算。）' },
              { type: 'image_url', image_url: { url: `data:${res.image.mime || 'image/jpeg'};base64,${res.image.base64}` } }
            ]
          })
        }

        // 动过文件的工具执行完立刻拍一张，出事了能整片退回
        if (res.ok && (name === 'write_file' || name === 'edit_file' || name === 'run_command' || name === 'generate_image' || tools.OFFICE_TOOL_NAMES.has(name))) {
          const sid = this.snap?.commit(`${name} · ${brief}`.slice(0, 100))
          if (sid) {
            try {
              db.addSnapshot({
                id: String(sid), workspaceId: this.activeWsId,
                commitHash: String(sid), label: `${name} · ${brief}`.slice(0, 100),
                fileCount: 0, at: Date.now()
              })
            } catch (e) { console.error('[db] 快照索引失败', e?.message || e) }
            this.emit({ type: 'snap_added' })
          }
        }

        if (agent._handedOff) return
      }

      if (replan) continue
    }

    agent._maxStepsHit = true
    this.emit({ type: 'system', agentId: agent.id, text: `${agent.name} 达到步数上限（${agent.maxSteps}），已暂停。再发一句话让它继续。` })
  }

  // ────────────────────────────── 检查点

  /**
   * 检查点：发现待处理插话就停下来问用户。
   * 只做决策，不碰 history —— 由调用方决定在哪个消息边界插入，保证 tool_calls 有对应结果。
   * 返回 { action: 'pass' | 'inject' | 'stop', text?, rolledBack? }
   */
  async checkpoint(agent, info) {
    if (agent._killed) return { action: 'stop' }
    if (!agent.inbox.length) return { action: 'pass' }

    const merged = agent.inbox.splice(0).map(m => String(m.text || '').trim()).filter(Boolean).join('\n')
    if (!merged) return { action: 'pass' }

    this.emit({
      type: 'checkpoint',
      agentId: agent.id,
      site: info.site,
      detail: info.detail || '',
      brief: info.brief || '',
      progress: this.progress(agent),
      pending: merged
    })
    agent.status = 'paused'
    this.emit({ type: 'agent_status', agentId: agent.id, status: 'paused' })

    const decision = await new Promise(resolve => { agent._resolve = resolve })
    agent._resolve = null

    if (decision.action === 'stop' || agent._killed) return { action: 'stop' }

    agent.status = 'running'
    this.emit({ type: 'agent_status', agentId: agent.id, status: 'running' })

    if (decision.action === 'discard') {
      this.emit({ type: 'system', text: `${agent.name} 已忽略这条插话，继续原计划。` })
      return { action: 'pass' }
    }

    let rolledBack = false
    if (decision.action === 'rollback') {
      const snap = agent.snapshots[agent.snapshots.length - 1]
      if (snap) {
        agent.history = clone(snap.hist)
        agent.trail = agent.trail.slice(0, snap.trailLen)
        rolledBack = true
        this.emit({
          type: 'system',
          text: `${agent.name} 已回退到「${snap.label}」（撤销最近一轮）。注意：已经写进磁盘的文件不会跟着回退——要连文件一起退，请用「存档」。`
        })
      }
    }

    return { action: 'inject', text: (decision.text || '').trim() || merged, rolledBack }
  }

  /** 把一批未执行的 tool_calls 补成合法结构，避免下一轮 messages 报错 */
  fillToolCalls(agent, calls, from, content) {
    for (let j = from; j < calls.length; j++) {
      agent.history.push({ role: 'tool', tool_call_id: calls[j].id, content })
    }
  }

  /** 需要用户点头的操作（执行命令、修改画布、运行画布） */
  async confirmAction(agent, opts = {}) {
    const kind = opts.kind || 'command'
    const title = opts.title || (kind === 'command' ? '想执行一条命令' : '想操作')
    const command = String(opts.command != null ? opts.command : (kind === 'command' ? (opts.detail || '') : '')).slice(0, 4000)
    const detail = String(opts.detail != null ? opts.detail : command).slice(0, 6000)
    const allowLabel = opts.allowLabel || (kind === 'command' ? '允许执行' : '确认')
    const denyLabel = opts.denyLabel || (kind === 'command' ? '拒绝' : '取消')
    agent.status = 'waiting'
    this.emit({
      type: 'confirm', agentId: agent.id, kind, title, detail, command,
      allowLabel, denyLabel
    })
    this.emit({ type: 'agent_status', agentId: agent.id, status: 'waiting' })

    const allowed = await new Promise(resolve => { agent._confirm = resolve })
    agent._confirm = null

    agent.status = 'running'
    this.emit({ type: 'agent_status', agentId: agent.id, status: 'running' })
    const label = kind === 'command' ? '命令' : (kind === 'canvas_update' ? '画布修改' : (kind === 'canvas_run' ? '画布运行' : title))
    this.emit({
      type: 'system',
      text: allowed
        ? (kind === 'command' ? `${agent.name} 的命令已获准执行` : `${agent.name} 的${label}已获准`)
        : (kind === 'command' ? `${agent.name} 的命令被你拒绝了` : `${agent.name} 的${label}被你取消了`)
    })
    return !!allowed
  }

  /** 执行命令前征求用户同意（标准权限档） */
  async confirmRun(agent, command, detail, title) {
    return this.confirmAction(agent, {
      kind: 'command',
      command,
      detail: detail ? `${command}\n${detail}` : command,
      title: title || undefined
    })
  }

  confirmAnswer(agentId, allow, allowAll = false) {
    const agent = this.agents.get(agentId)
    if (!agent || !agent._confirm) return false
    if (allow && allowAll) {
      agent._allowCommands = true
      this.emit({ type: 'system', text: `${agent.name} 本次任务后续命令不再逐条确认` })
    }
    const r = agent._confirm
    agent._confirm = null
    r(!!allow)
    return true
  }

  /** 在消息边界插入用户插话 */
  injectUser(agent, text) {
    this.emit({ type: 'user_msg', agentId: agent.id, text, interrupt: true })
    agent.history.push({ role: 'user', content: `【用户插话·以这条为准】${text}` })
    this.pushSnapshot(agent, '插话后')
  }

  progress(agent) {
    if (!agent.trail.length) return '刚开始，还没动手'
    const last = agent.trail.slice(-5).map(t => t.summary.split(' ')[0] + (t.summary.includes(' ') ? ' ' + t.summary.split(' ').slice(1).join(' ').slice(0, 28) : ''))
    return `已执行 ${agent.trail.length} 步：` + last.join(' → ')
  }

  // ────────────────────────────── 工具上下文

  toolCtx(agent, ctx) {
    const prov = ctx?.provider || this.provider(agent)
    const rt = this

    return {
      root: this.workspace,
      agent,
      signal: agent._abort?.signal,
      emit: (e) => this.emit(e),
      computerEnabled: !!this.cfg.computerUse,
      get lastShot() { return rt._lastShot },

      // 联网检索：走应用内置的 Bing 抓取，任何模型都能用，不依赖服务商是否支持 enable_search
      webSearch: prov && prov.enableSearch
        ? async (query) => {
            agent._searchCount = (agent._searchCount || 0) + 1
            if (agent._searchCount > 4) {
              this.emit({ type: 'system', text: `${agent.name} 已达联网检索上限（4 次），停止继续搜索` })
              return '已经检索 4 次了。不要再调用 web_search，直接用已有信息回答；信息不足就如实告诉用户没查到。'
            }
            const started = Date.now()
            try {
              const text = await search.webSearch(query)
              this.emit({
                type: 'system',
                text: `${agent.name} 联网检索「${query}」，拿到结果（${((Date.now() - started) / 1000).toFixed(1)}s）`
              })
              return text
            } catch (err) {
              this.emit({ type: 'system', text: `${agent.name} 联网检索失败：${err?.message || err}` })
              return `检索失败：${err?.message || err}。不要换个词反复重试，直接告诉用户当前检索不可用。`
            }
          }
        : null,

      // 图像生成：用通道上配置的图像模型（百炼的 qwen-image 系列）
      generateImage: prov && prov.imageModel
        ? async (prompt) => {
            this.checkBudgetsBeforeImage(ctx)
            const started = Date.now()
            const url = await llm.generateImage({
              baseUrl: prov.baseUrl,
              apiKey: prov.apiKey,
              model: prov.imageModel,
              prompt
            })
            this.recordImageUsage(ctx, prov, Date.now() - started)
            return url
          }
        : null,

      // 画布工具（只在对话里暴露；工作流节点内会被工具白名单/硬拦截排除）
      canvasList: () => canvasAssistant.list(this),
      canvasGet: (id, options) => canvasAssistant.get(this, id, options),
      canvasCreate: (spec) => canvasAssistant.create(this, spec),
      canvasUpdate: (spec) => canvasAssistant.update(this, agent, spec),
      canvasRun: (id, options) => canvasAssistant.run(this, agent, id, options),

      handoff: async (targetName, note, task) => {
        const target = this.findAgent(targetName)
        if (!target) {
          return `找不到成员「${targetName}」。现有成员：${[...this.agents.values()].map(a => a.name).join('、')}`
        }
        if (target.id === agent.id) return '不能交接给自己。'

        const pkg = [
          `【交接】来自 ${agent.name}`,
          agent.origin ? `\n【用户原始要求】\n${agent.origin}` : '',
          `\n【${agent.name} 的产出】\n${this.lastAnswer(agent) || '（无文字产出，见工作区文件）'}`,
          note ? `\n【${agent.name} 的交接说明】\n${note}` : '',
          `\n【接下来请你做】\n${task}`
        ].filter(Boolean).join('')

        this.emit({ type: 'handoff', from: agent.id, fromName: agent.name, to: target.id, toName: target.name, note, task })
        agent._handedOff = true
        setImmediate(() => { this.run(target, pkg, { origin: agent.origin }) })
        return `已把后续交给 ${target.name}`
      },

      askUser: async (question, options) => {
        agent.status = 'waiting'
        this.emit({ type: 'agent_status', agentId: agent.id, status: 'waiting' })
        this.emit({ type: 'decision', agentId: agent.id, question, options: (options || []).slice(0, 4) })
        const answer = await new Promise(resolve => { agent._answer = resolve })
        agent._answer = null
        agent.status = 'running'
        this.emit({ type: 'agent_status', agentId: agent.id, status: 'running' })
        return answer
      }
    }
  }

  // ────────────────────────────── 外部指令

  interrupt(agentId, text) {
    const agent = this.agents.get(agentId)
    if (!agent) return
    if (agent.status === 'idle') { this.run(agent, text, { origin: text }); return }
    agent.inbox.push({ id: uid('m'), text, at: Date.now() })
    this.emit({ type: 'queued', agentId, text })
  }

  resolve(agentId, decision) {
    const agent = this.agents.get(agentId)
    if (!agent || !agent._resolve) return
    const r = agent._resolve
    agent._resolve = null
    r(decision || { action: 'continue' })
  }

  answer(agentId, value) {
    const agent = this.agents.get(agentId)
    if (!agent || !agent._answer) return
    const r = agent._answer
    agent._answer = null
    r(String(value ?? ''))
  }

  stop(agentId) {
    const agent = this.agents.get(agentId)
    if (!agent) return
    // 停的是正在跑工作流的那位，就等于停掉整条工作流
    agent._killed = true
    try { agent._abort?.abort() } catch {}
    if (agent._resolve) { const r = agent._resolve; agent._resolve = null; r({ action: 'stop' }) }
    if (agent._answer) { const r = agent._answer; agent._answer = null; r('（用户中断）') }
    if (agent._confirm) { const r = agent._confirm; agent._confirm = null; r(false) }
    agent.status = 'idle'
    this.emit({ type: 'agent_status', agentId: agent.id, status: 'idle' })
    this.emit({ type: 'system', text: `${agent.name} 已被你停止。` })
  }

  // ────────────────────────────── 画布 · 工作流（执行引擎见 flow-engine.js）

  /** 中止当前成员这一轮执行（用于单节点超时 / 流程取消，不影响其他任务） */
  abortRun(agent) {
    if (!agent) return
    agent._killed = true
    try { agent._abort?.abort() } catch {}
    if (agent._resolve) { const r = agent._resolve; agent._resolve = null; r({ action: 'stop' }) }
    if (agent._answer) { const r = agent._answer; agent._answer = null; r('（节点超时）') }
    if (agent._confirm) { const r = agent._confirm; agent._confirm = null; r(false) }
  }

  async runFlow(flow, options = {}) {
    return this.flowEngine.runFlow(flow, options)
  }

  stopFlow(reason = 'stopped') {
    this.flowEngine.stopFlow(reason)
  }

  answerFlowPrompt(token, value) {
    return this.flowEngine.answerPrompt(token, value)
  }

  /** 清空会话：停掉所有成员、丢掉所有对话历史与快照（工作区文件保留） */
  reset() {
    if (this._flowRunning) this.stopFlow('reset')
    for (const a of this.agents.values()) {
      a._killed = true
      try { a._abort?.abort() } catch {}
      if (a._resolve) { const r = a._resolve; a._resolve = null; r({ action: 'stop' }) }
      if (a._answer) { const r = a._answer; a._answer = null; r('（会话已清空）') }
      if (a._confirm) { const r = a._confirm; a._confirm = null; r(false) }
      a.history = []
      a.trail = []
      a.inbox = []
      a.snapshots = []
      a.status = 'idle'
    }
    this.snapshots = []
    this.logs = []

    // 磁盘上的对话也一并清掉，产物文件保留
    const file = this.sessionFile(this.activeWsId)
    try { if (file && fs.existsSync(file)) fs.rmSync(file) } catch {}

    this.emit({ type: 'reset', state: this.getState() })
    this.saveSession()
  }

  // ────────────────────────────── 存档 / 回滚

  listSnaps(limit = 30) {
    if (!this.snap) return []
    const list = this.snap.list(Math.max(limit, 100))
    if (!list.length) return []
    let meta = []
    try { meta = db.listSnapshots(this.activeWsId, 1000) } catch {}
    const byKey = new Map()
    for (const m of meta) {
      if (m.id) byKey.set(String(m.id), m)
      if (m.commit_hash) byKey.set(String(m.commit_hash), m)
    }
    const out = []
    for (const item of list) {
      const key = String(item.sha || '')
      const m = byKey.get(key) || (key
        ? meta.find(x => String(x.commit_hash || '').startsWith(key) || String(x.id || '').startsWith(key))
        : null)
      if (m && Number(m.hidden)) continue
      out.push({ ...item, label: m && m.label ? m.label : item.label })
    }
    return out.slice(0, limit)
  }

  renameSnap(sha, label) {
    if (!this.snap || this.snap.kind === 'none') throw new Error('文件快照不可用')
    const text = String(label || '').trim().slice(0, 100)
    if (!text) throw new Error('存档名不能为空')
    const key = String(sha || '').trim()
    const item = this.snap.list(1000).find(x => String(x.sha) === key || String(x.sha).startsWith(key))
    if (!item) throw new Error('找不到这条存档记录')
    db.renameSnapshot({
      id: item.sha, workspaceId: this.activeWsId, commitHash: item.sha,
      label: text, at: item.at
    })
    return this.listSnaps()
  }

  deleteSnap(sha) {
    if (!this.snap || this.snap.kind === 'none') throw new Error('文件快照不可用')
    const key = String(sha || '').trim()
    const item = this.snap.list(1000).find(x => String(x.sha) === key || String(x.sha).startsWith(key))
    if (!item) throw new Error('找不到这条存档记录')
    db.hideSnapshot({
      id: item.sha, workspaceId: this.activeWsId, commitHash: item.sha,
      label: item.label, at: item.at
    })
    return this.listSnaps()
  }

  commitSnap(label) {
    if (!this.snap) return null
    const id = this.snap.commit(String(label || '手动存档').slice(0, 100), true)
    if (id) {
      try {
        db.addSnapshot({
          id: String(id), workspaceId: this.activeWsId,
          commitHash: String(id), label: String(label || '手动存档').slice(0, 100),
          fileCount: 0, at: Date.now()
        })
      } catch (e) { console.error('[db] 快照索引失败', e?.message || e) }
      this.emit({ type: 'snap_added' })
    }
    return id
  }

  restoreSnap(sha) {
    if (!this.snap || this.snap.kind === 'none') throw new Error('文件快照不可用')
    this.snap.restore(sha)
    this.emit({ type: 'snap_added' })
    this.emit({ type: 'system', text: `工作区文件已回滚。之后的改动被丢弃了。` })
    return true
  }

  snapshotDir() {
    return path.join(path.dirname(store.configFile()), 'snapshots')
  }

  snapshot(label) {
    const id = uid('snap')
    const dir = path.join(this.snapshotDir(), id)
    let count = 0
    const copy = (src, dst) => {
      fs.mkdirSync(dst, { recursive: true })
      for (const e of fs.readdirSync(src, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name === '.git') continue
        const s = path.join(src, e.name)
        const d = path.join(dst, e.name)
        if (e.isDirectory()) copy(s, d)
        else if (e.isFile()) { fs.copyFileSync(s, d); count++ }
        if (count > 4000) throw new Error('工作区文件过多（>4000），已跳过文件快照')
      }
    }
    try { copy(this.workspace, dir) } catch (err) {
      this.emit({ type: 'system', text: '文件快照失败：' + err.message })
    }

    const chat = {}
    for (const [aid, a] of this.agents) chat[aid] = clone(a.history)

    const meta = { id, label: String(label || '手动存档').slice(0, 60), at: Date.now(), files: count }
    fs.writeFileSync(path.join(this.snapshotDir(), id + '.json'), JSON.stringify({ ...meta, chat }, null, 2), 'utf8')
    this.snapshots.push(meta)
    this.emit({ type: 'snapshot', snapshot: meta })
    return meta
  }

  restore(id) {
    const file = path.join(this.snapshotDir(), id + '.json')
    if (!fs.existsSync(file)) throw new Error('找不到该存档')
    const meta = JSON.parse(fs.readFileSync(file, 'utf8'))
    const dir = path.join(this.snapshotDir(), id)

    for (const e of fs.readdirSync(this.workspace)) {
      fs.rmSync(path.join(this.workspace, e), { recursive: true, force: true })
    }
    if (fs.existsSync(dir)) {
      const copy = (src, dst) => {
        fs.mkdirSync(dst, { recursive: true })
        for (const e of fs.readdirSync(src, { withFileTypes: true })) {
          const s = path.join(src, e.name)
          const d = path.join(dst, e.name)
          if (e.isDirectory()) copy(s, d)
          else if (e.isFile()) fs.copyFileSync(s, d)
        }
      }
      copy(dir, this.workspace)
    }

    for (const [aid, hist] of Object.entries(meta.chat || {})) {
      const a = this.agents.get(aid)
      if (a) { a.history = clone(hist); a.trail = []; a.inbox = []; a.status = 'idle' }
    }

    this.emit({ type: 'system', text: `已回滚到存档「${meta.label}」：${meta.files} 个文件 + 对话历史已恢复。` })
    return meta
  }
}

module.exports = { Runtime }