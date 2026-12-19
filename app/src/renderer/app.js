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
  snapDialog: null,
  draft: null,
  runtimeInfo: null,
  flows: [],
  flow: { id: '', name: '', workspaceId: '', nodes: [], edges: [] },
  flowOpen: false,
  flowRunning: false,
  flowStopRequested: false,
  flowAsk: null,
  flowAskQueue: [],
  flowView: { x: 0, y: 0, zoom: 1 },
  flowViewNeedsFit: false,
  flowSelected: new Set(),
  flowEditSnapshot: null,
  flowUndo: [],
  flowRedo: [],
  flowClipboard: null,
  flowSpaceHeld: false,
  flowDragAgent: '',
  flowRuns: [],
  flowRunsOpen: false,
  selectedRunId: '',
  currentRun: null,
  flowNameDialog: null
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

/** 启动遮罩：init 完成后淡出。加载很快、遮罩还没显现时直接拿掉，避免闪一下。 */
function hideBoot() {
  const el = document.getElementById('boot')
  if (!el) return
  const op = parseFloat(getComputedStyle(el).opacity) || 0
  if (op < 0.05) { el.remove(); return }
  el.style.animation = 'none'
  el.style.opacity = String(op)
  void el.offsetWidth
  el.style.transition = 'opacity .18s ease'
  el.style.opacity = '0'
  setTimeout(() => el.remove(), 220)
}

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
    // 等界面真正画出第一帧再收遮罩，别先露出半成品
    requestAnimationFrame(() => requestAnimationFrame(hideBoot))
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
      <div class="member" data-id="${a.id}" draggable="true" title="拖到画布，新建这个成员的任务节点">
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

const SNAP_DELETE_CONFIRM_KEY = 'hub-snap-delete-confirm'

function snapDeleteConfirmEnabled() {
  try { return localStorage.getItem(SNAP_DELETE_CONFIRM_KEY) !== '0' } catch { return true }
}

function setSnapDeleteConfirmEnabled(on) {
  try { localStorage.setItem(SNAP_DELETE_CONFIRM_KEY, on ? '1' : '0') } catch {}
}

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
    const label = String(s.label || '未命名存档')
    return `<div class="member" title="${esc(label)}">
      <span class="nm" style="font-size:11.5px"><span style="color:var(--dim);font-size:10px">${t}</span> ${esc(label)}</span>
      <span class="snap-acts">
        <button class="snap-act restore" data-restore="${esc(s.sha)}" title="把工作区文件回滚到这一步">↺</button>
        <button class="snap-act" data-rename="${esc(s.sha)}" title="重命名这条存档">✎</button>
        <button class="snap-act danger" data-delete="${esc(s.sha)}" title="从历史里移除这条存档">×</button>
      </span>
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

  $$('#snapList [data-rename]').forEach(b => {
    b.onclick = () => {
      const s = state.snaps.find(x => x.sha === b.dataset.rename)
      if (s) openSnapModal('rename', s)
    }
  })

  $$('#snapList [data-delete]').forEach(b => {
    b.onclick = async () => {
      const s = state.snaps.find(x => x.sha === b.dataset.delete)
      if (!s) return
      let checkboxChecked = false
      if (snapDeleteConfirmEnabled()) {
        const c = await window.hub.confirmSnapDelete({ label: s.label })
        if (!c.ok) { toast('确认失败：' + (c.error || '未知错误')); return }
        if (c.response !== 0) return
        checkboxChecked = !!c.checkboxChecked
      }
      const r = await window.hub.snapDelete({ sha: s.sha })
      if (!r.ok) { toast('移除失败：' + (r.error || '未知错误')); return }
      if (checkboxChecked) setSnapDeleteConfirmEnabled(false)
      state.snaps = r.list || []
      renderSnaps()
      toast('已从历史移除')
    }
  })
}

function openSnapModal(mode = 'new', snap = null) {
  const rename = mode === 'rename' && snap
  closeAllModals()
  state.snapDialog = { mode: rename ? 'rename' : 'new', sha: rename ? String(snap.sha || '') : '' }
  $('#snapModalTitle').textContent = rename ? '重命名存档' : '新建存档'
  $('#snapModalHint').textContent = rename
    ? '只改这条存档在历史里的名字，不影响文件内容和回滚能力。'
    : '成员每改一次文件都会自动记一笔。这里手动打一个显眼的节点，方便之后整片回滚——回滚只退文件，对话不受影响。'
  const input = $('#snapLabel')
  input.placeholder = rename ? '新的存档名' : '存档名，例如：方案 A 确认前'
  input.value = rename ? String(snap.label || '') : ''
  $('#doSnap').textContent = rename ? '保存' : '存档'
  $('#modalSnap').hidden = false
  setTimeout(() => {
    input.focus()
    if (rename) input.select()
  }, 30)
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

      // Word/PPT 等生成文件：给一个一键打开和定位文件夹的入口
      if (e.ok && e.artifact && e.artifact.path && !el.querySelector('.fileacts')) {
        const rel = String(e.artifact.path).replace(/\\/g, '/')
        const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
        const label = e.artifact.kind === 'docx' ? '打开 Word' : e.artifact.kind === 'pptx' ? '打开 PPT' : e.artifact.kind === 'xlsx' ? '打开 Excel' : e.artifact.kind === 'pdf' ? '打开 PDF' : '打开文件'
        const row = document.createElement('div')
        row.className = 'fileacts'
        const open = document.createElement('button')
        open.type = 'button'
        open.textContent = label
        open.onclick = (ev) => { ev.stopPropagation(); openFileByName(rel) }
        const folder = document.createElement('button')
        folder.type = 'button'
        folder.textContent = '所在文件夹'
        folder.onclick = (ev) => {
          ev.stopPropagation()
          const base = String(state.ws || '').replace(/[\\/]+$/, '')
          const target = dir ? base + '\\' + dir.split('/').join('\\') : base
          window.hub.openFolder(target)
        }
        row.append(open, folder)
        el.appendChild(row)
      }

      // 后台开发服务器：直接给预览、日志和停止入口
      if (e.preview && !el.querySelector('.procacts')) {
        const p = e.preview
        const row = document.createElement('div')
        row.className = 'fileacts procacts'
        let stopBtn = null
        if (p.processId) {
          stopBtn = document.createElement('button')
          stopBtn.type = 'button'
          stopBtn.textContent = '停止服务'
          stopBtn.onclick = async (ev) => {
            ev.stopPropagation()
            stopBtn.disabled = true
            const r = await window.hub.stopProcess(p.processId).catch(err => ({ ok: false, error: err?.message || String(err) }))
            if (r?.ok) {
              stopBtn.textContent = '已停止'
              for (const b of row.querySelectorAll('button')) b.disabled = true
              toast(r.already ? '这个服务已经结束了' : '后台服务已停止')
            } else {
              stopBtn.disabled = false
              toast(r?.error || '停止服务失败')
            }
          }
        }
        if (p.log) {
          const log = document.createElement('button')
          log.type = 'button'
          log.textContent = '查看日志'
          log.onclick = (ev) => { ev.stopPropagation(); openFileByName(String(p.log).replace(/\\/g, '/')) }
          row.appendChild(log)
        }
        if (p.url) {
          const preview = document.createElement('button')
          preview.type = 'button'
          preview.textContent = '打开预览'
          preview.onclick = async (ev) => {
            ev.stopPropagation()
            const r = await window.hub.openUrl(p.url).catch(err => ({ ok: false, error: err?.message || String(err) }))
            if (!r?.ok) toast(r?.error || '打不开这个地址')
          }
          row.appendChild(preview)
        }
        if (stopBtn) row.appendChild(stopBtn)
        if (row.children.length) el.appendChild(row)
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
  const kind = e.kind || 'command'
  const title = e.title || (kind === 'canvas_update' ? '想修改画布' : kind === 'canvas_run' ? '想运行画布' : '想执行一条命令')
  const detail = e.detail != null ? e.detail : (e.command || '')
  const allowLabel = e.allowLabel || (kind === 'command' ? '允许执行' : '确认')
  const denyLabel = e.denyLabel || (kind === 'command' ? '拒绝' : '取消')
  const el = document.createElement('div')
  el.className = 'card confirm'
  el.dataset.agent = String(e.agentId || '')
  el.dataset.ask = 'confirm'
  el.innerHTML = `
    <div class="card-h">⚠ ${esc(a?.name || '成员')} ${esc(title)}</div>
    <div class="card-b">
      <pre class="cmd">${esc(detail)}</pre>
      <div class="btns">
        <button class="btn-s pri" data-allow="1">${esc(allowLabel)}</button>
        ${kind === 'command' ? '<button class="btn-s" data-allow="all" title="本次运行的后续命令不再逐条确认">本次任务都允许</button>' : ''}
        <button class="btn-s danger" data-allow="0">${esc(denyLabel)}</button>
      </div>
    </div>`
  el.querySelectorAll('button[data-allow]').forEach(btn => {
    btn.onclick = async () => {
      const raw = btn.dataset.allow
      const allow = raw !== '0'
      const allowAll = raw === 'all'
      el.classList.add('done')
      const resolved = allowAll
        ? '本次任务后续命令都允许'
        : (allow ? (kind === 'command' ? '已允许执行' : '已允许') : (kind === 'command' ? '已拒绝' : '已取消'))
      el.querySelector('.card-b').innerHTML =
        `<div class="resolved">${resolved}</div>`
      await window.hub.confirm({ agentId: e.agentId, allow, allowAll })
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
          command: e.command || '',
          title: e.title || '',
          detail: e.detail != null ? e.detail : (e.command || ''),
          allowLabel: e.allowLabel || '',
          denyLabel: e.denyLabel || '',
          confirmKind: e.kind || 'command',
          at: Date.now()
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
      state.flowClipboard = null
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
    case 'flow_context': {
      if (e.flow) adoptFlowSnapshot(e.flow)
      break
    }
    case 'flow_saved': {
      const c = e.canvas
      if (!c || !c.id) break
      if (state.flow.id === c.id) {
        adoptFlowSnapshot(c)
      } else {
        const summary = {
          id: c.id, name: c.name || '', workspaceId: c.workspaceId || state.activeWsId,
          nodeCount: Array.isArray(c.nodes) ? c.nodes.length : 0,
          edgeCount: Array.isArray(c.edges) ? c.edges.length : 0,
          createdAt: c.createdAt, updatedAt: c.updatedAt
        }
        const idx = state.flows.findIndex(f => f.id === c.id)
        if (idx >= 0) state.flows[idx] = { ...state.flows[idx], ...summary }
        else state.flows.unshift(summary)
        renderFlowList()
      }
      break
    }
    case 'flow_start': {
      state.flowRunning = true
      state.flowStopRequested = false
      clearFlowHistory()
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
const FLOW_NODE_STATUS = { idle: '未执行', running: '运行中', done: '完成', error: '失败', skipped: '已跳过', stopped: '已停止' }
const FLOW_NODE_TYPE = { agent: '成员任务', branch: '条件分支', approval: '人工确认', subflow: '子流程' }
const FLOW_BRANCH_MODE = { ai: 'AI 判断', manual: '手动选择' }
const FLOW_OUTPUT_MODE = { full: '完整产出', summary: '仅摘要', files: '仅文件', none: '不传' }
const FLOW_PERMISSION = { read: '只读', standard: '标准', full: '放开' }
const FLOW_PERMISSION_RANK = { read: 0, standard: 1, full: 2 }
let flowSaveTimer = null
let flowRunSaveTimer = null
let flowNodeZ = 10
let flowViewSaveTimer = null
let flowViewSavePending = null

const FLOW_ZOOM_MIN = 0.2
const FLOW_ZOOM_MAX = 2.5
const FLOW_STAGE_W = 12000
const FLOW_STAGE_H = 8000
const FLOW_NODE_W = 240
const FLOW_NODE_MIN_W = 180
const FLOW_NODE_MAX_W = 900
const FLOW_NODE_MIN_H = 120
const FLOW_NODE_MAX_H = 1200

function flowNodeWidth(n) {
  const w = Number(n?.w)
  return Number.isFinite(w) && w > 0 ? Math.max(FLOW_NODE_MIN_W, Math.min(FLOW_NODE_MAX_W, w)) : FLOW_NODE_W
}

function flowNodeHeight(n) {
  const h = Number(n?.h)
  return Number.isFinite(h) && h > 0 ? Math.max(FLOW_NODE_MIN_H, Math.min(FLOW_NODE_MAX_H, h)) : 0
}

// ─────────────────────────────── 画布：视口 / 选择 / 历史

function flowViewKey(id) {
  return 'hub-flow-view-' + String(id || '')
}

function readFlowView(id) {
  try {
    const v = JSON.parse(localStorage.getItem(flowViewKey(id)) || 'null')
    if (v && Number.isFinite(+v.x) && Number.isFinite(+v.y) && Number.isFinite(+v.zoom)) {
      return { x: +v.x, y: +v.y, zoom: Math.max(FLOW_ZOOM_MIN, Math.min(FLOW_ZOOM_MAX, +v.zoom)) }
    }
  } catch {}
  return null
}

function persistFlowView(id, view) {
  if (!id) return
  try {
    localStorage.setItem(flowViewKey(id), JSON.stringify({ x: view.x, y: view.y, zoom: view.zoom }))
  } catch {}
}

function saveFlowViewNow() {
  if (flowViewSaveTimer) { clearTimeout(flowViewSaveTimer); flowViewSaveTimer = null }
  flowViewSavePending = null
  if (state.flow?.id) persistFlowView(state.flow.id, state.flowView)
}

function scheduleFlowViewSave() {
  if (!state.flow?.id) return
  flowViewSavePending = { id: state.flow.id, view: { ...state.flowView } }
  if (flowViewSaveTimer) clearTimeout(flowViewSaveTimer)
  flowViewSaveTimer = setTimeout(() => {
    flowViewSaveTimer = null
    if (!flowViewSavePending) return
    persistFlowView(flowViewSavePending.id, flowViewSavePending.view)
    flowViewSavePending = null
  }, 220)
}

function flushFlowViewSave() {
  if (flowViewSaveTimer) { clearTimeout(flowViewSaveTimer); flowViewSaveTimer = null }
  if (flowViewSavePending) {
    persistFlowView(flowViewSavePending.id, flowViewSavePending.view)
    flowViewSavePending = null
  }
}

function applyFlowView() {
  const stage = $('#flowStage')
  const scene = $('#flowScene')
  if (!stage || !scene) return
  const v = state.flowView
  stage.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.zoom})`
  scene.style.backgroundPosition = `${v.x}px ${v.y}px`
  scene.style.backgroundSize = `${20 * v.zoom}px ${20 * v.zoom}px`
  const label = $('#flowZoomReset')
  if (label) label.textContent = Math.round(v.zoom * 100) + '%'
}

function setFlowView(view, immediate = false) {
  state.flowView = {
    x: Number.isFinite(+view.x) ? +view.x : state.flowView.x,
    y: Number.isFinite(+view.y) ? +view.y : state.flowView.y,
    zoom: Math.max(FLOW_ZOOM_MIN, Math.min(FLOW_ZOOM_MAX, Number.isFinite(+view.zoom) ? +view.zoom : state.flowView.zoom))
  }
  applyFlowView()
  if (immediate) saveFlowViewNow()
  else scheduleFlowViewSave()
}

function flowClientToWorld(clientX, clientY) {
  const scene = $('#flowScene')
  if (!scene) return { x: 0, y: 0 }
  const r = scene.getBoundingClientRect()
  return {
    x: (clientX - r.left - state.flowView.x) / state.flowView.zoom,
    y: (clientY - r.top - state.flowView.y) / state.flowView.zoom
  }
}

function flowVisibleCenter() {
  const scene = $('#flowScene')
  if (!scene) return { x: 200, y: 160 }
  const r = scene.getBoundingClientRect()
  return flowClientToWorld(r.left + r.width / 2, r.top + r.height / 2)
}

function flowFindNodeSpot(w = 244, h = 230) {
  const center = flowVisibleCenter()
  const sx = center.x - w / 2
  const sy = center.y - h / 2
  const rects = state.flow.nodes.map(n => {
    const el = document.querySelector(`#flowNodes .fnode[data-id="${cssEsc(n.id)}"]`)
    return { x: n.x, y: n.y, w: el ? el.offsetWidth : 244, h: el ? el.offsetHeight : 222 }
  })
  const gap = 28
  const overlaps = (x, y) => {
    for (const r of rects) {
      if (x < r.x + r.w + gap && x + w + gap > r.x && y < r.y + r.h + gap && y + h + gap > r.y) return true
    }
    return false
  }
  let best = null, bestD = Infinity
  for (let i = -4; i <= 4; i++) {
    for (let j = -4; j <= 4; j++) {
      const x = Math.round(sx + i * 300)
      const y = Math.round(sy + j * 266)
      const d = i * i + j * j
      if (d < bestD && !overlaps(x, y)) {
        best = { x, y }
        bestD = d
      }
    }
  }
  if (best) return best
  const maxX = rects.reduce((m, r) => Math.max(m, r.x + r.w), 0)
  return { x: Math.round(maxX + 80), y: Math.round(sy) }
}

function zoomFlowAt(clientX, clientY, factor) {
  const scene = $('#flowScene')
  if (!scene) return
  const r = scene.getBoundingClientRect()
  const sx = clientX - r.left
  const sy = clientY - r.top
  const old = state.flowView.zoom
  const zoom = Math.max(FLOW_ZOOM_MIN, Math.min(FLOW_ZOOM_MAX, old * factor))
  if (zoom === old) return
  const wx = (sx - state.flowView.x) / old
  const wy = (sy - state.flowView.y) / old
  setFlowView({ x: sx - wx * zoom, y: sy - wy * zoom, zoom })
}

function zoomFlowBy(factor) {
  const scene = $('#flowScene')
  if (!scene) return
  const r = scene.getBoundingClientRect()
  zoomFlowAt(r.left + r.width / 2, r.top + r.height / 2, factor)
}

function resetFlowZoom() {
  const scene = $('#flowScene')
  if (!scene) return
  const r = scene.getBoundingClientRect()
  zoomFlowAt(r.left + r.width / 2, r.top + r.height / 2, 1 / (state.flowView.zoom || 1))
}

function fitFlowView() {
  const scene = $('#flowScene')
  if (!scene || !state.flowOpen) return
  if (!state.flow.nodes.length) {
    setFlowView({ x: 0, y: 0, zoom: 1 }, true)
    return
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const n of state.flow.nodes) {
    const el = document.querySelector(`#flowNodes .fnode[data-id="${cssEsc(n.id)}"]`)
    const w = el ? el.offsetWidth : 240
    const h = el ? el.offsetHeight : 180
    minX = Math.min(minX, n.x)
    minY = Math.min(minY, n.y)
    maxX = Math.max(maxX, n.x + w)
    maxY = Math.max(maxY, n.y + h)
  }
  if (!Number.isFinite(minX)) return
  const vw = scene.clientWidth
  const vh = scene.clientHeight
  if (vw < 20 || vh < 20) return
  const pad = 64
  const bw = Math.max(1, maxX - minX)
  const bh = Math.max(1, maxY - minY)
  const zoom = Math.max(FLOW_ZOOM_MIN, Math.min(1, (vw - pad * 2) / bw, (vh - pad * 2) / bh))
  const x = (vw - bw * zoom) / 2 - minX * zoom
  const y = (vh - bh * zoom) / 2 - minY * zoom
  setFlowView({ x, y, zoom }, true)
}

function flowSnapshotsEqual(a, b) {
  try { return JSON.stringify(a) === JSON.stringify(b) } catch { return false }
}

function captureFlowSnapshot() {
  return {
    nodes: JSON.parse(JSON.stringify(state.flow.nodes || [])),
    edges: JSON.parse(JSON.stringify(state.flow.edges || []))
  }
}

function restoreFlowSnapshot(snap) {
  if (!snap) return
  state.flow.nodes = JSON.parse(JSON.stringify(snap.nodes || []))
  state.flow.edges = JSON.parse(JSON.stringify(snap.edges || []))
  flowPruneSelection()
  renderFlowList()
  if (state.flowOpen) renderCanvas()
  updateFlowButtons()
  scheduleFlowSave()
}

function pushUndoSnapshot(snap) {
  state.flowUndo.push(snap)
  if (state.flowUndo.length > 60) state.flowUndo.shift()
  state.flowRedo = []
  updateFlowHud()
}

function beginFlowEdit() {
  if (!state.flowEditSnapshot) {
    state.flowEditSnapshot = captureFlowSnapshot()
    updateFlowHud()
  }
}

function commitFlowEdit() {
  if (!state.flowEditSnapshot) return false
  const before = state.flowEditSnapshot
  state.flowEditSnapshot = null
  if (flowSnapshotsEqual(before, captureFlowSnapshot())) { updateFlowHud(); return false }
  pushUndoSnapshot(before)
  return true
}

function pushFlowUndo() {
  commitFlowEdit()
  pushUndoSnapshot(captureFlowSnapshot())
}

function clearFlowHistory() {
  state.flowUndo = []
  state.flowRedo = []
  state.flowEditSnapshot = null
  updateFlowHud()
}

function undoFlowAction() {
  if (state.flowRunning) return
  commitFlowEdit()
  if (!state.flowUndo.length) return
  const snap = state.flowUndo.pop()
  state.flowRedo.push(captureFlowSnapshot())
  if (state.flowRedo.length > 60) state.flowRedo.shift()
  restoreFlowSnapshot(snap)
  updateFlowHud()
}

function redoFlowAction() {
  if (state.flowRunning) return
  if (!state.flowRedo.length) return
  const snap = state.flowRedo.pop()
  state.flowUndo.push(captureFlowSnapshot())
  if (state.flowUndo.length > 60) state.flowUndo.shift()
  restoreFlowSnapshot(snap)
  updateFlowHud()
}

function flowSelectedNodes() {
  return state.flow.nodes.filter(n => state.flowSelected.has(n.id))
}

function flowPruneSelection() {
  const ids = new Set(state.flow.nodes.map(n => n.id))
  for (const id of [...state.flowSelected]) if (!ids.has(id)) state.flowSelected.delete(id)
}

function flowUpdateSelectionDom() {
  $$('#flowNodes .fnode').forEach(el => {
    el.classList.toggle('selected', state.flowSelected.has(el.dataset.id))
  })
  updateFlowHud()
}

function flowSetSelection(ids) {
  state.flowSelected = new Set(ids)
  flowUpdateSelectionDom()
}

function flowClearSelection() {
  if (!state.flowSelected.size) return
  state.flowSelected.clear()
  flowUpdateSelectionDom()
}

function updateFlowHud() {
  const setDisabled = (sel, disabled) => {
    const el = $(sel)
    if (el) el.disabled = !!disabled
  }
  const running = state.flowRunning
  const hasNodes = state.flow.nodes.length > 0
  const hasSel = state.flowSelected.size > 0
  setDisabled('#flowUndo', running || (!state.flowUndo.length && !state.flowEditSnapshot))
  setDisabled('#flowRedo', running || !state.flowRedo.length)
  setDisabled('#flowCopySel', running || !hasSel)
  setDisabled('#flowPaste', running || !(state.flowClipboard && state.flowClipboard.nodes?.length))
  setDisabled('#flowDuplicate', running || !hasSel)
  setDisabled('#flowDeleteSel', running || !hasSel)
  setDisabled('#flowAutoLayout', running || !hasNodes)
  setDisabled('#flowTemplates', running)
  setDisabled('#flowImport', running)
  const sel = $('#flowSelCount')
  if (sel) {
    sel.hidden = !hasSel
    sel.textContent = hasSel ? `已选 ${state.flowSelected.size}` : ''
  }
  const zoom = $('#flowZoomReset')
  if (zoom) zoom.textContent = Math.round(state.flowView.zoom * 100) + '%'
}

function normalizeFlow(raw) {
  const nodes = Array.isArray(raw?.nodes) ? raw.nodes.filter(n => n && n.id).map(n => {
    const status = n.status === 'running'
      ? 'idle'
      : (['idle', 'done', 'error', 'skipped', 'stopped'].includes(n.status) ? n.status : 'idle')
    const type = ['agent', 'branch', 'approval', 'subflow'].includes(n.type) ? n.type : 'agent'
    return {
      id: String(n.id),
      title: String(n.title || ''),
      prompt: String(n.prompt || ''),
      agentId: String(n.agentId || ''),
      providerId: String(n.providerId || ''),
      model: String(n.model || ''),
      permission: FLOW_PERMISSION[n.permission] ? n.permission : '',
      type,
      branchMode: n.branchMode === 'manual' ? 'manual' : 'ai',
      subflowId: String(n.subflowId || ''),
      outputMode: ['full', 'summary', 'files', 'none'].includes(n.outputMode) ? n.outputMode : 'full',
      allowEdit: n.allowEdit !== false,
      x: Number.isFinite(+n.x) ? +n.x : 60,
      y: Number.isFinite(+n.y) ? +n.y : 60,
      w: Number.isFinite(+n.w) && +n.w > 0 ? Math.max(FLOW_NODE_MIN_W, Math.min(FLOW_NODE_MAX_W, +n.w)) : FLOW_NODE_W,
      h: Number.isFinite(+n.h) && +n.h > 0 ? Math.max(FLOW_NODE_MIN_H, Math.min(FLOW_NODE_MAX_H, +n.h)) : 0,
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
      maxSteps: flowInt(n.maxSteps, 0, 100, 0),
      maxCalls: flowInt(n.maxCalls, 0, 1000000, 0),
      maxTokens: flowInt(n.maxTokens, 0, 1e12, 0),
      maxCost: Number.isFinite(+n.maxCost) && +n.maxCost > 0 ? +n.maxCost : 0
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
      providerId: n.providerId || '',
      model: n.model || '',
      permission: FLOW_PERMISSION[n.permission] ? n.permission : '',
      type: n.type || 'agent',
      branchMode: n.branchMode === 'manual' ? 'manual' : 'ai',
      subflowId: n.subflowId || '',
      outputMode: n.outputMode || 'full',
      allowEdit: n.allowEdit !== false,
      x: Math.round(n.x),
      y: Math.round(n.y),
      w: Math.round(flowNodeWidth(n)),
      h: n.h > 0 ? Math.round(flowNodeHeight(n)) : 0,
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
      maxSteps: Number.isFinite(+n.maxSteps) ? +n.maxSteps : 0,
      maxCalls: Number.isFinite(+n.maxCalls) ? +n.maxCalls : 0,
      maxTokens: Number.isFinite(+n.maxTokens) ? +n.maxTokens : 0,
      maxCost: Number.isFinite(+n.maxCost) ? +n.maxCost : 0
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

function notifyActiveCanvas() {
  const id = state.flow?.id || ''
  if (!id) return
  try {
    const p = window.hub?.setActiveCanvas?.(id)
    if (p && typeof p.catch === 'function') p.catch(() => {})
  } catch {}
}

/** 主进程/AI 改了画布，或主进程准备运行另一张画布时，把界面同步过去。 */
function adoptFlowSnapshot(raw) {
  if (!raw || !raw.id) return false
  const id = String(raw.id)
  const changed = state.flow?.id !== id
  if (changed) {
    if (state.flow?.id) saveFlowViewNow()
    state.flowSelected = new Set()
    state.flowEditSnapshot = null
    state.flowUndo = []
    state.flowRedo = []
    state.flowRuns = []
    state.selectedRunId = ''
    state.currentRun = null
    const savedView = readFlowView(id)
    state.flowView = savedView || { x: 0, y: 0, zoom: 1 }
    state.flowViewNeedsFit = !savedView && Array.isArray(raw.nodes) && raw.nodes.length > 0
  }
  state.flow = normalizeFlow(raw)
  if (!changed) {
    const ids = new Set(state.flow.nodes.map(n => n.id))
    state.flowSelected = new Set([...state.flowSelected].filter(x => ids.has(x)))
    state.flowUndo = []
    state.flowRedo = []
    state.flowEditSnapshot = null
  }
  if (flowSaveTimer) { clearTimeout(flowSaveTimer); flowSaveTimer = null }
  rememberFlow(id)
  syncActiveFlowSummary()
  const summary = {
    id,
    name: state.flow.name,
    workspaceId: state.flow.workspaceId,
    nodeCount: state.flow.nodes.length,
    edgeCount: state.flow.edges.length,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt
  }
  const idx = state.flows.findIndex(f => f.id === id)
  if (idx >= 0) state.flows[idx] = { ...state.flows[idx], ...summary }
  else state.flows.unshift(summary)
  notifyActiveCanvas()
  renderFlowList()
  updateFlowButtons()
  updateFlowHud()
  renderFlowRunDetail()
  if (state.flowOpen) {
    renderCanvas()
    renderFlowAsk()
    if (state.flowViewNeedsFit) {
      fitFlowView()
      state.flowViewNeedsFit = false
    }
  }
  return true
}

/** 读取某个画布；成功返回 true */
async function loadFlow(id) {
  if (state.flow?.id && state.flow.id !== id) saveFlowViewNow()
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
  state.flowSelected = new Set()
  state.flowEditSnapshot = null
  state.flowUndo = []
  state.flowRedo = []
  const savedView = readFlowView(id)
  state.flowView = savedView || { x: 0, y: 0, zoom: 1 }
  state.flowViewNeedsFit = !savedView && state.flow.nodes.length > 0
  rememberFlow(state.flow.id)
  notifyActiveCanvas()
  syncActiveFlowSummary()
  renderFlowList()
  updateFlowButtons()
  updateFlowHud()
  renderFlowRunDetail()
  if (state.flowOpen) {
    renderCanvas()
    if (state.flowViewNeedsFit) {
      fitFlowView()
      state.flowViewNeedsFit = false
    }
  }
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
  state.flowSelected = new Set()
  state.flowEditSnapshot = null
  state.flowUndo = []
  state.flowRedo = []
  state.flowView = { x: 0, y: 0, zoom: 1 }
  state.flowViewNeedsFit = false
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

function nextFlowName() {
  const used = new Set(state.flows.map(f => String(f.name || '')))
  const base = '工作流画布'
  if (!used.has(base)) return base
  for (let i = 2; i < 10000; i++) {
    const n = `${base} ${i}`
    if (!used.has(n)) return n
  }
  return `${base} ${Date.now().toString(36)}`
}

function openFlowNameModal(opts = {}) {
  const mode = opts.mode === 'rename' ? 'rename' : 'new'
  if (state.flowRunning) {
    toast(mode === 'rename' ? '工作流运行中，先停止或等它结束再改画布名' : '工作流运行中，先停止或等它结束再新建画布')
    return
  }
  closeAllModals()
  state.flowNameDialog = { mode, id: String(opts.id || '') }
  $('#flowNameTitle').textContent = mode === 'rename' ? '重命名画布' : '新建画布'
  $('#flowNameHint').textContent = mode === 'rename'
    ? '改名会同步显示在左侧列表和画布顶部。'
    : '新画布会立刻打开，已有画布不会被改动。'
  $('#flowNameOk').textContent = mode === 'rename' ? '改名' : '创建'
  const input = $('#flowNameInput')
  input.value = mode === 'rename' ? String(opts.name || '') : nextFlowName()
  $('#modalFlowName').hidden = false
  setTimeout(() => { input.focus(); input.select() }, 0)
}

function createFlow() {
  openFlowNameModal({ mode: 'new' })
}

function renameFlow(id) {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再改画布名')
  const f = state.flows.find(x => x.id === id)
  if (!f) return
  openFlowNameModal({ mode: 'rename', id, name: f.name })
}

async function submitFlowName() {
  const dlg = state.flowNameDialog
  if (!dlg) return
  const input = $('#flowNameInput')
  const name = String(input.value || '').trim()
  if (!name) {
    toast('画布名不能为空')
    input.focus()
    return
  }
  const btn = $('#flowNameOk')
  if (btn.disabled) return
  if (dlg.mode === 'rename') {
    const f = state.flows.find(x => x.id === dlg.id)
    if (!f) return closeAllModals()
    if (name === f.name) return closeAllModals()
    if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再改画布名')
    btn.disabled = true
    let r
    try { r = await window.hub.flowRename(dlg.id, name) } catch (err) { r = { ok: false, error: err?.message || String(err) } }
    btn.disabled = false
    if (!r?.ok) return toast('改名失败：' + (r?.error || '未知原因'))
    const renamed = r.canvas?.name || name
    state.flows = Array.isArray(r.canvases) ? r.canvases : state.flows
    if (state.flow.id === dlg.id) {
      state.flow.name = renamed
      scheduleFlowSave()
    }
    closeAllModals()
    renderFlowList()
    updateFlowButtons()
    if (state.flowOpen) renderCanvas()
    toast(`已改名为「${renamed}」`)
    return
  }

  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再新建画布')
  btn.disabled = true
  try {
    await saveFlowNow()
    let r
    try { r = await window.hub.flowCreate({ name }) } catch (err) { r = { ok: false, error: err?.message || String(err) } }
    if (!r?.ok) return toast('新建画布失败：' + (r?.error || '未知原因'))
    state.flows = Array.isArray(r.canvases) ? r.canvases : state.flows
    await loadFlow(r.canvas.id)
    closeAllModals()
    openCanvas()
    toast(`已新建画布「${r.canvas.name}」`)
  } finally {
    btn.disabled = false
  }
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
  try { localStorage.removeItem(flowViewKey(id)) } catch {}
  if (flowViewSavePending && flowViewSavePending.id === id) {
    if (flowViewSaveTimer) { clearTimeout(flowViewSaveTimer); flowViewSaveTimer = null }
    flowViewSavePending = null
  }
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
  notifyActiveCanvas()
  renderFlowList()
  renderCanvas()
  applyFlowView()
  if (state.flowViewNeedsFit && state.flow.nodes.length) {
    fitFlowView()
    state.flowViewNeedsFit = false
  }
  renderFlowAsk()
  if (state.flowRunsOpen) loadFlowRuns()
}

function closeCanvas() {
  saveFlowViewNow()
  state.flowSpaceHeld = false
  const scene = $('#flowScene')
  if (scene) scene.classList.remove('flow-pan-ready', 'flow-panning', 'flow-drop-ready')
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
  updateFlowHud()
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

function fmtTokenCount(v) {
  const n = Math.max(0, Number(v) || 0)
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B'
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M'
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k'
  return String(Math.round(n))
}

function fmtCost(v) {
  const n = Math.max(0, Number(v) || 0)
  if (!n) return '¥0'
  if (n < 0.0001) return '¥' + n.toFixed(6)
  if (n < 0.01) return '¥' + n.toFixed(4)
  return '¥' + n.toFixed(2)
}

function fmtUsageShort(u) {
  if (!u) return ''
  const parts = []
  if (u.llmCalls) parts.push(`模型 ${u.llmCalls} 次`)
  if (u.imageCalls) parts.push(`绘图 ${u.imageCalls} 张`)
  if (u.totalTokens) parts.push(`${fmtTokenCount(u.totalTokens)} tokens`)
  if (u.cost) parts.push(fmtCost(u.cost))
  if (u.missingUsage) parts.push('未返回 usage')
  if (u.estimated) parts.push('估算')
  if (u.priceMissing) parts.push('未配置单价')
  return parts.join(' · ')
}

function flowProviderList() {
  return Array.isArray(state.cfg?.providers) ? state.cfg.providers : []
}

function flowAgentCfg(agentId) {
  return (Array.isArray(state.cfg?.agents) ? state.cfg.agents : []).find(a => a.id === agentId) || null
}

function flowProviderForNode(n) {
  const providers = flowProviderList()
  if (n.providerId) return providers.find(p => p.id === n.providerId) || null
  const agent = flowAgentCfg(n.agentId)
  return providers.find(p => p.id === agent?.providerId) || null
}

function flowCostSummary(n) {
  const type = ['agent', 'branch', 'approval', 'subflow'].includes(n.type) ? n.type : 'agent'
  const usesModel = type === 'agent' || (type === 'branch' && n.branchMode !== 'manual')
  const usesPermission = usesModel || type === 'subflow'
  const parts = []
  if (usesPermission) {
    if (type === 'subflow') {
      parts.push(n.permission ? '权限上限 ' + FLOW_PERMISSION[n.permission] : '权限上限不收紧')
    } else {
      const agent = flowAgentCfg(n.agentId)
      const basePerm = FLOW_PERMISSION[agent?.permission] ? agent.permission : 'standard'
      if (agent && n.permission && FLOW_PERMISSION_RANK[n.permission] > FLOW_PERMISSION_RANK[basePerm]) {
        parts.push('权限 ' + FLOW_PERMISSION[basePerm] + '（成员限制）')
      } else if (n.permission) {
        parts.push('权限 ' + FLOW_PERMISSION[n.permission])
      } else {
        parts.push('权限跟随成员')
      }
    }
  }
  if (usesModel) {
    const agent = flowAgentCfg(n.agentId)
    const prov = n.providerId ? flowProviderList().find(p => p.id === n.providerId) : null
    if (n.providerId) parts.push('通道 ' + (prov ? (prov.name || '未命名通道') : '已失效'))
    if (n.model) parts.push('模型 ' + n.model)
    else if (n.providerId) parts.push('模型 ' + ((prov && prov.models && prov.models[0]) || '跟随通道'))
    else parts.push('模型 ' + (agent?.model || '跟随成员'))
  }
  if (n.maxCalls > 0) parts.push('调用≤' + n.maxCalls)
  if (n.maxTokens > 0) parts.push('token≤' + fmtTokenCount(n.maxTokens))
  if (n.maxCost > 0) parts.push('费用≤' + fmtCost(n.maxCost))
  return '权限与成本 · ' + (parts.length ? parts.join(' / ') : '不限')
}

function flowRefreshCostSummary(el, n) {
  const s = el?.querySelector ? el.querySelector('.fcost summary') : null
  if (s) s.textContent = flowCostSummary(n)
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
  const nodeW = flowNodeWidth(n)
  const nodeH = flowNodeHeight(n)
  const nodeSize = nodeH ? `width:${nodeW}px;height:${nodeH}px;` : `width:${nodeW}px;`
  const onError = ['stop', 'retry', 'skip'].includes(n.onError) ? n.onError : 'stop'
  const retries = Number.isFinite(+n.retries) ? +n.retries : 1
  const timeoutSec = Number.isFinite(+n.timeoutSec) ? +n.timeoutSec : 0
  const maxSteps = Number.isFinite(+n.maxSteps) ? +n.maxSteps : 0
  const retryDis = state.flowRunning || onError !== 'retry' ? 'disabled' : ''

  const usesModel = usesAgent
  const usesPermission = usesAgent || type === 'subflow'
  const maxCalls = Number.isFinite(+n.maxCalls) ? +n.maxCalls : 0
  const maxTokens = Number.isFinite(+n.maxTokens) ? +n.maxTokens : 0
  const maxCost = Number.isFinite(+n.maxCost) ? +n.maxCost : 0
  const providerList = flowProviderList()
  const agentCfg = flowAgentCfg(n.agentId)
  const selectedProvider = n.providerId ? providerList.find(p => p.id === n.providerId) : null
  const invalidProvider = !!(n.providerId && !selectedProvider)
  const providerOpts = '<option value="">跟随成员</option>' + providerList.map(p =>
    `<option value="${esc(p.id)}" ${p.id === n.providerId ? 'selected' : ''}>${esc(p.name || '未命名通道')}</option>`
  ).join('') + (invalidProvider ? `<option value="${esc(n.providerId)}" selected>（已失效）</option>` : '')
  const blankPermission = type === 'subflow' ? '不额外收紧' : '跟随成员'
  const agentPermission = FLOW_PERMISSION[agentCfg?.permission] ? agentCfg.permission : 'standard'
  const allowedPermissions = Object.keys(FLOW_PERMISSION).filter(k =>
    type === 'subflow' || !agentCfg || FLOW_PERMISSION_RANK[k] <= FLOW_PERMISSION_RANK[agentPermission]
  )
  let permissionOpts = `<option value="">${blankPermission}</option>` + allowedPermissions.map(k =>
    `<option value="${k}" ${n.permission === k ? 'selected' : ''}>${FLOW_PERMISSION[k]}</option>`
  ).join('')
  if (usesModel && n.permission && !allowedPermissions.includes(n.permission)) {
    permissionOpts += `<option value="${n.permission}" selected>${FLOW_PERMISSION[n.permission]}（受成员限制）</option>`
  }
  const suggestProvider = n.providerId ? selectedProvider : flowProviderList().find(p => p.id === agentCfg?.providerId)
  const modelSuggestions = usesModel ? [...new Set([
    ...((suggestProvider && suggestProvider.models) || []),
    ...(!n.providerId && agentCfg?.model ? [agentCfg.model] : []),
    ...(n.model ? [n.model] : [])
  ].map(x => String(x || '').trim()).filter(Boolean))] : []
  const modelListId = 'flow-models-' + n.id
  const modelList = modelSuggestions.length
    ? `<datalist id="${esc(modelListId)}">${modelSuggestions.map(m => `<option value="${esc(m)}"></option>`).join('')}</datalist>`
    : ''
  const defaultModel = n.providerId ? ((suggestProvider && suggestProvider.models && suggestProvider.models[0]) || '') : (agentCfg?.model || '')
  const modelPlaceholder = n.providerId
    ? (defaultModel ? '默认：' + defaultModel : '填模型名')
    : (defaultModel ? '跟随成员：' + defaultModel : '填模型名')
  const costHint = type === 'subflow'
    ? '权限和额度作用于整个子流程（含嵌套）；权限只能收紧内部节点的权限，达到上限时子流程停止。'
    : '节点权限只能收紧成员权限；调用上限按模型请求次数计（重试也计入）；Token/费用上限包含本节点的模型与绘图调用。费用按设置里填的模型单价估算。'

  return `<div class="fnode${state.flowSelected.has(n.id) ? ' selected' : ''}" data-id="${esc(n.id)}" data-type="${esc(type)}" data-status="${esc(n.status || 'idle')}" style="left:${n.x}px;top:${n.y}px;${nodeSize}">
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
      ${usesPermission ? `<details class="fadv fcost">
        <summary>${esc(flowCostSummary(n))}</summary>
        <div class="fadv-grid">
          ${usesModel ? `
            <label><span>通道</span><select class="fprovider" ${dis}>${providerOpts}</select></label>
            <label><span>模型</span><input class="fmodel" list="${esc(modelListId)}" value="${esc(n.model || '')}" placeholder="${esc(modelPlaceholder)}" ${dis}></label>
          ` : ''}
          <label><span>权限上限</span><select class="fpermission" title="只能收紧，不能超过成员权限" ${dis}>${permissionOpts}</select></label>
          <label><span>调用上限</span><input class="fmaxcalls" type="number" min="0" max="1000000" value="${maxCalls}" placeholder="0=不限" title="模型请求次数上限，重试也计入" ${dis}></label>
          <label><span>Token 上限</span><input class="fmaxtokens" type="number" min="0" max="1000000000000" value="${maxTokens}" placeholder="0=不限" title="本节点输入+输出 token 上限，0=不限" ${dis}></label>
          <label><span>费用上限</span><input class="fmaxcost" type="number" min="0" step="0.01" value="${maxCost}" placeholder="0=不限" title="本节点估算费用上限（元），0=不限" ${dis}></label>
        </div>
        ${modelList}
        <div class="fhint">${esc(costHint)}</div>
      </details>` : ''}
      <div class="fout ${outClass}" ${out ? '' : 'hidden'}>${esc(out)}</div>
    </div>
    <span class="fport in" title="输入"></span>
    <span class="fport out" title="拖到另一个节点建立通路"></span>
    <span class="fresize" title="拖动右下角调整节点大小"></span>
  </div>`
}

function resizeFlowStage() {
  const stage = $('#flowStage')
  if (!stage) return
  const maxX = state.flow.nodes.reduce((m, n) => Math.max(m, n.x + flowNodeWidth(n)), 0)
  const maxY = state.flow.nodes.reduce((m, n) => {
    const el = document.querySelector(`#flowNodes .fnode[data-id="${cssEsc(n.id)}"]`)
    const h = el ? el.offsetHeight : (flowNodeHeight(n) || 400)
    return Math.max(m, n.y + h)
  }, 0)
  stage.style.width = Math.min(40000, Math.max(FLOW_STAGE_W, maxX + 2000)) + 'px'
  stage.style.height = Math.min(30000, Math.max(FLOW_STAGE_H, maxY + 2000)) + 'px'
}

function renderCanvas() {
  if (!state.flowOpen) return
  const box = $('#flowNodes')
  if (!box) return
  resizeFlowStage()
  box.innerHTML = state.flow.nodes.length
    ? state.flow.nodes.map(flowNodeHtml).join('')
    : '<div class="flow-empty">还没有节点：点上方「＋ 节点」，或把左侧成员直接拖进来；也可以从「模板库」开始</div>'
  resizeFlowStage()
  drawFlowEdges()
  applyFlowView()
  updateFlowButtons()
  updateFlowHud()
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
  const defs = `<defs><marker id="flowArrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor"></path></marker></defs>`
  const paths = state.flow.edges.map((ed, i) => {
    const a = stage.querySelector(`.fnode[data-id="${cssEsc(ed.from)}"]`)
    const b = stage.querySelector(`.fnode[data-id="${cssEsc(ed.to)}"]`)
    if (!a || !b) return ''
    const ap = a.querySelector('.fport.out'), bp = b.querySelector('.fport.in')
    if (!ap || !bp) return ''
    const ar = ap.getBoundingClientRect(), br = bp.getBoundingClientRect()
    const p1 = flowClientToWorld(ar.left + ar.width / 2, ar.top + ar.height / 2)
    const p2 = flowClientToWorld(br.left + br.width / 2, br.top + br.height / 2)
    const x1 = p1.x, y1 = p1.y, x2 = p2.x, y2 = p2.y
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

function makeFlowNode(overrides = {}) {
  return {
    id: overrides.id || flowUid('n'),
    title: overrides.title ?? '节点',
    prompt: overrides.prompt ?? '',
    agentId: overrides.agentId ?? state.roster[0]?.id ?? '',
    providerId: overrides.providerId ?? '',
    model: overrides.model ?? '',
    permission: FLOW_PERMISSION[overrides.permission] ? overrides.permission : '',
    type: overrides.type ?? 'agent',
    branchMode: overrides.branchMode ?? 'ai',
    subflowId: overrides.subflowId ?? '',
    outputMode: overrides.outputMode ?? 'full',
    allowEdit: overrides.allowEdit ?? true,
    x: overrides.x ?? 60,
    y: overrides.y ?? 60,
    w: overrides.w ?? FLOW_NODE_W,
    h: overrides.h ?? 0,
    status: 'idle', output: '', pass: '', error: '',
    attempts: 0, elapsedMs: 0, attempt: 0,
    branchTarget: '', branchTitle: '', cascade: false,
    onError: overrides.onError ?? 'stop',
    retries: overrides.retries ?? 1,
    timeoutSec: overrides.timeoutSec ?? 0,
    maxSteps: overrides.maxSteps ?? 0,
    maxCalls: overrides.maxCalls ?? 0,
    maxTokens: overrides.maxTokens ?? 0,
    maxCost: overrides.maxCost ?? 0
  }
}

function addFlowNode() {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再改')
  pushFlowUndo()
  const i = state.flow.nodes.length
  const spot = flowFindNodeSpot()
  const node = makeFlowNode({
    title: '节点 ' + (i + 1),
    agentId: state.roster[0]?.id || '',
    x: spot.x,
    y: spot.y
  })
  state.flow.nodes.push(node)
  state.flowSelected = new Set([node.id])
  renderFlowList()
  if (state.flowOpen) renderCanvas()
  updateFlowButtons()
  scheduleFlowSave()
}

function flowDeleteNodes(ids) {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再改')
  const del = new Set(ids)
  const existing = state.flow.nodes.filter(n => del.has(n.id))
  if (!existing.length) return false
  pushFlowUndo()

  const affected = new Set()
  const branchSources = new Set()
  for (const n of existing) {
    for (const id of flowDescendants(n.id)) affected.add(id)
    for (const src of flowBranchSourcesOf(n.id)) branchSources.add(src.id)
  }
  for (const srcId of branchSources) {
    for (const id of flowDescendants(srcId)) affected.add(id)
  }

  state.flow.nodes = state.flow.nodes.filter(n => !del.has(n.id))
  state.flow.edges = state.flow.edges.filter(e => !del.has(e.from) && !del.has(e.to))
  for (const id of del) state.flowSelected.delete(id)
  flowPruneSelection()

  clearFlowResults(affected)
  renderFlowList()
  if (state.flowOpen) renderCanvas()
  updateFlowButtons()
  scheduleFlowSave()
  return true
}

function deleteFlowNode(id) {
  return flowDeleteNodes([id])
}

function flowMakeClipboard() {
  const selected = flowSelectedNodes()
  if (!selected.length) return null
  const ids = new Set(selected.map(n => n.id))
  let minX = Infinity, minY = Infinity
  const nodes = selected.map(n => {
    minX = Math.min(minX, n.x)
    minY = Math.min(minY, n.y)
    const c = JSON.parse(JSON.stringify(n))
    flowNodeClear(c)
    return c
  })
  return {
    nodes,
    edges: state.flow.edges.filter(e => ids.has(e.from) && ids.has(e.to)).map(e => ({ ...e })),
    flowId: state.flow.id,
    pasteCount: 0,
    minX: Number.isFinite(minX) ? minX : 0,
    minY: Number.isFinite(minY) ? minY : 0
  }
}

function flowPasteClip(clip, notify = true) {
  if (state.flowRunning) return false
  if (!clip || !Array.isArray(clip.nodes) || !clip.nodes.length) return false
  pushFlowUndo()

  const sameFlow = clip.flowId === state.flow.id
  const center = sameFlow ? null : flowVisibleCenter()
  const offset = 40 * ((clip.pasteCount || 0) + 1)
  const idMap = new Map()
  const newIds = []

  for (const src of clip.nodes) {
    const n = JSON.parse(JSON.stringify(src))
    const id = flowUid('n')
    idMap.set(src.id, id)
    n.id = id
    flowNodeClear(n)
    if (sameFlow) {
      n.x = Math.round(src.x + offset)
      n.y = Math.round(src.y + offset)
    } else {
      n.x = Math.round(center.x - 120 + (src.x - clip.minX) + offset)
      n.y = Math.round(center.y - 90 + (src.y - clip.minY) + offset)
    }
    state.flow.nodes.push(n)
    newIds.push(id)
  }
  for (const edge of clip.edges || []) {
    const from = idMap.get(edge.from)
    const to = idMap.get(edge.to)
    if (from && to) state.flow.edges.push({ from, to })
  }
  clip.pasteCount = (clip.pasteCount || 0) + 1
  state.flowSelected = new Set(newIds)

  renderFlowList()
  if (state.flowOpen) renderCanvas()
  updateFlowButtons()
  scheduleFlowSave()
  if (notify) toast(`已粘贴 ${newIds.length} 个节点`)
  return true
}

function flowCopySelection() {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再改')
  commitFlowEdit()
  const clip = flowMakeClipboard()
  if (!clip) return toast('先选中要复制的节点')
  state.flowClipboard = clip
  updateFlowHud()
  toast(`已复制 ${clip.nodes.length} 个节点`)
}

function flowPasteClipboard() {
  return flowPasteClip(state.flowClipboard)
}

function flowDuplicateSelection() {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再改')
  commitFlowEdit()
  const clip = flowMakeClipboard()
  if (!clip) return toast('先选中要复制的节点')
  clip.flowId = state.flow.id
  const ok = flowPasteClip(clip, false)
  if (ok) toast(`已创建 ${clip.nodes.length} 个副本`)
  return ok
}

function flowDeleteSelection() {
  if (!state.flowSelected.size) return false
  return flowDeleteNodes([...state.flowSelected])
}

function flowSelectAll() {
  flowSetSelection(state.flow.nodes.map(n => n.id))
}

// 自动布局：先按最长的前驱链分列，再按父节点纵向重心排序，最后把独立连通块上下排开。
function autoLayoutFlow() {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再整理')
  if (!state.flow.nodes.length) return toast('画布上还没有节点')
  pushFlowUndo()

  const nodes = state.flow.nodes
  const nodeById = new Map(nodes.map(n => [n.id, n]))
  const heights = new Map()
  const widths = new Map()
  for (const n of nodes) {
    const el = document.querySelector(`#flowNodes .fnode[data-id="${cssEsc(n.id)}"]`)
    heights.set(n.id, el ? Math.max(110, el.offsetHeight) : (flowNodeHeight(n) || 170))
    widths.set(n.id, el ? Math.max(FLOW_NODE_MIN_W, el.offsetWidth) : flowNodeWidth(n))
  }
  const adjacency = new Map(nodes.map(n => [n.id, new Set()]))
  for (const e of state.flow.edges) {
    if (adjacency.has(e.from) && adjacency.has(e.to)) {
      adjacency.get(e.from).add(e.to)
      adjacency.get(e.to).add(e.from)
    }
  }

  const seen = new Set()
  const components = []
  for (const n of nodes) {
    if (seen.has(n.id)) continue
    const stack = [n.id]
    const comp = []
    seen.add(n.id)
    while (stack.length) {
      const id = stack.pop()
      comp.push(id)
      for (const nb of adjacency.get(id) || []) {
        if (!seen.has(nb)) {
          seen.add(nb)
          stack.push(nb)
        }
      }
    }
    const minY = Math.min(...comp.map(id => nodeById.get(id).y))
    const minX = Math.min(...comp.map(id => nodeById.get(id).x))
    components.push({ ids: comp, minY, minX })
  }
  components.sort((a, b) => a.minY - b.minY || a.minX - b.minX)

  const nodeWidth = FLOW_NODE_W
  const colGap = 90
  const rowGap = 40
  let cursorY = 80
  let usedCycleFallback = false

  for (const component of components) {
    const compSet = new Set(component.ids)
    const parents = new Map(component.ids.map(id => [id, []]))
    const children = new Map(component.ids.map(id => [id, []]))
    const indegree = new Map(component.ids.map(id => [id, 0]))
    for (const e of state.flow.edges) {
      if (!compSet.has(e.from) || !compSet.has(e.to)) continue
      if (!children.get(e.from).includes(e.to)) {
        children.get(e.from).push(e.to)
        indegree.set(e.to, indegree.get(e.to) + 1)
      }
      if (!parents.get(e.to).includes(e.from)) parents.get(e.to).push(e.from)
    }
    const queue = component.ids.filter(id => indegree.get(id) === 0)
    const topo = []
    while (queue.length) {
      const id = queue.shift()
      topo.push(id)
      for (const child of children.get(id)) {
        indegree.set(child, indegree.get(child) - 1)
        if (indegree.get(child) === 0) queue.push(child)
      }
    }

    if (topo.length !== component.ids.length) {
      // 循环通路：不强行破环，按网格排开，保证仍然可用
      usedCycleFallback = true
      const cols = Math.min(3, Math.max(1, Math.ceil(Math.sqrt(component.ids.length))))
      const ordered = [...component.ids].sort((a, b) => {
        const na = nodeById.get(a), nb = nodeById.get(b)
        return na.y - nb.y || na.x - nb.x
      })
      let y = cursorY
      const maxWidth = Math.max(...component.ids.map(id => widths.get(id) || nodeWidth))
      for (let rowStart = 0; rowStart < ordered.length; rowStart += cols) {
        const row = ordered.slice(rowStart, rowStart + cols)
        const rowHeight = Math.max(...row.map(id => heights.get(id) || 170))
        row.forEach((id, col) => {
          const n = nodeById.get(id)
          n.x = 80 + col * (maxWidth + colGap)
          n.y = y
        })
        y += rowHeight + rowGap
      }
      cursorY = y - rowGap + 90
      continue
    }

    const rank = new Map()
    for (const id of topo) {
      let r = 0
      for (const p of parents.get(id)) r = Math.max(r, (rank.get(p) || 0) + 1)
      rank.set(id, r)
    }
    const groups = new Map()
    for (const id of topo) {
      const r = rank.get(id)
      if (!groups.has(r)) groups.set(r, [])
      groups.get(r).push(id)
    }
    const ranks = [...groups.keys()].sort((a, b) => a - b)
    const colX = new Map()
    let cursorX = 80
    for (const r of ranks) {
      colX.set(r, cursorX)
      const colW = Math.max(...groups.get(r).map(id => widths.get(id) || nodeWidth))
      cursorX += colW + colGap
    }
    const totals = new Map()
    let maxTotal = 0
    for (const r of ranks) {
      const list = groups.get(r)
      const total = list.reduce((sum, id) => sum + (heights.get(id) || 170), 0) + rowGap * Math.max(0, list.length - 1)
      totals.set(r, total)
      maxTotal = Math.max(maxTotal, total)
    }
    const assignedY = new Map()
    for (const r of ranks) {
      const list = groups.get(r)
      const centerOf = (id) => {
        if (assignedY.has(id)) return assignedY.get(id) + (heights.get(id) || 170) / 2
        const n = nodeById.get(id)
        return n.y + (heights.get(id) || 170) / 2
      }
      list.sort((a, b) => {
        const pa = parents.get(a), pb = parents.get(b)
        const ya = pa.length ? pa.reduce((s, p) => s + centerOf(p), 0) / pa.length : centerOf(a)
        const yb = pb.length ? pb.reduce((s, p) => s + centerOf(p), 0) / pb.length : centerOf(b)
        if (ya !== yb) return ya - yb
        const na = nodeById.get(a), nb = nodeById.get(b)
        return na.y - nb.y || na.x - nb.x
      })
      let y = cursorY + (maxTotal - (totals.get(r) || 0)) / 2
      for (const id of list) {
        const n = nodeById.get(id)
        n.x = colX.get(r)
        n.y = Math.round(y)
        assignedY.set(id, n.y)
        y += (heights.get(id) || 170) + rowGap
      }
    }
    cursorY += maxTotal + 90
  }

  for (const n of state.flow.nodes) {
    n.x = Math.max(0, Math.round(n.x))
    n.y = Math.max(0, Math.round(n.y))
  }

  resizeFlowStage()
  renderCanvas()
  renderFlowList()
  updateFlowButtons()
  scheduleFlowSave()
  fitFlowView()
  toast(usedCycleFallback ? '已整理；检测到循环通路，循环部分按网格排开' : '已按通路顺序一键整理')
}

function openShortcutsModal() {
  const modal = $('#modalShortcuts')
  if (modal) modal.hidden = false
}

function flowTemplates() {
  const node = (id, title, prompt, slot, x, y, extra = {}) => ({
    id, title, prompt,
    agentId: typeof slot === 'number' ? '@slot' + slot : '',
    x, y,
    type: 'agent',
    branchMode: 'ai',
    subflowId: '',
    outputMode: 'full',
    allowEdit: true,
    ...extra
  })
  return [
    {
      id: 'relay',
      name: '接力写作',
      desc: '调研 → 起草 → 润色，三个成员接力完成',
      openKey: 'main',
      previewKey: 'main',
      canvases: [{
        key: 'main',
        name: '接力写作',
        nodes: [
          node('r1', '调研', '收集主题相关的关键信息，列出 5 条要点', 0, 80, 80),
          node('r2', '起草', '根据调研要点写出一版完整初稿', 1, 380, 80),
          node('r3', '润色', '润色语言、检查逻辑，给出最终版', 2, 680, 80)
        ],
        edges: [{ from: 'r1', to: 'r2' }, { from: 'r2', to: 'r3' }]
      }]
    },
    {
      id: 'parallel',
      name: '并行调研 → 汇合',
      desc: '三位成员各写一版方案，再由一位成员合并',
      openKey: 'main',
      previewKey: 'main',
      canvases: [{
        key: 'main',
        name: '并行调研 → 汇合',
        nodes: [
          node('p1', '方案 A', '从成本角度提出一版方案', 0, 80, 80),
          node('p2', '方案 B', '从体验角度提出一版方案', 1, 80, 360),
          node('p3', '方案 C', '从风险角度提出一版方案', 2, 80, 640),
          node('p4', '汇合建议', '比较三版方案，合并成一份最终建议', 3, 380, 360)
        ],
        edges: [{ from: 'p1', to: 'p4' }, { from: 'p2', to: 'p4' }, { from: 'p3', to: 'p4' }]
      }]
    },
    {
      id: 'word-report',
      name: 'Word 报告',
      desc: '调研 → 写正文 + 配图 → 生成 Word 文档',
      openKey: 'main',
      previewKey: 'main',
      canvases: [{
        key: 'main',
        name: 'Word 报告',
        nodes: [
          node('wr1', '调研', '围绕用户主题做资料梳理：列出 5~8 条关键信息、3~4 个章节建议和报告标题。不要写完整报告。', 0, 80, 180),
          node('wr2', '写正文', '根据上游调研结果写出报告正文。用【主标题】和【章节】标记，至少 3 个章节；不要生成文件，只输出正文。', 1, 380, 60),
          node('wr3', '配图', '根据主题和调研要点，用 generate_image 生成一张适合报告封面的插图。filename 用 images/word-cover.png；如果同名文件已存在，换一个带序号的名字。生成后用一句话回复实际保存的相对路径。如果当前通道没有图像模型，直接说明原因并结束。', 2, 380, 340, { onError: 'skip' }),
          node('wr4', '交付 Word', '用 write_docx 生成最终 Word 文档。文件保存为 reports/报告.docx；如果同名文件已存在，换一个带日期或序号的名字，不要覆盖用户文件。把上游「写正文」的产出整理成 title 和 blocks（heading/paragraph/bullets/table），标题要正式、段落要完整。先检查上游「配图」给出的图片路径（如果有）在工作区里是否存在；存在就作为报告开头的 image 块并加图注，不存在就不要引用。生成后检查文件存在，并回复文件相对路径、标题和大约字数。', 3, 680, 180)
        ],
        edges: [{ from: 'wr1', to: 'wr2' }, { from: 'wr1', to: 'wr3' }, { from: 'wr2', to: 'wr4' }, { from: 'wr3', to: 'wr4' }]
      }]
    },
    {
      id: 'ppt-deck',
      name: 'PPT 演示',
      desc: '定大纲 → 写要点 + 配图 → 生成 PPT',
      openKey: 'main',
      previewKey: 'main',
      canvases: [{
        key: 'main',
        name: 'PPT 演示',
        nodes: [
          node('dp1', '定大纲', '围绕用户主题列出 5~7 页演示大纲，每页写标题和一句目的，最后给出整套演示的标题。不要生成文件。', 0, 80, 180),
          node('dp2', '写要点', '根据上游大纲写出每页的标题和 3~5 条要点；每页用「## 标题」开头，下面列要点。不要生成文件，只输出文字；如果有可用数据，额外给出一组图表建议（分类和数值）。', 1, 380, 60),
          node('dp3', '封面配图', '用 generate_image 生成一张演示封面图。filename 用 images/ppt-cover.png；如果同名文件已存在，换一个带序号的名字。生成后用一句话回复实际保存的相对路径。如果当前通道没有图像模型，直接说明原因并结束。', 2, 380, 340, { onError: 'skip' }),
          node('dp4', '交付 PPT', '用 write_pptx 生成最终演示文稿。文件保存为 presentations/演示.pptx；如果同名文件已存在，换一个带日期或序号的名字，不要覆盖用户文件。根据上游「写要点」的产出生成 slides：封面用 title 版式并带 subtitle，内容页用 bullets 版式；如果上游「封面配图」给出的图片路径在工作区里存在，把它放到封面或单独图片页。每页必须有 title；如果有数字数据，可以补一页 chart。生成后检查文件存在，并回复相对路径。', 3, 680, 180)
        ],
        edges: [{ from: 'dp1', to: 'dp2' }, { from: 'dp1', to: 'dp3' }, { from: 'dp2', to: 'dp4' }, { from: 'dp3', to: 'dp4' }]
      }]
    },
    {
      id: 'web-site',
      name: '网站工程',
      desc: '定结构 → 写静态页面 → 本地跑起来 → 验收交付',
      openKey: 'main',
      previewKey: 'main',
      canvases: [{
        key: 'main',
        name: '网站工程',
        nodes: [
          node('ws1', '需求与结构', '根据用户需求确定网站目标、页面结构和视觉方向，列出要创建的文件和验收标准。页面文件统一放在 site/ 目录下。', 0, 80, 180),
          node('ws2', '写页面', '在 site/ 目录下创建静态网站文件：index.html、style.css、app.js（按需要增减）。使用现代简洁风格，不依赖外部 CDN。页面要能在浏览器里直接打开。', 1, 380, 180),
          node('ws3', '本地运行', '先用 check_environment 看本机有哪些运行时。然后在 site/ 目录用 run_command background:true 启动本地静态服务器，例如 python -m http.server 5173；端口被占用就换一个。把后台 id、PID 和浏览器可访问的 http://127.0.0.1:端口/ 写进产出；如果日志里是 0.0.0.0，也换成 127.0.0.1。不要在前台运行常驻服务。若没有可用运行时，直接说明。', 2, 680, 180),
          node('ws4', '验收与交付', '确认 site/ 里的文件和预览地址可用：用 run_command 检查 http://127.0.0.1:端口/ 能返回 200，或确认文件齐全。保留后台服务不要停止，把 [打开预览](http://127.0.0.1:端口/) 和文件路径给用户，并说明如何停止服务（让用户点后台进程卡片上的「停止服务」）。', 3, 980, 180)
        ],
        edges: [{ from: 'ws1', to: 'ws2' }, { from: 'ws2', to: 'ws3' }, { from: 'ws3', to: 'ws4' }]
      }]
    },
    {
      id: 'review',
      name: '条件分支 + 人工确认',
      desc: '先判断初稿是否通过，通过后人工确认再定稿',
      openKey: 'main',
      previewKey: 'main',
      canvases: [{
        key: 'main',
        name: '条件分支 + 人工确认',
        nodes: [
          node('v1', '写初稿', '根据主题写一版方案初稿', 0, 80, 220),
          node('v2', '判断是否通过', '根据初稿内容判断：结构完整、论据清楚就选「人工确认」，否则选「返工」。', 1, 380, 220, { type: 'branch' }),
          node('v3', '人工确认', '检查初稿，确认后交给下游定稿', null, 680, 60, { type: 'approval' }),
          node('v4', '定稿', '根据确认后的内容完成最终定稿', 2, 980, 60),
          node('v5', '返工', '给出 3 条具体的返工修改建议', 3, 680, 380)
        ],
        edges: [{ from: 'v1', to: 'v2' }, { from: 'v2', to: 'v3' }, { from: 'v2', to: 'v5' }, { from: 'v3', to: 'v4' }]
      }]
    },
    {
      id: 'subflow',
      name: '子流程示例',
      desc: '父流程调用「资料整理」子流程，再人工确认和定稿',
      openKey: 'main',
      previewKey: 'main',
      canvases: [
        {
          key: 'child',
          name: '子流程：资料整理',
          nodes: [
            node('c1', '整理入口', '把父流程传来的材料整理成结构化要点', 0, 80, 160),
            node('c2', '整理出口', '检查要点并输出一份简洁摘要', 1, 380, 160)
          ],
          edges: [{ from: 'c1', to: 'c2' }]
        },
        {
          key: 'main',
          name: '主流程：调研与定稿',
          nodes: [
            node('m1', '收集材料', '收集与主题相关的原始材料', 2, 80, 180),
            node('m2', '调用资料整理', '请把以下材料整理成结构化要点', null, 380, 180, { type: 'subflow', subflowId: '@canvas:child' }),
            node('m3', '人工确认', '请确认资料整理的结果', null, 680, 180, { type: 'approval' }),
            node('m4', '定稿', '根据确认后的内容写出最终版本', 3, 980, 180)
          ],
          edges: [{ from: 'm1', to: 'm2' }, { from: 'm2', to: 'm3' }, { from: 'm3', to: 'm4' }]
        }
      ]
    },
    {
      id: 'blank',
      name: '空白画布',
      desc: '不预置节点，从空白开始自由搭建',
      openKey: 'main',
      previewKey: 'main',
      canvases: [{ key: 'main', name: '工作流画布', nodes: [], edges: [] }]
    }
  ]
}

function flowTemplatePreviewHeight(n) {
  return n.type === 'branch' ? 170 : 150
}

function flowTemplatePreviewColor(n) {
  if (n.type === 'branch') return 'var(--purple)'
  if (n.type === 'approval') return 'var(--warn)'
  if (n.type === 'subflow') return 'var(--accent)'
  return 'var(--line2)'
}

function flowTemplatePreviewSvg(tpl) {
  const key = tpl.previewKey || tpl.openKey || tpl.canvases[0]?.key
  const canvas = tpl.canvases.find(c => c.key === key) || tpl.canvases[0]
  const nodes = Array.isArray(canvas?.nodes) ? canvas.nodes : []
  if (!nodes.length) {
    return '<svg viewBox="0 0 360 200" aria-hidden="true"><rect x="42" y="48" width="276" height="104" rx="18" fill="none" style="stroke:var(--line2)" stroke-width="4" stroke-dasharray="12 10"/><text x="180" y="111" text-anchor="middle" font-size="22" style="fill:var(--dim);font-family:inherit">空白画布</text></svg>'
  }
  const nodeMap = new Map(nodes.map(n => [n.id, n]))
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const n of nodes) {
    minX = Math.min(minX, n.x)
    minY = Math.min(minY, n.y)
    maxX = Math.max(maxX, n.x + 240)
    maxY = Math.max(maxY, n.y + flowTemplatePreviewHeight(n))
  }
  const pad = 28
  const viewBox = `${minX - pad} ${minY - pad} ${maxX - minX + pad * 2} ${maxY - minY + pad * 2}`

  const edges = (canvas.edges || []).map(e => {
    const a = nodeMap.get(e.from), b = nodeMap.get(e.to)
    if (!a || !b) return ''
    const x1 = a.x + 240, y1 = a.y + flowTemplatePreviewHeight(a) / 2
    const x2 = b.x, y2 = b.y + flowTemplatePreviewHeight(b) / 2
    const dx = Math.max(30, Math.abs(x2 - x1) * 0.45)
    return `<path d="M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}" fill="none" style="stroke:var(--line2)" stroke-width="6" stroke-linecap="round"/>`
  }).join('')

  const boxes = nodes.map(n => {
    const h = flowTemplatePreviewHeight(n)
    const title = String(n.title || '节点')
    const label = title.length > 9 ? title.slice(0, 9) + '…' : title
    return `<g>
      <rect x="${n.x}" y="${n.y}" width="240" height="${h}" rx="18" style="fill:var(--panel2);stroke:${flowTemplatePreviewColor(n)}" stroke-width="6"/>
      <circle cx="${n.x + 24}" cy="${n.y + 26}" r="7" style="fill:${flowTemplatePreviewColor(n)}"/>
      <text x="${n.x + 40}" y="${n.y + 33}" font-size="22" style="fill:var(--text);font-family:inherit">${esc(label)}</text>
    </g>`
  }).join('')

  return `<svg viewBox="${viewBox}" preserveAspectRatio="xMidYMid meet" aria-hidden="true">${edges}${boxes}</svg>`
}

function openTemplatesModal() {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再看模板')
  const grid = $('#templateGrid')
  const modal = $('#modalTemplates')
  if (!grid || !modal) return
  const templates = flowTemplates()
  grid.innerHTML = templates.map(tpl => {
    const totalNodes = tpl.canvases.reduce((sum, c) => sum + (c.nodes?.length || 0), 0)
    const multi = tpl.canvases.length > 1
    return `<button type="button" class="template-card" data-template="${esc(tpl.id)}">
      <div class="template-preview">${flowTemplatePreviewSvg(tpl)}</div>
      <div class="template-name">${esc(tpl.name)}</div>
      <div class="template-desc">${esc(tpl.desc)}</div>
      <div class="template-meta">
        <span class="tag">${totalNodes ? totalNodes + ' 个节点' : '空白'}</span>
        ${multi ? '<span>含子流程</span>' : ''}
        <span class="template-go">使用 →</span>
      </div>
    </button>`
  }).join('')
  $$('#templateGrid .template-card').forEach(card => {
    card.onclick = () => {
      const tpl = templates.find(t => t.id === card.dataset.template)
      if (tpl) useFlowTemplate(tpl).catch(err => toast('创建模板失败：' + (err?.message || String(err))))
    }
  })
  modal.hidden = false
}

function flowResolveTemplateAgent(value) {
  if (typeof value !== 'string' || !value.startsWith('@slot')) return value || ''
  const slot = Number(value.slice(5))
  if (!Number.isFinite(slot) || !state.roster.length) return ''
  return state.roster[Math.abs(Math.trunc(slot)) % state.roster.length].id
}

async function useFlowTemplate(tpl) {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再创建模板')
  const modal = $('#modalTemplates')
  if (modal) modal.hidden = true
  await saveFlowNow()

  const created = []
  const keyToId = {}
  try {
    for (const def of tpl.canvases) {
      const r = await window.hub.flowCreate({ name: def.name || tpl.name })
      if (!r?.ok || !r.canvas) throw new Error(r?.error || '创建画布失败')
      created.push({ def, canvas: r.canvas })
      keyToId[def.key] = r.canvas.id
    }
    for (const item of created) {
      const nodes = (item.def.nodes || []).map(n => {
        const node = JSON.parse(JSON.stringify(n))
        node.agentId = flowResolveTemplateAgent(node.agentId)
        if (typeof node.subflowId === 'string' && node.subflowId.startsWith('@canvas:')) {
          node.subflowId = keyToId[node.subflowId.slice(8)] || ''
        }
        return node
      })
      const flow = normalizeFlow({
        id: item.canvas.id,
        name: item.def.name || tpl.name,
        workspaceId: item.canvas.workspaceId,
        nodes,
        edges: item.def.edges || []
      })
      const saved = await window.hub.flowSave(flow)
      if (!saved?.ok) throw new Error(saved?.error || '保存模板画布失败')
    }

    const openKey = tpl.openKey || 'main'
    const targetId = keyToId[openKey] || created.find(i => i.def.key === openKey)?.canvas.id || created[0].canvas.id
    await loadFlowLibrary(targetId)
    openCanvas()
    fitFlowView()
    toast(tpl.canvases.length > 1
      ? `已创建模板「${tpl.name}」（${tpl.canvases.length} 张画布）`
      : `已从模板创建画布「${tpl.name}」`)
  } catch (err) {
    for (const item of created.slice().reverse()) {
      try { await window.hub.flowDelete(item.canvas.id) } catch {}
    }
    try { await loadFlowLibrary() } catch {}
    throw err
  }
}

function flowSafeFileName(name) {
  return String(name || '画布').replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim() || '画布'
}

function buildFlowExportObject() {
  const f = flowData()
  const runtime = new Set(['status', 'output', 'pass', 'error', 'attempts', 'elapsedMs', 'attempt', 'branchTarget', 'branchTitle', 'cascade'])
  return {
    format: 'agent-hub-flow',
    version: 2,
    name: f.name,
    exportedAt: new Date().toISOString(),
    nodes: f.nodes.map(n => {
      const c = { ...n }
      for (const k of runtime) delete c[k]
      return c
    }),
    edges: f.edges
  }
}

function downloadFlowJson(name, object) {
  const blob = new Blob([JSON.stringify(object, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = flowSafeFileName(name) + '.agenthub.json'
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1500)
}

async function exportCurrentFlow() {
  if (!state.flow?.id) return
  if (!state.flowRunning) commitFlowEdit()
  const obj = buildFlowExportObject()
  const suggestedName = flowSafeFileName(obj.name)
  if (window.hub?.flowExport) {
    let r
    try {
      r = await window.hub.flowExport({ suggestedName, data: JSON.stringify(obj, null, 2) })
    } catch (err) {
      r = { ok: false, error: err?.message || String(err) }
    }
    if (r?.ok) return toast('已导出当前画布 JSON')
    if (r?.canceled) return
    return toast('导出失败：' + (r?.error || '未知错误'))
  }
  downloadFlowJson(obj.name, obj)
  toast('已导出当前画布 JSON')
}

function triggerFlowImport() {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再导入')
  const input = $('#flowImportFile')
  if (!input) return
  input.value = ''
  input.click()
}

async function flowCreateFromData(name, data) {
  const r = await window.hub.flowCreate({ name: String(name || '').trim() || '导入的画布' })
  if (!r?.ok || !r.canvas) throw new Error(r?.error || '创建画布失败')
  const flow = normalizeFlow({
    id: r.canvas.id,
    name: r.canvas.name,
    workspaceId: r.canvas.workspaceId,
    nodes: data.nodes || [],
    edges: data.edges || []
  })
  const saved = await window.hub.flowSave(flow)
  if (!saved?.ok) {
    try { await window.hub.flowDelete(r.canvas.id) } catch {}
    throw new Error(saved?.error || '保存画布失败')
  }
  return r.canvas.id
}

async function importFlowObject(obj, fallbackName = '') {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再导入')
  if (!obj || !Array.isArray(obj.nodes)) throw new Error('JSON 里没有 nodes 数组，不像是一张画布')
  const nodeIds = new Set()
  const nodes = obj.nodes.map((raw, i) => {
    if (!raw || raw.id === undefined || raw.id === null || String(raw.id) === '') throw new Error(`第 ${i + 1} 个节点缺少 id`)
    const id = String(raw.id)
    if (nodeIds.has(id)) throw new Error(`节点 id 重复：${id}`)
    nodeIds.add(id)
    const node = JSON.parse(JSON.stringify(raw))
    node.id = id
    flowNodeClear(node)
    return node
  })
  const seenEdges = new Set()
  const edges = []
  for (const raw of Array.isArray(obj.edges) ? obj.edges : []) {
    if (!raw) continue
    const from = String(raw.from ?? '')
    const to = String(raw.to ?? '')
    if (!from || !to || from === to || !nodeIds.has(from) || !nodeIds.has(to)) continue
    const key = from + '\u0000' + to
    if (seenEdges.has(key)) continue
    seenEdges.add(key)
    edges.push({ from, to })
  }
  const name = String(obj.name || fallbackName || '导入的画布').trim() || '导入的画布'
  const knownFlowIds = new Set((state.flows || []).map(f => f.id))
  const missingSubs = nodes.filter(n => n.type === 'subflow' && n.subflowId && !knownFlowIds.has(n.subflowId)).map(n => n.title || '未命名子流程')

  await saveFlowNow()
  const targetId = await flowCreateFromData(name, { nodes, edges })
  await loadFlowLibrary(targetId)
  openCanvas()
  fitFlowView()
  toast(missingSubs.length
    ? `已导入画布「${name}」；有子流程引用没找到：${missingSubs.join('、')}`
    : `已导入画布「${name}」`)
  return targetId
}

async function importFlowFile(file) {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再导入')
  let obj
  try {
    obj = JSON.parse(await file.text())
  } catch {
    throw new Error('不是合法的 JSON 文件')
  }
  const fallbackName = String(file.name || '')
    .replace(/\.agenthub\.json$/i, '')
    .replace(/\.json$/i, '')
    .trim() || '导入的画布'
  return importFlowObject(obj, fallbackName)
}

function startFlowResize(e, el) {
  if (state.flowRunning) return
  const node = state.flow.nodes.find(n => n.id === el.dataset.id)
  if (!node) return
  commitFlowEdit()
  e.preventDefault()
  e.stopPropagation()
  const sx = e.clientX, sy = e.clientY
  const zoom = state.flowView.zoom || 1
  const startW = el.offsetWidth
  const startH = el.offsetHeight
  const snapshot = captureFlowSnapshot()
  let resized = false
  const move = (ev) => {
    if (!resized) {
      if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 3) return
      resized = true
      pushUndoSnapshot(snapshot)
      el.style.zIndex = ++flowNodeZ
    }
    const dx = (ev.clientX - sx) / zoom
    const dy = (ev.clientY - sy) / zoom
    const w = Math.max(FLOW_NODE_MIN_W, Math.min(FLOW_NODE_MAX_W, Math.round(startW + dx)))
    const h = Math.max(FLOW_NODE_MIN_H, Math.min(FLOW_NODE_MAX_H, Math.round(startH + dy)))
    node.w = w
    node.h = h
    el.style.width = w + 'px'
    el.style.height = h + 'px'
    resizeFlowStage()
    drawFlowEdges()
  }
  const up = () => {
    document.removeEventListener('mousemove', move)
    document.removeEventListener('mouseup', up)
    if (resized) scheduleFlowSave()
  }
  document.addEventListener('mousemove', move)
  document.addEventListener('mouseup', up)
}

function startFlowDrag(e, el) {
  if (state.flowRunning) return
  const node = state.flow.nodes.find(n => n.id === el.dataset.id)
  if (!node) return
  commitFlowEdit()
  e.preventDefault()
  const sx = e.clientX, sy = e.clientY
  const zoom = state.flowView.zoom || 1
  const originals = flowSelectedNodes().map(n => ({ n, x: n.x, y: n.y }))
  if (!originals.length) return
  const snapshot = captureFlowSnapshot()
  let moved = false
  const move = (ev) => {
    if (!moved) {
      if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 3) return
      moved = true
      pushUndoSnapshot(snapshot)
      el.style.zIndex = ++flowNodeZ
    }
    const dx = (ev.clientX - sx) / zoom
    const dy = (ev.clientY - sy) / zoom
    for (const o of originals) {
      o.n.x = Math.round(o.x + dx)
      o.n.y = Math.round(o.y + dy)
      const dom = document.querySelector(`#flowNodes .fnode[data-id="${cssEsc(o.n.id)}"]`)
      if (dom) {
        dom.style.left = o.n.x + 'px'
        dom.style.top = o.n.y + 'px'
      }
    }
    resizeFlowStage()
    drawFlowEdges()
  }
  const up = () => {
    document.removeEventListener('mousemove', move)
    document.removeEventListener('mouseup', up)
    if (moved) {
      scheduleFlowSave()
    } else if (!e.shiftKey && !e.ctrlKey && !e.metaKey && state.flowSelected.size > 1) {
      flowSetSelection([el.dataset.id])
    }
  }
  document.addEventListener('mousemove', move)
  document.addEventListener('mouseup', up)
}

function startFlowLink(e, el) {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再改')
  commitFlowEdit()
  e.preventDefault()
  e.stopPropagation()
  const fromId = el.dataset.id
  const temp = $('#flowTemp')
  if (!temp) return
  const port = el.querySelector('.fport.out')
  if (!port) return
  const pr = port.getBoundingClientRect()
  const start = flowClientToWorld(pr.left + pr.width / 2, pr.top + pr.height / 2)
  const x1 = start.x, y1 = start.y
  const move = (ev) => {
    const p = flowClientToWorld(ev.clientX, ev.clientY)
    const dx = Math.max(30, Math.abs(p.x - x1) * 0.45)
    temp.innerHTML = `<path class="ftemp" d="M ${x1} ${y1} C ${x1 + dx} ${y1}, ${p.x - dx} ${p.y}, ${p.x} ${p.y}"></path>`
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
    pushFlowUndo()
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
  pushFlowUndo()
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
    const confirmKind = ask.confirmKind || 'command'
    const title = ask.title || '想执行一条命令'
    const detail = ask.detail != null ? ask.detail : (ask.command || '')
    const allowLabel = ask.allowLabel || (confirmKind === 'command' ? '允许' : '确认')
    const denyLabel = ask.denyLabel || (confirmKind === 'command' ? '拒绝' : '取消')
    box.innerHTML = `<div class="fask-row">
      <span class="fask-tag">${confirmKind === 'command' ? '命令确认' : '画布确认'}</span>
      <span class="fask-msg">${esc(name)} ${esc(title)}：</span>
      <code class="fask-cmd">${esc(detail)}</code>
      ${more}
      <span class="grow"></span>
      <span class="fask-btns">
        <button class="btn-s pri" data-flow-allow="1">${esc(allowLabel)}</button>
        ${confirmKind === 'command' ? '<button class="btn-s" data-flow-allow="all" title="本次运行的后续命令不再逐条确认">本次都允许</button>' : ''}
        <button class="btn-s danger" data-flow-allow="0">${esc(denyLabel)}</button>
      </span>
    </div>`
    box.querySelectorAll('[data-flow-allow]').forEach(btn => {
      btn.onclick = async () => {
        if (state.flowAsk !== ask) return
        const raw = btn.dataset.flowAllow
        const allow = raw !== '0'
        const allowAll = raw === 'all'
        dropCurrentFlowAsk(ask)
        markChatAskDone(ask.agentId, 'confirm', allowAll
          ? '本次任务后续命令都允许'
          : (allow ? (confirmKind === 'command' ? '已允许执行' : '已允许') : '已拒绝'))
        try { await window.hub.confirm({ agentId: ask.agentId, allow, allowAll }) } catch {}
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

function emptyRunUsage() {
  return {
    llmCalls: 0, imageCalls: 0,
    inputTokens: 0, outputTokens: 0, totalTokens: 0,
    tokenCost: 0, imageCost: 0, cost: 0,
    missingUsage: false, priceMissing: false, estimated: false
  }
}

function addRunUsage(target, src) {
  if (!target || !src) return target
  for (const k of ['llmCalls', 'imageCalls', 'inputTokens', 'outputTokens', 'totalTokens', 'tokenCost', 'imageCost', 'cost']) {
    target[k] = (Number(target[k]) || 0) + (Number(src[k]) || 0)
  }
  if (src.missingUsage) target.missingUsage = true
  if (src.priceMissing) target.priceMissing = true
  if (src.estimated) target.estimated = true
  return target
}

function flowRunUsageTotals(run) {
  const total = emptyRunUsage()
  for (const n of Array.isArray(run?.nodes) ? run.nodes : []) {
    if (!n || n.resumed) continue
    addRunUsage(total, n.usage)
  }
  return total
}

function fmtLogTime(ts) {
  const d = new Date(Number(ts) || Date.now())
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function flowRunLogHtml(log) {
  if (!log) return ''
  const parts = [fmtLogTime(log.at)]
  if (log.attempt) parts.push(`第${log.attempt}次`)
  let cls = log.type || 'log'
  if (log.type === 'llm') {
    const model = [log.provider, log.model].filter(Boolean).join(' / ') || '模型'
    parts.push('模型', model)
    if (log.missingUsage) parts.push('未返回 usage')
    else if (log.totalTokens || !log.error) {
      parts.push(`${Number(log.inputTokens) || 0}入/${Number(log.outputTokens) || 0}出 · ${fmtTokenCount(log.totalTokens)} tokens`)
      if (log.cost > 0) parts.push(fmtCost(log.cost))
    }
    if (log.estimated) parts.push('估算')
    if (log.priceMissing) parts.push('未配置单价')
    if (log.elapsedMs) parts.push(fmtFlowDuration(log.elapsedMs))
    if (log.error) { cls += ' err'; parts.push('失败：' + log.error) }
  } else if (log.type === 'tool') {
    parts.push('工具', `${log.name || '未知'}${log.brief ? ' · ' + log.brief : ''}`)
    parts.push(log.ok ? '成功' : '失败')
    if (log.elapsedMs) parts.push(fmtFlowDuration(log.elapsedMs))
    if (!log.ok && log.error) parts.push(log.error)
    if (!log.ok) cls += ' err'
  } else if (log.type === 'image') {
    const model = [log.provider, log.model].filter(Boolean).join(' / ') || '绘图'
    parts.push('绘图', model)
    if (log.cost > 0) parts.push(fmtCost(log.cost))
    if (log.priceMissing) parts.push('未配置单价')
    if (log.elapsedMs) parts.push(fmtFlowDuration(log.elapsedMs))
  } else {
    parts.push(log.error || log.text || '')
  }
  return `<div class="fr-log ${esc(cls)}">${esc(parts.filter(Boolean).join(' · '))}</div>`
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
        const totalUsage = fmtUsageShort(flowRunUsageTotals(run))
        return `<div class="fr-item ${run.id === state.selectedRunId ? 'active' : ''}" data-run="${esc(run.id)}">
          <div class="fr-item-top">
            <span class="fr-status ${esc(status)}">${esc(FLOW_RUN_STATUS[status] || status)}</span>
            <span class="fr-time">${esc(fmtFlowTime(run.startedAt))}</span>
          </div>
          <div class="fr-item-meta">${esc(flowRunModeText(run))} · ${done}/${nodes.length} 节点${skipped ? ` · 跳过 ${skipped}` : ''}${dur ? ` · ${dur}` : ''}</div>
          ${totalUsage ? `<div class="fr-item-usage">${esc(totalUsage)}</div>` : ''}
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
  const usageText = fmtUsageShort(n.usage)
  const logs = Array.isArray(n.logs) ? n.logs : []
  const logHtml = logs.length
    ? `<details class="fr-logs"><summary>调用日志 · ${logs.length} 条</summary><div class="fr-log-list">${logs.map(flowRunLogHtml).join('')}</div></details>`
    : ''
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
    ${usageText ? `<div class="fr-node-usage">${esc(usageText)}</div>` : ''}
    ${attempts}
    ${logHtml}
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
  const totalUsage = fmtUsageShort(flowRunUsageTotals(run))
  box.innerHTML = `<div class="fr-detail-head">
      <span class="fr-status ${esc(run.status || 'running')}">${esc(FLOW_RUN_STATUS[run.status] || run.status || '运行中')}</span>
      <span class="fr-detail-title">${esc(flowRunModeText(run))} · ${esc(fmtFlowTime(run.startedAt))}</span>
      <span class="fr-detail-time">${esc(dur)}</span>
    </div>
    ${run.error ? `<div class="fr-detail-err">${esc(run.error)}</div>` : ''}
    ${totalUsage ? `<div class="fr-run-usage">本 run 合计 · ${esc(totalUsage)}</div>` : ''}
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
    attemptErrors: [],
    usage: emptyRunUsage(),
    logs: []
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
  } else if (e.status === 'stopped') {
    n.status = 'stopped'
    n.output = ''
    n.pass = ''
    n.error = e.error || '运行已停止'
    n.attempts = e.attempts != null ? Number(e.attempts) : (n.attempts || 0)
    n.elapsedMs = e.elapsedMs || 0
    n.branchTarget = ''
    n.branchTitle = ''
    n.cascade = false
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
  if (e.usage) rn.usage = e.usage
  if (Array.isArray(e.logs)) rn.logs = e.logs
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
  } else if (e.status === 'stopped') {
    rn.status = 'stopped'
    rn.output = ''
    rn.error = e.error || '运行已停止'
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

function flowPanModifier(e) {
  return e.button === 1 || (e.button === 0 && (state.flowSpaceHeld || e.altKey))
}

function flowStartPan(e) {
  const scene = $('#flowScene')
  if (!scene) return
  e.preventDefault()
  const sx = e.clientX, sy = e.clientY
  const vx = state.flowView.x, vy = state.flowView.y, zoom = state.flowView.zoom
  scene.classList.add('flow-panning')
  scene.classList.remove('flow-pan-ready')
  const end = () => {
    document.removeEventListener('mousemove', move)
    document.removeEventListener('mouseup', end)
    window.removeEventListener('blur', end)
    scene.classList.remove('flow-panning')
    if (state.flowSpaceHeld) scene.classList.add('flow-pan-ready')
    saveFlowViewNow()
  }
  const move = (ev) => {
    setFlowView({ x: vx + (ev.clientX - sx), y: vy + (ev.clientY - sy), zoom })
  }
  document.addEventListener('mousemove', move)
  document.addEventListener('mouseup', end)
  window.addEventListener('blur', end)
}

function flowStartMarquee(e) {
  const scene = $('#flowScene')
  const marquee = $('#flowMarquee')
  if (!scene) return
  e.preventDefault()
  const additive = e.shiftKey || e.ctrlKey || e.metaKey
  const base = additive ? new Set(state.flowSelected) : new Set()
  if (!additive) flowSetSelection([])
  const sx = e.clientX, sy = e.clientY
  const start = flowClientToWorld(sx, sy)
  let moved = false
  const end = () => {
    document.removeEventListener('mousemove', move)
    document.removeEventListener('mouseup', end)
    window.removeEventListener('blur', end)
    if (marquee) marquee.hidden = true
    if (!moved && additive) flowSetSelection([...base])
  }
  const move = (ev) => {
    const dx = ev.clientX - sx
    const dy = ev.clientY - sy
    if (!moved && Math.hypot(dx, dy) < 3) return
    moved = true
    const finish = flowClientToWorld(ev.clientX, ev.clientY)
    const x1 = Math.min(start.x, finish.x), x2 = Math.max(start.x, finish.x)
    const y1 = Math.min(start.y, finish.y), y2 = Math.max(start.y, finish.y)
    if (marquee) {
      const r = scene.getBoundingClientRect()
      marquee.hidden = false
      marquee.style.left = (Math.min(sx, ev.clientX) - r.left) + 'px'
      marquee.style.top = (Math.min(sy, ev.clientY) - r.top) + 'px'
      marquee.style.width = Math.abs(ev.clientX - sx) + 'px'
      marquee.style.height = Math.abs(ev.clientY - sy) + 'px'
    }
    const hit = new Set(base)
    for (const n of state.flow.nodes) {
      const el = document.querySelector(`#flowNodes .fnode[data-id="${cssEsc(n.id)}"]`)
      const w = el ? el.offsetWidth : 240
      const h = el ? el.offsetHeight : 180
      if (n.x < x2 && n.x + w > x1 && n.y < y2 && n.y + h > y1) hit.add(n.id)
    }
    flowSetSelection([...hit])
  }
  document.addEventListener('mousemove', move)
  document.addEventListener('mouseup', end)
  window.addEventListener('blur', end)
}

function flowAddMemberNodeAt(clientX, clientY, agentId) {
  if (state.flowRunning) return toast('工作流运行中，先停止或等它结束再放入成员')
  const agent = byId(agentId)
  if (!agent) return toast('成员不存在')
  const p = flowClientToWorld(clientX, clientY)
  pushFlowUndo()
  const node = makeFlowNode({
    title: agent.name,
    agentId: agent.id,
    x: Math.round(p.x - 120),
    y: Math.round(p.y - 70)
  })
  state.flow.nodes.push(node)
  state.flowSelected = new Set([node.id])
  renderFlowList()
  if (state.flowOpen) renderCanvas()
  updateFlowButtons()
  scheduleFlowSave()
  toast(`已把「${agent.name}」放进画布`)
}

function flowIsTextEntry(target) {
  if (!target || !target.closest) return false
  return !!target.closest('input, textarea, select, [contenteditable="true"], .fask-input, .fask-text')
}

function flowAnyModalOpen() {
  return !!document.querySelector('.modal:not([hidden])')
}

function flowHandleCanvasKeydown(e) {
  if (!state.flowOpen || flowAnyModalOpen() || e.isComposing) return
  const target = e.target
  const text = flowIsTextEntry(target)
  if (e.code === 'Space' || e.key === ' ') {
    if (text || (target.closest && target.closest('button, a, [role="button"]'))) return
    e.preventDefault()
    if (!state.flowSpaceHeld) {
      state.flowSpaceHeld = true
      const scene = $('#flowScene')
      if (scene) scene.classList.add('flow-pan-ready')
    }
    return
  }
  if (text) return

  if (e.key === 'Escape') {
    if (state.flowSelected.size) {
      e.preventDefault()
      flowClearSelection()
    }
    return
  }
  if (e.key === 'Delete' || e.key === 'Backspace') {
    if (state.flowSelected.size) {
      e.preventDefault()
      flowDeleteSelection()
    }
    return
  }
  if (e.shiftKey && (e.key === '1' || e.key === '!')) {
    e.preventDefault()
    fitFlowView()
    return
  }

  const mod = e.ctrlKey || e.metaKey
  if (!mod) return
  const k = String(e.key || '').toLowerCase()
  if (k === 'z') {
    e.preventDefault()
    if (e.shiftKey) redoFlowAction()
    else undoFlowAction()
    return
  }
  if (k === 'y') { e.preventDefault(); redoFlowAction(); return }
  if (k === 'c') { e.preventDefault(); flowCopySelection(); return }
  if (k === 'v') { e.preventDefault(); flowPasteClipboard(); return }
  if (k === 'd') { e.preventDefault(); flowDuplicateSelection(); return }
  if (k === 'a') { e.preventDefault(); flowSelectAll(); return }
  if (k === 'l' && e.shiftKey) { e.preventDefault(); autoLayoutFlow(); return }
  if (e.key === 'Enter') {
    e.preventDefault()
    if (!state.flowRunning) runFlowCanvas()
    return
  }
  if (e.key === '0') { e.preventDefault(); resetFlowZoom(); return }
  if (e.key === '=' || e.key === '+') { e.preventDefault(); zoomFlowBy(1.2); return }
  if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomFlowBy(1 / 1.2); return }
}

function flowHandleCanvasKeyup(e) {
  if (e.code === 'Space' || e.key === ' ') {
    state.flowSpaceHeld = false
    const scene = $('#flowScene')
    if (scene) scene.classList.remove('flow-pan-ready')
  }
}

function flowClearSpacePan() {
  state.flowSpaceHeld = false
  const scene = $('#flowScene')
  if (scene) scene.classList.remove('flow-pan-ready')
}

function bindFlowCanvas() {
  const nodes = $('#flowNodes')
  if (nodes) {
    nodes.addEventListener('mousedown', (e) => {
      if (flowPanModifier(e)) return
      if (e.button !== 0) return
      const el = e.target.closest('.fnode')
      if (!el) return
      const id = el.dataset.id
      if (e.target.closest('.fport.out')) { startFlowLink(e, el); return }

      const multi = e.shiftKey || e.ctrlKey || e.metaKey
      if (e.target.closest('.fresize')) {
        if (!multi && !state.flowSelected.has(id)) flowSetSelection([id])
        startFlowResize(e, el)
        return
      }
      const control = e.target.closest('input,button,select,textarea')
      if (control) {
        if (!multi && !state.flowSelected.has(id)) flowSetSelection([id])
        return
      }
      if (multi) {
        const next = new Set(state.flowSelected)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        flowSetSelection([...next])
        return
      }
      if (!state.flowSelected.has(id)) flowSetSelection([id])
      if (e.target.closest('.fnode-head') && !state.flowRunning) startFlowDrag(e, el)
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
      if (e.target.classList.contains('fnode-title')) {
        beginFlowEdit()
        n.title = e.target.value
      } else if (e.target.classList.contains('fprompt')) {
        beginFlowEdit()
        n.prompt = e.target.value
      } else if (e.target.classList.contains('fmodel')) {
        beginFlowEdit()
        n.model = e.target.value
      }
      scheduleFlowSave()
    })
    nodes.addEventListener('focusout', (e) => {
      if (e.target.closest('input,textarea')) commitFlowEdit()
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
        const v = e.target.value
        if (n.agentId === v) return
        pushFlowUndo()
        n.agentId = v
        if (invalidateFlowFrom(n.id)) toast('成员已修改，相关节点结果已清空')
        if (state.flowOpen) renderCanvas()
        scheduleFlowSave()
      } else if (e.target.classList.contains('ftype')) {
        const v = ['agent', 'branch', 'approval', 'subflow'].includes(e.target.value) ? e.target.value : 'agent'
        if (n.type === v) return
        pushFlowUndo()
        n.type = v
        const changed = invalidateFlowFrom(n.id)
        if (state.flowOpen) renderCanvas()
        if (changed) toast('节点类型已修改，相关节点结果已清空')
        scheduleFlowSave()
      } else if (e.target.classList.contains('fbranchmode')) {
        const v = e.target.value === 'manual' ? 'manual' : 'ai'
        if (n.branchMode === v) return
        pushFlowUndo()
        n.branchMode = v
        const changed = invalidateFlowFrom(n.id)
        if (state.flowOpen) renderCanvas()
        if (changed) toast('判断方式已修改，相关节点结果已清空')
        scheduleFlowSave()
      } else if (e.target.classList.contains('fsubflow')) {
        const v = e.target.value
        if (n.subflowId === v) return
        pushFlowUndo()
        n.subflowId = v
        const changed = invalidateFlowFrom(n.id)
        if (state.flowOpen) renderCanvas()
        if (changed) toast('子流程已修改，相关节点结果已清空')
        scheduleFlowSave()
      } else if (e.target.classList.contains('foutmode')) {
        const v = ['full', 'summary', 'files', 'none'].includes(e.target.value) ? e.target.value : 'full'
        if (n.outputMode === v) return
        pushFlowUndo()
        n.outputMode = v
        if (invalidateFlowFrom(n.id)) toast('传给下游的内容已修改，相关节点结果已清空')
        scheduleFlowSave()
      } else if (e.target.classList.contains('fallowedit')) {
        if (n.allowEdit === !!e.target.checked) return
        pushFlowUndo()
        n.allowEdit = !!e.target.checked
        if (invalidateFlowFrom(n.id)) toast('人工确认设置已修改，相关节点结果已清空')
        scheduleFlowSave()
      } else if (e.target.classList.contains('fnode-title')) {
        commitFlowEdit()
        const ids = new Set(flowDescendants(n.id))
        for (const src of flowBranchSourcesOf(n.id)) {
          for (const id of flowDescendants(src.id)) ids.add(id)
        }
        const changed = clearFlowResults(ids)
        if (state.flowOpen) renderCanvas()
        if (changed) toast('节点标题已修改，相关分支/下游结果已清空')
        scheduleFlowSave()
      } else if (e.target.classList.contains('fonerr')) {
        const v = ['stop', 'retry', 'skip'].includes(e.target.value) ? e.target.value : 'stop'
        if (n.onError === v) return
        pushFlowUndo()
        n.onError = v
        const retry = el.querySelector('.fretries')
        if (retry) retry.disabled = state.flowRunning || n.onError !== 'retry'
        summary()
        scheduleFlowSave()
      } else if (e.target.classList.contains('fretries')) {
        const v = flowInt(e.target.value, 0, 10, 1)
        if (n.retries === v) { e.target.value = String(n.retries); return }
        pushFlowUndo()
        n.retries = v
        e.target.value = String(n.retries)
        summary()
        scheduleFlowSave()
      } else if (e.target.classList.contains('ftimeout')) {
        const v = flowInt(e.target.value, 0, 7200, 0)
        if (n.timeoutSec === v) { e.target.value = String(n.timeoutSec); return }
        pushFlowUndo()
        n.timeoutSec = v
        e.target.value = String(n.timeoutSec)
        summary()
        scheduleFlowSave()
      } else if (e.target.classList.contains('fmaxsteps')) {
        const v = flowInt(e.target.value, 0, 100, 0)
        if (n.maxSteps === v) { e.target.value = String(n.maxSteps); return }
        pushFlowUndo()
        n.maxSteps = v
        e.target.value = String(n.maxSteps)
        summary()
        scheduleFlowSave()
      } else if (e.target.classList.contains('fprompt')) {
        commitFlowEdit()
        if (invalidateFlowFrom(n.id)) toast('任务已修改，相关节点结果已清空')
        scheduleFlowSave()
      } else if (e.target.classList.contains('fmodel')) {
        commitFlowEdit()
        if (invalidateFlowFrom(n.id)) toast('模型已修改，相关节点结果已清空')
        flowRefreshCostSummary(el, n)
        scheduleFlowSave()
      } else if (e.target.classList.contains('fprovider')) {
        const v = e.target.value
        if ((n.providerId || '') === v) return
        pushFlowUndo()
        n.providerId = v
        if (invalidateFlowFrom(n.id)) toast('通道已修改，相关节点结果已清空')
        if (state.flowOpen) renderCanvas()
        scheduleFlowSave()
      } else if (e.target.classList.contains('fpermission')) {
        const v = FLOW_PERMISSION[e.target.value] ? e.target.value : ''
        if ((n.permission || '') === v) return
        pushFlowUndo()
        n.permission = v
        if (invalidateFlowFrom(n.id)) toast('节点权限已修改，相关节点结果已清空')
        flowRefreshCostSummary(el, n)
        scheduleFlowSave()
      } else if (e.target.classList.contains('fmaxcalls')) {
        const v = flowInt(e.target.value, 0, 1000000, 0)
        if (n.maxCalls === v) { e.target.value = String(n.maxCalls); return }
        pushFlowUndo()
        n.maxCalls = v
        e.target.value = String(v)
        if (invalidateFlowFrom(n.id)) toast('调用上限已修改，相关节点结果已清空')
        flowRefreshCostSummary(el, n)
        scheduleFlowSave()
      } else if (e.target.classList.contains('fmaxtokens')) {
        const v = flowInt(e.target.value, 0, 1e12, 0)
        if (n.maxTokens === v) { e.target.value = String(n.maxTokens); return }
        pushFlowUndo()
        n.maxTokens = v
        e.target.value = String(v)
        if (invalidateFlowFrom(n.id)) toast('Token 上限已修改，相关节点结果已清空')
        flowRefreshCostSummary(el, n)
        scheduleFlowSave()
      } else if (e.target.classList.contains('fmaxcost')) {
        const raw = Number(e.target.value)
        const v = Number.isFinite(raw) && raw > 0 ? raw : 0
        if (n.maxCost === v) { e.target.value = String(n.maxCost); return }
        pushFlowUndo()
        n.maxCost = v
        e.target.value = String(v)
        if (invalidateFlowFrom(n.id)) toast('费用上限已修改，相关节点结果已清空')
        flowRefreshCostSummary(el, n)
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
  const scene = $('#flowScene')
  if (scene) {
    scene.addEventListener('mousedown', (e) => {
      if (e.target.closest('.flow-overlay')) return
      if (flowPanModifier(e)) { flowStartPan(e); return }
      if (e.button !== 0) return
      if (e.target.closest('.fnode, .fedge-hit')) return
      flowStartMarquee(e)
    })
    scene.addEventListener('wheel', (e) => {
      if (!state.flowOpen) return
      if (e.target.closest('.flow-overlay')) return
      e.preventDefault()
      if (e.ctrlKey || e.metaKey) {
        zoomFlowAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.0015))
        return
      }
      let dx = e.deltaX || 0
      let dy = e.deltaY || 0
      if (e.shiftKey && !dx) { dx = dy; dy = 0 }
      setFlowView({ x: state.flowView.x - dx, y: state.flowView.y - dy, zoom: state.flowView.zoom })
    }, { passive: false })
    scene.addEventListener('dragover', (e) => {
      if (!state.flowDragAgent || state.flowRunning) return
      if (e.target.closest('.flow-overlay')) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    })
    scene.addEventListener('drop', (e) => {
      if (!state.flowDragAgent || state.flowRunning) return
      if (e.target.closest('.flow-overlay')) return
      e.preventDefault()
      const agentId = (e.dataTransfer && e.dataTransfer.getData('application/x-agenthub-agent')) || state.flowDragAgent
      state.flowDragAgent = ''
      scene.classList.remove('flow-drop-ready')
      flowAddMemberNodeAt(e.clientX, e.clientY, agentId)
    })
  }
  window.addEventListener('blur', () => {
    flowClearSpacePan()
    if (state.flowDragAgent) {
      state.flowDragAgent = ''
      if (scene) scene.classList.remove('flow-drop-ready')
    }
  })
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
if ($('#runtimeRefresh')) $('#runtimeRefresh').onclick = () => loadRuntimeInfo()
if ($('#runtimeOpen')) $('#runtimeOpen').onclick = async () => {
  if (!state.runtimeInfo?.binDir) await loadRuntimeInfo()
  if (state.runtimeInfo?.binDir) window.hub.openFolder(state.runtimeInfo.binDir)
}
  $('#btnTheme').onclick = () => applyTheme(currentTheme() === 'light' ? 'dark' : 'light')
  $('#btnComputer').onclick = toggleComputer
  $('#doEnableComputer').onclick = enableComputer
  $('#btnSave').onclick = () => openSnapModal('new')
  $('#doSnap').onclick = async () => {
    const dlg = state.snapDialog || { mode: 'new' }
    const input = $('#snapLabel')
    const raw = input.value.trim()
    const btn = $('#doSnap')
    if (btn.disabled) return
    if (dlg.mode === 'rename') {
      if (!raw) { toast('存档名不能为空'); input.focus(); return }
      const s = state.snaps.find(x => x.sha === dlg.sha)
      if (!s) return closeAllModals()
      if (raw === s.label) return closeAllModals()
      btn.disabled = true
      try {
        const r = await window.hub.snapRename({ sha: dlg.sha, label: raw })
        if (r.ok) {
          state.snaps = r.list || []
          renderSnaps()
          closeAllModals()
          toast(`已重命名为「${raw}」`)
        } else {
          toast('重命名失败：' + (r.error || '未知错误'))
        }
      } finally { btn.disabled = false }
      return
    }
    const label = raw || ('手动存档 ' + now())
    btn.disabled = true
    try {
      const r = await window.hub.snapCommit({ label })
      if (r.ok) {
        state.snaps = r.list || []
        renderSnaps()
        closeAllModals()
        toast(`已存档「${label}」`)
      } else {
        toast('存档失败：' + (r.error || '未知错误'))
      }
    } finally { btn.disabled = false }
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
  $('#flowNameOk').onclick = submitFlowName
  $('#flowNameInput').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); submitFlowName() }
  })
  $('#flowAddNode').onclick = addFlowNode
  $('#flowRun').onclick = runFlowCanvas
  $('#flowResume').onclick = resumeFlowCanvas
  $('#flowStop').onclick = stopFlowCanvas
  $('#flowBack').onclick = closeCanvas
  $('#flowRunsBtn').onclick = () => toggleFlowRuns()
  $('#flowRunsClose').onclick = () => toggleFlowRuns(false)
  bindFlowCanvas()

  // 画布 HUD
  const hud = {
    flowUndo: undoFlowAction,
    flowRedo: redoFlowAction,
    flowCopySel: flowCopySelection,
    flowPaste: flowPasteClipboard,
    flowDuplicate: flowDuplicateSelection,
    flowDeleteSel: flowDeleteSelection,
    flowAutoLayout: autoLayoutFlow,
    flowZoomOut: () => zoomFlowBy(1 / 1.2),
    flowZoomIn: () => zoomFlowBy(1.2),
    flowZoomReset: resetFlowZoom,
    flowFit: fitFlowView,
    flowShortcuts: openShortcutsModal,
    flowTemplates: openTemplatesModal,
    flowImport: triggerFlowImport,
    flowExport: exportCurrentFlow
  }
  for (const [id, fn] of Object.entries(hud)) {
    const el = document.getElementById(id)
    if (el) el.onclick = fn
  }
  $('#doImportFromTemplates').onclick = () => {
    $('#modalTemplates').hidden = true
    triggerFlowImport()
  }
  const importFile = $('#flowImportFile')
  if (importFile) {
    importFile.addEventListener('change', () => {
      const file = importFile.files && importFile.files[0]
      if (!file) return
      importFlowFile(file).catch(err => toast('导入失败：' + (err?.message || String(err))))
      importFile.value = ''
    })
  }

  document.addEventListener('keydown', flowHandleCanvasKeydown, true)
  document.addEventListener('keyup', flowHandleCanvasKeyup, true)
  window.addEventListener('blur', flowClearSpacePan)

  const memberList = $('#memberList')
  if (memberList) {
    memberList.addEventListener('dragstart', (e) => {
      const item = e.target.closest('.member[data-id]')
      if (!item || e.target.closest('.kill')) { e.preventDefault(); return }
      if (state.flowRunning) {
        e.preventDefault()
        toast('工作流运行中，先停止或等它结束再拖入成员')
        return
      }
      if (!state.flowOpen) {
        e.preventDefault()
        toast('先打开一张画布，再把成员拖进去')
        return
      }
      const id = item.dataset.id
      state.flowDragAgent = id
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'copy'
        e.dataTransfer.setData('application/x-agenthub-agent', id)
        e.dataTransfer.setData('text/plain', id)
      }
      const scene = $('#flowScene')
      if (scene) scene.classList.add('flow-drop-ready')
    })
    memberList.addEventListener('dragend', () => {
      state.flowDragAgent = ''
      const scene = $('#flowScene')
      if (scene) scene.classList.remove('flow-drop-ready')
    })
  }
}

function closeAllModals() {
  $$('.modal').forEach(m => { m.hidden = true })
  if (state.flowNameDialog) state.flowNameDialog = null
}

function toast(msg) {
  const t = $('#toast')
  t.textContent = msg
  t.classList.add('show')
  clearTimeout(toast._t)
  toast._t = setTimeout(() => t.classList.remove('show'), 2600)
}

// ─────────────────────────────── 设置

async function loadRuntimeInfo() {
  const box = $('#runtimeInfoBox')
  if (!box) return
  box.textContent = '检测中…'
  const r = await window.hub.runtimeInfo().catch(err => ({ ok: false, error: err?.message || String(err) }))
  if (!r?.ok) {
    box.textContent = '检测失败：' + (r?.error || '未知错误')
    return
  }
  state.runtimeInfo = r
  box.textContent = `便携运行时目录：${r.binDir}\n${r.summary || '未检测到可用运行时'}`
}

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
  if ($('#snapDeleteConfirm')) $('#snapDeleteConfirm').checked = snapDeleteConfirmEnabled()
  renderAccentPicker()
  $('#modalSettings').hidden = false
  loadRuntimeInfo()
}

function formatModelPriceText(map) {
  if (!map || typeof map !== 'object') return ''
  return Object.entries(map).map(([model, v]) => {
    const input = Number(v && v.input) || 0
    const output = Number(v && v.output) || 0
    return `${model}=${input}/${output}`
  }).join(', ')
}

function parseModelPriceText(text) {
  const out = {}
  for (const part of String(text || '').split(/[\n,;，；]+/)) {
    const s = part.trim()
    if (!s) continue
    const m = s.match(/^(.+?)\s*=\s*([0-9]*\.?[0-9]+)\s*\/\s*([0-9]*\.?[0-9]+)$/)
    if (!m) continue
    const model = m[1].trim()
    const input = Number(m[2])
    const output = Number(m[3])
    if (!model || !Number.isFinite(input) || !Number.isFinite(output)) continue
    out[model] = { input: Math.max(0, input), output: Math.max(0, output) }
  }
  return out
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
        <span class="fl">输入价</span>
        <input class="p-inprice" type="number" min="0" step="0.0001" value="${Number(p.inputPrice) || 0}" placeholder="元 / 百万 token" title="输入 token 单价（元 / 百万 token）" />
      </div>
      <div class="row">
        <span class="fl">输出价</span>
        <input class="p-outprice" type="number" min="0" step="0.0001" value="${Number(p.outputPrice) || 0}" placeholder="元 / 百万 token" title="输出 token 单价（元 / 百万 token）" />
      </div>
      <div class="row">
        <span class="fl">绘图价</span>
        <input class="p-imgprice" type="number" min="0" step="0.0001" value="${Number(p.imagePrice) || 0}" placeholder="元 / 张" title="图像生成单价（元 / 张）" />
      </div>
      <p class="hint" style="margin:2px 0 0 50px">费用按这里填的单价估算：输入/输出按每百万 token，绘图按每张。填 0 或不填 = 不计算费用，但实际 token 数仍会记录。单位：元。</p>
      <div class="row">
        <span class="fl">模型价</span>
        <input class="p-modelprices" value="${esc(formatModelPriceText(p.modelPrices))}" placeholder="deepseek-chat=2/8, deepseek-reasoner=4/16" title="按模型覆盖单价：模型名=输入/输出，多个用逗号" />
      </div>
      <p class="hint" style="margin:2px 0 0 50px">可选。某个模型要单独定价时填这里，未列出的模型用上面的默认单价。单位同样是 元 / 百万 token。</p>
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
  state.draft.providers.push({ id: 'p-' + crypto.randomUUID().slice(0, 8), name: '新通道', baseUrl: '', apiKey: '', models: [], inputPrice: 0, outputPrice: 0, imagePrice: 0, modelPrices: {} })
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
    enableSearch: it.querySelector('.p-search').checked,
    inputPrice: Math.max(0, Number(it.querySelector('.p-inprice').value) || 0),
    outputPrice: Math.max(0, Number(it.querySelector('.p-outprice').value) || 0),
    imagePrice: Math.max(0, Number(it.querySelector('.p-imgprice').value) || 0),
    modelPrices: parseModelPriceText(it.querySelector('.p-modelprices').value)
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
  setSnapDeleteConfirmEnabled(!!$('#snapDeleteConfirm')?.checked)
  const valid = new Set(state.roster.map(a => a.id))
  state.selected = new Set([...state.selected].filter(id => valid.has(id)))
  if (!state.selected.size && state.roster[0]) state.selected.add(state.roster[0].id)
  renderAll()
  if (state.flowOpen) renderCanvas()
  $('#modalSettings').hidden = true
  toast('设置已保存')
}

init()