// 验证 Electron 里 node:sqlite 能不能真的建表、写入、查询
const { app } = require('electron')
const path = require('path')
const fs = require('fs')

app.disableHardwareAcceleration()

app.whenReady().then(() => {
  const out = []
  try {
    const { DatabaseSync } = require('node:sqlite')
    const file = path.join(__dirname, '..', '..', 'shots', 'test.db')
    try { fs.unlinkSync(file) } catch {}

    const db = new DatabaseSync(file)
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        created_at INTEGER
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT,
        created_at INTEGER
      );
    `)
    out.push('✓ 建表成功')

    const ins = db.prepare('INSERT INTO workspaces (id,name,path,created_at) VALUES (?,?,?,?)')
    ins.run('w1', '我的工作区', 'D:\\data\\w1', Date.now())
    ins.run('w2', '临时工作区', 'D:\\data\\w2', Date.now())
    out.push('✓ 插入 2 行')

    const msg = db.prepare('INSERT INTO messages (session_id,role,content,created_at) VALUES (?,?,?,?)')
    for (let i = 0; i < 5; i++) msg.run('s1', i % 2 ? 'agent' : 'user', '第 ' + i + ' 条消息', Date.now())

    const rows = db.prepare('SELECT * FROM workspaces ORDER BY name').all()
    out.push('✓ 查询: ' + JSON.stringify(rows.map(r => r.name)))

    const cnt = db.prepare('SELECT COUNT(*) AS n FROM messages').get()
    out.push('✓ 消息表行数: ' + cnt.n)

    // 全文检索（作业里"检索"要有东西支撑）
    db.exec(`CREATE VIRTUAL TABLE msg_fts USING fts5(content, content='messages', content_rowid='id')`)
    db.exec(`INSERT INTO msg_fts(rowid, content) SELECT id, content FROM messages`)
    const hit = db.prepare(`SELECT content FROM msg_fts WHERE msg_fts MATCH ?`).all('第 3')
    out.push('✓ FTS5 全文检索: ' + JSON.stringify(hit.map(h => h.content)))

    // 删除
    db.prepare('DELETE FROM messages WHERE role = ?').run('user')
    out.push('✓ 删除后行数: ' + db.prepare('SELECT COUNT(*) AS n FROM messages').get().n)

    db.close()

    const size = fs.existsSync(file) ? (fs.statSync(file).size / 1024).toFixed(1) : '?'
    out.push('✓ 文件大小: ' + size + ' KB')
  } catch (err) {
    out.push('✗ 失败: ' + (err?.message || err))
  }
  console.log(out.join('\n'))
  app.quit()
})