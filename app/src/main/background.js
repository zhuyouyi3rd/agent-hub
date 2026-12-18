'use strict'
/**
 * 后台进程：给开发服务器、监听任务用的长进程。
 * 日志放在工作区的 .hub/processes/（应用元数据区，不进快照、不会被 .tmp 清理）。
 */
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { spawn, execFileSync } = require('child_process')
const runtimeEnv = require('./runtime-env')

const PS = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const PS_PREFIX = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; '
const jobs = new Map()

function prune() {
  if (jobs.size <= 50) return
  const exited = [...jobs.values()].filter(j => j.status !== 'running').sort((a, b) => a.startedAt - b.startedAt)
  while (jobs.size > 50 && exited.length) {
    const j = exited.shift()
    jobs.delete(j.id)
  }
}

function start(command, { root, cwd }) {
  const id = 'bg-' + crypto.randomBytes(4).toString('hex')
  const dir = path.join(root, '.hub', 'processes')
  fs.mkdirSync(dir, { recursive: true })
  const logFile = path.join(dir, `process-${id}.log`)
  const header = [
    `[Agent Hub] 后台进程 ${id}`,
    `命令：${command}`,
    `目录：${cwd}`,
    `启动：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
    '----------------------------------------',
    ''
  ].join('\n')
  fs.appendFileSync(logFile, header, 'utf8')
  let fd
  let child
  try {
    fd = fs.openSync(logFile, 'a')
    child = spawn(PS, ['-NoProfile', '-NonInteractive', '-Command', PS_PREFIX + command], {
      cwd,
      windowsHide: true,
      env: runtimeEnv.env(),
      stdio: ['ignore', fd, fd]
    })
  } catch (err) {
    try { if (fd !== undefined) fs.closeSync(fd) } catch {}
    throw new Error('启动后台进程失败：' + (err?.message || err))
  }
  try { fs.closeSync(fd) } catch {}
  const job = {
    id,
    pid: child.pid,
    command,
    cwd,
    logFile,
    logRel: path.relative(root, logFile).split(path.sep).join('/'),
    startedAt: Date.now(),
    status: 'running',
    exitCode: null,
    signal: null,
    stopRequested: false,
    proc: child
  }
  jobs.set(id, job)
  child.on('exit', (code, signal) => {
    job.exitCode = code
    job.signal = signal
    job.finishedAt = Date.now()
    job.status = job.stopRequested ? 'stopped' : (code === 0 ? 'exited' : 'failed')
  })
  child.on('error', (err) => {
    job.status = 'failed'
    job.error = err?.message || String(err)
    job.finishedAt = Date.now()
  })
  child.unref()
  prune()
  return job
}

function list() {
  return [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt).map(jobInfo)
}

function jobInfo(job) {
  return {
    id: job.id,
    pid: job.pid,
    command: job.command,
    cwd: job.cwd,
    log: job.logRel,
    status: job.status,
    exitCode: job.exitCode,
    signal: job.signal,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt || null,
    error: job.error || null
  }
}

function info(id) {
  const job = jobs.get(String(id || ''))
  return job ? jobInfo(job) : null
}

function tailText(file, lines = 80, maxBytes = 65536) {
  try {
    const st = fs.statSync(file)
    if (!st.size) return ''
    const start = Math.max(0, st.size - maxBytes)
    const fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(st.size - start)
    fs.readSync(fd, buf, 0, buf.length, start)
    fs.closeSync(fd)
    const all = buf.toString('utf8').split(/\r?\n/)
    return all.slice(-Math.max(1, Math.min(500, Number(lines) || 80))).join('\n').trim()
  } catch {
    return ''
  }
}

function read(id, lines = 80) {
  const job = jobs.get(String(id || ''))
  if (!job) return null
  return { job: jobInfo(job), text: tailText(job.logFile, lines) }
}

function urlsFrom(text) {
  const out = []
  const re = /https?:\/\/[^\s"'<>]+/g
  let m
  while ((m = re.exec(String(text || '')))) {
    let u = m[0].replace(/[),.;，。；]+$/g, '')
    // 0.0.0.0 / [::] 对用户不友好，预览地址统一换成 127.0.0.1
    u = u.replace(/^(https?:\/\/)0\.0\.0\.0(?=[:/])/i, '$1127.0.0.1')
    u = u.replace(/^(https?:\/\/)\[::\](?=[:/])/i, '$1127.0.0.1')
    if (!out.includes(u)) out.push(u)
  }
  return out
}

function killTree(job) {
  if (!job || !job.pid) return
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(job.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    else job.proc?.kill('SIGKILL')
  } catch {
    try { job.proc?.kill('SIGKILL') } catch {}
  }
}

function stop(id) {
  const job = jobs.get(String(id || ''))
  if (!job) return { ok: false, error: '找不到这个后台进程：' + id }
  if (job.status !== 'running') return { ok: true, already: true, job: jobInfo(job) }
  job.stopRequested = true
  killTree(job)
  return { ok: true, job: jobInfo(job) }
}

function stopAll() {
  for (const job of jobs.values()) {
    if (job.status === 'running') {
      job.stopRequested = true
      killTree(job)
    }
  }
}

module.exports = { start, list, info, read, stop, stopAll, urlsFrom, _jobs: jobs }
