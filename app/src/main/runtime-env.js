'use strict'
/**
 * 便携运行环境：
 * - 复用 AgentHub 自带的 Electron Node，生成 node / npm / npx 的 bin 包装器。
 * - 将 bin 目录放到 PATH 最前面，命令与后台进程都会优先使用它。
 * - 用户也可以把便携 python.exe 等放进这个目录；环境探测会一起识别。
 */
const fs = require('fs')
const path = require('path')
const store = require('./store')

let electron = null
try { electron = require('electron') } catch {}

function binDir() {
  return path.join(store.dataRoot(), 'runtime', 'bin')
}

function appPath() {
  try {
    if (electron && electron.app && typeof electron.app.getAppPath === 'function') return electron.app.getAppPath()
  } catch {}
  return ''
}

function npmCli() {
  const base = appPath()
  if (!base) return ''
  const p = path.join(base, 'node_modules', 'npm', 'bin', 'npm-cli.js')
  try { return fs.existsSync(p) ? p : '' } catch { return '' }
}

function npxCli() {
  const base = appPath()
  if (!base) return ''
  const p = path.join(base, 'node_modules', 'npm', 'bin', 'npx-cli.js')
  try { return fs.existsSync(p) ? p : '' } catch { return '' }
}

function write(file, lines) {
  // CMD 包装器使用 CRLF；安装目录默认是 ASCII（D:\AgentHub / Program Files）
  fs.writeFileSync(file, lines.join('\r\n') + '\r\n', 'utf8')
}

function asciiPath(s) {
  return !/[^\x00-\x7F]/.test(String(s || ''))
}

function ensure() {
  const dir = binDir()
  const info = { binDir: dir, node: '', npm: '', npx: '', exe: '' }
  if (!process.versions.electron) return info
  try {
    fs.mkdirSync(dir, { recursive: true })
    const exe = process.execPath
    info.exe = exe
    // .cmd 里的路径按 ANSI 解析；非 ASCII 安装路径交给系统 PATH，避免生成坏包装器
    if (!asciiPath(exe)) {
      info.skipped = 'non-ascii-exe-path'
      return info
    }
    const nodeCmd = path.join(dir, 'node.cmd')
    write(nodeCmd, [
      '@echo off',
      'set "ELECTRON_RUN_AS_NODE=1"',
      `"${exe}" %*`
    ])
    info.node = nodeCmd
    const npm = npmCli()
    if (npm && asciiPath(npm)) {
      const npmCmd = path.join(dir, 'npm.cmd')
      write(npmCmd, [
        '@echo off',
        'set "ELECTRON_RUN_AS_NODE=1"',
        `"${exe}" "${npm}" %*`
      ])
      info.npm = npmCmd
    }
    const npx = npxCli()
    if (npx && asciiPath(npx)) {
      const npxCmd = path.join(dir, 'npx.cmd')
      write(npxCmd, [
        '@echo off',
        'set "ELECTRON_RUN_AS_NODE=1"',
        `"${exe}" "${npx}" %*`
      ])
      info.npx = npxCmd
    }
    try {
      const readme = path.join(dir, 'README.txt')
      if (!fs.existsSync(readme)) {
        fs.writeFileSync(readme, [
          'Agent Hub 便携运行环境',
          '',
          'node.cmd / npm.cmd / npx.cmd 由 Agent Hub 自动生成，复用应用自带的 Node。',
          '可以把便携版 python.exe、git.exe 等放在这个目录；Agent Hub 的命令和后台进程会优先使用这里的程序。',
          '不要删除本目录里的包装器；应用每次登录会重新生成。'
        ].join('\r\n') + '\r\n', 'utf8')
      }
    } catch {}
  } catch (err) {
    // 便携目录不可写时返回已有信息；系统 PATH 仍然可用
    info.error = err?.message || String(err)
  }
  return info
}

function env(base = process.env) {
  const dir = binDir()
  const out = { ...base }
  const old = out.PATH ?? out.Path ?? ''
  const next = dir + path.delimiter + old
  out.PATH = next
  if ('Path' in out) out.Path = next
  return out
}

module.exports = { binDir, ensure, env, npmCli, npxCli }
