'use strict'
/**
 * 本地数据库（SQLite，用 Electron 自带的 node:sqlite，零依赖）。
 *
 * 分工原则：
 *   - 数据库管「元数据」：工作区、成员、通道、消息、快照索引
 *   - git 管「文件内容的历史」，磁盘管「当前文件」
 *   不把文件塞进数据库，那是拿数据库当网盘用。
 */
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { app } = require('electron')

let db = null
let dbFile = ''
let currentScope = ''   // 账号 id；legacy 账号是空串

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS workspaces (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  path         TEXT NOT NULL,
  created_at   INTEGER,
  last_used_at INTEGER
);

CREATE TABLE IF NOT EXISTS providers (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  base_url      TEXT,
  api_key       TEXT,
  models        TEXT,
  image_model   TEXT,
  enable_search INTEGER DEFAULT 0,
  input_price   REAL DEFAULT 0,
  output_price  REAL DEFAULT 0,
  image_price   REAL DEFAULT 0,
  model_prices  TEXT,
  sort          INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS agents (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  color         TEXT,
  provider_id   TEXT,
  model         TEXT,
  permission    TEXT DEFAULT 'standard',
  system_prompt TEXT,
  enabled       INTEGER DEFAULT 1,
  sort          INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sessions (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  created_at   INTEGER,
  updated_at   INTEGER,
  history      TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  agent_id   TEXT,
  agent_name TEXT,
  role       TEXT NOT NULL,
  kind       TEXT,
  content    TEXT,
  tool_name  TEXT,
  tool_ok    INTEGER,
  created_at INTEGER,
  payload    TEXT
);

CREATE TABLE IF NOT EXISTS snapshots (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  commit_hash  TEXT,
  label        TEXT,
  file_count   INTEGER,
  created_at   INTEGER,
  hidden       INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS canvases (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name         TEXT NOT NULL,
  data         TEXT,
  created_at   INTEGER,
  updated_at   INTEGER
);

CREATE INDEX IF NOT EXISTS idx_canvases_ws ON canvases(workspace_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS flow_runs (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  flow_id      TEXT,
  started_at   INTEGER,
  finished_at  INTEGER,
  status       TEXT,
  data         TEXT,
  updated_at   INTEGER
);

CREATE INDEX IF NOT EXISTS idx_flow_runs_ws ON flow_runs(workspace_id, started_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  content,
  content='messages',
  content_rowid='id'
);

DROP TRIGGER IF EXISTS messages_ai;
CREATE TRIGGER messages_ai AFTER INSERT ON messages
WHEN new.role != 'tool' AND length(trim(new.content)) > 0 BEGIN
  INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
END;

DROP TRIGGER IF EXISTS messages_ad;
CREATE TRIGGER messages_ad AFTER DELETE ON messages
WHEN old.role != 'tool' BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES('delete', old.id, old.content);
END;

DROP TRIGGER IF EXISTS messages_au;
CREATE TRIGGER messages_au AFTER UPDATE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES('delete', old.id, old.content);
  INSERT INTO messages_fts(rowid, content) SELECT new.id, new.content
    WHERE new.role != 'tool' AND length(trim(new.content)) > 0;
END;

CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id);
CREATE INDEX IF NOT EXISTS idx_snapshots_ws ON snapshots(workspace_id, created_at DESC);
`

/** 数据库放哪：跟 config.json 一样按账号分 */
function fileFor(scope) {
  const base = scope
    ? path.join(app.getPath('userData'), 'users', scope)
    : app.getPath('userData')
  return path.join(base, 'hub.db')
}

function open(scope = '') {
  if (db && currentScope === scope) return db
  close()
  currentScope = scope
  dbFile = fileFor(scope)
  fs.mkdirSync(path.dirname(dbFile), { recursive: true })
  const { DatabaseSync } = require('node:sqlite')
  db = new DatabaseSync(dbFile)
  db.exec(SCHEMA)
  migrate()
  return db
}

/**
 * 老版本每个工作区只有一张画布（flows.workspace_id 主键）。
 * 这里把它迁进 canvases；同时给 flow_runs 补上 flow_id。
 * 迁移完成后删掉老表，避免用户删掉画布后下次启动又“复活”。
 */
function migrate() {
  const d = handle()
  try {
    const pcols = d.prepare('PRAGMA table_info(providers)').all().map(c => c.name)
    if (!pcols.includes('input_price')) d.exec('ALTER TABLE providers ADD COLUMN input_price REAL DEFAULT 0')
    if (!pcols.includes('output_price')) d.exec('ALTER TABLE providers ADD COLUMN output_price REAL DEFAULT 0')
    if (!pcols.includes('image_price')) d.exec('ALTER TABLE providers ADD COLUMN image_price REAL DEFAULT 0')
    if (!pcols.includes('model_prices')) d.exec('ALTER TABLE providers ADD COLUMN model_prices TEXT')
  } catch (err) {
    console.error('[db] providers 价格字段迁移失败', err?.message || err)
  }

  try {
    const cols = d.prepare('PRAGMA table_info(flow_runs)').all().map(c => c.name)
    if (!cols.includes('flow_id')) d.exec('ALTER TABLE flow_runs ADD COLUMN flow_id TEXT')
    d.exec('CREATE INDEX IF NOT EXISTS idx_flow_runs_flow ON flow_runs(workspace_id, flow_id, started_at DESC)')
  } catch (err) {
    console.error('[db] flow_runs 字段迁移失败', err?.message || err)
  }

  try {
    const cols = d.prepare('PRAGMA table_info(snapshots)').all().map(c => c.name)
    if (!cols.includes('hidden')) d.exec('ALTER TABLE snapshots ADD COLUMN hidden INTEGER DEFAULT 0')
  } catch (err) {
    console.error('[db] snapshots 字段迁移失败', err?.message || err)
  }

  try {
    const old = d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='flows'").get()
    if (!old) return
    const rows = d.prepare('SELECT workspace_id, data, updated_at FROM flows').all()
    if (rows.length) {
      d.exec('BEGIN')
      try {
        for (const row of rows) {
          const id = 'flegacy-' + String(row.workspace_id)
          const exists = d.prepare('SELECT id FROM canvases WHERE id = ?').get(id)
          const now = Number(row.updated_at) || Date.now()
          if (!exists) {
            const doc = safeJson(row.data, {}) || {}
            doc.id = id
            doc.name = String(doc.name || '工作流画布').slice(0, 80)
            doc.workspaceId = String(row.workspace_id)
            d.prepare(
              `INSERT INTO canvases (id, workspace_id, name, data, created_at, updated_at) VALUES (?,?,?,?,?,?)`
            ).run(id, String(row.workspace_id), doc.name, JSON.stringify(doc), now, now)
          }
          d.prepare(
            "UPDATE flow_runs SET flow_id = ? WHERE workspace_id = ? AND (flow_id IS NULL OR flow_id = '')"
          ).run(id, String(row.workspace_id))
        }
        d.exec('COMMIT')
      } catch (err) {
        try { d.exec('ROLLBACK') } catch {}
        throw err
      }
    }
    d.exec('DROP TABLE IF EXISTS flows')
  } catch (err) {
    console.error('[db] 画布迁移失败', err?.message || err)
  }
}

function close() {
  if (db) {
    try { db.close() } catch {}
    db = null
  }
}

function handle() {
  if (!db) throw new Error('数据库还没打开')
  return db
}

let txDepth = 0

/** 支持嵌套调用：只在最外层真正 BEGIN/COMMIT */
function inTx(fn) {
  const d = handle()
  if (txDepth === 0) d.exec('BEGIN')
  txDepth++
  try {
    const r = fn(d)
    txDepth--
    if (txDepth === 0) d.exec('COMMIT')
    return r
  } catch (err) {
    txDepth--
    if (txDepth === 0) { try { d.exec('ROLLBACK') } catch {} }
    throw err
  }
}

// ───────────────────────── 配置（providers / agents / workspaces / settings）

/** 从表里组装出和原来 config.json 一样形状的对象 */
function readConfig() {
  const d = handle()
  const providers = d.prepare('SELECT * FROM providers ORDER BY sort, name').all().map(p => ({
    id: p.id,
    name: p.name,
    baseUrl: p.base_url || '',
    apiKey: p.api_key || '',
    models: safeJson(p.models, []),
    imageModel: p.image_model || '',
    enableSearch: !!p.enable_search,
    inputPrice: Number(p.input_price) || 0,
    outputPrice: Number(p.output_price) || 0,
    imagePrice: Number(p.image_price) || 0,
    modelPrices: safeJson(p.model_prices, {}) || {}
  }))

  const agents = d.prepare('SELECT * FROM agents ORDER BY sort, name').all().map(a => ({
    id: a.id,
    name: a.name,
    color: a.color || '#4aa8ff',
    providerId: a.provider_id || '',
    model: a.model || '',
    permission: a.permission || 'standard',
    system: a.system_prompt || ''
  }))

  const workspaces = d.prepare('SELECT * FROM workspaces ORDER BY created_at').all().map(w => ({
    id: w.id,
    name: w.name,
    path: w.path
  }))

  const settings = {}
  for (const row of d.prepare('SELECT * FROM settings').all()) {
    settings[row.key] = safeJson(row.value, row.value)
  }

  return { providers, agents, workspaces, ...settings }
}

function writeConfig(cfg) {
  const d = handle()
  inTx((tx) => {
    // 通道
    tx.prepare('DELETE FROM providers').run()
    const insP = tx.prepare(
      'INSERT INTO providers (id,name,base_url,api_key,models,image_model,enable_search,input_price,output_price,image_price,model_prices,sort) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)'
    )
    ;(cfg.providers || []).forEach((p, i) => {
      insP.run(
        String(p.id), String(p.name || ''), p.baseUrl || '', p.apiKey || '',
        JSON.stringify(p.models || []), p.imageModel || '', p.enableSearch ? 1 : 0,
        Number(p.inputPrice) || 0, Number(p.outputPrice) || 0, Number(p.imagePrice) || 0,
        JSON.stringify(p.modelPrices && typeof p.modelPrices === 'object' ? p.modelPrices : {}), i
      )
    })

    // 成员
    tx.prepare('DELETE FROM agents').run()
    const insA = tx.prepare(
      'INSERT INTO agents (id,name,color,provider_id,model,permission,system_prompt,enabled,sort) VALUES (?,?,?,?,?,?,?,?,?)'
    )
    ;(cfg.agents || []).forEach((a, i) => {
      insA.run(
        String(a.id), String(a.name || '成员'), a.color || '#4aa8ff',
        a.providerId || '', a.model || '', a.permission || 'standard',
        a.system || '', 1, i
      )
    })

    // 工作区
    tx.prepare('DELETE FROM workspaces').run()
    const insW = tx.prepare('INSERT INTO workspaces (id,name,path,created_at,last_used_at) VALUES (?,?,?,?,?)')
    const now = Date.now()
    ;(cfg.workspaces || []).forEach((w) => {
      insW.run(String(w.id), String(w.name || '工作区'), String(w.path || ''), now, 0)
    })

    // 其它零散设置
    const insS = tx.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)')
    for (const [k, v] of Object.entries(cfg)) {
      if (['providers', 'agents', 'workspaces'].includes(k)) continue
      insS.run(k, JSON.stringify(v))
    }
  })
}

function touchWorkspace(id) {
  try {
    handle().prepare('UPDATE workspaces SET last_used_at = ? WHERE id = ?').run(Date.now(), id)
  } catch {}
}

// ───────────────────────── 消息

/** 一次任务用 (workspaceId + 起始时间) 做会话 id，同一工作区可以有多段历史 */
function ensureSession(sessionId, workspaceId) {
  const d = handle()
  const now = Date.now()
  const row = d.prepare('SELECT id FROM sessions WHERE id = ?').get(sessionId)
  if (!row) {
    d.prepare('INSERT INTO sessions (id,workspace_id,created_at,updated_at) VALUES (?,?,?,?)')
      .run(sessionId, workspaceId, now, now)
  } else {
    d.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, sessionId)
  }
}

/** 只把这些事件存进消息表：能重放的那几类 */
const PERSIST_TYPES = new Set([
  'user_echo', 'user_msg', 'agent_msg', 'agent_say',
  'tool_start', 'tool_end', 'handoff', 'system', 'error'
])

/** 把事件类型翻译成 SQL 里好查的角色 */
const ROLE_MAP = {
  user_echo: 'user',
  user_msg: 'user',
  agent_msg: 'agent',
  agent_say: 'agent',
  handoff: 'agent',
  tool_start: 'tool',
  tool_end: 'tool',
  system: 'system',
  error: 'error'
}

/**
 * 追加一条消息。
 * payload 存完整事件对象 —— 前端 replay() 原样用，不用跟着表结构改。
 */
function addMessage({ sessionId, workspaceId, agentId, agentName, role, kind, content, toolName, toolOk, at, payload }) {
  const d = handle()
  if (workspaceId) ensureSession(sessionId, workspaceId)
  const info = d.prepare(
    `INSERT INTO messages (session_id,agent_id,agent_name,role,kind,content,tool_name,tool_ok,created_at,payload)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).run(
    String(sessionId || ''), agentId || '', agentName || '',
    ROLE_MAP[role] || String(role || 'system'), kind || '',
    String(content ?? ''),
    toolName || '', toolOk == null ? null : (toolOk ? 1 : 0),
    at || Date.now(), payload ? JSON.stringify(payload) : ''
  )
  return Number(info.lastInsertRowid)
}

/** 保存会话状态（各成员的模型上下文），整体 JSON 存一列 */
function saveSessionState(sessionId, workspaceId, stateJson) {
  const d = handle()
  ensureSession(sessionId, workspaceId)
  d.prepare('UPDATE sessions SET history = ?, updated_at = ? WHERE id = ?')
    .run(stateJson || '', Date.now(), String(sessionId))
}

function loadSessionState(sessionId) {
  const row = handle().prepare('SELECT * FROM sessions WHERE id = ?').get(String(sessionId))
  if (!row || !row.history) return null
  return safeJson(row.history, null)
}

/** 取某个工作区的全部消息（按 id 顺序 = 时间顺序） */
function listMessages(sessionId, limit = 2000) {
  const d = handle()
  const rows = d.prepare(
    'SELECT * FROM messages WHERE session_id = ? ORDER BY id LIMIT ?'
  ).all(String(sessionId), limit)
  return rows.map(r => {
    const ev = r.payload ? safeJson(r.payload, null) : null
    if (!ev) return null
    ev._dbId = r.id          // 前端删除时要用
    return ev
  }).filter(Boolean)
}

function listMessagesInWorkspace(workspaceIds) {
  if (!workspaceIds.length) return []
  const d = handle()
  const marks = workspaceIds.map(() => '?').join(',')
  const rows = d.prepare(
    `SELECT m.* FROM messages m
     JOIN sessions s ON s.id = m.session_id
     WHERE s.workspace_id IN (${marks}) ORDER BY m.id LIMIT 4000`
  ).all(...workspaceIds.map(String))
  return rows.map(r => r.payload ? safeJson(r.payload, null) : null).filter(Boolean)
}

function deleteMessage(id) {
  return handle().prepare('DELETE FROM messages WHERE id = ?').run(Number(id)).changes > 0
}

function clearSession(sessionId) {
  return handle().prepare('DELETE FROM messages WHERE session_id = ?').run(String(sessionId)).changes
}

/**
 * 全文检索。
 * FTS5 默认分词器不切中文词（「赞美诗歌」会当一个整 token），
 * 所以再补一条 LIKE 兜底：短中文词也能命中。
 */
function searchMessages(query, limit = 60) {
  const q = String(query || '').trim()
  if (!q) return []
  const d = handle()
  const seen = new Set()
  const out = []

  const push = (rows) => {
    for (const r of rows) {
      if (seen.has(r.id)) continue
      seen.add(r.id)
      const ev = r.payload ? safeJson(r.payload, {}) : {}
      out.push({ ...ev, __id: r.id, __session: r.session_id })
      if (out.length >= limit) return true
    }
    return false
  }

  // 1) FTS5（英文/长词更准）
  try {
    const phrase = '"' + q.replace(/"/g, '""') + '"'
    const rows = d.prepare(
      `SELECT m.* FROM messages_fts f JOIN messages m ON m.id = f.rowid
       WHERE messages_fts MATCH ? ORDER BY m.id DESC LIMIT ?`
    ).all(phrase, limit)
    if (push(rows)) return out
  } catch {}

  // 2) LIKE 兜底（中文短词）
  try {
    const rows = d.prepare(
      `SELECT * FROM messages
       WHERE content LIKE ? ESCAPE '\\' AND role != 'tool'
       ORDER BY id DESC LIMIT ?`
    ).all('%' + q.replace(/[%_\\]/g, m => '\\' + m) + '%', limit)
    push(rows)
  } catch {}

  return out
}

// ───────────────────────── 快照索引

function addSnapshot({ id, workspaceId, commitHash, label, fileCount, at }) {
  try {
    handle().prepare(
      `INSERT INTO snapshots (id,workspace_id,commit_hash,label,file_count,created_at,hidden)
       VALUES (?,?,?,?,?,?,0)
       ON CONFLICT(id) DO UPDATE SET
         workspace_id=excluded.workspace_id,
         commit_hash=excluded.commit_hash,
         label=excluded.label,
         file_count=excluded.file_count,
         created_at=excluded.created_at`
    ).run(String(id), String(workspaceId), commitHash || '', label || '', fileCount || 0, at || Date.now())
  } catch {}
}

function renameSnapshot({ id, workspaceId, commitHash, label, at }) {
  handle().prepare(
    `INSERT INTO snapshots (id,workspace_id,commit_hash,label,file_count,created_at,hidden)
     VALUES (?,?,?,?,0,?,0)
     ON CONFLICT(id) DO UPDATE SET label=excluded.label, hidden=0`
  ).run(String(id), String(workspaceId), commitHash || '', String(label || ''), at || Date.now())
  return true
}

function hideSnapshot({ id, workspaceId, commitHash, label, at }) {
  handle().prepare(
    `INSERT INTO snapshots (id,workspace_id,commit_hash,label,file_count,created_at,hidden)
     VALUES (?,?,?,?,0,?,1)
     ON CONFLICT(id) DO UPDATE SET hidden=1`
  ).run(String(id), String(workspaceId), commitHash || '', label || '', at || Date.now())
  return true
}

function listSnapshots(workspaceId, limit = 60) {
  return handle().prepare(
    'SELECT * FROM snapshots WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?'
  ).all(String(workspaceId), limit)
}

function deleteSnapshot(id) {
  return handle().prepare('DELETE FROM snapshots WHERE id = ?').run(String(id)).changes > 0
}

// ───────────────────────── 工作流画布

function canvasName(name) {
  return String(name || '').trim().slice(0, 80) || '未命名画布'
}

function newCanvasId() {
  return 'f-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex')
}

function listCanvases(workspaceId) {
  const rows = handle().prepare(
    'SELECT id,name,data,created_at,updated_at FROM canvases WHERE workspace_id = ? ORDER BY updated_at DESC, created_at ASC'
  ).all(String(workspaceId))
  return rows.map(row => {
    const doc = safeJson(row.data, {}) || {}
    return {
      id: row.id,
      name: row.name,
      workspaceId: String(workspaceId),
      nodeCount: Array.isArray(doc.nodes) ? doc.nodes.length : 0,
      edgeCount: Array.isArray(doc.edges) ? doc.edges.length : 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  })
}

function getCanvas(id) {
  const row = handle().prepare('SELECT id,workspace_id,name,data,created_at,updated_at FROM canvases WHERE id = ?').get(String(id))
  if (!row) return null
  const doc = safeJson(row.data, {}) || {}
  doc.id = row.id
  doc.workspaceId = row.workspace_id
  doc.name = row.name
  doc.createdAt = row.created_at
  doc.updatedAt = row.updated_at
  return doc
}

function createCanvas({ workspaceId, name, data }) {
  const id = newCanvasId()
  const now = Date.now()
  const doc = {
    ...(data && typeof data === 'object' ? data : {}),
    id,
    workspaceId: String(workspaceId),
    name: canvasName(name)
  }
  handle().prepare(
    'INSERT INTO canvases (id, workspace_id, name, data, created_at, updated_at) VALUES (?,?,?,?,?,?)'
  ).run(id, String(workspaceId), doc.name, JSON.stringify(doc), now, now)
  doc.createdAt = now
  doc.updatedAt = now
  return doc
}

function saveCanvas(canvas) {
  if (!canvas || !canvas.id) throw new Error('画布缺少 id')
  const row = handle().prepare('SELECT workspace_id FROM canvases WHERE id = ?').get(String(canvas.id))
  if (!row) throw new Error('画布不存在')
  const doc = { ...canvas, id: String(canvas.id), workspaceId: row.workspace_id, name: canvasName(canvas.name) }
  doc.updatedAt = Date.now()
  handle().prepare('UPDATE canvases SET name = ?, data = ?, updated_at = ? WHERE id = ?').run(
    doc.name, JSON.stringify(doc), doc.updatedAt, doc.id
  )
  return doc
}

function renameCanvas(id, name) {
  const doc = getCanvas(id)
  if (!doc) throw new Error('画布不存在')
  doc.name = canvasName(name)
  return saveCanvas(doc)
}

function deleteCanvas(id) {
  const changes = handle().prepare('DELETE FROM canvases WHERE id = ?').run(String(id)).changes
  if (changes > 0) {
    try { handle().prepare('DELETE FROM flow_runs WHERE flow_id = ?').run(String(id)) } catch {}
    return true
  }
  return false
}

function findCanvasReferences(workspaceId, targetId) {
  const rows = handle().prepare('SELECT id,name,data FROM canvases WHERE workspace_id = ?').all(String(workspaceId))
  const out = []
  for (const row of rows) {
    if (row.id === targetId) continue
    const doc = safeJson(row.data, {}) || {}
    const nodes = Array.isArray(doc.nodes) ? doc.nodes : []
    if (nodes.some(n => n && n.type === 'subflow' && String(n.subflowId || '') === String(targetId))) {
      out.push({ id: row.id, name: row.name })
    }
  }
  return out
}

function saveFlowRun(run) {
  if (!run || !run.id) return
  handle().prepare(
    `INSERT INTO flow_runs (id, workspace_id, flow_id, started_at, finished_at, status, data, updated_at)
     VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       workspace_id = excluded.workspace_id,
       flow_id = excluded.flow_id,
       started_at = excluded.started_at,
       finished_at = excluded.finished_at,
       status = excluded.status,
       data = excluded.data,
       updated_at = excluded.updated_at`
  ).run(
    String(run.id),
    String(run.workspaceId || ''),
    String(run.flowId || ''),
    Number(run.startedAt) || Date.now(),
    Number(run.finishedAt) || null,
    String(run.status || 'running'),
    JSON.stringify(run),
    Date.now()
  )
}

function listFlowRuns(workspaceId, flowId, limit = 30) {
  const d = handle()
  const rows = flowId
    ? d.prepare(
      'SELECT data FROM flow_runs WHERE workspace_id = ? AND flow_id = ? ORDER BY started_at DESC LIMIT ?'
    ).all(String(workspaceId), String(flowId), Number(limit) || 30)
    : d.prepare(
      'SELECT data FROM flow_runs WHERE workspace_id = ? ORDER BY started_at DESC LIMIT ?'
    ).all(String(workspaceId), Number(limit) || 30)
  return rows.map(r => safeJson(r.data, null)).filter(Boolean)
}

// ───────────────────────── 迁移

function countRows(table) {
  try { return handle().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n } catch { return 0 }
}

/**
 * 把老版本的文件数据搬进数据库。
 * 返回 { migrated, reason }，调用方据此决定要不要备份 config.json。
 */
function migrateFrom({ cfg, sessionsByWorkspace }) {
  const d = handle()
  const already = countRows('providers') + countRows('agents') + countRows('workspaces')
  if (already > 0) return { migrated: false, reason: '数据库已有数据，跳过迁移' }

  const expectAgents = (cfg.agents || []).length
  const expectProviders = (cfg.providers || []).length
  const expectWs = (cfg.workspaces || []).length

  inTx((tx) => {
    writeConfig(cfg)

    // 历史消息
    const ins = tx.prepare(
      `INSERT INTO messages (session_id,agent_id,agent_name,role,kind,content,tool_name,tool_ok,created_at,payload)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    )
    for (const [wsId, logs] of Object.entries(sessionsByWorkspace || {})) {
      if (!Array.isArray(logs) || !logs.length) continue
      const sid = `ws:${wsId}`
      tx.prepare('INSERT OR IGNORE INTO sessions (id,workspace_id,created_at,updated_at) VALUES (?,?,?,?)')
        .run(sid, wsId, Date.now(), Date.now())
      for (const ev of logs) {
        if (!ev || typeof ev !== 'object') continue
        // 只搬需要重放的；snap_added / agent_status 这类不落库
        if (!PERSIST_TYPES.has(ev.type)) continue
        ins.run(
          sid, ev.agentId || '', ev.agentName || '',
          ROLE_MAP[ev.type] || 'system', ev.type || '',
          String(ev.text || ev.content || ''), ev.name || '',
          ev.ok == null ? null : (ev.ok ? 1 : 0),
          ev.at || Date.now(), JSON.stringify(ev)
        )
      }
    }
  })

  // 校验：行数对不上就认为迁移不可信
  const got = { agents: countRows('agents'), providers: countRows('providers'), workspaces: countRows('workspaces') }
  if (got.agents !== expectAgents || got.providers !== expectProviders || got.workspaces !== expectWs) {
    throw new Error(`迁移校验失败：期望 ${expectAgents}/${expectProviders}/${expectWs}，实际 ${got.agents}/${got.providers}/${got.workspaces}`)
  }
  return { migrated: true, reason: 'ok', stats: { ...got, messages: countRows('messages') } }
}

function safeJson(s, fallback) {
  try { return JSON.parse(s) } catch { return fallback }
}

function stats() {
  return {
    file: dbFile,
    workspaces: countRows('workspaces'),
    agents: countRows('agents'),
    providers: countRows('providers'),
    messages: countRows('messages'),
    snapshots: countRows('snapshots'),
    canvases: countRows('canvases'),
    flowRuns: countRows('flow_runs')
  }
}

module.exports = {
  open, close, fileFor, handle, inTx,
  readConfig, writeConfig, touchWorkspace,
  ensureSession, saveSessionState, loadSessionState, addMessage, listMessages, listMessagesInWorkspace,
  deleteMessage, clearSession, searchMessages,
  addSnapshot, renameSnapshot, hideSnapshot, listSnapshots, deleteSnapshot,
  listCanvases, getCanvas, createCanvas, saveCanvas, renameCanvas, deleteCanvas, findCanvasReferences,
  saveFlowRun, listFlowRuns,
  migrateFrom, stats
}