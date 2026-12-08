'use strict'
/**
 * 工作区文件快照。
 * 优先用 git（增量、省空间、能看历史）；机器上没装 git 就降级成目录全量复制。
 * 目标：AI 把文件改坏了，能整片退回到某一步。
 */
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const MAX_DIR_SNAPSHOTS = 20
const IGNORE = ['.hub', 'node_modules', '.git', '.tmp']

function hasGit() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true, timeout: 5000 })
    return true
  } catch {
    return false
  }
}

class SnapshotStore {
  constructor(workspace) {
    this.ws = workspace || ''
    this.kind = 'none'      // 'git' | 'dir' | 'none'
    this.reason = ''
  }

  init() {
    if (!this.ws || !fs.existsSync(this.ws)) { this.kind = 'none'; this.reason = '工作区不存在'; return false }

    if (hasGit()) {
      try {
        const dotGit = path.join(this.ws, '.git')
        if (!fs.existsSync(dotGit)) {
          this.git(['init', '-q'])
          this.git(['config', 'user.email', 'agenthub@local'])
          this.git(['config', 'user.name', 'Agent Hub'])
          this.git(['config', 'core.autocrlf', 'false'])
          fs.writeFileSync(path.join(this.ws, '.gitignore'), '.hub/\nnode_modules/\n', 'utf8')
        }
        this.kind = 'git'
        if (!this.head()) this.commit('初始状态', true)
        return true
      } catch (err) {
        console.error('[snapshot] git 初始化失败，降级为目录快照', String(err.message).slice(0, 160))
      }
    }

    // 降级：目录全量复制
    try {
      fs.mkdirSync(this.dirRoot(), { recursive: true })
      this.kind = 'dir'
      this.reason = hasGit() ? 'git 初始化失败' : '本机没装 git'
      if (!this.list().length) this.commit('初始状态')
      return true
    } catch (err) {
      this.kind = 'none'
      this.reason = String(err.message).slice(0, 120)
      return false
    }
  }

  // ────────────────────────── git 后端

  git(args) {
    return execFileSync('git', args, {
      cwd: this.ws,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024
    })
  }

  head() {
    try { return this.git(['rev-parse', 'HEAD']).trim() } catch { return '' }
  }

  // ────────────────────────── 目录后端

  dirRoot() {
    return path.join(this.ws, '.hub', 'snapshots')
  }

  copyTree(src, dst, depth = 0) {
    if (depth > 12) return 0
    let n = 0
    fs.mkdirSync(dst, { recursive: true })
    for (const e of fs.readdirSync(src, { withFileTypes: true })) {
      if (IGNORE.includes(e.name)) continue
      const s = path.join(src, e.name)
      const d = path.join(dst, e.name)
      if (e.isDirectory()) n += this.copyTree(s, d, depth + 1)
      else if (e.isFile()) {
        try { fs.copyFileSync(s, d); n++ } catch {}
      }
    }
    return n
  }

  // ────────────────────────── 对外接口

  /** 拍一张快照。没有变化就返回 null，不产生噪音 */
  commit(label, force = false) {
    if (this.kind === 'git') {
      try {
        this.git(['add', '-A'])
        const status = this.git(['status', '--porcelain']).trim()
        if (!status && !force) return null
        this.git(['commit', '-q', '--allow-empty', '-m', String(label || '快照').slice(0, 120)])
        return this.head()
      } catch (err) {
        console.error('[snapshot] commit 失败', String(err.message).slice(0, 200))
        return null
      }
    }

    if (this.kind === 'dir') {
      try {
        const id = 's' + Date.now().toString(36)
        const dir = path.join(this.dirRoot(), id)
        const files = this.copyTree(this.ws, dir)
        const meta = { id, at: Date.now(), label: String(label || '快照').slice(0, 120), files }
        fs.writeFileSync(path.join(this.dirRoot(), id + '.json'), JSON.stringify(meta), 'utf8')

        // 只留最近 N 个
        const all = this.list()
        for (const old of all.slice(MAX_DIR_SNAPSHOTS)) {
          try { fs.rmSync(path.join(this.dirRoot(), old.sha), { recursive: true, force: true }) } catch {}
          try { fs.rmSync(path.join(this.dirRoot(), old.sha + '.json'), { force: true }) } catch {}
        }
        return id
      } catch (err) {
        console.error('[snapshot] 目录快照失败', err.message)
        return null
      }
    }

    return null
  }

  list(limit = 30) {
    if (this.kind === 'git') {
      try {
        const out = this.git(['log', `-n${limit}`, '--pretty=format:%h%x1f%at%x1f%s'])
        if (!out.trim()) return []
        return out.split('\n').map(line => {
          const [sha, at, subject] = line.split('\x1f')
          return { sha, at: Number(at) * 1000, label: subject }
        })
      } catch { return [] }
    }

    if (this.kind === 'dir') {
      try {
        const root = this.dirRoot()
        if (!fs.existsSync(root)) return []
        return fs.readdirSync(root)
          .filter(f => f.endsWith('.json'))
          .map(f => {
            try { return JSON.parse(fs.readFileSync(path.join(root, f), 'utf8')) } catch { return null }
          })
          .filter(Boolean)
          .sort((a, b) => b.at - a.at)
          .slice(0, limit)
      } catch { return [] }
    }

    return []
  }

  /** 回到某一次快照：文件恢复，之后新增的文件删除 */
  restore(sha) {
    if (this.kind === 'git') {
      this.git(['reset', '--hard', sha])
      this.git(['clean', '-fd'])
      return true
    }

    if (this.kind === 'dir') {
      const src = path.join(this.dirRoot(), sha)
      if (!fs.existsSync(src)) throw new Error('找不到这次快照')

      for (const e of fs.readdirSync(this.ws)) {
        if (IGNORE.includes(e.name)) continue
        fs.rmSync(path.join(this.ws, e), { recursive: true, force: true })
      }
      this.copyTree(src, this.ws)
      this.commit(`回滚到 ${sha}`)
      return true
    }

    throw new Error('快照功能不可用')
  }
}

module.exports = { SnapshotStore, hasGit }