'use strict'

/**
 * 权限 / 用量 / 费用估算的纯函数。
 * 单价统一按「元 / 百万 token」或「元 / 张」配置；没配单价时费用按 0 估算。
 */

const PERMISSION_RANK = { read: 0, standard: 1, full: 2 }

function normalizePermission(value) {
  const v = String(value || '').trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(PERMISSION_RANK, v) ? v : ''
}

/** 多个权限约束取最严格的一个；空值表示不约束。 */
function stricter(...values) {
  let out = ''
  for (const value of values) {
    const p = normalizePermission(value)
    if (!p) continue
    if (!out || PERMISSION_RANK[p] < PERMISSION_RANK[out]) out = p
  }
  return out
}

/** 成员权限是基底，节点/子流程的权限只能把它收紧，不能放大。 */
function effectivePermission(agentPermission, ...caps) {
  const base = normalizePermission(agentPermission) || 'standard'
  return stricter(base, ...caps) || base
}

function nonNeg(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function tokenCount(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

function emptyUsage() {
  return {
    llmCalls: 0, imageCalls: 0,
    inputTokens: 0, outputTokens: 0, totalTokens: 0,
    tokenCost: 0, imageCost: 0, cost: 0,
    missingUsage: false, priceMissing: false, estimated: false
  }
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null
  const input = raw.prompt_tokens ?? raw.input_tokens ?? raw.promptTokens ?? raw.inputTokens
  const output = raw.completion_tokens ?? raw.output_tokens ?? raw.completionTokens ?? raw.outputTokens
  const total = raw.total_tokens ?? raw.totalTokens
  const hasInput = input !== undefined && input !== null && Number.isFinite(Number(input))
  const hasOutput = output !== undefined && output !== null && Number.isFinite(Number(output))
  const hasTotal = total !== undefined && total !== null && Number.isFinite(Number(total))
  if (!hasInput && !hasOutput && !hasTotal) return null
  const inputTokens = tokenCount(input)
  const outputTokens = tokenCount(output)
  const totalTokens = hasTotal ? tokenCount(total) : inputTokens + outputTokens
  return {
    inputTokens, outputTokens, totalTokens,
    estimated: raw.estimated === true || raw.is_estimated === true
  }
}

function addUsage(target, delta) {
  if (!target) return target
  if (!delta) return target
  for (const k of ['llmCalls', 'imageCalls', 'inputTokens', 'outputTokens', 'totalTokens']) {
    target[k] = (Number(target[k]) || 0) + (Number(delta[k]) || 0)
  }
  for (const k of ['tokenCost', 'imageCost', 'cost']) {
    target[k] = (Number(target[k]) || 0) + (Number(delta[k]) || 0)
  }
  if (delta.missingUsage) target.missingUsage = true
  if (delta.priceMissing) target.priceMissing = true
  if (delta.estimated) target.estimated = true
  return target
}

function priceFor(provider, model) {
  const override = provider && provider.modelPrices && typeof provider.modelPrices === 'object'
    ? provider.modelPrices[model]
    : null
  const input = nonNeg(override && override.input != null ? override.input : provider?.inputPrice)
  const output = nonNeg(override && override.output != null ? override.output : provider?.outputPrice)
  const image = nonNeg(provider?.imagePrice)
  return { input, output, image }
}

function tokenCost(provider, model, inputTokens, outputTokens) {
  const price = priceFor(provider, model)
  return (tokenCount(inputTokens) * price.input + tokenCount(outputTokens) * price.output) / 1e6
}

function imageCost(provider, count = 1) {
  return nonNeg(count) * nonNeg(provider?.imagePrice)
}

function pricesMissing(provider, model, hasTokens) {
  const price = priceFor(provider, model)
  if (hasTokens) return price.input === 0 && price.output === 0
  return false
}

module.exports = {
  PERMISSION_RANK,
  normalizePermission,
  stricter,
  effectivePermission,
  emptyUsage,
  normalizeUsage,
  addUsage,
  priceFor,
  tokenCost,
  imageCost,
  pricesMissing
}
