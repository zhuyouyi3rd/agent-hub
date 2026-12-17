'use strict'
const { app } = require('electron')
const fs = require('fs')
const path = require('path')
const db = require('./db')

const DEFAULTS = {
  rosterName: 'Agent 群聊',
  providers: [
    {
      id: 'p-demo',
      name: '演示模式（不联网）',
      baseUrl: 'mock://demo',
      apiKey: '',
      models: ['demo'],
      inputPrice: 0,
      outputPrice: 0,
      imagePrice: 0,
      modelPrices: {}
    }
  ],
  agents: [
    { id: 'a-blue', name: '小蓝', color: '#4aa8ff', providerId: 'p-demo', model: 'demo', system: '', permission: 'full' },
    { id: 'a-orange', name: '小橙', color: '#ffb454', providerId: 'p-demo', model: 'demo', system: '', permission: 'full' }
  ],
  workspace: '',
  workspaces: [],
  activeWorkspace: '',
  maxSteps: 20,
  temperature: 0.7,
  computerUse: false
}

let cache = null
let currentUser = null

/** 登录后告诉 store 当前是谁，之后的读写都落到这个人的目录 */
function setUser(user) {
  currentUser = user || null
  cache = null
}

function currentUserId() {
  return currentUser?.id || ''
}

function readJsonFile(file) {
  try {
    let raw = fs.readFileSync(file, 'utf8')
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)
    return JSON.parse(raw)
  } catch { return null }
}

/** 各工作区 .hub/session.json 里的历史 */
function readWorkspaceSessions(workspaces) {
  const out = {}
  for (const w of workspaces) {
    const f = path.join(String(w.path || ''), '.hub', 'session.json')
    const data = readJsonFile(f)
    if (data && Array.isArray(data.logs) && data.logs.length) out[w.id] = data.logs
  }
  return out
}

/**
 * 登录后初始化这个账号的数据库。
 * 库里是空的，就把老的 config.json 和各工作区 session.json 搬进来。
 * 迁移成功才把 config.json 留一份 .bak，失败什么都不动。
 */
function init(scope) {
  db.open(scope)

  const st = db.stats()
  if (st.providers + st.agents + st.workspaces > 0) {
    return { migrated: false, reason: '数据库已有数据', stats: st }
  }

  const legacyCfg = readJsonFile(configFile())
  if (!legacyCfg) return { migrated: false, reason: '没有旧配置，按空库开始' }

  const cfg = { ...structuredClone(DEFAULTS), ...legacyCfg }
  const sessions = readWorkspaceSessions(cfg.workspaces || [])
  const r = db.migrateFrom({ cfg, sessionsByWorkspace: sessions })

  if (r.migrated) {
    try {
      const src = configFile()
      const bak = src + '.bak'
      if (fs.existsSync(src) && !fs.existsSync(bak)) fs.copyFileSync(src, bak)
    } catch (err) {
      console.error('[migrate] 备份 config.json 失败', err)
    }
    cache = null
  }
  return r
}

function configFile() {
  // 老账号（从单用户版本升上来的）继续用原来的 config.json，不搬文件
  if (!currentUser || currentUser.legacy) {
    return path.join(app.getPath('userData'), 'config.json')
  }
  return path.join(app.getPath('userData'), 'users', currentUser.id, 'config.json')
}

function load() {
  if (cache) return cache
  try {
    const fromDb = db.readConfig()
    cache = { ...structuredClone(DEFAULTS), ...fromDb }
  } catch (err) {
    // 数据库打不开就退回读文件，别让整个应用塌掉
    console.error('[config] 读数据库失败，退回文件模式：', err?.message || err)
    try {
      let raw = fs.readFileSync(configFile(), 'utf8')
      if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)
      cache = { ...structuredClone(DEFAULTS), ...JSON.parse(raw) }
    } catch {
      cache = structuredClone(DEFAULTS)
    }
  }
  if (!Array.isArray(cache.providers)) cache.providers = []
  if (!Array.isArray(cache.agents)) cache.agents = []
  return cache
}

function save(patch) {
  const next = { ...load(), ...(patch || {}) }
  cache = next
  try {
    db.writeConfig(next)
  } catch (e) {
    console.error('[config] 写数据库失败，退回写文件', e)
    try {
      fs.mkdirSync(path.dirname(configFile()), { recursive: true })
      fs.writeFileSync(configFile(), JSON.stringify(next, null, 2), 'utf8')
    } catch (e2) {
      console.error('[config] 保存失败', e2)
    }
  }
  return next
}

/**
 * 数据根目录。**绝对不能放在安装目录里** —— 卸载、升级、重装都会连带删掉。
 * 用户要求东西放 D 盘，所以优先用 D:\AgentHubData。
 */
function dataRoot() {
  try {
    if (fs.existsSync('D:\\')) return 'D:\\AgentHubData'
  } catch {}
  const base = app.getPath('documents') || app.getPath('userData')
  return path.join(base, 'AgentHubData')
}

function workspaceHome() {
  // 老账号（从单用户版本升上来的）继续用原来的 agents 目录，不搬数据
  if (!currentUser || currentUser.legacy) {
    const dir = path.join(dataRoot(), 'workspace')
    try { fs.mkdirSync(dir, { recursive: true }) } catch {}
    return dir
  }
  const dir = path.join(dataRoot(), 'users', currentUser.id, 'workspace')
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  return dir
}

function defaultWorkspace() {
  return path.join(workspaceHome(), '我的工作区')
}

function workspaceRoot() {
  if (process.env.AGENTHUB_WORKSPACE) {
    const dir = process.env.AGENTHUB_WORKSPACE
    try { fs.mkdirSync(dir, { recursive: true }) } catch {}
    return dir
  }
  const cfg = load()
  const dir = (cfg.workspace && cfg.workspace.trim()) || workspaceHome()
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  return dir
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true })
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name)
    const d = path.join(dst, e.name)
    if (e.isDirectory()) copyDir(s, d)
    else if (e.isFile()) {
      if (!fs.existsSync(d)) fs.copyFileSync(s, d)
    }
  }
}

/**
 * 把落在安装目录里的工作区搬出来。
 * 早期版本默认在 <安装目录>\workspace，重装一次就全没了 —— 这里做一次自动迁移。
 */
function migrateOutOfInstallDir(cfg) {
  let exeDir = ''
  try { exeDir = path.dirname(app.getPath('exe')) } catch { return false }
  exeDir = exeDir.toLowerCase()

  const inside = (p) => {
    const s = String(p || '').toLowerCase()
    return s === exeDir || s.startsWith(exeDir + path.sep)
  }

  let changed = false

  for (const w of Array.isArray(cfg.workspaces) ? cfg.workspaces : []) {
    if (!w || !w.path || !inside(w.path)) continue
    const dest = path.join(workspaceHome(), path.basename(w.path))
    try {
      if (fs.existsSync(w.path) && !fs.existsSync(dest)) copyDir(w.path, dest)
      fs.mkdirSync(dest, { recursive: true })
      console.log('[migrate] 工作区迁出安装目录:', w.path, '->', dest)
      w.path = dest
      changed = true
    } catch (err) {
      console.error('[migrate] 失败', w.path, err)
    }
  }

  // 老的默认目录也要搬
  const legacy = path.join(exeDir, 'workspace')
  const legacyDest = workspaceHome()
  try {
    if (fs.existsSync(legacy) && fs.readdirSync(legacy).length) {
      copyDir(legacy, legacyDest)
      changed = true
    }
  } catch {}

  if (cfg.workspace && inside(cfg.workspace)) {
    cfg.workspace = ''
    changed = true
  }

  return changed
}

module.exports = { DEFAULTS, load, save, init, configFile, workspaceRoot, workspaceHome, dataRoot, defaultWorkspace, migrateOutOfInstallDir, setUser, currentUserId }