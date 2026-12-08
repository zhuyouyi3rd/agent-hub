'use strict'
/**
 * 本地账号。
 *
 * 这里**不是**登录服务器 —— 没有注册接口、没有云端、没有 token。
 * 账号只是把「配置」和「工作区数据」按人分到不同目录，让人共用一台电脑时互不干扰。
 *
 * 安全边界要说清楚：密码经过 scrypt 哈希存本地，能挡住"顺手打开软件看一眼"，
 * 挡不住"把我硬盘拆下来"。谁拿到这台电脑的数据目录，谁就能看到 API Key。
 */
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { app } = require('electron')

const ACCOUNTS_FILE = () => path.join(app.getPath('userData'), 'accounts.json')

function readRaw() {
  try {
    let raw = fs.readFileSync(ACCOUNTS_FILE(), 'utf8')
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)
    const data = JSON.parse(raw)
    if (!Array.isArray(data.users)) data.users = []
    return data
  } catch {
    return { version: 1, users: [] }
  }
}

function writeRaw(data) {
  const file = ACCOUNTS_FILE()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8')
}

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 32).toString('hex')
}

/** 对外的账号信息（绝不带哈希和盐） */
function publicUser(u) {
  return {
    id: u.id,
    name: u.name,
    hasPassword: !!u.pwdHash,
    legacy: !!u.legacy,
    createdAt: u.createdAt || 0,
    lastLoginAt: u.lastLoginAt || 0
  }
}

function list() {
  return readRaw().users.map(publicUser)
}

function get(id) {
  return readRaw().users.find(u => u.id === id) || null
}

function newId() {
  return 'u-' + crypto.randomBytes(6).toString('hex')
}

/**
 * 创建账号。
 * password 为空表示不设密码 —— 这种账号登录时不验证，直接进。
 */
function create({ name, password } = {}) {
  const data = readRaw()
  const clean = String(name || '').trim()
  if (!clean) throw new Error('账号名不能为空')
  if (clean.length > 24) throw new Error('账号名最长 24 个字')
  if (data.users.some(u => u.name.toLowerCase() === clean.toLowerCase())) {
    throw new Error('这个账号名已经存在了')
  }

  const salt = crypto.randomBytes(16).toString('hex')
  const user = {
    id: newId(),
    name: clean,
    salt,
    pwdHash: password ? hashPassword(password, salt) : '',
    createdAt: Date.now(),
    lastLoginAt: 0
  }
  data.users.push(user)
  writeRaw(data)
  return publicUser(user)
}

/** 验证密码；账号没设密码时永远通过 */
function verify(id, password) {
  const user = get(id)
  if (!user) return { ok: false, error: '账号不存在' }
  if (!user.pwdHash) return { ok: true, user: publicUser(user) }

  const given = hashPassword(String(password || ''), user.salt)
  const a = Buffer.from(given, 'hex')
  const b = Buffer.from(user.pwdHash, 'hex')
  const same = a.length === b.length && crypto.timingSafeEqual(a, b)
  if (!same) return { ok: false, error: '密码不对' }

  const data = readRaw()
  const row = data.users.find(u => u.id === id)
  if (row) { row.lastLoginAt = Date.now(); writeRaw(data) }
  return { ok: true, user: publicUser(user) }
}

function remove(id) {
  const data = readRaw()
  const before = data.users.length
  data.users = data.users.filter(u => u.id !== id)
  if (data.users.length === before) return false
  writeRaw(data)
  return true
}

function rename(id, name) {
  const clean = String(name || '').trim()
  if (!clean) throw new Error('账号名不能为空')
  const data = readRaw()
  const user = data.users.find(u => u.id === id)
  if (!user) throw new Error('账号不存在')
  if (data.users.some(u => u.id !== id && u.name.toLowerCase() === clean.toLowerCase())) {
    throw new Error('这个账号名已经存在了')
  }
  user.name = clean
  writeRaw(data)
  return publicUser(user)
}

function setPassword(id, password) {
  const data = readRaw()
  const user = data.users.find(u => u.id === id)
  if (!user) throw new Error('账号不存在')
  user.salt = crypto.randomBytes(16).toString('hex')
  user.pwdHash = password ? hashPassword(password, user.salt) : ''
  writeRaw(data)
  return publicUser(user)
}

/**
 * 老版本升上来时用：把现有的 config.json 收编成「本机」账号，
 * 并且让它继续用原来那套路径，避免搬动可能很大的工作区目录。
 */
function ensureLegacy() {
  const data = readRaw()
  if (data.users.length) return null

  const userData = app.getPath('userData')
  const hasOldConfig = fs.existsSync(path.join(userData, 'config.json'))

  let oldName = '本机'
  try {
    const raw = fs.readFileSync(path.join(userData, 'config.json'), 'utf8')
    const cfg = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw)
    if (cfg.__accountName) oldName = cfg.__accountName
  } catch {}

  const user = {
    id: newId(),
    name: oldName,
    salt: '',
    pwdHash: '',
    createdAt: Date.now(),
    lastLoginAt: 0,
    legacy: !!hasOldConfig
  }
  data.users.push(user)
  writeRaw(data)
  return { user: publicUser(user), migratedOldConfig: hasOldConfig }
}

module.exports = { list, get, create, verify, remove, rename, setPassword, ensureLegacy, hashPassword }