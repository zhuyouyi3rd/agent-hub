'use strict'
const fs = require('fs')
const path = require('path')
const OUT = path.join(__dirname, '..', '..', 'shots')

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

  console.log('文件识别：')
  console.log(await ev(`(() => {
    const cases = ['她记得海的样子_插图.png','她记得海的样子.md','notes/plan.md','main.js',
                   '不是文件的一句话','https://a.com/x.png','v1.2','Agent Hub','package.json']
    return cases.map(c => (looksLikeFile(c) ? '  ✓ 文件   ' : '  ✗ 不是   ') + c).join('\\n')
  })()`))

  console.log('\n渲染结果：')
  console.log(await ev(`mdInline('文件位置：工作区根目录 \\\`她记得海的样子_插图.png\\\`，共 1.2 MB')`))
  console.log(await ev(`mdInline('原文在 \\\`她记得海的样子.md\\\`，插图对应意象')`))

  // 造几条消息实测点击
  console.log('\n往聊天区插两条样例并截图…')
  await ev(`(() => {
    window.__oldChat = document.querySelector('#chat').innerHTML
    document.querySelector('#chat').innerHTML = ''
    return true
  })()`)

  await ev(`(async () => {
    const r = await window.hub.init()
    return 'ok'
  })()`)

  // 直接构造两条 agent 消息
  await ev(`(() => {
    const chat = document.querySelector('#chat')
    chat.insertAdjacentHTML('beforeend', \`
      <div class="msg agent">
        <div class="head"><span class="who" style="color:#a78bfa">千问</span><span class="time">22:50</span></div>
        <div class="body">
          <div class="md-p">插画已生成完毕。</div>
          <div class="md-p">• 文件位置：工作区根目录 <code class="flink" data-file="她记得海的样子_插图.png">她记得海的样子_插图.png</code>（16:9 横构图，约 1.2 MB）</div>
          <div class="md-p">小说原文在 <code class="flink" data-file="她记得海的样子.md">她记得海的样子.md</code>，插图与文章意象对应。</div>
        </div>
      </div>\`)
    return document.querySelectorAll('.flink').length
  })()`)

  await new Promise(r => setTimeout(r, 500))
  const r = await send('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(path.join(OUT, 'file-links.png'), Buffer.from(r.data, 'base64'))
  console.log('📸 file-links.png')

  // 测点击（文件不存在时应该 toast 报错，而不是崩）
  console.log('\n点一个不存在的文件，看是否优雅报错：')
  console.log('  ' + await ev(`(async () => {
    const el = document.querySelector('.flink')
    el.click()
    await new Promise(r => setTimeout(r, 900))
    const t = document.querySelector('#toast')
    return t ? ('toast: ' + t.textContent) : '没有 toast'
  })()`))

  ws.close()
})().catch(e => { console.error('失败:', e.message); process.exit(1) })