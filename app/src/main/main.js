'use strict'
const { app, BrowserWindow, ipcMain, Menu, shell, dialog } = require('electron')
const path = require('path')
const fs = require('fs')

app.setName('AgentHub')

const store = require('./store')
const accounts = require('./accounts')
const { Runtime } = require('./runtime')

let win = null
let rt = null
let splash = null
let splashGuard = null

// ── 单实例：一次只允许开一个 AgentHub
// 第二次双击快捷方式时，把已经在跑的那个窗口拉到前面，自己退出。
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.show()
    win.focus()
  })
}

function broadcast(evt) {
  if (win && !win.isDestroyed()) win.webContents.send('hub:event', evt)
}

/** 复制画布当模板时，清掉上一次运行留下的结果 */
function cloneCanvasData(src) {
  const data = JSON.parse(JSON.stringify(src || {}))
  delete data.id
  delete data.workspaceId
  delete data.name
  delete data.createdAt
  delete data.updatedAt
  data.nodes = (Array.isArray(data.nodes) ? data.nodes : []).map(n => ({
    ...n,
    status: 'idle',
    output: '',
    pass: '',
    error: '',
    attempts: 0,
    elapsedMs: 0,
    attempt: 0,
    branchTarget: '',
    detail: '',
    children: undefined
  }))
  data.edges = (Array.isArray(data.edges) ? data.edges : []).map(e => ({ ...e }))
  return data
}

/**
 * 登录成功后真正把应用跑起来：切数据目录 → 建运行时 → 换成主界面。
 * 登录窗口是个 480×620 的小窗，这里顺便把它放大成主窗口。
 */
function startSession(user) {
  try {
    // 先把「当前是谁」告诉 store，configFile / 数据库路径都依赖它
    store.setUser(user)

    // 打开这个账号的数据库，必要时把老的 config.json 和 session.json 搬进来
    const mig = store.init(user.legacy ? '' : user.id)
    if (mig?.migrated) {
      console.log('[db] 迁移完成', JSON.stringify(mig.stats || {}))
    } else if (mig?.reason) {
      console.log('[db]', mig.reason)
    }

    const cfg = store.load()
    // 老版本把工作区放在了安装目录里，重装就全丢了 —— 启动时先搬出来
    if (store.migrateOutOfInstallDir(cfg)) {
      store.save({ workspaces: cfg.workspaces, workspace: cfg.workspace })
    }

    rt = new Runtime(broadcast)
    rt.configure(cfg)

    if (win && !win.isDestroyed()) {
      win.setMaximumSize(0, 0)
      win.setResizable(true)
      win.setMinimumSize(1020, 640)
      win.setSize(1360, 880)
      win.center()
      win.setTitle('Agent Hub — 多 Agent 群聊协作平台')
      win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'))
    }
    return { ok: true, user }
  } catch (err) {
    console.error('[login] 启动会话失败', err)
    return { ok: false, error: err?.message || String(err) }
  }
}

function createWindow(page = 'index.html') {
  win = new BrowserWindow({
    width: page === 'login.html' ? 480 : 1360,
    height: page === 'login.html' ? 620 : 880,
    resizable: page !== 'login.html',
    maxWidth: page === 'login.html' ? 480 : undefined,
    maxHeight: page === 'login.html' ? 620 : undefined,
    minWidth: page === 'login.html' ? 480 : 1020,
    minHeight: page === 'login.html' ? 620 : 640,
    show: false,
    backgroundColor: '#f9fbfd',
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#f2f5fa', symbolColor: '#58657a', height: 50 },
    title: page === 'login.html' ? 'Agent Hub — 登录' : 'Agent Hub — 多 Agent 群聊协作平台',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  })

  Menu.setApplicationMenu(null)
  win.loadFile(path.join(__dirname, '..', 'renderer', page))
  win.once('ready-to-show', () => {
    win.show()
    // 登录窗已经能看了，启动屏收工
    closeSplash()
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
}

/**
 * 冷启动启动屏：一个无边框小窗，先把应用「有反应」这件事告诉用户，
 * 等登录窗口能显示了（ready-to-show）再淡出收起。内容在 splash.html，
 * 纯 CSS 动画，没有脚本，也不依赖任何图片和网络。
 */
function createSplash() {
  if (splash && !splash.isDestroyed()) return
  splash = new BrowserWindow({
    width: 380,
    height: 230,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    closable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#f9fbfd',
    title: 'Agent Hub',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  })
  splash.once('ready-to-show', () => {
    if (splash && !splash.isDestroyed()) splash.showInactive()
  })
  splash.on('closed', () => { splash = null })
  splash.loadFile(path.join(__dirname, '..', 'renderer', 'splash.html'))
  // 兜底：万一登录窗口始终没 ready，别让启动屏一直挂在最上层
  splashGuard = setTimeout(() => closeSplash(), 15000)
}

/** 淡出并销毁启动屏。主窗口就绪时调用；重复调用无副作用。 */
function closeSplash() {
  if (splashGuard) { clearTimeout(splashGuard); splashGuard = null }
  const s = splash
  splash = null
  if (!s || s.isDestroyed()) return
  const started = Date.now()
  const timer = setInterval(() => {
    if (s.isDestroyed()) { clearInterval(timer); return }
    const left = 1 - (Date.now() - started) / 140
    if (left <= 0) { clearInterval(timer); s.destroy(); return }
    try { s.setOpacity(Math.max(0, left)) } catch { clearInterval(timer); s.destroy() }
  }, 16)
}

// 没拿到锁的那份已经 quit 了，这里不要再建窗口
if (gotLock) app.whenReady().then(() => {
  app.setAppUserModelId('com.agenthub.app')

  // 启动屏先出来，后面的初始化慢一点也没关系
  createSplash()

  // 老版本（单用户）升上来时，先把现有配置收编成一个「本机」账号
  accounts.ensureLegacy()

  createWindow('login.html')
  registerIpc()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow('login.html')
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// 退出前把没落盘的对话写掉
app.on('before-quit', () => {
  try { rt && rt.flush() } catch (err) { console.error('[quit] flush 失败', err) }
  try { require('./background').stopAll() } catch {}
})

function registerIpc() {
  // ── 登录相关
  ipcMain.handle('login:list', () => accounts.list())

  ipcMain.handle('login:create', (_e, payload) => {
    try {
      const user = accounts.create(payload || {})
      return { ok: true, user }
    } catch (err) {
      return { ok: false, error: err?.message || String(err) }
    }
  })

  ipcMain.handle('login:pick', async (_e, { id, password }) => {
    const r = accounts.verify(id, password)
    if (!r.ok) return r
    return startSession(r.user)
  })

  ipcMain.handle('hub:init', () => ({
    config: store.load(),
    state: rt.getState(),
    logs: rt.logs.slice(-500)
  }))

  ipcMain.handle('hub:saveConfig', (_e, cfg) => {
    const next = store.save(cfg)
    rt.configure(next)
    return { config: next, state: rt.getState() }
  })

  ipcMain.handle('hub:testProvider', async (_e, p) => {
    try {
      const r = await require('./llm').test({
        baseUrl: p.baseUrl, apiKey: p.apiKey, model: p.model || (p.models && p.models[0])
      })
      return { ok: true, ...r }
    } catch (err) {
      return { ok: false, error: err?.message || String(err) }
    }
  })

  ipcMain.handle('hub:send', async (_e, payload) => {
    rt.send(payload)
    return true
  })

  ipcMain.handle('hub:interrupt', (_e, { agentId, text }) => {
    rt.interrupt(agentId, text)
    return true
  })

  ipcMain.handle('hub:resolve', (_e, { agentId, action, text }) => {
    rt.resolve(agentId, { action, text })
    return true
  })

  ipcMain.handle('hub:answer', (_e, { agentId, value }) => {
    rt.answer(agentId, value)
    return true
  })

  ipcMain.handle('hub:stop', (_e, { agentId }) => {
    rt.stop(agentId)
    return true
  })

  ipcMain.handle('hub:reset', () => {
    rt.reset()
    return true
  })

  ipcMain.handle('hub:switchWs', (_e, { id }) => {
    try { return { ok: rt.switchWorkspace(id), state: rt.getState() } }
    catch (err) { return { ok: false, error: err.message } }
  })

  ipcMain.handle('hub:createWs', (_e, { name, dir }) => {
    try {
      const ws = rt.createWorkspace(name, dir)
      return { ok: true, workspace: ws, state: rt.getState() }
    } catch (err) { return { ok: false, error: err.message } }
  })

  ipcMain.handle('hub:removeWs', (_e, { id }) => {
    try { return { ok: rt.removeWorkspace(id), state: rt.getState() } }
    catch (err) { return { ok: false, error: err.message } }
  })

  ipcMain.handle('hub:confirm', (_e, { agentId, allow, allowAll }) => {
    rt.confirmAnswer(agentId, allow, !!allowAll)
    return true
  })

  // 快速开关：只改这一个字段，不重建成员列表
  ipcMain.handle('hub:toggleComputer', (_e, on) => {
    const val = !!on
    store.save({ computerUse: val })
    if (rt.cfg) rt.cfg.computerUse = val
    return { ok: true, computerUse: val }
  })

  // ── 画布（工作流）
  ipcMain.handle('hub:flowList', () => {
    try {
      let canvases = db.listCanvases(rt.activeWsId)
      if (!canvases.length && rt.activeWsId) {
        db.createCanvas({ workspaceId: rt.activeWsId, name: '工作流画布', data: { nodes: [], edges: [] } })
        canvases = db.listCanvases(rt.activeWsId)
      }
      return { ok: true, canvases }
    } catch (err) {
      return { ok: false, error: err.message, canvases: [] }
    }
  })

  ipcMain.handle('hub:flowGet', (_e, { id }) => {
    try {
      const canvas = db.getCanvas(id)
      if (!canvas) return { ok: false, error: '画布不存在' }
      return { ok: true, canvas }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  ipcMain.handle('hub:setActiveCanvas', (_e, { id } = {}) => {
    try {
      const canvas = id ? db.getCanvas(String(id)) : null
      if (!canvas || canvas.workspaceId !== rt.activeWsId) {
        rt.activeCanvasId = ''
        return { ok: true, id: '' }
      }
      rt.activeCanvasId = canvas.id
      return { ok: true, id: canvas.id }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  ipcMain.handle('hub:flowSave', (_e, { flow }) => {
    try {
      const canvas = db.saveCanvas(flow)
      return { ok: true, canvas }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  ipcMain.handle('hub:flowExport', async (e, { suggestedName, data } = {}) => {
    try {
      const owner = BrowserWindow.fromWebContents(e.sender) || win
      const result = await dialog.showSaveDialog(owner, {
        title: '导出画布 JSON',
        defaultPath: path.join(app.getPath('downloads'), String(suggestedName || '画布') + '.agenthub.json'),
        filters: [{ name: 'Agent Hub 画布', extensions: ['json'] }]
      })
      if (result.canceled || !result.filePath) return { ok: false, canceled: true }
      await fs.promises.writeFile(result.filePath, String(data ?? ''), 'utf8')
      return { ok: true, path: result.filePath }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  ipcMain.handle('hub:flowCreate', (_e, { name, templateId } = {}) => {
    try {
      let data = { nodes: [], edges: [] }
      let fallbackName = '工作流画布'
      if (templateId) {
        const src = db.getCanvas(templateId)
        if (!src) return { ok: false, error: '模板画布不存在' }
        data = cloneCanvasData(src)
        fallbackName = `${src.name || '画布'} 副本`
      }
      const canvas = db.createCanvas({
        workspaceId: rt.activeWsId,
        name: String(name || '').trim() || fallbackName,
        data
      })
      return { ok: true, canvas, canvases: db.listCanvases(rt.activeWsId) }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  ipcMain.handle('hub:flowRename', (_e, { id, name }) => {
    try {
      const canvas = db.renameCanvas(id, name)
      return { ok: true, canvas, canvases: db.listCanvases(rt.activeWsId) }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  ipcMain.handle('hub:flowDelete', (_e, { id }) => {
    try {
      if (rt._flowRunning) return { ok: false, error: '工作流运行中，先停止或等它结束后再删画布' }
      const refs = db.findCanvasReferences(rt.activeWsId, id)
      if (refs.length) {
        return { ok: false, error: `这个画布被其他画布当作子流程引用：${refs.map(r => r.name).join('、')}` }
      }
      db.deleteCanvas(id)
      return { ok: true, canvases: db.listCanvases(rt.activeWsId) }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  ipcMain.handle('hub:flowRun', (_e, { flow, options }) => {
    try {
      if (!flow || !flow.id) return { ok: false, error: '画布还没有保存' }
      db.saveCanvas(flow)
      const wsId = rt.activeWsId
      const getFlow = (id) => {
        try {
          const c = db.getCanvas(id)
          return c && c.workspaceId === wsId ? c : null
        } catch {
          return null
        }
      }
      rt.runFlow(flow, { ...(options || {}), getFlow })
        .catch(err => rt.emit({ type: 'flow_error', error: err?.message || String(err) }))
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  ipcMain.handle('hub:flowStop', () => {
    rt.stopFlow()
    return { ok: true }
  })

  ipcMain.handle('hub:flowRuns', (_e, { flowId } = {}) => {
    try { return { ok: true, runs: db.listFlowRuns(rt.activeWsId, flowId || '', 30) } }
    catch (err) { return { ok: false, error: err.message, runs: [] } }
  })

  ipcMain.handle('hub:flowRunSave', (_e, { run }) => {
    try {
      db.saveFlowRun(run)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  ipcMain.handle('hub:flowPromptAnswer', (_e, { token, value }) => {
    try {
      return { ok: !!rt.answerFlowPrompt(token, value) }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  ipcMain.handle('hub:snapList', () => {
    try { return { ok: true, list: rt.listSnaps(), state: rt.snap ? { kind: rt.snap.kind, reason: rt.snap.reason } : null } }
    catch (err) { return { ok: false, error: err.message, list: [] } }
  })

  ipcMain.handle('hub:snapCommit', (_e, { label }) => {
    try { return { ok: true, id: rt.commitSnap(label), list: rt.listSnaps() } }
    catch (err) { return { ok: false, error: err.message } }
  })

  ipcMain.handle('hub:snapRestore', (_e, { sha }) => {
    try { rt.restoreSnap(sha); return { ok: true, list: rt.listSnaps() } }
    catch (err) { return { ok: false, error: err.message } }
  })

  ipcMain.handle('hub:snapRename', (_e, { sha, label }) => {
    try { return { ok: true, list: rt.renameSnap(sha, label) } }
    catch (err) { return { ok: false, error: err.message } }
  })

  ipcMain.handle('hub:snapDelete', (_e, { sha }) => {
    try { return { ok: true, list: rt.deleteSnap(sha) } }
    catch (err) { return { ok: false, error: err.message } }
  })

  ipcMain.handle('hub:confirmSnapDelete', async (e, { label } = {}) => {
    try {
      const owner = BrowserWindow.fromWebContents(e.sender) || win
      const r = await dialog.showMessageBox(owner, {
        type: 'none',
        title: 'AgentHub',
        message: `从历史里移除「${String(label || '这条存档')}」？`,
        detail: '移除后这条记录不再显示，不能从这里回滚；当前文件不会变化。\n（对话不受影响）',
        buttons: ['移除', '取消'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
        checkboxLabel: '不再提示这个确认',
        checkboxChecked: false
      })
      return { ok: true, response: r.response, checkboxChecked: !!r.checkboxChecked }
    } catch (err) { return { ok: false, error: err.message } }
  })

  ipcMain.handle('hub:snapshot', (_e, { label }) => {
    try { return { ok: true, snapshot: rt.snapshot(label) } }
    catch (err) { return { ok: false, error: err.message } }
  })

  ipcMain.handle('hub:restore', (_e, { id }) => {
    try { return { ok: true, snapshot: rt.restore(id) } }
    catch (err) { return { ok: false, error: err.message } }
  })

  const db = require('./db')

// ── 数据库相关的查询
  ipcMain.handle('hub:deleteMessage', (_e, { id }) => {
    try { return { ok: db.deleteMessage(id) } } catch (err) { return { ok: false, error: err.message } }
  })

  ipcMain.handle('hub:searchMessages', (_e, { q }) => {
    try { return { ok: true, hits: db.searchMessages(q) } } catch (err) { return { ok: false, error: err.message } }
  })

  ipcMain.handle('hub:deleteSnapshot', (_e, { id }) => {
    try { return { ok: db.deleteSnapshot(id) } } catch (err) { return { ok: false, error: err.message } }
  })

  ipcMain.handle('hub:dbStats', () => {
    try { return { ok: true, stats: db.stats() } } catch (err) { return { ok: false, error: err.message } }
  })

  ipcMain.handle('hub:openPath', async (_e, { name }) => {
    try {
      const root = rt?.workspace
      if (!root) return { ok: false, error: '没有工作区' }
      const file = path.resolve(root, String(name || ''))
      const rel = path.relative(root, file)
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, error: '路径越界' }
      if (!fs.existsSync(file)) return { ok: false, error: '文件不存在：' + name }
      const err = await shell.openPath(file)
      return err ? { ok: false, error: err } : { ok: true }
    } catch (err) {
      return { ok: false, error: err?.message || String(err) }
    }
  })

  ipcMain.handle('hub:readImage', (_e, { name }) => {
    try {
      const root = rt.workspace
      if (!root) return { ok: false, error: '没有工作区' }

      const file = path.resolve(root, String(name || ''))
      const rel = path.relative(root, file)
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, error: '路径越界' }
      if (!fs.existsSync(file)) return { ok: false, error: '文件不存在' }

      const stat = fs.statSync(file)
      if (stat.size > 8 * 1024 * 1024) return { ok: false, error: '图片超过 8MB' }

      const ext = path.extname(file).toLowerCase()
      const mime = {
        '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
        '.webp': 'image/webp', '.gif': 'image/gif'
      }[ext]
      if (!mime) return { ok: false, error: '不是图片格式' }

      const b64 = fs.readFileSync(file).toString('base64')
      return { ok: true, url: `data:${mime};base64,${b64}` }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  ipcMain.handle('hub:theme', (_e, theme) => {
    if (win && !win.isDestroyed()) {
      try {
        win.setTitleBarOverlay(theme === 'light'
          ? { color: '#eef3fa', symbolColor: '#58657a', height: 50 }
          : { color: '#0e1319', symbolColor: '#8b96a8', height: 50 })
      } catch {}
    }
    return true
  })

  ipcMain.handle('hub:pickFolder', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '选择工作区目录',
      properties: ['openDirectory', 'createDirectory']
    })
    if (r.canceled || !r.filePaths[0]) return null
    return r.filePaths[0]
  })

  ipcMain.handle('hub:openFolder', async (_e, p) => {
    const target = p || rt.workspace
    await shell.openPath(target)
    return true
  })

  // 工程预览：只允许打开 http/https，后台进程只能由用户主动停止
  ipcMain.handle('hub:openUrl', async (_e, { url }) => {
    try {
      const u = new URL(String(url || ''))
      if (!/^https?:$/.test(u.protocol)) return { ok: false, error: '只支持 http/https 地址' }
      await shell.openExternal(u.toString())
      return { ok: true }
    } catch (err) {
      return { ok: false, error: '地址无效：' + (err?.message || err) }
    }
  })

  ipcMain.handle('hub:stopProcess', (_e, { id }) => {
    try {
      if (!id) return { ok: false, error: '缺少进程 id' }
      const r = require('./background').stop(String(id))
      if (!r.ok) return r
      return { ok: true, already: !!r.already, job: r.job }
    } catch (err) {
      return { ok: false, error: err?.message || String(err) }
    }
  })

  ipcMain.handle('hub:runtimeInfo', async () => {
    try {
      const runtimeEnv = require('./runtime-env')
      const environment = require('./environment')
      runtimeEnv.ensure()
      const info = await environment.detect(runtimeEnv.env(), true)
      if (rt) rt.envInfo = info
      return { ok: true, info, summary: environment.summary(info), binDir: runtimeEnv.binDir() }
    } catch (err) {
      return { ok: false, error: err?.message || String(err) }
    }
  })
}