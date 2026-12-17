'use strict'

const $ = (s, r = document) => r.querySelector(s)
const $$ = (s, r = document) => [...r.querySelectorAll(s)]
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const now = (t) => new Date(t || Date.now()).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })

// ─────────────────────────────── 轻量 Markdown（先转义再替换，所以产出一定安全）

// 看起来像工作区里的文件（带常见扩展名），行内代码里的这种要变成可点的入口
const FILE_EXT = 'png|jpe?g|gif|webp|svg|bmp|md|txt|json|csv|tsv|pdf|docx?|xlsx?|pptx?|html?|css|js|ts|jsx|tsx|py|java|c|cpp|h|rs|go|sh|ps1|bat|yml|yaml|toml|ini|log|zip|rar|7z|mp4|mp3|wav'
const FILE_RE = new RegExp(`^[\\w\\u4e00-\\u9fa5][\\w\\u4e00-\\u9fa5\\-_.\\/\\\\ ]*\\.(?:${FILE_EXT})$`, 'i')
const IMG_EXT = /\.(png|jpe?g|gif|webp|svg|bmp)$/i

function looksLikeFile(s) {
  const t = String(s || '').trim()
  if (!t || t.length > 180) return false
  if (/^https?:/i.test(t)) return false
  return FILE_RE.test(t)
}

function mdInline(s) {
  return s
    .replace(/`([^`]+)`/g, (m, code) => {
      const c = code.trim()
      if (looksLikeFile(c)) {
        return `<code class="flink" data-file="${c.replace(/"/g, '&quot;')}" title="点开查看">${c}</code>`
      }
      return `<code class="md-inline">${code}</code>`
    })
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
}

function mdToHtml(text) {
  const src = String(text ?? '')
  const lines = esc(src).split('\n')
  const out = []
  let inCode = false
  let codeBuf = []
  let listBuf = []
  let listType = null

  const flushList = () => {
    if (!listBuf.length) return
    out.push(`<${listType}>${listBuf.join('')}</${listType}>`)
    listBuf = []
    listType = null
  }

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      if (inCode) {
        out.push(`<pre class="md-code"><code>${codeBuf.join('\n')}</code></pre>`)
        codeBuf = []
        inCode = false
      } else {
        flushList()
        inCode = true
      }
      continue
    }
    if (inCode) { codeBuf.push(line); continue }
    if (!line.trim()) { flushList(); continue }

    const h = line.match(/^(#{1,6})\s+(.*)$/)
    if (h) { flushList(); out.push(`<div class="md-h md-h${h[1].length}">${mdInline(h[2])}</div>`); continue }

    const ul = line.match(/^\s*[-*+]\s+(.*)$/)
    if (ul) {
      if (listType && listType !== 'ul') flushList()
      listType = 'ul'
      listBuf.push(`<li>${mdInline(ul[1])}</li>`)
      continue
    }

    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/)
    if (ol) {
      if (listType && listType !== 'ol') flushList()
      listType = 'ol'
      listBuf.push(`<li>${mdInline(ol[1])}</li>`)
      continue
    }

    if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(line)) { flushList(); out.push('<hr class="md-hr"/>'); continue }

    const q = line.match(/^\s*&gt;\s?(.*)$/)
    if (q) { flushList(); out.push(`<blockquote>${mdInline(q[1])}</blockquote>`); continue }

    flushList()
    out.push(`<div class="md-p">${mdInline(line)}</div>`)
  }

  if (inCode && codeBuf.length) out.push(`<pre class="md-code"><code>${codeBuf.join('\n')}</code></pre>`)
  flushList()
  return out.join('')
}

const state = {
  cfg: { providers: [], agents: [], workspace: '', maxSteps: 14, temperature: 0.7 },
  roster: [],
  selected: new Set(),
  ws: '',
  workspaces: [],
  activeWsId: '',
  snaps: [],
  snapKind: 'none',
  snapReason: '',
  draft: null,
  flows: [],
  flow: { id: '', name: '', workspaceId: '', nodes: [], edges: [] },
  flowOpen: false,
  flowRunning: false,
  flowStopRequested: false,
  flowAsk: null,
  flowAskQueue: [],
  flowRuns: [],
  flowRunsOpen: false,
  selectedRunId: '',
  currentRun: null
}

const chat = () => $('#chat')
const byId = (id) => state.roster.find(a => a.id === id)
const dot = (a) => `<span class="d" style="background:${a.color}"></span>`

// ── 成员头像：圆角方块脸 + 两只眼睛，眼睛形状按成员顺序分配，不重复
const AVATAR_EYES = [
  // 大圆眼
  '<circle cx="23" cy="29" r="6.4"/><circle cx="41" cy="29" r="6.4"/>',
  // 菱形眼
  '<path d="M23 21.4 L30.6 29 L23 36.6 L15.4 29 Z"/><path d="M41 21.4 L48.6 29 L41 36.6 L33.4 29 Z"/>',
  // 横条眼
  '<rect x="14.5" y="25.6" width="16.5" height="6.6" rx="3.3"/><rect x="33" y="25.6" width="16.5" height="6.6" rx="3.3"/>',
  // 竖条眼
  '<rect x="19" y="20" width="7.8" height="18" rx="3.9"/><rect x="37.2" y="20" width="7.8" height="18" rx="3.9"/>',
  // 小点眼
  '<circle cx="23" cy="29" r="4.1"/><circle cx="41" cy="29" r="4.1"/>',
  // 一方一圆
  '<rect x="16.4" y="22.9" width="12.8" height="12.8" rx="3"/><circle cx="41" cy="29" r="6.4"/>',
  // 眯眼（本来就细，眨眼时几乎没变化）
  '<rect x="15" y="26.6" width="15" height="4.6" rx="2.3"/><rect x="34" y="26.6" width="15" height="4.6" rx="2.3"/>'
]

function avatarSvg(color, seed, blink) {
  const eyes = AVATAR_EYES[Math.abs(seed) % AVATAR_EYES.length]
  // 每个头像的眨眼节奏错开，不然一排一起眨很假
  const delay = (((seed + 1) * 1.37) % 5.4).toFixed(2)
  const eyeAttrs = blink
    ? `class="eyes" style="animation-delay:-${delay}s"`
    : ''
  return `<svg viewBox="0 0 64 64" aria-hidden="true">
    <rect width="64" height="64" rx="19" fill="${color || '#7c8698'}"/>
    <g fill="#fff" ${eyeAttrs}>${eyes}</g>
    <circle cx="13" cy="44" r="4.2" fill="#fff" opacity=".20"/>
    <circle cx="51" cy="44" r="4.2" fill="#fff" opacity=".20"/>
  </svg>`
}

function avatarOf(a, size = 20) {
  const i = state.roster.findIndex(r => r.id === a.id)
  const seed = i >= 0 ? i : ((a.id || 'a').charCodeAt(0) || 0)
  // 15px 那种胶囊里的小头像不动，看不清还费电
  const blink = size >= 20
  return `<span class="av" style="width:${size}px;height:${size}px">${avatarSvg(a.color, seed, blink)}</span>`
}

// ── 眨眼 + 视线移动：直接改 SVG 的 transform 属性（CSS 的 scaleY 在 <g> 上不生效）
// 每个眼睛组同时可能「在看某处」和「正在眨」，两个变换要合并成一条 transform
const lookPos = new WeakMap()

function applyEyes(g, blink) {
  const p = lookPos.get(g) || { x: 0, y: 0 }
  let t = `translate(${p.x} ${p.y})`
  // 闭眼：把缩放中心挪到眼睛高度（y=29），否则眼睛会往上飞
  if (blink) t += ' translate(0 29) scale(1 0.08) translate(0 -29)'
  g.setAttribute('transform', t)
}

function eyeGroups() {
  return [...document.querySelectorAll('.av svg .eyes')]
}

function blinkOnce() {
  eyeGroups().forEach((g) => {
    // 每个头像错开一点点，别整排一起眨
    const wait = Math.random() * 1100
    setTimeout(() => {
      if (!g.isConnected) return
      applyEyes(g, true)
      setTimeout(() => { if (g.isConnected) applyEyes(g, false) }, 110)
    }, wait)
  })
}

// 看的位置：回正中、左右、上下、斜角
const LOOKS = [
  [0, 0], [0, 0],
  [-2.5, 0], [2.5, 0],
  [0, -1.9], [0, 1.9],
  [-1.9, -1.3], [1.9, 1.3]
]

function lookAround() {
  eyeGroups().forEach((g) => {
    // 每个头像看的方位也各自随机，不然像军训
    const d = LOOKS[Math.floor(Math.random() * LOOKS.length)]
    lookPos.set(g, { x: d[0], y: d[1] })
    applyEyes(g, false)
  })
}

function startBlink() {
  const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
  if (reduce) return

  setTimeout(() => { lookAround(); blinkOnce() }, 900)

  // 眨眼：4.2~6.6 秒一轮
  const blinkLoop = () => {
    blinkOnce()
    setTimeout(blinkLoop, 4200 + Math.random() * 2400)
  }
  setTimeout(blinkLoop, 3600)

  // 视线：1.9~3.4 秒看一处
  const lookLoop = () => {
    lookAround()
    setTimeout(lookLoop, 1900 + Math.random() * 1500)
  }
  setTimeout(lookLoop, 1800)
}

// ─────────────────────────────── 主题（白天 / 夜晚）

const THEME_KEY = 'hub-theme'

function applyTheme(theme) {
  const t = theme === 'light' ? 'light' : 'dark'
  document.documentElement.dataset.theme = t
  const btn = $('#btnTheme')
  if (btn) {
    // 按钮显示「点它会切到哪个」，避免歧义
    btn.textContent = t === 'light' ? '夜晚' : '白天'
    btn.title = t === 'light' ? '切换到夜晚模式' : '切换到白天模式'
  }
  try { localStorage.setItem(THEME_KEY, t) } catch {}
  if (window.hub?.theme) window.hub.theme(t)
}

function currentTheme() {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'
}

// 页面一加载就先定主题，避免先闪一下深色
applyTheme((() => { try { return localStorage.getItem(THEME_KEY) || 'light' } catch { return 'light' } })())

// ─────────────────────────────── 主色调（粉 / 蓝 / 绿 / 白）

const ACCENT_KEY = 'hub-accent'
const ACCENTS = [
  { id: 'white', name: '白' },
  { id: 'blue', name: '蓝' },
  { id: 'pink', name: '粉' },
  { id: 'green', name: '绿' }
]

function currentAccent() {
  return document.documentElement.dataset.accent || 'white'
}

function applyAccent(id) {
  const ok = ACCENTS.some(a => a.id === id) ? id : 'white'
  document.documentElement.dataset.accent = ok
  try { localStorage.setItem(ACCENT_KEY, ok) } catch {}
  renderAccentPicker()
}

function renderAccentPicker() {
  const box = $('#accentPicker')
  if (!box) return
  const cur = currentAccent()
  box.innerHTML = ACCENTS.map(a => `
    <button class="accent-swatch" data-accent="${a.id}" data-on="${a.id === cur ? '1' : '0'}"
            title="${a.name}色主调"></button>`).join('')
  box.querySelectorAll('.accent-swatch').forEach(btn => {
    btn.onclick = () => applyAccent(btn.dataset.accent)
  })
}

applyAccent((() => { try { return localStorage.getItem(ACCENT_KEY) || 'white' } catch { return 'white' } })())

const STATUS_TEXT = { idle: '空闲', running: '干活中', paused: '已暂停', waiting: '等你拍板' }

// ─────────────────────────────── 启动

async function init() {
  try {
    const { config, state: st, logs } = await window.hub.init()
    state.cfg = config
    applyState(st)
    await loadFlowLibrary()
    await loadFlowRuns()
    restoreSelection()   // 先算出默认选中，再渲染，否则选择框会是空的
    renderAll()
    if (logs && logs.length) replay(logs)
    else showWelcome()
    refreshSnaps()
    initCols()
    startBlink()
    bindFileLinks()
    bindUI()
    window.hub.onEvent(onEvent)
  } catch (err) {
    console.error(err)
    document.body.innerHTML = '<pre style="padding:40px;color:#ff6b8b">初始化失败：' + esc(err.message) + '</pre>'
  }
}

function applyState(st) {
  state.roster = st.roster || []
  state.ws = st.workspace || ''
  state.rootWs = st.rootWorkspace || ''
  state.workspaces = st.workspaces || []
  state.activeWsId = st.activeWsId || ''
  state.snapshots = st.snapshots || []
}

function activeWorkspace() {
  return state.workspaces.find(w => w.id === state.activeWsId) || null
}

function restoreSelection() {
  let saved = []
  try { saved = JSON.parse(localStorage.getItem('lastTargets') || '[]') } catch {}
  const valid = saved.filter(id => state.roster.some(a => a.id === id))
  const ids = valid.length ? valid : (state.roster[0] ? [state.roster[0].id] : [])
  state.selected = new Set(ids)
  $('#mode').value = localStorage.getItem('mode') || 'parallel'
}

function renderAll() {
  renderWorkspaces()
  renderFlowList()
  renderMembers()
  renderTargets()
  renderStatus()
  renderSnaps()
  renderComputerBtn()
  const active = activeWorkspace()
  $('#wsPath').textContent = active ? `📁 ${active.name}` : shortenPath(state.ws)
  $('#wsPath').title = state.ws
}

/** 输入框右上角那个「电脑控制」开关 */
function renderComputerBtn() {
  const btn = $('#btnComputer')
  if (!btn) return
  const on = !!state.cfg.computerUse
  btn.classList.toggle('on', on)
  btn.querySelector('.ctl-text').textContent = on ? '电脑控制 · 开' : '电脑控制'
  btn.title = on
    ? 'AI 现在可以截屏并操作鼠标键盘 —— 点一下关掉'
    : '点一下允许 AI 截屏并操作这台电脑'
}

async function toggleComputer() {
  // 关闭：直接关，不需要拦
  if (state.cfg.computerUse) {
    const r = await window.hub.toggleComputer(false)
    if (!r?.ok) { toast('切换失败'); return }
    state.cfg.computerUse = false
    renderComputerBtn()
    toast('电脑控制已关闭')
    return
  }
  // 开启：先让用户看风险
  $('#modalRisk').hidden = false
}

async function enableComputer() {
  $('#modalRisk').hidden = true
  const r = await window.hub.toggleComputer(true)
  if (!r?.ok) { toast('开启失败'); return }
  state.cfg.computerUse = true
  renderComputerBtn()
  toast('电脑控制已开启 · 用完记得关')
}

// ─────────────────────────────── 左栏：工作区

function renderWorkspaces() {
  const box = $('#wsList')
  if (!state.workspaces.length) {
    box.innerHTML = '<div class="empty-hint">还没有工作区</div>'
    return
  }
  box.innerHTML = state.workspaces.map(w => `
    <div class="member ws-item ${w.id === state.activeWsId ? 'active' : ''}" data-ws="${w.id}" title="${esc(w.path)}">
      <span class="nm">${esc(w.name)}</span>
      <button class="kill" style="opacity:1" data-del-ws="${w.id}" title="从列表移除（不删文件夹）">×</button>
    </div>`).join('')

  $$('#wsList [data-ws]').forEach(el => {
    el.onclick = async (ev) => {
      if (ev.target.dataset.delWs) return
      const id = el.dataset.ws
      if (id === state.activeWsId) return
      await saveFlowNow()
      const r = await window.hub.switchWs({ id })
      if (!r.ok && r.error) toast(r.error)
    }
  })
  $$('#wsList [data-del-ws]').forEach(b => {
    b.onclick = async (ev) => {
      ev.stopPropagation()
      const w = state.workspaces.find(x => x.id === b.dataset.delWs)
      if (!w) return
      if (!confirm(`把「${w.name}」从侧栏移除？\n\n文件夹本身和里面的文件都不会被删除。`)) return
      const r = await window.hub.removeWs({ id: b.dataset.delWs })
      if (!r.ok) toast(r.error || '至少保留一个工作区')
    }
  })
}

function shortenPath(p) {
  if (!p) return '工作区'
  const parts = p.split(/[\\/]/).filter(Boolean)
  return parts.length <= 3 ? p : '…\\' + parts.slice(-2).join('\\')
}

// ─────────────────────────────── 左栏：成员

function renderMembers() {
  $('#memberList').innerHTML = state.roster.length
    ? state.roster.map(a => `
      <div class="member" data-id="${a.id}">
        ${avatarOf(a, 22)}
        <span class="nm">${esc(a.name)}</span>
        <span class="st">${STATUS_TEXT[a.status] || a.status}</span>
        <button class="kill" data-stop="${a.id}" title="停止这个成员">■</button>
      </div>`).join('')
    : '<div class="empty-hint">还没有成员。<br>点右上角「设置」添加。</div>'

  $$('#memberList .kill').forEach(b => {
    b.onclick = (e) => { e.stopPropagation(); window.hub.stop({ agentId: b.dataset.stop }) }
  })
}

// ─────────────────────────────── 底部：@ 选择框

function renderTargets() {
  const box = $('#targets')
  box.innerHTML = ''
  state.roster.forEach(a => {
    const b = document.createElement('button')
    b.className = 'chip' + (state.selected.has(a.id) ? ' on' : '')
    b.dataset.t = a.id
    b.innerHTML = avatarOf(a, 15) + esc(a.name) +
      (a.status !== 'idle' ? `<span style="font-size:10px;color:var(--warn)">●</span>` : '')
    b.onclick = () => {
      if (state.selected.has(a.id)) state.selected.delete(a.id)
      else state.selected.add(a.id)
      renderTargets()
    }
    box.appendChild(b)
  })
  $('#mode').style.display = state.selected.size > 1 ? '' : 'none'
  updateSendBtn()
}

function updateSendBtn() {
  const has = state.selected.size > 0 && $('#input').value.trim().length > 0
  $('#send').disabled = !has
}

// ─────────────────────────────── 右栏：运行状态

function renderStatus() {
  const busy = state.roster.filter(a => a.status !== 'idle')
  $('#statusList').innerHTML = busy.length
    ? busy.map(a => `
      <div class="stat-item ${a.status === 'paused' ? 'paused' : a.status === 'waiting' ? 'waiting' : ''}">
        <div class="nm" style="color:${a.color}">${esc(a.name)}</div>
        <div class="ln">${STATUS_TEXT[a.status]}</div>
        <div class="ln" style="color:var(--dim);font-size:10.5px">${esc(a.model || '')}</div>
      </div>`).join('')
    : '<div class="empty-hint">全部空闲</div>'
}

// ─────────────────────────────── 左栏：存档点

function renderSnaps() {
  const box = $('#snapList')

  if (state.snapKind === 'none') {
    box.innerHTML = `<div class="empty-hint">文件快照不可用${state.snapReason ? '：' + esc(state.snapReason) : ''}</div>`
    return
  }
  if (!state.snaps.length) {
    box.innerHTML = '<div class="empty-hint">还没有历史<br>成员一改文件就会自动记一笔</div>'
    return
  }

  box.innerHTML = state.snaps.map(s => {
    const t = new Date(s.at).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
    const label = s.label.length > 16 ? s.label.slice(0, 16) + '…' : s.label
    return `<div class="member" title="${esc(s.label)}">
      <span class="nm" style="font-size:11.5px"><span style="color:var(--dim);font-size:10px">${t}</span> ${esc(label)}</span>
      <button class="kill" style="opacity:1;color:var(--accent)" data-restore="${s.sha}" title="把工作区文件回滚到这一步">↺</button>
    </div>`
  }).join('')

  $$('#snapList [data-restore]').forEach(b => {
    b.onclick = async () => {
      const s = state.snaps.find(x => x.sha === b.dataset.restore)
      if (!s) return
      if (!confirm(`把工作区文件回滚到「${s.label}」？\n\n这一步之后的所有改动都会被丢弃，新增的文件也会被删掉。\n（对话不受影响）`)) return
      const r = await window.hub.snapRestore({ sha: b.dataset.restore })
      if (!r.ok) { toast('回滚失败：' + r.error); return }
      state.snaps = r.list || []
      renderSnaps()
      toast(`文件已回滚到 ${new Date(s.at).toLocaleTimeString('zh-CN', { hour12: false })}`)
    }
  })
}

async function refreshSnaps() {
  try {
    const r = await window.hub.snapList()
    if (r.ok) {
      state.snaps = r.list || []
      if (r.state) { state.snapKind = r.state.kind; state.snapReason = r.state.reason || '' }
    }
  } catch {}
  renderSnaps()
}

// ─────────────────────────────── 消息渲染

function addUser(text, dbId) {
  const el = document.createElement('div')
  el.className = 'msg user'
  el.innerHTML = `<div class="head">
      <span class="who">你</span><span class="time">${now()}</span>
      ${dbId ? `<button class="msg-del" data-del="${dbId}" title="删除这条记录">×</button>` : ''}
    </div>
    <div class="body">${esc(text)}</div>`
  chat().appendChild(el)
  scrollDown()
}

function addAgent(m) {
  const a = byId(m.agentId)
  const nm = m.agentName || a?.name || '成员'
  const col = a?.color || '#8b96a8'

  // 就是用户刚才那句话，不重复铺整块，只标一下路由结果
  if (m.role === 'task' && m.echo) {
    const tag = document.createElement('div')
    tag.className = 'route-tag'
    tag.innerHTML = `<span style="color:${col}">${esc(nm)}</span> 接下了这个任务`
    chat().appendChild(tag)
    scrollDown()
    return
  }

  const el = document.createElement('div')
  el.className = 'msg agent' + (m.role === 'task' ? ' task' : '')
  el.innerHTML = `
    <div class="head">
      ${avatarOf(byId(m.agentId) || { id: m.agentId, color: col }, 20)}
      <span class="who" style="color:${col}">${esc(nm)}</span>
      <span class="time">${now(m.at)}</span>
      ${m.role === 'task' ? '<span class="tag">交接进来的任务</span>' : ''}
    </div>
    <div class="body">${m.role === 'task' ? esc(m.text) : mdToHtml(m.text)}</div>`
  chat().appendChild(el)
  scrollDown()
}

function addTool(e, done) {
  if (!done) {
    const el = document.createElement('div')
    el.className = 'tool'
    el.dataset.call = e.callId || ''
    el.innerHTML = `<div class="tl"><span class="tn">${esc(e.name)}</span><span class="br">${esc(e.brief)}</span><span class="st">…</span></div><div class="out"></div>`
    el.onclick = () => el.classList.toggle('open')
    chat().appendChild(el)
  } else {
    const el = chat().querySelector(`.tool[data-call="${e.callId}"]`)
    if (el) {
      el.querySelector('.st').innerHTML = e.ok ? '<span class="ok">✓</span>' : '<span class="bad">✗</span>'
      el.querySelector('.out').textContent = e.text || ''

      // 画出来的图直接显示在消息流里
      const m = e.ok ? String(e.text || '').match(/保存为\s+(\S+\.(?:png|jpe?g|webp|gif))/i) : null
      if (m) {
        window.hub.readImage({ name: m[1] }).then(r => {
          if (!r.ok) return
          const img = document.createElement('img')
          img.className = 'thumb'
          img.src = r.url
          img.title = '点击查看大图'
          img.onclick = (ev) => { ev.stopPropagation(); showBigImage(r.url, m[1]) }
          el.appendChild(img)
        }).catch(() => {})
      }
    }
  }
  scrollDown()
}

function addSys(text, cls = '') {
  const el = document.createElement('div')
  el.className = 'sys ' + cls
  el.textContent = text
  chat().appendChild(el)
  scrollDown()
}

function addHandoff(e) {
  const el = document.createElement('div')
  el.className = 'handoff'
  el.innerHTML = `🔗 <b>${esc(e.fromName)}</b> 把后续交给了 <b>${esc(e.toName)}</b>
    ${e.note ? `<span style="color:var(--dim)">· ${esc(e.note.slice(0, 80))}</span>` : ''}`
  chat().appendChild(el)
  scrollDown()
}

function addCheckpoint(e) {
  const a = byId(e.agentId)
  const where = e.site === 'tool'
    ? `「执行 ${e.detail}${e.brief ? ' · ' + e.brief : ''}」前`
    : '「开始下一步思考」前'
  const el = document.createElement('div')
  el.className = 'card checkpoint'
  el.innerHTML = `
    <div class="card-h">⚠ ${esc(a?.name || '成员')} 在${esc(where)}停住了</div>
    <div class="card-b">
      <span class="k">当前进度</span>
      <div class="v">${esc(e.progress)}</div>
      <span class="k">你要它改的</span>
      <div class="v" style="color:var(--warn)">${esc(e.pending)}</div>
      <input class="extra" placeholder="要补充或改写吗？留空则直接用上面这句" />
      <div class="btns">
        <button class="btn-s pri" data-act="continue">继续，按新要求做</button>
        <button class="btn-s" data-act="rollback">回滚重做上一轮</button>
        <button class="btn-s" data-act="discard">丢弃这条插话</button>
        <button class="btn-s danger" data-act="stop">整个停掉</button>
      </div>
    </div>`
  el.querySelectorAll('button[data-act]').forEach(btn => {
    btn.onclick = async () => {
      const text = el.querySelector('.extra')?.value.trim() || ''
      const label = { continue: '继续', rollback: '回滚重做', discard: '丢弃', stop: '停止' }[btn.dataset.act]
      el.classList.add('done')
      el.querySelector('.card-b').innerHTML =
        `<div class="resolved">你的处置：${esc(label)}${text ? ' · 补充「' + esc(text) + '」' : ''}</div>`
      await window.hub.resolve({ agentId: e.agentId, action: btn.dataset.act, text })
    }
  })
  el.querySelector('.extra')?.addEventListener('keydown', ev => {
    if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); el.querySelector('[data-act="continue"]').click() }
  })
  chat().appendChild(el)
  scrollDown(true)
}

function addDecision(e) {
  const a = byId(e.agentId)
  const el = document.createElement('div')
  el.className = 'card decision'
  el.dataset.agent = String(e.agentId || '')
  el.dataset.ask = 'decision'
  const opts = (e.options || []).map((o, i) =>
    `<button class="btn-s" data-opt="${esc(o)}">${i + 1}. ${esc(o)}</button>`).join('')
  el.innerHTML = `
    <div class="card-h">◈ ${esc(a?.name || '成员')} 需要你拍板</div>
    <div class="card-b">
      <div class="v">${esc(e.question)}</div>
      ${opts ? `<div class="btns">${opts}</div>` : ''}
      <input class="extra" placeholder="或直接输入你的决定，回车确认" style="margin-top:9px" />
    </div>`
  const submit = async (value) => {
    el.classList.add('done')
    el.querySelector('.card-b').innerHTML = `<div class="resolved">你的决定：${esc(value)}</div>`
    await window.hub.answer({ agentId: e.agentId, value })
    clearFlowAskFor(e.agentId, 'decision')
  }
  el.querySelectorAll('button[data-opt]').forEach(b => { b.onclick = () => submit(b.dataset.opt) })
  const inp = el.querySelector('.extra')
  inp.addEventListener('keydown', ev => {
    if (ev.key === 'Enter' && !ev.shiftKey && inp.value.trim()) { ev.preventDefault(); submit(inp.value.trim()) }
  })
  chat().appendChild(el)
  scrollDown(true)
}

function addConfirm(e) {
  const a = byId(e.agentId)
  const el = document.createElement('div')
  el.className = 'card confirm'
  el.dataset.agent = String(e.agentId || '')
  el.dataset.ask = 'confirm'
  el.innerHTML = `
    <div class="card-h">⚠ ${esc(a?.name || '成员')} 想执行一条命令</div>
    <div class="card-b">
      <pre class="cmd">${esc(e.command || '')}</pre>
      <div class="btns">
        <button class="btn-s pri" data-allow="1">允许执行</button>
        <button class="btn-s danger" data-allow="0">拒绝</button>
      </div>
    </div>`
  el.querySelectorAll('button[data-allow]').forEach(btn => {
    btn.onclick = async () => {
      const allow = btn.dataset.allow === '1'
      el.classList.add('done')
      el.querySelector('.card-b').innerHTML =
        `<div class="resolved">${allow ? '已允许执行' : '已拒绝'}</div>`
      await window.hub.confirm({ agentId: e.agentId, allow })
      clearFlowAskFor(e.agentId, 'confirm')
    }
  })
  chat().appendChild(el)
  scrollDown(true)
}

function scrollDown(force) {
  const w = $('#chatWrap')
  if (!w) return
  const near = w.scrollHeight - w.scrollTop - w.clientHeight < 180
  if (force || near) requestAnimationFrame(() => { w.scrollTop = w.scrollHeight })
}

function showWelcome() {
  chat().innerHTML = `<div class="welcome">
    <div class="welcome-t">多 Agent 群聊协作平台</div>
    <div class="welcome-s">@ 选择接收对象 → 派活 → 随时插话叫停</div>
    <div class="welcome-hint">
      左栏可以新建和切换工作区，成员所有产物都落在当前工作区里。<br />
      点右上角「设置」填 API；填好后选个成员，输入任务回车发送。<br />
      它干活的任何时刻，直接打字插话 —— 会在它的下一个检查点停住。
    </div>
  </div>`
}

function showBigImage(url, name) {
  const modal = $('#modalImg')
  if (!modal) return
  $('#bigImg').src = url
  $('#bigName').textContent = name || ''
  modal.hidden = false
}

/**
 * 点消息里提到的文件名：
 * 图片在应用内放大看，其他文件交给系统默认程序打开。
 */
async function openFileByName(name) {
  const clean = String(name || '').trim()
  if (!clean) return
  const ext = (clean.split('.').pop() || '').toLowerCase()

  if (IMG_EXT.test(clean)) {
    const r = await window.hub.readImage({ name: clean })
    if (r?.ok) { showBigImage(r.url, clean); return }
    toast(r?.error || '这张图打不开')
    return
  }

  const r = await window.hub.openPath({ name: clean })
  if (!r?.ok) toast(r?.error || '打不开这个文件')
}

// 整个消息区用一个委托监听，重绘多少次都不用重新绑
function bindFileLinks() {
  chat().addEventListener('click', (e) => {
    // 删除单条消息
    const del = e.target.closest('.msg-del')
    if (del) {
      e.preventDefault()
      e.stopPropagation()
      const id = Number(del.dataset.del)
      if (id) deleteMessage(id, del.closest('.msg, .tool'))
      return
    }

    const el = e.target.closest('.flink')
    if (!el) return
    e.preventDefault()
    e.stopPropagation()
    openFileByName(el.dataset.file)
  })
}

/** 删掉一条消息记录：数据库 + 界面 + 内存里的 logs */
async function deleteMessage(id, el) {
  const r = await window.hub.deleteMessage({ id })
  if (!r?.ok) { toast('删不掉：' + (r?.error || '未知原因')); return }
  if (el) {
    el.style.transition = 'opacity .12s'
    el.style.opacity = '0'
    setTimeout(() => el.remove(), 120)
  }
  toast('已删除这条记录')
}

// 切换工作区时，把该工作区的历史消息重新画出来
const REPLAY_TYPES = new Set(['user_echo', 'user_msg', 'agent_msg', 'agent_say', 'tool_start', 'tool_end', 'handoff', 'system', 'error'])

function replay(logs) {
  chat().innerHTML = ''
  for (const e of logs || []) {
    if (!REPLAY_TYPES.has(e.type)) continue
    switch (e.type) {
      case 'user_echo':
      case 'user_msg': addUser(e.text, e._dbId); break
      case 'agent_msg':
      case 'agent_say': addAgent(e); break
      case 'tool_start': addTool(e, false); break
      case 'tool_end': addTool(e, true); break
      case 'handoff': addHandoff(e); break
      case 'error': addSys(e.text, 'err'); break
      case 'system': addSys(e.text); break
    }
  }
  if (!chat().children.length) showWelcome()
  scrollDown(true)
}

// ─────────────────────────────── 事件

function onEvent(e) {
  switch (e.type) {
    case 'user_echo': addUser(e.text, e._dbId); break
    case 'agent_msg': addAgent(e); break
    case 'agent_say': addAgent({ agentId: e.agentId, text: e.text, at: e.at }); break
    case 'agent_status': {
      const a = byId(e.agentId)
      if (a) a.status = e.status
      renderMembers(); renderStatus(); renderTargets()
      pruneAgentAsks(e.agentId)
      break
    }
    case 'tool_start': addTool(e, false); break
    case 'tool_end': addTool(e, true); break
    case 'checkpoint': addCheckpoint(e); break
    case 'decision': {
      addDecision(e)
      if (state.flowRunning) {
        enqueueFlowAsk({
          source: 'agent', kind: 'decision', agentId: e.agentId,
          question: e.question || '', options: Array.isArray(e.options) ? e.options.slice() : [],
          draft: '', at: Date.now()
        })
      }
      break
    }
    case 'confirm': {
      addConfirm(e)
      if (state.flowRunning) {
        enqueueFlowAsk({
          source: 'agent', kind: 'confirm', agentId: e.agentId,
          command: e.command || '', at: Date.now()
        })
      }
      break
    }
    case 'handoff': addHandoff(e); break
    case 'system': addSys(e.text, e.agentId ? '' : ''); break
    case 'error': addSys(e.text, 'err'); break
    case 'queued': toast(`「${byId(e.agentId)?.name || ''}」正在干活，插话已排队，会在下一个检查点送到`); break
    case 'snapshot': state.snapshots.push(e.snapshot); renderSnaps(); break
    case 'snap_added': refreshSnaps(); break
    case 'snap_state': {
      state.snapKind = e.kind
      state.snapReason = e.reason || ''
      renderSnaps()
      break
    }
    case 'workspaces': {
      state.workspaces = e.workspaces || []
      renderWorkspaces()
      break
    }
    case 'ws_switch': {
      applyState(e.state)
      replay(e.logs)
      renderAll()
      refreshSnaps()
      loadFlowLibrary().then(() => loadFlowRuns())
      toast(`已切换到工作区「${e.name}」`)
      break
    }
    case 'reset': {
      if (e.state) applyState(e.state)
      chat().innerHTML = ''
      showWelcome()
      state.snapshots = []
      state.roster.forEach(a => { a.status = 'idle' })
      renderAll()
      toast('当前工作区的对话已清空，文件都还在')
      break
    }
    case 'flow_start': {
      state.flowRunning = true
      state.flowStopRequested = false
      removeFlowAsksWith(a => a.source === 'flow')
      state.currentRun = createFlowRun(e)
      saveRunRecord(state.currentRun)
      updateFlowButtons()
      renderFlowList()
      if (state.flowOpen) renderCanvas()
      break
    }
    case 'flow_node': {
      const n = state.flow.nodes.find(x => x.id === e.nodeId)
      if (n) {
        applyFlowNodeEventToState(n, e)
        if (state.flowOpen) updateFlowNodeDom(n)
        scheduleFlowSave()
      }
      applyFlowNodeEventToRun(state.currentRun, e)
      scheduleRunRecordSave()
      break
    }
    case 'flow_done': {
      state.flowRunning = false
      state.flowStopRequested = false
      state.flow.nodes.forEach(n => { if (n.status === 'running') n.status = 'idle' })
      removeFlowAsksWith(a => a.source === 'flow')
      pruneAgentAsks('', '流程已结束（未回答）')
      const status = e.error ? 'error' : e.stopped ? 'stopped' : 'done'
      finalizeCurrentRun(status, e.error || '')
      updateFlowButtons()
      renderFlowList()
      if (state.flowOpen) renderCanvas()
      saveFlowNow()
      if (e.error) toast('工作流失败：' + e.error)
      else if (e.stopped) toast('工作流已停止')
      else {
        const skipped = state.flow.nodes.filter(n => n.status === 'skipped').length
        toast(`工作流执行完成${skipped ? `（${skipped} 个节点已跳过）` : ''}`)
      }
      break
    }
    case 'flow_error': {
      state.flowRunning = false
      state.flowStopRequested = false
      state.flow.nodes.forEach(n => { if (n.status === 'running') n.status = 'idle' })
      removeFlowAsksWith(a => a.source === 'flow')
      pruneAgentAsks('', '流程已结束（未回答）')
      finalizeCurrentRun('error', e.error || '')
      updateFlowButtons()
      renderFlowList()
      if (state.flowOpen) renderCanvas()
      saveFlowNow()
      toast('工作流：' + (e.error || '出错'))
      break
    }
    case 'flow_prompt': {
      if (e.kind !== 'branch' && e.kind !== 'approval') break
      enqueueFlowAsk({
        source: 'flow', kind: e.kind, token: e.token,
        nodeId: e.nodeId || '', nodeTitle: e.nodeTitle || '',
        prompt: e.prompt || '', content: e.content || '',
        options: Array.isArray(e.options) ? e.options.slice() : [],
        allowEdit: e.allowEdit !== false,
        flowId: e.flowId || '', flowName: e.flowName || '',
        draftText: e.content || '', at: Date.now()
      })
      break
    }
    case 'flow_prompt_cancel': {
      removeFlowAsksWith(a => a.source === 'flow' && a.token === e.token)
      break
    }
    default: break
  }
}

// ─────────────────────────────── 发送

async function doSend() {
  const input = $('#input')
  const text = input.value.trim()
  if (!text || !state.selected.size) return
  const targets = [...state.selected]
  localStorage.setItem('lastTargets', JSON.stringify(targets))
  localStorage.setItem('mode', $('#mode').value)
  input.value = ''
  input.style.height = ''
  updateSendBtn()
  await window.hub.send({ targets, mode: $('#mode').value, text })
}

// ─────────────────────────────── 左右栏宽度（可拖拽 + 复位）

const COL_CFG = {
  left: { key: 'hub-col-left', def: 200, min: 170, max: 420, varName: '--wl' },
  right: { key: 'hub-col-right', def: 176, min: 120, max: 360, varName: '--wr' }
}

function colWidth(side) {
  const el = side === 'left' ? $('#members') : $('#status')
  return el ? el.getBoundingClientRect().width : COL_CFG[side].def
}

function applyColWidth(side, w) {
  const cfg = COL_CFG[side]
  const v = Math.max(cfg.min, Math.min(cfg.max, Math.round(w)))
  document.documentElement.style.setProperty(cfg.varName, v + 'px')
  return v
}

function savedCol(side) {
  try {
    const n = Number(localStorage.getItem(COL_CFG[side].key) || 0)
    return n > 0 ? n : null
  } catch { return null }
}

function updateResetBtn() {
  const btn = $('#btnResetCols')
  if (!btn) return
  const changed = ['left', 'right'].some(side => {
    const v = savedCol(side)
    return v !== null && Math.abs(v - COL_CFG[side].def) > 1
  })
  btn.hidden = !changed
}

function resetCols() {
  for (const side of ['left', 'right']) {
    const cfg = COL_CFG[side]
    document.documentElement.style.setProperty(cfg.varName, cfg.def + 'px')
    try { localStorage.removeItem(cfg.key) } catch {}
  }
  updateResetBtn()
}

function initCols() {
  for (const side of ['left', 'right']) {
    const v = savedCol(side)
    if (v) applyColWidth(side, v)
  }
  updateResetBtn()

  let drag = null

  $$('.resizer').forEach(el => {
    el.onmousedown = (e) => {
      const side = el.dataset.side
      drag = { side, x0: e.clientX, w0: colWidth(side), el }
      el.classList.add('dragging')
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
      e.preventDefault()
    }
    el.ondblclick = () => resetCols()
  })

  const endDrag = () => {
    if (!drag) return
    try { localStorage.setItem(COL_CFG[drag.side].key, String(Math.round(colWidth(drag.side)))) } catch {}
    drag.el.classList.remove('dragging')
    drag = null
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    updateResetBtn()
  }

  window.addEventListener('mousemove', (e) => {
    if (!drag) return
    const dx = e.clientX - drag.x0
    applyColWidth(drag.side, drag.side === 'left' ? drag.w0 + dx : drag.w0 - dx)
  })

  window.addEventListener('mouseup', endDrag)
  // 在窗口外松手、或者切走窗口，也要把手柄的高亮收掉
  window.addEventListener('blur', endDrag)
  document.addEventListener('mouseleave', endDrag)

  $('#btnResetCols').onclick = resetCols
}

// ─────────────────────────────── 画布（工作流）

const flowUid = (p) => p + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
const cssEsc = (s) => (window.CSS && CSS.escape ? CSS.escape(String(s)) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&'))
const flowInt = (v, min, max, fallback) => {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}
const FLOW_ON_ERROR = { stop: '停止', retry: '重试', skip: '跳过' }
const FLOW_RUN_STATUS = { running: '运行中', done: '完成', error: '失败', stopped: '已停止' }
const FLOW_NODE_STATUS = { idle: '未执行', running: '运行中', done: '完成', error: '失败', skipped: '已跳过' }
const FLOW_NODE_TYPE = { agent: '成员任务', branch: '条件分支', approval: '人工确认', subflow: '子流程' }
const FLOW_BRANCH_MODE = { ai: 'AI 判断', manual: '手动选择' }
const FLOW_OUTPUT_MODE = { full: '完整产出', summary: '仅摘要', files: '仅文件', none: '不传' }
let flowSaveTimer = null
let flowRunSaveTimer = null
let flowNodeZ = 10

function normalizeFlow(raw) {
  const nodes = Array.isArray(raw?.nodes) ? raw.nodes.filter(n => n && n.id).map(n => {
    const status = n.status === 'running'
      ? 'idle'
      : (['idle', 'done', 'error', 'skipped'].includes(n.status) ? n.status : 'idle')
    const type = ['agent', 'branch', 'approval', 'subflow'].includes(n.type) ? n.type : 'agent'
    return {
      id: String(n.id),
      title: String(n.title || ''),
      prompt: String(n.prompt || ''),
      agentId: String(n.agentId || ''),
      type,
      branchMode: n.branchMode === 'manual' ? 'manual' : 'ai',
      subflowId: String(n.subflowId || ''),
      outputMode: ['full', 'summary', 'files', 'none'].includes(n.outputMode) ? n.outputMode : 'full',
      allowEdit: n.allowEdit !== false,
      x: Number.isFinite(+n.x) ? +n.x : 60,
      y: Number.isFinite(+n.y) ? +n.y : 60,
      status,
      output: String(n.output || ''),
      pass: String(n.pass || ''),
      error: String(n.error || ''),
      attempts: flowInt(n.attempts, 0, 1000, 0),
      elapsedMs: Number.isFinite(+n.elapsedMs) ? Math.max(0, +n.elapsedMs) : 0,
      attempt: 0,
      branchTarget: String(n.branchTarget || ''),
      branchTitle: String(n.branchTitle || ''),
      cascade: !!n.cascade,
      onError: ['stop', 'retry', 'skip'].includes(n.onError) ? n.onError : 'stop',
      retries: flowInt(n.retries, 0, 10, 1),
      timeoutSec: flowInt(n.timeoutSec, 0, 7200, 0),
      maxSteps: flowInt(n.maxSteps, 0, 100, 0)
    }
  }) : []
  const ids = new Set(nodes.map(n => n.id))
  const edges = Array.isArray(raw?.edges)
    ? raw.edges.filter(e => e && ids.has(e.from) && ids.has(e.to) && e.from !== e.to).map(e => ({ from: String(e.from), to: String(e.to) }))
    : []
  return {
    id: String(raw?.id || ''),
    name: String(raw?.name || '未命名画布'),
    workspaceId: String(raw?.workspaceId || state.activeWsId || ''),
    nodes,
    edges
  }
}

function flowData() {
  return {
    id: state.flow.id,
    name: state.flow.name,
    workspaceId: state.flow.workspaceId || state.activeWsId,
    nodes: state.flow.nodes.map(n => ({
      id: n.id,
      title: n.title,
      prompt: n.prompt,
      agentId: n.agentId,
      type: n.type || 'agent',
      branchMode: n.branchMode === 'manual' ? 'manual' : 'ai',
      subflowId: n.subflowId || '',
      outputMode: n.outputMode || 'full',
      allowEdit: n.allowEdit !== false,
      x: Math.round(n.x),
      y: Math.round(n.y),
      status: n.status || 'idle',
      output: n.output || '',
      pass: n.pass || '',
      error: n.error || '',
      attempts: n.attempts || 0,
      elapsedMs: n.elapsedMs || 0,
      branchTarget: n.branchTarget || '',
      branchTitle: n.branchTitle || '',
      cascade: !!n.cascade,
      onError: n.onError || 'stop',
      retries: Number.isFinite(+n.retries) ? +n.retries : 1,
      timeoutSec: Number.isFinite(+n.timeoutSec) ? +n.timeoutSec : 0,
      maxSteps: Number.isFinite(+n.maxSteps) ? +n.maxSteps : 0
    })),
    edges: state.flow.edges.map(e => ({ from: e.from, to: e.to }))
  }
}

function rememberFlow(id) {
  try { localStorage.setItem('hub-flow-' + (state.activeWsId || ''), String(id || '')) } catch {}
}

function rememberedFlow() {
  try { return localStorage.getItem('hub-flow-' + (state.activeWsId || '')) || '' } catch { return '' }
}

function syncActiveFlowSummary() {
  if (!state.flow?.id) return
  const f = state.flows.find(x => x.id === state.flow.id)
  if (!f) return
  f.name = state.flow.name
  f.nodeCount = state.flow.nodes.length
  f.edgeCount = state.flow.edges.length
}

function scheduleFlowSave() {
  if (!state.flow?.id) return
  syncActiveFlowSummary()
  if (flowSaveTimer) clearTimeout(flowSaveTimer)
  flowSaveTimer = setTimeout(() => {
    flowSaveTimer = null
    window.hub.flowSave(flowData()).then(() => syncActiveFlowSummary()).catch(() => {})
  }, 400)
}

async function saveFlowNow() {
  if (flowSaveTimer) { clearTimeout(flowSaveTimer); flowSaveTimer = null }
  if (!state.flow?.id) return
  syncActiveFlowSummary()
  try { await window.hub.flowSave(flowData()) } catch (err) { console.error('[flow] 保存失败', err) }
}

/** 读取某个画布；成功返回 true */
async function loadFlow(id) {
  let raw = null
  try {
    const r = await window.hub.flowGet(id)
    raw = r?.ok ? r.canvas : null
  } catch (err) {
    console.error('[flow] 读取失败', err)
  }
  if (!raw) return false

  state.flow = normalizeFlow(raw)
  state.flowRunning = false
  state.flowStopRequested = false
  state.selectedRunId = ''
  state.currentRun = null
  state.flowRuns = []
  rememberFlow(state.flow.id)
  syncActiveFlowSummary()
  renderFlowList()
  updateFlowButtons()
  renderFlowRunDetail()
  if (state.flowOpen) renderCanvas()
  if (state.flowRunsOpen) loadFlowRuns()
  return true
}

/** 重新读取当前工作区的画布列表；优先回到 preferredId，其次当前画布，再次上次打开的画布 */
async function loadFlowLibrary(preferredId = '') {
  let canvases = []
  try {
    const r = await window.hub.flowList()
    canvases = Array.isArray(r?.canvases) ? r.canvases : []
  } catch (err) {
    console.error('[flow] 读取画布列表失败', err)
  }
  state.flows = canvases

  let target = preferredId && canvases.some(c => c.id === preferredId) ? preferredId : ''
  if (!target && state.flow?.id && canvases.some(c => c.id === state.flow.id)) target = state.flow.id
  if (!target) {
    const saved = rememberedFlow()
    if (saved && canvases.some(c => c.id === saved)) target = saved
  }
  if (!target) target = canvases[0]?.id || ''

  if (target) {
    const ok = await loadFlow(target)
    if (!ok) {
      state.flows = []
      state.flow = normalizeFlow({})
      renderFlowList()
      updateFlowButtons()
      if (state.flowOpen) renderCanvas()
    }
    return
  }

  state.flow = normalizeFlow({})
  state.flowRuns = []
  renderFlowList()
  updateFlowButtons()
  renderFlowRunDetail()
  if (state.flowOpen) renderCanvas()
}

function renderFlowList() {
  const box = $('#flowList')
  if (!box) return
  if (!state.flows.length) {
    box.innerHTML = '<div class="empty-hint">还没有画布，点上方「+」新建</div>'
    return
  }
  box.innerHTML = state.flows.map(f => {
    const active = f.id === state.flow.id
    const stat = active
      ? (state.flowRunning ? '运行中' : (state.flow.nodes.length
        ? `${state.flow.nodes.length} 节点${state.flow.edges.length ? ` · ${state.flow.edges.length} 通路` : ''}`
        : '空'))
      : (f.nodeCount ? `${f.nodeCount} 节点${f.edgeCount ? ` · ${f.edgeCount} 通路` : ''}` : '空')
    return `<div class="member flow-entry ${active ? 'active' : ''}" data-flow="${esc(f.id)}" ${active ? 'id="flowEntry"' : ''} title="${esc(f.name)}${active && state.flowRunning ? ' · 运行中' : ''}">
      <span class="nm">${esc(f.name)}</span>
      <span class="st">${esc(stat)}</span>
      <span class="flow-actions">
        <button class="ficon" data-flow-rename="${esc(f.id)}" title="重命名画布">✎</button>
        <button class="ficon" data-flow-copy="${esc(f.id)}" title="复制成一个新画布（当模板用）">⧉</button>
        <button class="ficon danger" data-flow-del="${esc(f.id)}" title="删除画布">×</button>
      </span>
    </div>`
  }).join('')

  $$('#flowList [data-flow-rename]').forEach(b => {
    b.onclick = (ev) => { ev.stopPropagation(); renameFlow(b.dataset.flowRename) }
  })
  $$('#flowList [data-flow-copy]').forEach(b => {
    b.onclick = (ev) => { ev.stopPropagation(); copyFlow(b.dataset.flowCopy) }
  })
  $$('#flowList [data-flow-del]').forEach(b => {
    b.onclick = (ev) => { ev.stopPropagation(); deleteFlow(b.dataset.flowDel) }
  })
  $$('#flowList [data-flow]').forEach(el => {
    el.onclick = (ev) => {
      if (ev.target.closest('.flow-actions')) return
      if (state.flowRunning) {
        toast('工作流运行中，先停止或等它结束再切换画布')
        return
      }
      switchFlow(el.dataset.flow, { openCanvas: true })
    }
  })
}

async function switchFlow(id, { openCanvas: open = false } = {}) {
  if (!id) return false
  if (state.flowRunning) {
    toast('工作流运行中，先停止或等它结束再切换画布')
    return false
  }
  if (id !== state.flow.id) {
    await saveFlowNow()
    const ok = await loadFlow(id)
    if (!ok) {
      toast('画布读取失败')
      return false
    }
  }
  if (open) openCanvas()
  return true
}

async function createFlow() {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再新建画布')
  const typed = window.prompt('新画布名称', '工作流画布')
  if (typed === null) return
  const name = String(typed || '').trim()
  await saveFlowNow()
  let r
  try { r = await window.hub.flowCreate({ name }) } catch (err) { r = { ok: false, error: err?.message || String(err) } }
  if (!r?.ok) return toast('新建画布失败：' + (r?.error || '未知原因'))
  state.flows = Array.isArray(r.canvases) ? r.canvases : state.flows
  await loadFlow(r.canvas.id)
  openCanvas()
  toast(`已新建画布「${r.canvas.name}」`)
}

async function renameFlow(id) {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再改画布名')
  const f = state.flows.find(x => x.id === id)
  if (!f) return
  const typed = window.prompt('画布名称', f.name)
  if (typed === null) return
  const name = String(typed || '').trim()
  if (!name || name === f.name) return
  let r
  try { r = await window.hub.flowRename(id, name) } catch (err) { r = { ok: false, error: err?.message || String(err) } }
  if (!r?.ok) return toast('改名失败：' + (r?.error || '未知原因'))
  state.flows = Array.isArray(r.canvases) ? r.canvases : state.flows
  if (state.flow.id === id) {
    state.flow.name = r.canvas?.name || name
    scheduleFlowSave()
  }
  renderFlowList()
  updateFlowButtons()
  if (state.flowOpen) renderCanvas()
}

async function copyFlow(id) {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再复制画布')
  const f = state.flows.find(x => x.id === id)
  if (!f) return
  await saveFlowNow()
  let r
  try { r = await window.hub.flowCreate({ templateId: id }) } catch (err) { r = { ok: false, error: err?.message || String(err) } }
  if (!r?.ok) return toast('复制画布失败：' + (r?.error || '未知原因'))
  state.flows = Array.isArray(r.canvases) ? r.canvases : state.flows
  await loadFlow(r.canvas.id)
  openCanvas()
  toast(`已复制为「${r.canvas.name}」`)
}

async function deleteFlow(id) {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再删画布')
  const f = state.flows.find(x => x.id === id)
  if (!f) return
  if (!confirm(`删除画布「${f.name}」？\n\n这个画布的运行记录也会一起删掉；画布里的节点和配置会消失。`)) return
  if (id === state.flow.id && flowSaveTimer) { clearTimeout(flowSaveTimer); flowSaveTimer = null }
  let r
  try { r = await window.hub.flowDelete(id) } catch (err) { r = { ok: false, error: err?.message || String(err) } }
  if (!r?.ok) return toast(r?.error || '删除画布失败')
  state.flows = Array.isArray(r.canvases) ? r.canvases : []
  if (id === state.flow.id) {
    await loadFlowLibrary()
  } else {
    renderFlowList()
    updateFlowButtons()
    if (state.flowOpen) renderCanvas()
  }
  toast(`已删除画布「${f.name}」`)
}

function openCanvas() {
  state.flowOpen = true
  document.body.classList.add('canvas-mode')
  $('#chatWrap').hidden = true
  $('#canvasWrap').hidden = false
  renderFlowList()
  renderCanvas()
  renderFlowAsk()
  if (state.flowRunsOpen) loadFlowRuns()
}

function closeCanvas() {
  state.flowOpen = false
  document.body.classList.remove('canvas-mode')
  $('#canvasWrap').hidden = true
  $('#chatWrap').hidden = false
  renderFlowList()
}

function canResumeFlow() {
  if (state.flowRunning) return false
  const nodes = state.flow.nodes || []
  const hasProgress = nodes.some(n => n.status === 'done' || n.status === 'skipped')
  const hasPending = nodes.some(n => n.status !== 'done' && n.status !== 'skipped')
  return hasProgress && hasPending
}

function updateFlowButtons() {
  const run = $('#flowRun'), resume = $('#flowResume'), stop = $('#flowStop'), add = $('#flowAddNode')
  const noFlow = !state.flow?.id
  if (run) run.hidden = state.flowRunning || noFlow
  if (resume) resume.hidden = state.flowRunning || noFlow || !canResumeFlow()
  if (stop) stop.hidden = !state.flowRunning
  if (add) add.disabled = state.flowRunning || noFlow
  const runsBtn = $('#flowRunsBtn')
  if (runsBtn) runsBtn.classList.toggle('active', state.flowRunsOpen)
  const stats = $('#flowStats')
  if (stats) stats.textContent = noFlow ? '' : `${state.flow.nodes.length} 节点 · ${state.flow.edges.length} 通路`
  const title = $('#flowTitle')
  if (title) title.textContent = state.flow.name || '画布'
  const addFlow = $('#addFlow')
  if (addFlow) addFlow.disabled = state.flowRunning
}

function flowOutText(n) {
  if (n.status === 'error') return n.error ? ('出错：' + n.error) : '出错'
  if (n.status === 'skipped') return '已跳过：' + (n.error || '节点失败')
  if (n.status === 'running') {
    if (n.error) return `第 ${n.attempt || 1} 次失败，准备重试：${n.error}`
    return n.attempt && n.attempt > 1 ? `运行中…（第 ${n.attempt} 次）` : '运行中…'
  }
  if (n.status === 'done') {
    const base = n.output || '已完成'
    return n.type === 'branch' && n.branchTitle ? `→ ${n.branchTitle}\n${base}` : base
  }
  return n.output || ''
}

function flowAdvSummary(n) {
  const type = n.type || 'agent'
  const usesAgent = type === 'agent' || (type === 'branch' && n.branchMode !== 'manual')
  const usesTimeout = usesAgent || type === 'subflow'
  const usesSteps = usesAgent
  const onError = FLOW_ON_ERROR[n.onError] ? n.onError : 'stop'
  const parts = [`失败时${FLOW_ON_ERROR[onError]}`]
  if (onError === 'retry') parts.push(`×${Number.isFinite(+n.retries) ? +n.retries : 1}`)
  if (usesTimeout && +n.timeoutSec > 0) parts.push(`${+n.timeoutSec}s`)
  if (usesSteps && +n.maxSteps > 0) parts.push(`${+n.maxSteps}步`)
  return '高级 · ' + parts.join(' / ')
}

function flowNodeHtml(n) {
  const dis = state.flowRunning ? 'disabled' : ''
  const type = ['agent', 'branch', 'approval', 'subflow'].includes(n.type) ? n.type : 'agent'
  const branchMode = n.branchMode === 'manual' ? 'manual' : 'ai'
  const outputMode = ['full', 'summary', 'files', 'none'].includes(n.outputMode) ? n.outputMode : 'full'
  const usesAgent = type === 'agent' || (type === 'branch' && branchMode !== 'manual')
  const usesTimeout = usesAgent || type === 'subflow'
  const usesSteps = usesAgent

  const agentOpts = '<option value="">（未分配）</option>' + state.roster.map(a =>
    `<option value="${esc(a.id)}" ${a.id === n.agentId ? 'selected' : ''}>${esc(a.name)}</option>`
  ).join('')
  const typeOpts = Object.keys(FLOW_NODE_TYPE).map(k =>
    `<option value="${k}" ${k === type ? 'selected' : ''}>${FLOW_NODE_TYPE[k]}</option>`
  ).join('')
  const modeOpts = Object.keys(FLOW_BRANCH_MODE).map(k =>
    `<option value="${k}" ${k === branchMode ? 'selected' : ''}>${FLOW_BRANCH_MODE[k]}</option>`
  ).join('')
  const outputOpts = Object.keys(FLOW_OUTPUT_MODE).map(k =>
    `<option value="${k}" ${k === outputMode ? 'selected' : ''}>${FLOW_OUTPUT_MODE[k]}</option>`
  ).join('')

  let subflowHtml = ''
  if (type === 'subflow') {
    const others = (state.flows || []).filter(f => f.id !== state.flow.id)
    const current = n.subflowId || ''
    let opts = ''
    if (!others.length && !current) {
      opts = '<option value="">（先新建另一个画布）</option>'
    } else {
      opts = '<option value="">（选择子流程）</option>' + others.map(f =>
        `<option value="${esc(f.id)}" ${f.id === current ? 'selected' : ''}>${esc(f.name)}</option>`
      ).join('')
    }
    if (current && !others.some(f => f.id === current)) {
      opts += `<option value="${esc(current)}" selected>（已失效 / 已删除）</option>`
    }
    const subflowOk = current && others.some(f => f.id === current)
    subflowHtml = `<div class="frow fsubrow">
      <span class="fl">子流程</span>
      <select class="fsubflow" ${dis} title="被调用的另一个画布">${opts}</select>
      <button class="fopensub" title="打开子流程画布" ${dis || (subflowOk ? '' : 'disabled')}>↗</button>
    </div>`
  }

  let hint = ''
  if (type === 'branch') {
    const targets = state.flow.edges
      .filter(e => e.from === n.id)
      .map(e => state.flow.nodes.find(x => x.id === e.to))
      .filter(Boolean)
    const titles = targets.map(t => String(t.title || '').trim())
    const dup = titles.filter((t, i, a) => a.indexOf(t) !== i)
    if (!targets.length) {
      hint = '<div class="fhint warn">还没有连出分支。从右侧圆点连到目标节点。</div>'
    } else if (titles.some(t => !t)) {
      hint = '<div class="fhint warn">有目标节点还没有标题，先给它起个名字。</div>'
    } else if (dup.length) {
      hint = `<div class="fhint warn">目标标题重复：${esc([...new Set(dup)].join('、'))}，请先改名。</div>`
    } else {
      const shown = titles.slice(0, 6).map(t => `「${esc(t)}」`).join(' / ')
      const more = titles.length > 6 ? ` 等 ${titles.length} 个` : ''
      hint = `<div class="fhint">分支选项：${shown}${more}。${branchMode === 'manual' ? '运行时让你选一个。' : '判断成员最后必须输出其中一个目标标题。'}</div>`
    }
  } else if (type === 'approval') {
    hint = '<div class="fhint">确认后把上游内容传给下游；勾选“允许修改”时，可以在确认框里改。</div>'
  } else if (type === 'subflow') {
    hint = '<div class="fhint">入口 = 没有上游连线的节点；出口 = 没有下游连线的节点。子流程结束时，所有终端节点的产出会合并返回。</div>'
  }

  const placeholder = type === 'branch'
    ? '判断问题 / 分流说明…'
    : type === 'approval'
      ? '给确认人的说明…'
      : type === 'subflow'
        ? '传给子流程的输入 / 说明（可留空）…'
        : '这一步要做什么…'

  const out = flowOutText(n)
  const outClass = n.status === 'error' ? 'err' : n.status === 'skipped' ? 'skip' : ''
  const onError = ['stop', 'retry', 'skip'].includes(n.onError) ? n.onError : 'stop'
  const retries = Number.isFinite(+n.retries) ? +n.retries : 1
  const timeoutSec = Number.isFinite(+n.timeoutSec) ? +n.timeoutSec : 0
  const maxSteps = Number.isFinite(+n.maxSteps) ? +n.maxSteps : 0
  const retryDis = state.flowRunning || onError !== 'retry' ? 'disabled' : ''

  return `<div class="fnode" data-id="${esc(n.id)}" data-type="${esc(type)}" data-status="${esc(n.status || 'idle')}" style="left:${n.x}px;top:${n.y}px">
    <div class="fnode-head">
      <span class="fgrip" title="拖动节点">⠿</span>
      <span class="fdot"></span>
      <input class="fnode-title" value="${esc(n.title || '')}" placeholder="节点名称" ${dis} />
      <button class="frun" title="只重跑这个节点；下游节点会变回待运行" ${dis}>↻</button>
      <button class="fdel" title="删除节点" ${dis}>×</button>
    </div>
    <div class="fnode-body">
      <label class="frow"><span class="fl">类型</span><select class="ftype" ${dis}>${typeOpts}</select></label>
      ${type === 'branch' ? `<label class="frow"><span class="fl">判断</span><select class="fbranchmode" ${dis}>${modeOpts}</select></label>` : ''}
      ${usesAgent ? `<label class="frow"><span class="fl">交给</span><select class="fagent" ${dis}>${agentOpts}</select></label>` : ''}
      ${subflowHtml}
      ${type === 'approval' ? `<label class="fcheck"><input type="checkbox" class="fallowedit" ${n.allowEdit !== false ? 'checked' : ''} ${dis}> 允许在确认时修改内容</label>` : ''}
      <textarea class="fprompt" placeholder="${esc(placeholder)}" ${dis}>${esc(n.prompt || '')}</textarea>
      ${hint}
      <label class="frow"><span class="fl">传给</span><select class="foutmode" title="传给下游节点的内容。仅摘要：让成员生成【摘要】并只传摘要；仅文件：只传它写出的工作区文件；不传：下游不接收这个节点的文字。" ${dis}>${outputOpts}</select></label>
      <details class="fadv">
        <summary>${esc(flowAdvSummary({ ...n, onError, retries, timeoutSec, maxSteps }))}</summary>
        <div class="fadv-grid">
          <label><span>失败时</span><select class="fonerr" ${dis}>
            <option value="stop" ${onError === 'stop' ? 'selected' : ''}>停止</option>
            <option value="retry" ${onError === 'retry' ? 'selected' : ''}>重试</option>
            <option value="skip" ${onError === 'skip' ? 'selected' : ''}>跳过</option>
          </select></label>
          <label><span>重试</span><input class="fretries" type="number" min="0" max="10" value="${retries}" ${retryDis}></label>
          ${usesTimeout ? `<label><span>超时秒</span><input class="ftimeout" type="number" min="0" max="7200" value="${timeoutSec}" title="单次执行超时，0=不限制" ${dis}></label>` : ''}
          ${usesSteps ? `<label><span>步数</span><input class="fmaxsteps" type="number" min="0" max="100" value="${maxSteps}" title="该节点最多执行多少步，0=沿用全局" ${dis}></label>` : ''}
        </div>
      </details>
      <div class="fout ${outClass}" ${out ? '' : 'hidden'}>${esc(out)}</div>
    </div>
    <span class="fport in" title="输入"></span>
    <span class="fport out" title="拖到另一个节点建立通路"></span>
  </div>`
}

function resizeFlowStage() {
  const stage = $('#flowStage')
  if (!stage) return
  const maxX = state.flow.nodes.reduce((m, n) => Math.max(m, n.x + 300), 0)
  const maxY = state.flow.nodes.reduce((m, n) => Math.max(m, n.y + 300), 0)
  stage.style.width = Math.max(1600, maxX) + 'px'
  stage.style.height = Math.max(1000, maxY) + 'px'
}

function renderCanvas() {
  if (!state.flowOpen) return
  const box = $('#flowNodes')
  if (!box) return
  resizeFlowStage()
  box.innerHTML = state.flow.nodes.length
    ? state.flow.nodes.map(flowNodeHtml).join('')
    : '<div class="flow-empty">还没有节点，点上方「＋ 节点」开始搭建工作流</div>'
  drawFlowEdges()
  updateFlowButtons()
}

function updateFlowNodeDom(n) {
  const el = document.querySelector(`#flowNodes .fnode[data-id="${cssEsc(n.id)}"]`)
  if (!el) return
  el.dataset.status = n.status || 'idle'
  const out = el.querySelector('.fout')
  if (!out) return
  const text = flowOutText(n)
  out.textContent = text
  out.hidden = !text
  out.classList.toggle('err', n.status === 'error')
  out.classList.toggle('skip', n.status === 'skipped')
}

function drawFlowEdges() {
  const svg = $('#flowEdges')
  const stage = $('#flowStage')
  if (!svg || !stage) return
  const sr = stage.getBoundingClientRect()
  const defs = `<defs><marker id="flowArrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor"></path></marker></defs>`
  const paths = state.flow.edges.map((ed, i) => {
    const a = stage.querySelector(`.fnode[data-id="${cssEsc(ed.from)}"]`)
    const b = stage.querySelector(`.fnode[data-id="${cssEsc(ed.to)}"]`)
    if (!a || !b) return ''
    const ap = a.querySelector('.fport.out'), bp = b.querySelector('.fport.in')
    if (!ap || !bp) return ''
    const ar = ap.getBoundingClientRect(), br = bp.getBoundingClientRect()
    const x1 = ar.left + ar.width / 2 - sr.left
    const y1 = ar.top + ar.height / 2 - sr.top
    const x2 = br.left + br.width / 2 - sr.left
    const y2 = br.top + br.height / 2 - sr.top
    const dx = Math.max(40, Math.abs(x2 - x1) * 0.5)
    const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
    const src = state.flow.nodes.find(n => n.id === ed.from)
    let cls = 'fedge'
    if (src?.type === 'branch') {
      if (src.branchTarget) cls += ed.to === src.branchTarget ? ' chosen' : ' dim'
      else cls += ' branch'
    }
    return `<path class="fedge-hit" data-edge="${i}" d="${d}"></path><path class="${cls}" d="${d}" marker-end="url(#flowArrow)"></path>`
  }).join('')
  svg.innerHTML = defs + paths
}

function addFlowNode() {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再改')
  const i = state.flow.nodes.length
  state.flow.nodes.push({
    id: flowUid('n'),
    title: '节点 ' + (i + 1),
    prompt: '',
    agentId: state.roster[0]?.id || '',
    type: 'agent',
    branchMode: 'ai',
    subflowId: '',
    outputMode: 'full',
    allowEdit: true,
    x: 60 + (i % 3) * 280,
    y: 60 + Math.floor(i / 3) * 230,
    status: 'idle', output: '', pass: '', error: '',
    attempts: 0, elapsedMs: 0, attempt: 0,
    branchTarget: '', branchTitle: '', cascade: false,
    onError: 'stop', retries: 1, timeoutSec: 0, maxSteps: 0
  })
  renderFlowList()
  if (state.flowOpen) renderCanvas()
  scheduleFlowSave()
}

function deleteFlowNode(id) {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再改')
  const descendants = flowDescendants(id)
  const branchSources = flowBranchSourcesOf(id).map(n => n.id)
  descendants.delete(id)
  state.flow.nodes = state.flow.nodes.filter(n => n.id !== id)
  state.flow.edges = state.flow.edges.filter(e => e.from !== id && e.to !== id)
  const clearIds = new Set(descendants)
  for (const srcId of branchSources) {
    for (const d of flowDescendants(srcId)) clearIds.add(d)
  }
  clearFlowResults(clearIds)
  renderFlowList()
  if (state.flowOpen) renderCanvas()
  scheduleFlowSave()
}

function startFlowDrag(e, el) {
  const node = state.flow.nodes.find(n => n.id === el.dataset.id)
  if (!node) return
  e.preventDefault()
  el.style.zIndex = ++flowNodeZ
  const sx = e.clientX, sy = e.clientY, ox = node.x, oy = node.y
  const move = (ev) => {
    node.x = Math.max(0, Math.round(ox + ev.clientX - sx))
    node.y = Math.max(0, Math.round(oy + ev.clientY - sy))
    el.style.left = node.x + 'px'
    el.style.top = node.y + 'px'
    resizeFlowStage()
    drawFlowEdges()
  }
  const up = () => {
    document.removeEventListener('mousemove', move)
    document.removeEventListener('mouseup', up)
    scheduleFlowSave()
  }
  document.addEventListener('mousemove', move)
  document.addEventListener('mouseup', up)
}

function startFlowLink(e, el) {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再改')
  e.preventDefault()
  e.stopPropagation()
  const fromId = el.dataset.id
  const stage = $('#flowStage'), temp = $('#flowTemp')
  if (!stage || !temp) return
  const sr = stage.getBoundingClientRect()
  const port = el.querySelector('.fport.out')
  if (!port) return
  const pr = port.getBoundingClientRect()
  const x1 = pr.left + pr.width / 2 - sr.left
  const y1 = pr.top + pr.height / 2 - sr.top
  const move = (ev) => {
    const x2 = ev.clientX - sr.left, y2 = ev.clientY - sr.top
    const dx = Math.max(30, Math.abs(x2 - x1) * 0.45)
    temp.innerHTML = `<path class="ftemp" d="M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}"></path>`
  }
  const up = (ev) => {
    document.removeEventListener('mousemove', move)
    document.removeEventListener('mouseup', up)
    temp.innerHTML = ''
    const hit = document.elementFromPoint(ev.clientX, ev.clientY)
    const tEl = hit && hit.closest ? hit.closest('.fnode') : null
    if (!tEl) return
    const toId = tEl.dataset.id
    if (!toId || toId === fromId) return
    if (state.flow.edges.some(ed => ed.from === fromId && ed.to === toId)) {
      toast('这两个节点之间已经有通路了')
      return
    }
    state.flow.edges.push({ from: fromId, to: toId })
    const changed = invalidateEdgeChange(fromId, toId)
    drawFlowEdges()
    renderFlowList()
    updateFlowButtons()
    if (changed) toast('通路改变，相关节点结果已清空')
    scheduleFlowSave()
  }
  document.addEventListener('mousemove', move)
  document.addEventListener('mouseup', up)
}

function removeFlowEdge(idx) {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再改')
  const edge = state.flow.edges[idx]
  if (!edge) return
  state.flow.edges.splice(idx, 1)
  const changed = invalidateEdgeChange(edge.from, edge.to)
  drawFlowEdges()
  renderFlowList()
  updateFlowButtons()
  if (changed) toast('通路改变，相关节点结果已清空')
  scheduleFlowSave()
}

// ─────────────────────────────── 画布：结果失效 / 可靠性

function flowNodeClear(n) {
  n.status = 'idle'
  n.output = ''
  n.pass = ''
  n.error = ''
  n.attempts = 0
  n.elapsedMs = 0
  n.attempt = 0
  n.branchTarget = ''
  n.branchTitle = ''
  n.cascade = false
}

function flowDescendants(nodeId) {
  const ids = new Set([nodeId])
  const stack = [nodeId]
  while (stack.length) {
    const id = stack.pop()
    for (const e of state.flow.edges) {
      if (e.from === id && !ids.has(e.to)) {
        ids.add(e.to)
        stack.push(e.to)
      }
    }
  }
  return ids
}

function clearFlowResults(ids) {
  if (!ids || !ids.size) return false
  let changed = false
  for (const n of state.flow.nodes) {
    if (!ids.has(n.id)) continue
    if (n.status !== 'idle' || n.output || n.pass || n.error || n.attempts || n.elapsedMs || n.branchTarget || n.branchTitle || n.cascade) {
      flowNodeClear(n)
      changed = true
    }
  }
  if (changed) {
    updateFlowButtons()
    renderFlowList()
    if (state.flowOpen) renderCanvas()
    scheduleFlowSave()
  }
  return changed
}

function invalidateFlowFrom(nodeId) {
  if (state.flowRunning) return false
  return clearFlowResults(flowDescendants(nodeId))
}

function flowBranchSourcesOf(nodeId) {
  return state.flow.nodes.filter(n => (n.type || 'agent') === 'branch' &&
    state.flow.edges.some(e => e.from === n.id && e.to === nodeId))
}

function invalidateEdgeChange(fromId, toId) {
  if (state.flowRunning) return false
  const src = state.flow.nodes.find(n => n.id === fromId)
  if (src && (src.type || 'agent') === 'branch') return clearFlowResults(flowDescendants(fromId))
  return clearFlowResults(flowDescendants(toId))
}

function validateFlowNodes(nodes) {
  for (const n of nodes) {
    const type = ['agent', 'branch', 'approval', 'subflow'].includes(n.type) ? n.type : 'agent'
    const title = n.title || '未命名'
    if (type === 'agent') {
      if (!n.agentId || !byId(n.agentId)) return `节点「${title}」还没分配成员`
      if (!String(n.prompt || '').trim()) return `节点「${title}」还没写要做的事`
    } else if (type === 'branch') {
      const mode = n.branchMode === 'manual' ? 'manual' : 'ai'
      if (mode === 'ai' && (!n.agentId || !byId(n.agentId))) return `分支「${title}」还没指定判断成员`
      const targets = state.flow.edges
        .filter(e => e.from === n.id)
        .map(e => state.flow.nodes.find(x => x.id === e.to))
        .filter(Boolean)
      if (!targets.length) return `分支「${title}」还没有连出分支`
      const titles = targets.map(t => String(t.title || '').trim())
      if (titles.some(t => !t)) return `分支「${title}」有目标节点还没有标题`
      const dup = titles.filter((t, i, a) => a.indexOf(t) !== i)
      if (dup.length) return `分支「${title}」的目标标题重复：${[...new Set(dup)].join('、')}`
    } else if (type === 'subflow') {
      if (!n.subflowId) return `子流程「${title}」还没选择要调用的画布`
      if (n.subflowId === state.flow.id) return `子流程「${title}」不能调用当前画布`
      if (!state.flows.some(f => f.id === n.subflowId)) return `子流程「${title}」指向的画布不存在`
    }
  }
  return ''
}

// ─────────────────────────────── 画布：内联确认 / 决策

function flowAskCountText() {
  const n = state.flowAskQueue.length
  return n ? `还有 ${n} 个待处理` : ''
}

function refreshFlowAskCount() {
  const el = $('#flowAskCount')
  if (el) el.textContent = flowAskCountText()
}

/** 从当前 + 队列里移除匹配项；当前项被移除时自动接上下一个 */
function removeFlowAsksWith(predicate) {
  const removed = []
  let droppedCurrent = false
  if (state.flowAsk && predicate(state.flowAsk)) {
    removed.push(state.flowAsk)
    state.flowAsk = null
    droppedCurrent = true
  }
  const rest = []
  for (const ask of state.flowAskQueue) {
    if (predicate(ask)) removed.push(ask)
    else rest.push(ask)
  }
  state.flowAskQueue = rest
  if (droppedCurrent) {
    state.flowAsk = state.flowAskQueue.shift() || null
    renderFlowAsk()
  } else if (removed.length) {
    refreshFlowAskCount()
  }
  return removed
}

function removeFlowAsks(predicate) {
  return removeFlowAsksWith(predicate)
}

function enqueueFlowAsk(ask) {
  const first = !state.flowAsk && !state.flowAskQueue.length
  state.flowAskQueue.push(ask)
  if (!state.flowAsk) {
    state.flowAsk = state.flowAskQueue.shift()
    renderFlowAsk()
  } else {
    refreshFlowAskCount()
  }
  if (first && !state.flowOpen) toast('工作流在等你处理，点左侧画布查看')
}

function clearFlowAskFor(agentId, kind) {
  removeFlowAsksWith(ask => ask.source === 'agent' &&
    String(ask.agentId || '') === String(agentId || '') &&
    (!kind || ask.kind === kind))
}

/** 某个成员不再处于等待状态时，清掉它已经失效的内联提问（比如流程被中断） */
function pruneAgentAsks(agentId, label = '已失效（未回答）') {
  const removed = removeFlowAsksWith(ask => {
    if (ask.source !== 'agent') return false
    if (agentId && String(ask.agentId) !== String(agentId)) return false
    const agent = byId(ask.agentId)
    return !(agent && agent.status === 'waiting')
  })
  for (const ask of removed) markChatAskDone(ask.agentId, ask.kind, label)
}

function markChatAskDone(agentId, kind, label) {
  const cards = [...document.querySelectorAll('#chat .card')].filter(el =>
    el.dataset.ask === kind && el.dataset.agent === String(agentId || '') && !el.classList.contains('done')
  )
  const el = cards[cards.length - 1]
  if (!el) return
  el.classList.add('done')
  const body = el.querySelector('.card-b')
  if (body) body.innerHTML = `<div class="resolved">${esc(label)}</div>`
}

function dropCurrentFlowAsk(ask) {
  if (state.flowAsk !== ask) return false
  state.flowAsk = state.flowAskQueue.shift() || null
  renderFlowAsk()
  return true
}

function renderFlowAsk() {
  const box = $('#flowAsk')
  if (!box) return
  if (!state.flowAsk && state.flowAskQueue.length) state.flowAsk = state.flowAskQueue.shift()
  const ask = state.flowAsk
  if (!ask) {
    box.hidden = true
    box.innerHTML = ''
    return
  }
  const name = byId(ask.agentId)?.name || '成员'
  const queueText = flowAskCountText()
  const more = `<span class="fask-more" id="flowAskCount">${esc(queueText)}</span>`
  const fromSubflow = ask.source === 'flow' && ask.flowId && ask.flowId !== state.flow.id
    ? `<span class="fask-from">子流程「${esc(ask.flowName || '')}」</span>`
    : ''
  box.hidden = false

  if (ask.kind === 'confirm') {
    box.innerHTML = `<div class="fask-row">
      <span class="fask-tag">命令确认</span>
      <span class="fask-msg">${esc(name)} 想执行：</span>
      <code class="fask-cmd">${esc(ask.command || '')}</code>
      ${more}
      <span class="grow"></span>
      <span class="fask-btns">
        <button class="btn-s pri" data-flow-allow="1">允许</button>
        <button class="btn-s danger" data-flow-allow="0">拒绝</button>
      </span>
    </div>`
    box.querySelectorAll('[data-flow-allow]').forEach(btn => {
      btn.onclick = async () => {
        if (state.flowAsk !== ask) return
        const allow = btn.dataset.flowAllow === '1'
        dropCurrentFlowAsk(ask)
        markChatAskDone(ask.agentId, 'confirm', allow ? '已允许执行' : '已拒绝')
        try { await window.hub.confirm({ agentId: ask.agentId, allow }) } catch {}
      }
    })
    return
  }

  if (ask.kind === 'decision') {
    const opts = Array.isArray(ask.options) ? ask.options : []
    box.innerHTML = `<div class="fask-row fask-decision">
      <span class="fask-tag">需要拍板</span>
      <span class="fask-msg">${esc(name)}：${esc(ask.question || '')}</span>
      ${more}
    </div>
    <div class="fask-row fask-decision-actions">
      ${opts.map((o, i) => `<button class="btn-s" data-flow-opt="${esc(o)}">${i + 1}. ${esc(o)}</button>`).join('')}
      <input class="fask-input" value="${esc(ask.draft || '')}" placeholder="或直接输入你的决定，回车确认" />
      <button class="btn-s pri" data-flow-decide="1">确定</button>
    </div>`
    const input = box.querySelector('.fask-input')
    if (input) input.addEventListener('input', () => { ask.draft = input.value })
    const submit = async (value) => {
      if (state.flowAsk !== ask) return
      const v = String(value || '').trim()
      if (!v) return
      dropCurrentFlowAsk(ask)
      markChatAskDone(ask.agentId, 'decision', '你的决定：' + v)
      try { await window.hub.answer({ agentId: ask.agentId, value: v }) } catch {}
    }
    box.querySelectorAll('[data-flow-opt]').forEach(btn => {
      btn.onclick = () => submit(btn.dataset.flowOpt)
    })
    const decide = box.querySelector('[data-flow-decide]')
    if (decide) decide.onclick = () => submit(input ? input.value : '')
    if (input) input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); submit(input.value) }
    })
    return
  }

  if (ask.kind === 'branch') {
    const options = Array.isArray(ask.options) ? ask.options : []
    box.innerHTML = `<div class="fask-row">
      <span class="fask-tag">选择分支</span>
      <span class="fask-msg">${fromSubflow}节点「${esc(ask.nodeTitle || '')}」：${esc(ask.prompt || '')}</span>
      ${more}
    </div>
    <div class="fask-row">
      <pre class="fask-pre">${esc(ask.content || '（没有上游内容）')}</pre>
    </div>
    <div class="fask-row fask-decision-actions">
      ${options.map(o => `<button class="btn-s" data-flow-branch="${esc(o.id)}">${esc(o.title)}</button>`).join('')}
    </div>`
    box.querySelectorAll('[data-flow-branch]').forEach(btn => {
      btn.onclick = async () => {
        if (state.flowAsk !== ask) return
        const choice = btn.dataset.flowBranch
        dropCurrentFlowAsk(ask)
        try { await window.hub.flowPromptAnswer(ask.token, { choice }) } catch {}
      }
    })
    return
  }

  if (ask.kind === 'approval') {
    const editable = ask.allowEdit !== false
    const draft = ask.draftText != null ? ask.draftText : (ask.content || '')
    box.innerHTML = `<div class="fask-row">
      <span class="fask-tag">人工确认</span>
      <span class="fask-msg">${fromSubflow}节点「${esc(ask.nodeTitle || '')}」：${esc(ask.prompt || '')}</span>
      ${more}
    </div>
    <div class="fask-row">
      ${editable
        ? `<textarea class="fask-text" rows="4" placeholder="上游内容可以在这里修改">${esc(draft)}</textarea>`
        : `<pre class="fask-pre">${esc(ask.content || '（没有上游内容）')}</pre>`}
    </div>
    <div class="fask-row fask-btns">
      <span class="fask-note">确认后会${editable ? '用上面的文字' : '把上游内容'}传给下游。</span>
      <span class="grow"></span>
      <button class="btn-s pri" data-flow-approve="1">通过</button>
      <button class="btn-s danger" data-flow-reject="1">拒绝</button>
    </div>`
    const textarea = box.querySelector('.fask-text')
    if (textarea) textarea.addEventListener('input', () => { ask.draftText = textarea.value })
    const approve = box.querySelector('[data-flow-approve]')
    if (approve) approve.onclick = async () => {
      if (state.flowAsk !== ask) return
      const text = textarea ? textarea.value : String(ask.content || '')
      dropCurrentFlowAsk(ask)
      try { await window.hub.flowPromptAnswer(ask.token, { approved: true, text }) } catch {}
    }
    const reject = box.querySelector('[data-flow-reject]')
    if (reject) reject.onclick = async () => {
      if (state.flowAsk !== ask) return
      if (!confirm('确定拒绝这个节点？')) return
      dropCurrentFlowAsk(ask)
      try { await window.hub.flowPromptAnswer(ask.token, { approved: false }) } catch {}
    }
    return
  }
}

// ─────────────────────────────── 画布：运行记录

function fmtFlowTime(ts) {
  const d = new Date(Number(ts) || Date.now())
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function fmtFlowDuration(ms) {
  const n = Math.max(0, Number(ms) || 0)
  if (n < 1000) return Math.round(n) + 'ms'
  if (n < 60000) return (n / 1000).toFixed(1) + 's'
  const m = Math.floor(n / 60000)
  const s = Math.round((n % 60000) / 1000)
  return `${m}m${s ? ' ' + s + 's' : ''}`
}

function flowRunModeText(run) {
  if (run?.mode === 'node') return '单节点重跑'
  if (run?.resume) return '续跑'
  return '完整运行'
}

async function loadFlowRuns() {
  const flowId = state.flow?.id || ''
  if (!flowId) {
    state.flowRuns = []
    state.selectedRunId = ''
    renderFlowRunsPanel()
    return
  }
  try {
    const r = await window.hub.flowRuns(flowId)
    if (state.flow?.id !== flowId) return
    state.flowRuns = Array.isArray(r?.runs) ? r.runs : []
  } catch (err) {
    if (state.flow?.id !== flowId) return
    console.error('[flow] 读取运行记录失败', err)
    state.flowRuns = []
  }

  // 应用重启后，之前还在 running 的记录已经不可能再继续了。
  const stale = []
  state.flowRuns = state.flowRuns.map(run => {
    if (run && run.status === 'running' && (!state.currentRun || run.id !== state.currentRun.id)) {
      const fixed = { ...run, status: 'stopped', finishedAt: run.finishedAt || Date.now(), error: run.error || '应用退出，运行中断' }
      stale.push(fixed)
      return fixed
    }
    return run
  })
  for (const run of stale) saveRunRecord(run)

  if (state.selectedRunId && !state.flowRuns.some(r => r.id === state.selectedRunId)) state.selectedRunId = ''
  if (!state.selectedRunId && state.flowRuns[0]) state.selectedRunId = state.flowRuns[0].id
  renderFlowRunsPanel()
}

function renderFlowRunsPanel() {
  const panel = $('#flowRuns')
  if (panel) panel.hidden = !state.flowRunsOpen
  const btn = $('#flowRunsBtn')
  if (btn) btn.classList.toggle('active', state.flowRunsOpen)
  const hint = $('#flowRunsHint')
  if (hint) hint.textContent = state.flowRuns.length ? `${state.flowRuns.length} 条` : ''

  const list = $('#flowRunsList')
  if (list) {
    if (!state.flowRuns.length) {
      list.innerHTML = '<div class="empty-hint">还没有运行记录</div>'
    } else {
      list.innerHTML = state.flowRuns.map(run => {
        const nodes = Array.isArray(run.nodes) ? run.nodes : []
        const done = nodes.filter(n => n.status === 'done').length
        const skipped = nodes.filter(n => n.status === 'skipped').length
        const dur = fmtFlowDuration((run.finishedAt || Date.now()) - run.startedAt)
        const status = run.status || 'running'
        return `<div class="fr-item ${run.id === state.selectedRunId ? 'active' : ''}" data-run="${esc(run.id)}">
          <div class="fr-item-top">
            <span class="fr-status ${esc(status)}">${esc(FLOW_RUN_STATUS[status] || status)}</span>
            <span class="fr-time">${esc(fmtFlowTime(run.startedAt))}</span>
          </div>
          <div class="fr-item-meta">${esc(flowRunModeText(run))} · ${done}/${nodes.length} 节点${skipped ? ` · 跳过 ${skipped}` : ''}${dur ? ` · ${dur}` : ''}</div>
          ${run.error ? `<div class="fr-item-err">${esc(run.error)}</div>` : ''}
        </div>`
      }).join('')
    }
  }
  renderFlowRunDetail()
}

function flowRunNodeHtml(n) {
  const type = ['agent', 'branch', 'approval', 'subflow'].includes(n.type) ? n.type : 'agent'
  const name = n.agentName || byId(n.agentId)?.name || ''
  let agent = name
  if (type === 'branch') agent = name ? `条件分支 · ${name}` : '条件分支 · 手动选择'
  else if (type === 'approval') agent = '人工确认'
  else if (type === 'subflow') agent = '子流程'
  else agent = agent || '未分配成员'

  const meta = []
  if (n.branchTitle) meta.push('分支：' + n.branchTitle)
  if (n.attempts) meta.push('尝试 ' + n.attempts + ' 次')
  if (n.elapsedMs) meta.push(fmtFlowDuration(n.elapsedMs))
  if (n.resumed) meta.push('沿用上次结果')
  const attempts = Array.isArray(n.attemptErrors) && n.attemptErrors.length
    ? `<div class="fr-attempts">${n.attemptErrors.map(a => `<div>第 ${esc(a.attempt)} 次失败：${esc(a.error || '')}</div>`).join('')}</div>`
    : ''
  const children = Array.isArray(n.children) ? n.children : []
  const childHtml = children.length
    ? `<details class="fr-children" open>
        <summary>子流程「${esc(n.childrenFlowName || '内部')}」· ${children.length} 个节点</summary>
        <div class="fr-children-list">${children.map(c => flowRunNodeHtml(c)).join('')}</div>
      </details>`
    : ''
  return `<div class="fr-node">
    <div class="fr-node-head">
      <span class="fr-node-title">${esc(n.title || n.nodeId)}</span>
      <span class="fr-node-agent">${esc(agent)}</span>
      <span class="fr-node-status ${esc(n.status || 'idle')}">${esc(FLOW_NODE_STATUS[n.status] || n.status || '未执行')}</span>
      <span class="fr-node-meta">${esc(meta.join(' · '))}</span>
    </div>
    ${n.error ? `<div class="fr-node-err">${esc(n.error)}</div>` : ''}
    ${attempts}
    ${n.output ? `<pre class="fr-node-out">${esc(n.output)}</pre>` : ''}
    ${childHtml}
  </div>`
}

function renderFlowRunDetail() {
  const box = $('#flowRunDetail')
  if (!box) return
  const run = state.flowRuns.find(r => r.id === state.selectedRunId)
  if (!run) {
    box.innerHTML = '<div class="empty-hint">选一条运行记录查看详情</div>'
    return
  }
  const nodes = Array.isArray(run.nodes) ? run.nodes : []
  const dur = fmtFlowDuration((run.finishedAt || Date.now()) - run.startedAt)
  box.innerHTML = `<div class="fr-detail-head">
      <span class="fr-status ${esc(run.status || 'running')}">${esc(FLOW_RUN_STATUS[run.status] || run.status || '运行中')}</span>
      <span class="fr-detail-title">${esc(flowRunModeText(run))} · ${esc(fmtFlowTime(run.startedAt))}</span>
      <span class="fr-detail-time">${esc(dur)}</span>
    </div>
    ${run.error ? `<div class="fr-detail-err">${esc(run.error)}</div>` : ''}
    <div class="fr-nodes">
      ${nodes.length ? nodes.map(flowRunNodeHtml).join('') : '<div class="empty-hint">没有节点记录</div>'}
    </div>`
}

function toggleFlowRuns(open) {
  state.flowRunsOpen = typeof open === 'boolean' ? open : !state.flowRunsOpen
  renderFlowRunsPanel()
  if (state.flowRunsOpen) loadFlowRuns()
}

// ─────────────────────────────── 画布：当前运行记录

function flowNodeUsesAgent(n) {
  const type = ['agent', 'branch', 'approval', 'subflow'].includes(n.type) ? n.type : 'agent'
  if (type === 'agent') return true
  if (type === 'branch') return n.branchMode !== 'manual'
  return false
}

function flowRunNodeSnapshot(n, resumed) {
  return {
    nodeId: n.id,
    title: n.title || '',
    type: ['agent', 'branch', 'approval', 'subflow'].includes(n.type) ? n.type : 'agent',
    agentId: flowNodeUsesAgent(n) ? (n.agentId || '') : '',
    agentName: flowNodeUsesAgent(n) ? (byId(n.agentId)?.name || '') : '',
    branchTarget: n.branchTarget || '',
    branchTitle: n.branchTitle || '',
    children: null,
    childrenFlowName: '',
    status: n.status || 'idle',
    output: n.output || '',
    error: n.error || '',
    attempts: n.attempts || 0,
    elapsedMs: n.elapsedMs || 0,
    resumed: !!resumed,
    startedAt: 0,
    finishedAt: 0,
    attemptErrors: []
  }
}

function createFlowRun(e) {
  const mode = e.mode === 'node' ? 'node' : 'flow'
  const runNodes = mode === 'node' && e.nodeId
    ? state.flow.nodes.filter(n => n.id === e.nodeId).map(n => flowRunNodeSnapshot(n, false))
    : state.flow.nodes.map(n => flowRunNodeSnapshot(n, e.resume && ['done', 'skipped'].includes(n.status)))
  return {
    id: flowUid('run'),
    workspaceId: state.activeWsId,
    flowId: e.flowId || state.flow.id,
    flowName: e.flowName || state.flow.name,
    startedAt: Date.now(),
    finishedAt: 0,
    status: 'running',
    error: '',
    mode,
    resume: !!e.resume,
    nodeId: mode === 'node' ? (e.nodeId || '') : '',
    nodes: runNodes
  }
}

async function saveRunRecord(run) {
  if (!run) return
  try { await window.hub.flowRunSave(run) } catch (err) { console.error('[flow] 保存运行记录失败', err) }
}

function scheduleRunRecordSave() {
  if (!state.currentRun) return
  if (flowRunSaveTimer) clearTimeout(flowRunSaveTimer)
  flowRunSaveTimer = setTimeout(() => {
    flowRunSaveTimer = null
    if (state.currentRun) saveRunRecord(state.currentRun)
  }, 350)
}

function applyFlowNodeEventToState(n, e) {
  if (e.status === 'running') {
    n.status = 'running'
    n.attempt = e.attempt || 1
    n.attempts = Math.max(n.attempts || 0, e.attempt || 1)
    n.output = ''
    n.pass = ''
    n.error = ''
    n.elapsedMs = 0
    n.branchTarget = ''
    n.branchTitle = ''
    n.cascade = false
  } else if (e.status === 'retry') {
    n.status = 'running'
    n.attempt = e.attempt || 1
    n.attempts = Math.max(n.attempts || 0, e.attempt || 1)
    n.error = e.error || ''
    n.elapsedMs = e.elapsedMs || 0
  } else if (e.status === 'done') {
    n.status = 'done'
    n.output = e.output || ''
    n.pass = e.pass || ''
    n.error = ''
    n.attempts = e.attempts != null ? Number(e.attempts) : (n.attempts || 1)
    n.elapsedMs = e.elapsedMs || 0
    n.branchTarget = e.branchTarget || ''
    n.branchTitle = e.branchTitle || ''
    n.cascade = false
  } else if (e.status === 'error') {
    n.status = 'error'
    n.output = ''
    n.pass = ''
    n.error = e.error || ''
    n.attempts = e.attempts != null ? Number(e.attempts) : (n.attempts || 1)
    n.elapsedMs = e.elapsedMs || 0
    n.branchTarget = ''
    n.branchTitle = ''
    n.cascade = false
  } else if (e.status === 'skipped') {
    n.status = 'skipped'
    n.output = ''
    n.pass = ''
    n.error = e.error || ''
    n.attempts = e.attempts != null ? Number(e.attempts) : (n.attempts || 0)
    n.elapsedMs = e.elapsedMs || 0
    n.branchTarget = ''
    n.branchTitle = ''
    n.cascade = !!e.cascade
  }
}

function applyFlowNodeEventToRun(run, e) {
  if (!run) return
  let rn = run.nodes.find(x => x.nodeId === e.nodeId)
  if (!rn) {
    const src = state.flow.nodes.find(x => x.id === e.nodeId)
    if (!src) return
    rn = flowRunNodeSnapshot(src, false)
    run.nodes.push(rn)
  }
  if (e.agentId) {
    rn.agentId = e.agentId
    rn.agentName = byId(e.agentId)?.name || rn.agentName
  }
  const setChildren = () => {
    if (e.children !== undefined) {
      rn.children = e.children || null
      rn.childrenFlowName = e.childrenFlowName || ''
    }
  }
  if (e.status === 'running') {
    rn.status = 'running'
    rn.attempt = e.attempt || 1
    rn.attempts = Math.max(rn.attempts || 0, e.attempt || 1)
    rn.output = ''
    rn.error = ''
    rn.elapsedMs = 0
    rn.startedAt = Date.now()
    rn.finishedAt = 0
    rn.branchTarget = ''
    rn.branchTitle = ''
    rn.children = null
    rn.childrenFlowName = ''
  } else if (e.status === 'retry') {
    rn.status = 'running'
    rn.attempt = e.attempt || 1
    rn.attempts = Math.max(rn.attempts || 0, e.attempt || 1)
    rn.error = e.error || ''
    rn.elapsedMs = e.elapsedMs || 0
    rn.children = null
    rn.childrenFlowName = ''
    if (e.error) {
      rn.attemptErrors = Array.isArray(rn.attemptErrors) ? rn.attemptErrors : []
      rn.attemptErrors.push({ attempt: e.attempt || rn.attempts, error: e.error })
    }
  } else if (e.status === 'done') {
    rn.status = 'done'
    rn.output = e.output || ''
    rn.error = ''
    rn.attempts = e.attempts != null ? Number(e.attempts) : (rn.attempts || 1)
    rn.elapsedMs = e.elapsedMs || 0
    rn.finishedAt = Date.now()
    rn.branchTarget = e.branchTarget || ''
    rn.branchTitle = e.branchTitle || ''
    setChildren()
  } else if (e.status === 'error') {
    rn.status = 'error'
    rn.output = ''
    rn.error = e.error || ''
    rn.attempts = e.attempts != null ? Number(e.attempts) : (rn.attempts || 1)
    rn.elapsedMs = e.elapsedMs || 0
    rn.finishedAt = Date.now()
    rn.branchTarget = ''
    rn.branchTitle = ''
    setChildren()
  } else if (e.status === 'skipped') {
    rn.status = 'skipped'
    rn.output = ''
    rn.error = e.error || ''
    rn.attempts = e.attempts != null ? Number(e.attempts) : (rn.attempts || 0)
    rn.elapsedMs = e.elapsedMs || 0
    rn.finishedAt = Date.now()
    rn.branchTarget = ''
    rn.branchTitle = ''
    setChildren()
  }
}

function finalizeCurrentRun(status, error) {
  if (flowRunSaveTimer) { clearTimeout(flowRunSaveTimer); flowRunSaveTimer = null }
  const run = state.currentRun
  state.currentRun = null
  if (!run) return null
  const now = Date.now()
  run.finishedAt = now
  run.status = status
  run.error = error || ''
  for (const rn of run.nodes) {
    if (rn.status === 'running') {
      rn.status = 'idle'
      rn.error = ''
      rn.finishedAt = now
    }
  }
  state.flowRuns = [run, ...state.flowRuns.filter(r => r.id !== run.id)].slice(0, 30)
  state.selectedRunId = run.id
  saveRunRecord(run).then(() => loadFlowRuns())
  renderFlowRunsPanel()
  return run
}

function bindFlowCanvas() {
  const nodes = $('#flowNodes')
  if (nodes) {
    nodes.addEventListener('mousedown', (e) => {
      const el = e.target.closest('.fnode')
      if (!el) return
      if (e.target.closest('.fport.out')) { startFlowLink(e, el); return }
      if (e.target.closest('input,button,select,textarea')) return
      if (e.target.closest('.fnode-head')) startFlowDrag(e, el)
    })
    nodes.addEventListener('click', (e) => {
      const runBtn = e.target.closest('.frun')
      if (runBtn) {
        const el = runBtn.closest('.fnode')
        if (el) rerunFlowNode(el.dataset.id)
        return
      }
      const openSub = e.target.closest('.fopensub')
      if (openSub) {
        const el = openSub.closest('.fnode')
        const n = el ? state.flow.nodes.find(x => x.id === el.dataset.id) : null
        if (n && n.subflowId) switchFlow(n.subflowId, { openCanvas: true })
        return
      }
      const del = e.target.closest('.fdel')
      if (!del) return
      const el = del.closest('.fnode')
      if (el) deleteFlowNode(el.dataset.id)
    })
    nodes.addEventListener('input', (e) => {
      const el = e.target.closest('.fnode')
      if (!el) return
      const n = state.flow.nodes.find(x => x.id === el.dataset.id)
      if (!n) return
      if (e.target.classList.contains('fnode-title')) n.title = e.target.value
      else if (e.target.classList.contains('fprompt')) n.prompt = e.target.value
      scheduleFlowSave()
    })
    nodes.addEventListener('change', (e) => {
      const el = e.target.closest('.fnode')
      if (!el) return
      const n = state.flow.nodes.find(x => x.id === el.dataset.id)
      if (!n) return
      const summary = () => {
        const s = el.querySelector('.fadv summary')
        if (s) s.textContent = flowAdvSummary(n)
      }
      if (e.target.classList.contains('fagent')) {
        n.agentId = e.target.value
        if (invalidateFlowFrom(n.id)) toast('成员已修改，相关节点结果已清空')
        scheduleFlowSave()
      } else if (e.target.classList.contains('ftype')) {
        n.type = ['agent', 'branch', 'approval', 'subflow'].includes(e.target.value) ? e.target.value : 'agent'
        const changed = invalidateFlowFrom(n.id)
        if (state.flowOpen) renderCanvas()
        if (changed) toast('节点类型已修改，相关节点结果已清空')
        scheduleFlowSave()
      } else if (e.target.classList.contains('fbranchmode')) {
        n.branchMode = e.target.value === 'manual' ? 'manual' : 'ai'
        const changed = invalidateFlowFrom(n.id)
        if (state.flowOpen) renderCanvas()
        if (changed) toast('判断方式已修改，相关节点结果已清空')
        scheduleFlowSave()
      } else if (e.target.classList.contains('fsubflow')) {
        n.subflowId = e.target.value
        const changed = invalidateFlowFrom(n.id)
        if (state.flowOpen) renderCanvas()
        if (changed) toast('子流程已修改，相关节点结果已清空')
        scheduleFlowSave()
      } else if (e.target.classList.contains('foutmode')) {
        n.outputMode = ['full', 'summary', 'files', 'none'].includes(e.target.value) ? e.target.value : 'full'
        if (invalidateFlowFrom(n.id)) toast('传给下游的内容已修改，相关节点结果已清空')
        scheduleFlowSave()
      } else if (e.target.classList.contains('fallowedit')) {
        n.allowEdit = !!e.target.checked
        if (invalidateFlowFrom(n.id)) toast('人工确认设置已修改，相关节点结果已清空')
        scheduleFlowSave()
      } else if (e.target.classList.contains('fnode-title')) {
        const ids = new Set(flowDescendants(n.id))
        for (const src of flowBranchSourcesOf(n.id)) {
          for (const id of flowDescendants(src.id)) ids.add(id)
        }
        const changed = clearFlowResults(ids)
        if (state.flowOpen) renderCanvas()
        if (changed) toast('节点标题已修改，相关分支/下游结果已清空')
        scheduleFlowSave()
      } else if (e.target.classList.contains('fonerr')) {
        n.onError = ['stop', 'retry', 'skip'].includes(e.target.value) ? e.target.value : 'stop'
        const retry = el.querySelector('.fretries')
        if (retry) retry.disabled = state.flowRunning || n.onError !== 'retry'
        summary()
        scheduleFlowSave()
      } else if (e.target.classList.contains('fretries')) {
        n.retries = flowInt(e.target.value, 0, 10, 1)
        e.target.value = String(n.retries)
        summary()
        scheduleFlowSave()
      } else if (e.target.classList.contains('ftimeout')) {
        n.timeoutSec = flowInt(e.target.value, 0, 7200, 0)
        e.target.value = String(n.timeoutSec)
        summary()
        scheduleFlowSave()
      } else if (e.target.classList.contains('fmaxsteps')) {
        n.maxSteps = flowInt(e.target.value, 0, 100, 0)
        e.target.value = String(n.maxSteps)
        summary()
        scheduleFlowSave()
      } else if (e.target.classList.contains('fprompt')) {
        if (invalidateFlowFrom(n.id)) toast('任务已修改，相关节点结果已清空')
        scheduleFlowSave()
      }
    })
  }
  const edges = $('#flowEdges')
  if (edges) {
    edges.addEventListener('click', (e) => {
      const hit = e.target.closest ? e.target.closest('.fedge-hit') : null
      if (!hit) return
      removeFlowEdge(Number(hit.dataset.edge))
    })
  }
  const runsList = $('#flowRunsList')
  if (runsList) {
    runsList.addEventListener('click', (e) => {
      const item = e.target.closest('.fr-item')
      if (!item) return
      state.selectedRunId = item.dataset.run
      renderFlowRunsPanel()
    })
  }
  window.addEventListener('resize', () => { if (state.flowOpen) drawFlowEdges() })
}

async function launchFlow(options = {}) {
  state.flowRunning = true
  state.flowStopRequested = false
  updateFlowButtons()
  renderFlowList()
  if (state.flowOpen) renderCanvas()

  let r
  try {
    r = await window.hub.flowRun(flowData(), options)
  } catch (err) {
    r = { ok: false, error: err?.message || String(err) }
  }
  if (!r?.ok) {
    state.flowRunning = false
    state.flowStopRequested = false
    updateFlowButtons()
    renderFlowList()
    if (state.flowOpen) renderCanvas()
    toast(r?.error || '启动工作流失败')
    return false
  }
  // 有些运行结束得很快；如果用户在启动过程中点了停止，再补一次
  if (state.flowStopRequested) {
    try { await window.hub.flowStop() } catch {}
  }
  return true
}

async function runFlowCanvas() {
  if (state.flowRunning) return
  if (!state.flow.nodes.length) return toast('画布上还没有节点，先点「＋ 节点」')
  const err = validateFlowNodes(state.flow.nodes)
  if (err) return toast(err)
  if (canResumeFlow()) {
    if (!confirm('当前有已完成的节点。\n\n「▶ 运行」会清空已有结果并从头开始；如果只想继续剩下的节点，请用「↻ 续跑」。\n\n确定要重新运行吗？')) return
  }
  state.flow.nodes.forEach(flowNodeClear)
  await launchFlow()
}

async function resumeFlowCanvas() {
  if (state.flowRunning) return
  const pending = state.flow.nodes.filter(n => n.status !== 'done' && n.status !== 'skipped')
  if (!pending.length) return toast('没有可续跑的节点')
  const err = validateFlowNodes(pending)
  if (err) return toast(err)
  pending.forEach(flowNodeClear)
  await launchFlow({ resume: true })
}

async function rerunFlowNode(nodeId) {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再改')
  const node = state.flow.nodes.find(n => n.id === nodeId)
  if (!node) return
  const err = validateFlowNodes([node])
  if (err) return toast(err)
  const desc = flowDescendants(nodeId)
  if (desc.size > 1) {
    if (!confirm(`重跑这个节点会清空它下游 ${desc.size - 1} 个节点的结果，确定？`)) return
  }
  clearFlowResults(desc)
  await launchFlow({ onlyNodeId: nodeId })
}

async function stopFlowCanvas() {
  state.flowStopRequested = true
  try { await window.hub.flowStop() } catch {}
}

function bindUI() {
  const input = $('#input')
  input.addEventListener('input', () => { updateSendBtn() })
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); doSend() }
  })
  $('#send').onclick = doSend
  $('#wsPath').onclick = () => window.hub.openFolder(state.ws)
  $('#btnClear').onclick = async () => {
    if (!confirm('开始新对话？\n\n当前对话历史和存档点会清掉，并新建一个工作区文件夹。\n之前任务的产物还在原来的文件夹里，不会被删。')) return
    await window.hub.reset()
  }

  $('#btnSettings').onclick = openSettings
  $('#btnTheme').onclick = () => applyTheme(currentTheme() === 'light' ? 'dark' : 'light')
  $('#btnComputer').onclick = toggleComputer
  $('#doEnableComputer').onclick = enableComputer
  $('#btnSave').onclick = () => {
    $('#snapLabel').value = ''
    $('#modalSnap').hidden = false
    setTimeout(() => $('#snapLabel').focus(), 30)
  }
  $('#doSnap').onclick = async () => {
    const label = $('#snapLabel').value.trim() || ('手动存档 ' + now())
    $('#modalSnap').hidden = true
    const r = await window.hub.snapCommit({ label })
    if (r.ok) {
      state.snaps = r.list || []
      renderSnaps()
      toast(`已存档「${label}」`)
    } else {
      toast('存档失败：' + (r.error || '未知错误'))
    }
  }
  $('#snapLabel').addEventListener('keydown', e => { if (e.key === 'Enter') $('#doSnap').click() })

  // 所有弹窗统一关闭：× / 取消 / 点遮罩 / Esc
  $$('[data-close]').forEach(b => {
    b.onclick = () => closeAllModals()
  })
  $$('.modal').forEach(m => {
    m.addEventListener('click', (e) => { if (e.target === m) closeAllModals() })
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAllModals()
  })

  // 画布（工作流）
  const addFlowBtn = $('#addFlow')
  if (addFlowBtn) addFlowBtn.onclick = createFlow
  $('#flowAddNode').onclick = addFlowNode
  $('#flowRun').onclick = runFlowCanvas
  $('#flowResume').onclick = resumeFlowCanvas
  $('#flowStop').onclick = stopFlowCanvas
  $('#flowBack').onclick = closeCanvas
  $('#flowRunsBtn').onclick = () => toggleFlowRuns()
  $('#flowRunsClose').onclick = () => toggleFlowRuns(false)
  bindFlowCanvas()
}

function closeAllModals() {
  $$('.modal').forEach(m => { m.hidden = true })
}

function toast(msg) {
  const t = $('#toast')
  t.textContent = msg
  t.classList.add('show')
  clearTimeout(toast._t)
  toast._t = setTimeout(() => t.classList.remove('show'), 2600)
}

// ─────────────────────────────── 设置

function openSettings() {
  state.draft = JSON.parse(JSON.stringify(state.cfg))
  state.draft.providers = state.draft.providers || []
  state.draft.agents = state.draft.agents || []
  renderProvList()
  renderAgentList()
  $('#wsInput').value = state.draft.workspace || state.rootWs || ''
  $('#maxSteps').value = state.draft.maxSteps || 20
  $('#temperature').value = state.draft.temperature ?? 0.7
  if ($('#computerUse')) $('#computerUse').checked = !!state.draft.computerUse
  renderAccentPicker()
  $('#modalSettings').hidden = false
}

function renderProvList() {
  $('#provList').innerHTML = state.draft.providers.map((p, i) => `
    <div class="item" data-i="${i}">
      <div class="row">
        <span class="fl">名称</span>
        <input class="p-name" value="${esc(p.name)}" placeholder="如 DeepSeek" />
        <button class="del" data-delprov="${i}" title="删除">×</button>
      </div>
      <div class="row">
        <span class="fl">地址</span>
        <input class="p-url" value="${esc(p.baseUrl)}" placeholder="https://api.deepseek.com/v1" />
        <button class="test" data-test="${i}">测试</button>
      </div>
      <div class="row">
        <span class="fl">密钥</span>
        <input class="p-key" type="password" value="${esc(p.apiKey)}" placeholder="sk-…（只存在本机）" />
      </div>
      <div class="row">
        <span class="fl">模型</span>
        <input class="p-models" value="${esc((p.models || []).join(', '))}" placeholder="deepseek-chat, gpt-4o" />
      </div>
      <div class="row">
        <span class="fl">绘图</span>
        <input class="p-image" value="${esc(p.imageModel || '')}" placeholder="图像模型，如 qwen-image-3.0 / dall-e-3（留空=不能画图）" />
      </div>
      <p class="hint" style="margin:2px 0 0 50px">填了才具备画图能力。要求该服务商支持 OpenAI 兼容的 <code>/images/generations</code>，常见填法：百炼填 <code>qwen-image-3.0</code>，OpenAI 填 <code>dall-e-3</code>。</p>
      <div class="row">
        <label class="chk">
          <input type="checkbox" class="p-search" ${p.enableSearch ? 'checked' : ''} />
          联网搜索 <span style="color:var(--dim)">— 勾上后这个成员能真的去检索网页（内置，任何模型都可用）</span>
        </label>
      </div>
    </div>`).join('')

  $$('#provList [data-delprov]').forEach(b => {
    b.onclick = () => { state.draft.providers.splice(+b.dataset.delprov, 1); renderProvList(); renderAgentList() }
  })
  $$('#provList .p-name').forEach(inp => {
    inp.addEventListener('input', () => {
      const id = state.draft.providers[+inp.closest('.item').dataset.i].id
      $$('#agentList .a-prov option').forEach(o => {
        if (o.value === id) o.textContent = inp.value || '未命名通道'
      })
    })
  })
  $$('#provList [data-test]').forEach(b => {
    b.onclick = async () => {
      const it = b.closest('.item')
      const p = {
        baseUrl: it.querySelector('.p-url').value.trim(),
        apiKey: it.querySelector('.p-key').value.trim(),
        model: it.querySelector('.p-models').value.split(',')[0].trim()
      }
      b.textContent = '测试中…'
      b.className = 'test'
      const r = await window.hub.testProvider(p)
      if (r.ok) { b.textContent = `✓ ${r.ms}ms`; b.className = 'test good'; }
      else { b.textContent = '✗ 失败'; b.className = 'test bad'; b.title = r.error || ''; toast('连接失败：' + (r.error || '').slice(0, 120)) }
    }
  })
}

function renderAgentList() {
  const provOpts = (id) => state.draft.providers.map(p =>
    `<option value="${p.id}" ${p.id === id ? 'selected' : ''}>${esc(p.name || '未命名通道')}</option>`).join('')

  $('#agentList').innerHTML = state.draft.agents.map((a, i) => `
    <div class="item" data-i="${i}">
      <div class="row">
        <input class="a-name" value="${esc(a.name)}" placeholder="成员名，如 小蓝" />
        <input class="a-color" type="color" value="${esc(a.color || '#4aa8ff')}" />
        <button class="del" data-delagent="${i}" title="删除">×</button>
      </div>
      <div class="row">
        <select class="a-prov">${provOpts(a.providerId)}</select>
        <input class="a-model" value="${esc(a.model || '')}" placeholder="模型名" />
      </div>
      <div class="row">
        <span class="fl">权限</span>
        <select class="a-perm">
          <option value="read" ${a.permission === 'read' ? 'selected' : ''}>只读 · 只能查资料、读文件</option>
          <option value="standard" ${!a.permission || a.permission === 'standard' ? 'selected' : ''}>标准 · 改文件自由，执行命令要你点头</option>
          <option value="full" ${a.permission === 'full' ? 'selected' : ''}>放开 · 全放行，不再问</option>
        </select>
      </div>
      <div class="row"><textarea class="a-sys" placeholder="补充设定（可选）：这个成员的专长、脾气、限制">${esc(a.system || '')}</textarea></div>
    </div>`).join('') || '<div class="empty-hint">还没有成员，点下面的按钮添加。</div>'

  $$('#agentList [data-delagent]').forEach(b => {
    b.onclick = () => { state.draft.agents.splice(+b.dataset.delagent, 1); renderAgentList() }
  })
  $$('#agentList .a-prov').forEach(sel => {
    sel.onchange = () => {
      const it = sel.closest('.item')
      const p = state.draft.providers.find(x => x.id === sel.value)
      if (p && p.models?.length && !it.querySelector('.a-model').value) {
        it.querySelector('.a-model').value = p.models[0]
      }
    }
  })
}

$('#addProv').onclick = () => {
  state.draft.providers.push({ id: 'p-' + crypto.randomUUID().slice(0, 8), name: '新通道', baseUrl: '', apiKey: '', models: [] })
  renderProvList()
}
$('#addAgent').onclick = () => {
  const colors = ['#4aa8ff', '#ffb454', '#8b7bff', '#3ddc97', '#ff6b8b', '#38d0d0']
  state.draft.agents.push({
    id: 'a-' + crypto.randomUUID().slice(0, 8),
    name: '新成员',
    color: colors[state.draft.agents.length % colors.length],
    providerId: state.draft.providers[0]?.id || '',
    model: state.draft.providers[0]?.models?.[0] || '',
    system: ''
  })
  renderAgentList()
}
$('#pickWs').onclick = async () => {
  const p = await window.hub.pickFolder()
  if (p) $('#wsInput').value = p
}
$('#openWs').onclick = () => window.hub.openFolder($('#wsInput').value || state.rootWs)

// 新建工作区
$('#addWs').onclick = () => {
  $('#wsName').value = ''
  $('#wsDir').value = ''
  $('#modalWs').hidden = false
  setTimeout(() => $('#wsName').focus(), 40)
}
$('#pickWsDir').onclick = async () => {
  const p = await window.hub.pickFolder()
  if (p) $('#wsDir').value = p
}
$('#doCreateWs').onclick = async () => {
  const name = $('#wsName').value.trim()
  if (!name) { toast('给工作区起个名字'); return }
  const r = await window.hub.createWs({ name, dir: $('#wsDir').value.trim() })
  if (!r.ok) { toast('创建失败：' + r.error); return }
  $('#modalWs').hidden = true
  toast(`工作区「${name}」已创建`)
}
$('#wsName').addEventListener('keydown', e => { if (e.key === 'Enter') $('#doCreateWs').click() })

$('#saveSettings').onclick = async () => {
  const providers = $$('#provList .item').map(it => ({
    id: state.draft.providers[+it.dataset.i].id,
    name: it.querySelector('.p-name').value.trim(),
    baseUrl: it.querySelector('.p-url').value.trim(),
    apiKey: it.querySelector('.p-key').value.trim(),
    models: it.querySelector('.p-models').value.split(',').map(s => s.trim()).filter(Boolean),
    imageModel: it.querySelector('.p-image').value.trim(),
    enableSearch: it.querySelector('.p-search').checked
  }))
  const agents = $$('#agentList .item').map(it => ({
    id: state.draft.agents[+it.dataset.i].id,
    name: it.querySelector('.a-name').value.trim() || '成员',
    color: it.querySelector('.a-color').value,
    providerId: it.querySelector('.a-prov').value,
    model: it.querySelector('.a-model').value.trim(),
    permission: it.querySelector('.a-perm').value,
    system: it.querySelector('.a-sys').value.trim()
  }))
  const cfg = {
    ...state.cfg,
    providers,
    agents,
    workspace: $('#wsInput').value.trim(),
    maxSteps: Math.max(3, Math.min(40, Number($('#maxSteps').value) || 20)),
    temperature: Math.max(0, Math.min(2, Number($('#temperature').value) || 0.7)),
    computerUse: !!$('#computerUse')?.checked
  }
  const r = await window.hub.saveConfig(cfg)
  state.cfg = r.config
  applyState(r.state)
  const valid = new Set(state.roster.map(a => a.id))
  state.selected = new Set([...state.selected].filter(id => valid.has(id)))
  if (!state.selected.size && state.roster[0]) state.selected.add(state.roster[0].id)
  renderAll()
  $('#modalSettings').hidden = true
  toast('设置已保存')
}

init()