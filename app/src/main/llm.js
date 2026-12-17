'use strict'

/**
 * OpenAI 兼容适配器。
 * 只要 provider 提供 /chat/completions 就能接入：
 * 官方 OpenAI / DeepSeek / 火山方舟 / 通义 / Moonshot / Ollama / LM Studio ...
 * 对应设计文档第 11 章「接入分层」与 12.6「统一 AIAdapter」。
 */

const TIMEOUT_MS = 180_000

// ────────────── 内置演示模式（baseUrl 以 mock:// 开头，不联网，用来体验交互）

let mockSeq = 0

async function mockChatRaw({ messages }) {
  const toolMsgs = messages.filter(m => m.role === 'tool')
  const userMsgs = messages.filter(m => m.role === 'user')
  const lastUser = String(userMsgs[userMsgs.length - 1]?.content || '')
  const n = toolMsgs.length

  await new Promise(r => setTimeout(r, 1300)) // 留出插话的时间窗

  const call = (name, args) => ({
    id: `mock_${++mockSeq}`,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) }
  })

  if (n === 0) {
    return {
      role: 'assistant',
      content: '先在工作区建一个计划文件，把目标写进去。',
      tool_calls: [call('write_file', {
        path: 'notes/plan.md',
        content: '# 本周计划\n\n- 目标：把群聊协作跑通\n- 步骤一：写计划\n- 步骤二：验证\n'
      })]
    }
  }
  if (n === 1) {
    return {
      role: 'assistant',
      content: '文件建好了，跑条命令确认内容。',
      tool_calls: [call('run_command', { command: 'type notes\\plan.md' })]
    }
  }
  if (n === 2) {
    return {
      role: 'assistant',
      content: '',
      tool_calls: [call('ask_user', {
        question: '计划里要不要再加一节「风险」？我在这步做了个判断：默认不加，保持精简。',
        options: ['加一节风险', '保持现在的结构']
      })]
    }
  }
  const adjusted = /插话/.test(lastUser) ? '（已按你的插话调整）' : ''
  return {
    role: 'assistant',
    content: `搞定 ${adjusted}\n\n产出：notes/plan.md。你可以在左侧点「存档」留一个回滚点。`
  }
}

async function mockChat(params) {
  const msg = await mockChatRaw(params)
  // 演示模式没有真实 usage，给一个粗略估算，方便界面看到 token / 费用统计
  const prompt = Math.max(1, Math.ceil(JSON.stringify(params.messages || []).length / 4))
  const completion = Math.max(1, Math.ceil(JSON.stringify(msg).length / 4))
  return {
    ...msg,
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
      estimated: true
    }
  }
}

// ────────────── OpenAI 兼容

function endpoint(baseUrl) {
  let base = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!base) throw new Error('未配置 Base URL')
  if (/\/chat\/completions$/.test(base)) return base
  return base + '/chat/completions'
}

async function chat({ baseUrl, apiKey, model, messages, tools, temperature, enableSearch, signal }) {
  if (/^mock:\/\//i.test(String(baseUrl || ''))) {
    return mockChat({ messages })
  }

  const url = endpoint(baseUrl)
  const body = {
    model,
    messages,
    temperature: typeof temperature === 'number' ? temperature : 0.7
  }
  if (tools && tools.length) {
    body.tools = tools
    body.tool_choice = 'auto'
  }
  // 通义千问 / DashScope：联网检索。开关打开就强制检索，行为可预期
  if (enableSearch) {
    body.enable_search = true
    body.search_options = { forced_search: true }
  }

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Error('请求超时')), TIMEOUT_MS)
  const onAbort = () => ctrl.abort(new Error('已中断'))
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
      },
      body: JSON.stringify(body),
      signal: ctrl.signal
    })

    const text = await res.text()
    if (!res.ok) {
      let detail = text.slice(0, 600)
      try {
        const j = JSON.parse(text)
        detail = j.error?.message || j.message || detail
      } catch {}
      throw new Error(`HTTP ${res.status} — ${detail}`)
    }

    let json
    try { json = JSON.parse(text) } catch {
      throw new Error('返回内容不是合法 JSON：' + text.slice(0, 200))
    }

    const choice = json.choices && json.choices[0]
    if (!choice) throw new Error('返回缺少 choices 字段：' + text.slice(0, 200))

    const msg = choice.message || {}
    return {
      role: 'assistant',
      content: msg.content || '',
      ...(msg.tool_calls && msg.tool_calls.length ? { tool_calls: msg.tool_calls } : {}),
      ...(json.usage && typeof json.usage === 'object' ? { usage: json.usage } : {})
    }
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onAbort)
  }
}

/**
 * 图像生成（OpenAI 兼容 /images/generations，百炼的 qwen-image 系列支持）。
 * 返回可以下载的图片 URL。生成很慢，30~90 秒，别设太短的超时。
 */
async function generateImage({ baseUrl, apiKey, model, prompt, size = '1024x1024' }) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '')
  if (!base) throw new Error('未配置 Base URL')
  const url = base + '/images/generations'

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Error('图像生成超时（150s）')), 150_000)

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
      },
      body: JSON.stringify({ model, prompt, n: 1, size }),
      signal: ctrl.signal
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`HTTP ${res.status} — ${text.slice(0, 300)}`)

    let json
    try { json = JSON.parse(text) } catch { throw new Error('返回不是合法 JSON：' + text.slice(0, 200)) }

    const item = json.data && json.data[0]
    if (!item) throw new Error('返回里没有图片：' + text.slice(0, 200))
    if (item.url) return item.url
    if (item.b64_json) return 'data:image/png;base64,' + item.b64_json
    throw new Error('不认识的返回格式')
  } finally {
    clearTimeout(timer)
  }
}

/** 设置面板里的「测试连接」 */
async function test({ baseUrl, apiKey, model }) {
  const started = Date.now()
  if (/^mock:\/\//i.test(String(baseUrl || ''))) {
    await new Promise(r => setTimeout(r, 250))
    return { ok: true, ms: Date.now() - started, reply: '演示模式 · 不联网' }
  }
  const msg = await chat({
    baseUrl,
    apiKey,
    model,
    messages: [{ role: 'user', content: '只回复两个字：可用' }],
    temperature: 0
  })
  return { ok: true, ms: Date.now() - started, reply: (msg.content || '').slice(0, 60) }
}

module.exports = { chat, test, endpoint, generateImage }