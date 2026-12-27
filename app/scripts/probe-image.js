'use strict'
/** 探测百炼的图像生成能力：OpenAI 兼容 /images/generations 是否可用 */
const BASE = 'https://ws-drphv7e14fwm6s1n.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const KEY = process.env.AGENTHUB_PROBE_KEY || ''
const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` }

async function tryIt(label, url, body, extraHeaders = {}) {
  const t0 = Date.now()
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { ...H, ...extraHeaders },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90000)
    })
    const txt = await r.text()
    console.log(`\n[${label}] ${r.status}  ${((Date.now() - t0) / 1000).toFixed(1)}s`)
    console.log('  ', txt.slice(0, 400))
    return { status: r.status, text: txt }
  } catch (e) {
    console.log(`\n[${label}] FAIL ${((Date.now() - t0) / 1000).toFixed(1)}s  ${e.message}`)
    return null
  }
}

;(async () => {
  await tryIt('兼容模式 /images/generations · qwen-image-3.0', `${BASE}/images/generations`, {
    model: 'qwen-image-3.0',
    prompt: '一只戴宇航头盔的橘猫，赛博朋克风格，霓虹灯',
    n: 1,
    size: '1024x1024'
  })

  await tryIt('兼容模式 /images/generations · wanx', `${BASE}/images/generations`, {
    model: 'wanx2.1-t2i-turbo',
    prompt: '一只戴宇航头盔的橘猫',
    n: 1,
    size: '1024x1024'
  })

  // 原生 DashScope 异步接口（业务空间域名 + /api/v1）
  const NATIVE = 'https://ws-drphv7e14fwm6s1n.cn-beijing.maas.aliyuncs.com/api/v1'
  await tryIt('原生异步 text2image · wanx2.1-t2i-turbo', `${NATIVE}/services/aigc/text2image/image-synthesis`, {
    model: 'wanx2.1-t2i-turbo',
    input: { prompt: '一只戴宇航头盔的橘猫，赛博朋克风格' },
    parameters: { size: '1024*1024', n: 1 }
  }, { 'X-DashScope-Async': 'enable' })

  await tryIt('原生异步 text2image · qwen-image', `${NATIVE}/services/aigc/text2image/image-synthesis`, {
    model: 'qwen-image',
    input: { prompt: '一只戴宇航头盔的橘猫，赛博朋克风格' },
    parameters: { size: '1024*1024', n: 1 }
  }, { 'X-DashScope-Async': 'enable' })
})()