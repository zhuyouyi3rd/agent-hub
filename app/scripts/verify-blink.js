'use strict'
;(async () => {
  const list = await (await fetch('http://127.0.0.1:9222/json/list')).json()
  const page = list.find(t => t.type === 'page' && /index\.html/.test(t.url))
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
  const ev = async (x) => (await send('Runtime.evaluate', { expression: x, returnByValue: true })).result?.value

  console.log(await ev(`(() => {
    const rows = []
    const big = document.querySelector('#memberList .av svg .eyes')
    const headBlink = document.querySelector('.msg .head .av svg .eyes')
    const chipBlink = document.querySelector('.chip .av svg .eyes')
    const cs = big ? getComputedStyle(big) : null
    rows.push('成员列表 眼睛元素=' + (big ? '有' : '无') +
      (cs ? '  animation=' + cs.animationName + '  delay=' + cs.animationDelay + '  dur=' + cs.animationDuration : ''))
    rows.push('消息头   眼睛元素=' + (headBlink ? '有' : '无'))
    rows.push('胶囊(15px)眼睛元素=' + (chipBlink ? '有(不该有)' : '无(正确)'))
    // 动画是否真的在跑
    const anims = big ? big.getAnimations().map(a => a.animationName + ':' + a.playState) : []
    rows.push('正在跑的动画=' + JSON.stringify(anims))
    return rows.join('\\n')
  })()`))

  // 连拍三帧看眼睛高度变化
  console.log('\n--- 连续采样眼睛的变换矩阵（看是否周期性压扁）---')
  for (let i = 0; i < 6; i++) {
    const t = await ev(`(() => { const g = document.querySelector('#memberList .av svg .eyes'); if (!g) return 'none'; const m = getComputedStyle(g).transform; return m })()`)
    console.log('  t' + i + ': ' + String(t).slice(0, 46))
    await new Promise(r => setTimeout(r, 260))
  }
  ws.close()
})().catch(e => { console.error(e.message); process.exit(1) })