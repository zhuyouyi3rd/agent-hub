// 检查迁移后的数据库内容
const { app } = require('electron')
const path = require('path')
const fs = require('fs')

app.disableHardwareAcceleration()

app.whenReady().then(() => {
  try {
    const { DatabaseSync } = require('node:sqlite')
    const base = process.env.APPDATA
    const file = path.join(base, 'AgentHub', 'hub.db')
    if (!fs.existsSync(file)) { console.log('数据库不存在:', file); app.quit(); return }

    const db = new DatabaseSync(file, { readOnly: true })
    const q = (sql) => db.prepare(sql).all()

    console.log('文件:', file)
    console.log('大小:', (fs.statSync(file).size / 1024).toFixed(1), 'KB\n')

    console.log('=== 表清单 ===')
    const tables = q(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    for (const t of tables) {
      const n = db.prepare(`SELECT COUNT(*) AS n FROM "${t.name}"`).get().n
      console.log(`  ${t.name.padEnd(16)} ${n} 行`)
    }

    console.log('\n=== 工作区 ===')
    for (const w of q('SELECT id,name,path FROM workspaces')) console.log(`  ${w.name}  ${w.path}`)

    console.log('\n=== 成员 ===')
    for (const a of q('SELECT id,name,model,permission FROM agents')) console.log(`  ${a.name}  模型=${a.model}  权限=${a.permission}`)

    console.log('\n=== 通道 ===')
    for (const p of q('SELECT id,name,base_url,models FROM providers')) {
      console.log(`  ${p.name}  ${p.base_url}  模型=${p.models}`)
    }

    console.log('\n=== 最近 8 条消息 ===')
    const msgs = q(`SELECT id,role,agent_name,substr(content,1,40) AS c FROM messages ORDER BY id DESC LIMIT 8`)
    for (const m of msgs.reverse()) {
      console.log(`  #${String(m.id).padEnd(4)} ${String(m.role).padEnd(12)} ${(m.agent_name||'用户').padEnd(10)} ${m.c}`)
    }

    console.log('\n=== 全文检索「插图」 ===')
    try {
      const hits = db.prepare(`SELECT m.id, substr(m.content,1,50) AS c FROM messages_fts f JOIN messages m ON m.id=f.rowid WHERE messages_fts MATCH ? LIMIT 3`).all('"插图"')
      hits.forEach(h => console.log(`  #${h.id}  ${h.c}`))
      if (!hits.length) console.log('  （没命中）')
    } catch (e) { console.log('  检索出错:', e.message) }

    console.log('\n=== 会话 ===')
    for (const s of q('SELECT id,workspace_id,length(history) AS hlen FROM sessions')) {
      console.log(`  ${s.id}  workspace=${s.workspace_id}  history=${s.hlen ? (s.hlen/1024).toFixed(1)+'KB' : '空'}`)
    }

    db.close()
  } catch (err) {
    console.error('出错:', err?.message || err)
  }
  app.quit()
})