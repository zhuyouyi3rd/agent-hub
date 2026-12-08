'use strict'
/** 发一个最短任务触发收尾，验证 .tmp 被清、根目录文件不动 */
const fs = require('fs')
const path = require('path')

;(async () => {
  const list = await (await fetch('http://127.0.0.1:9222/json/list')).json()
  const page = list.find(t => t.type === 'page' && t.url.includes('index.html'))
  if (!page) throw new Error('主界面没开')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  let id = 0
  const pending = new Map()
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data)
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id) }
  }
  const send = (method, params = {}) => new Promise(res => {
    const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params }))
  })
  const ev = async (x) => (await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true })).result?.value

  const wsPath = await ev('(async()=>String((await window.hub.init()).state.workspace))()')
  console.log('当前工作区:', wsPath)
  const TMP = path.join(wsPath, '.tmp')
  const KEEP = path.join(wsPath, 'keep_me.txt')

  const listTmp = () => {
    if (!fs.existsSync(TMP)) return null
    const out = []
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name)
        if (e.isDirectory()) walk(f); else out.push(path.relative(TMP, f))
      }
    }
    walk(TMP); return out
  }

  console.log('跑之前 .tmp:', listTmp())
  console.log('跑之前根目录有 keep_me.txt:', fs.existsSync(KEEP))

  console.log('\n派一个最短任务…')
  const who = await ev(`(async () => {
    const st = await window.hub.init()
    const target = st.state.roster.find(a => a.name.includes('千问')) || st.state.roster[0]
    if (!target) return '没有成员'
    await window.hub.send({ targets: [target.id], mode: 'parallel', text: '只回四个字：收到，完毕。不要调用任何工具。' })
    return target.name + ' (' + target.id + ')'
  })()`)
  console.log('  派给了:', who)

  for (let i = 0; i < 50; i++) {
    await new Promise(r => setTimeout(r, 1000))
    const busy = await ev(`(async () => {
      const st = await window.hub.init()
      return st.state.roster.some(a => a.status === 'running')
    })()`)
    if (!busy) { console.log('  ' + (i + 1) + ' 秒后跑完'); break }
    if (i === 49) console.log('  等超时了')
  }

  await new Promise(r => setTimeout(r, 1500))
  const after = listTmp()
  console.log('\n跑完之后 .tmp:', after === null ? '目录已整个删掉 ✓' : JSON.stringify(after))
  console.log('根目录 keep_me.txt:', fs.existsSync(KEEP) ? '还在 ✓' : '被误删 ✗')

  const tips = await ev(`(() => {
    const t = [...document.querySelectorAll('#chat > div')].map(d => d.textContent.trim())
      .filter(x => x.includes('收尾') || x.includes('临时文件'))
    return t.length ? t[t.length - 1].slice(0, 100) : '(没看到收尾提示)'
  })()`)
  console.log('界面收尾提示:', tips)
  ws.close()
})().catch(e => { console.error('失败:', e.message); process.exit(1) })