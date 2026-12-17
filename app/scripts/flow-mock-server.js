'use strict'
/**
 * 工作流画布端到端验证用的极小 OpenAI 兼容服务。
 * 不读写工作区文件，只用 prompt 标记触发不同场景：
 *   [fail]              总是返回 500
 *   [fail-once:key]     同一个 key 第一次返回 500，之后成功
 *   [ask]               第一次调用返回 ask_user 工具调用，拿到 tool 结果后成功
 *   [cmd]               第一次调用返回 run_command，拿到 tool 结果后成功
 *   [loop]              一直返回 list_files 工具调用（用来触发最大步数）
 * 用法：node scripts/flow-mock-server.js [端口] [日志文件]
 */
const http = require('http')
const fs = require('fs')

const PORT = Number(process.argv[2]) || 8799
const LOG = process.argv[3] || 'flow-mock-log.jsonl'
let seq = 0
const failOnce = new Map()

function toolCall(name, args) {
  return {
    id: 'call_' + (++seq),
    type: 'function',
    function: { name, arguments: JSON.stringify(args || {}) }
  }
}

http.createServer((req, res) => {
  let body = ''
  req.on('data', c => { body += c })
  req.on('end', () => {
    let payload = {}
    try { payload = JSON.parse(body || '{}') } catch {}
    const msgs = payload.messages || []
    let lastUserIndex = -1
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === 'user') { lastUserIndex = i; break }
    }
    const lastUser = String(msgs[lastUserIndex]?.content || '')
    const tail = lastUserIndex >= 0 ? msgs.slice(lastUserIndex + 1) : []
    const toolCount = tail.filter(m => m.role === 'tool').length
    const tailTools = tail.filter(m => m.role === 'tool').map(m => String(m.content || '').slice(0, 300))
    try {
      fs.appendFileSync(LOG, JSON.stringify({ at: Date.now(), url: req.url, userCount: msgs.filter(m => m.role === 'user').length, toolCount, tailTools, lastUser }) + '\n')
    } catch {}

    const failOnceMark = lastUser.match(/\[fail-once:([^\]]+)\]/)
    if (lastUser.includes('[fail]')) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { message: '模拟节点失败' } }))
      return
    }
    if (failOnceMark) {
      const key = failOnceMark[1]
      const n = failOnce.get(key) || 0
      failOnce.set(key, n + 1)
      if (n === 0) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: { message: '模拟第一次失败' } }))
        return
      }
    }

    let message
    const pick = lastUser.match(/\[pick:([^\]]+)\]/)
    if (pick) {
      // 供条件分支节点用的确定性选择
      message = { role: 'assistant', content: `根据要求判断。\n【选择】${pick[1]}` }
    } else if (lastUser.includes('[ask]') && toolCount === 0) {
      message = {
        role: 'assistant',
        content: '',
        tool_calls: [toolCall('ask_user', {
          question: '画布内的决策按钮能正常工作吗？',
          options: ['可以', '再等等']
        })]
      }
    } else if (lastUser.includes('[cmd]') && toolCount === 0) {
      message = {
        role: 'assistant',
        content: '',
        tool_calls: [toolCall('run_command', { command: 'echo inline-confirm-ok' })]
      }
    } else if (lastUser.includes('[loop]')) {
      message = {
        role: 'assistant',
        content: '',
        tool_calls: [toolCall('list_files', { path: '.' })]
      }
    } else {
      message = { role: 'assistant', content: '模拟产出：这一步已经完成。' }
    }

    const out = {
      id: 'flowtest-' + (++seq),
      object: 'chat.completion',
      choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(out))
  })
}).listen(PORT, '127.0.0.1', () => {
  console.log('flow mock on ' + PORT + ' log=' + LOG)
})
