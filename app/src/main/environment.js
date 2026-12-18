'use strict'
/**
 * 本机运行时探测：只读取版本/路径，不安装、不修改环境。
 * 做程序任务前让 Agent 先知道有什么，避免猜命令。
 */
const fs = require('fs')
const path = require('path')
const { execFile } = require('child_process')

const PS = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const PS_PREFIX = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; '
const NAMES = ['node', 'npm', 'python', 'pip', 'git', 'dotnet', 'java', 'tsc', 'pnpm', 'yarn']
const SUMMARY_NAMES = ['node', 'npm', 'python', 'git', 'dotnet']
const PROJECT_FILES = [
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb',
  'requirements.txt', 'pyproject.toml', 'Pipfile', 'go.mod', 'Cargo.toml',
  'pom.xml', 'build.gradle', 'build.gradle.kts', 'composer.json', 'Gemfile',
  'index.html', 'vite.config.js', 'vite.config.ts', 'next.config.js'
]

let cached = null
let pending = null

function psScript() {
  return [
    `$names = @(${NAMES.map(n => `'${n}'`).join(',')})`,
    '$out = [ordered]@{ versions = [ordered]@{}; paths = [ordered]@{} }',
    'foreach ($name in $names) {',
    '  $cmd = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1',
    '  if ($null -eq $cmd) { $out.versions[$name] = $null; $out.paths[$name] = $null; continue }',
    '  $out.paths[$name] = $cmd.Source',
    '  try {',
    "    if ($name -eq 'java') { $v = & java -version 2>&1 | Select-Object -First 1 }",
    '    else { $v = & $name --version 2>&1 | Select-Object -First 1 }',
    '    $out.versions[$name] = if ($v) { "$v".Trim() } else { $null }',
    '  } catch { $out.versions[$name] = $null }',
    '}',
    '$out | ConvertTo-Json -Depth 6 -Compress'
  ].join('\n')
}

function detect(env, force = false) {
  if (force) {
    if (pending) return pending.then(() => detect(env, true), () => detect(env, true))
    cached = null
  }
  if (cached) return Promise.resolve(cached)
  if (pending) return pending
  pending = new Promise((resolve, reject) => {
    execFile(
      PS,
      ['-NoProfile', '-NonInteractive', '-Command', PS_PREFIX + psScript()],
      { timeout: 20000, maxBuffer: 1024 * 1024, windowsHide: true, env: env || process.env },
      (err, stdout, stderr) => {
        if (err && !stdout) {
          reject(new Error((err.message || '运行时探测失败') + (stderr ? '：' + String(stderr).slice(0, 200) : '')))
          return
        }
        try {
          const raw = String(stdout || '').trim()
          const info = JSON.parse(raw)
          if (!info || typeof info !== 'object') throw new Error('空结果')
          info.versions = info.versions || {}
          info.paths = info.paths || {}
          cached = info
          resolve(info)
        } catch (e) {
          reject(new Error('解析运行时探测结果失败：' + (e.message || e)))
        }
      }
    )
  }).finally(() => { pending = null })
  return pending
}

function summary(info) {
  if (!info || !info.versions) return ''
  const yes = []
  const no = []
  for (const name of SUMMARY_NAMES) {
    const v = info.versions[name]
    if (v) yes.push(`${name} ${v}`)
    else no.push(name)
  }
  const parts = []
  if (yes.length) parts.push(yes.join('、'))
  if (no.length) parts.push('未找到 ' + no.join('、'))
  return parts.join('；')
}

function scanProject(root) {
  const found = []
  const dirs = []
  try {
    const list = fs.readdirSync(root, { withFileTypes: true })
    for (const e of list) {
      if (e.isDirectory()) {
        if (['node_modules', '.venv', 'venv', '.next', '.nuxt', 'dist', 'build'].includes(e.name)) dirs.push(e.name)
        continue
      }
      if (PROJECT_FILES.includes(e.name) || /\.(sln|csproj|fsproj)$/i.test(e.name)) found.push(e.name)
    }
  } catch {}
  return { files: found, dirs }
}

function text(info, project) {
  const lines = []
  for (const name of NAMES) {
    const v = info?.versions?.[name]
    const p = info?.paths?.[name]
    if (v) lines.push(`${name.padEnd(7)} ${v}${p ? '  (' + p + ')' : ''}`)
    else lines.push(`${name.padEnd(7)} 未找到`)
  }
  const files = project?.files?.length ? project.files.join('、') : '（没有识别到常见项目配置文件）'
  const dirs = project?.dirs?.length ? '\n依赖/构建目录：' + project.dirs.join('、') : ''
  return '本机运行时（实测）：\n' + lines.join('\n') + '\n工作区项目文件：' + files + dirs
}

module.exports = { NAMES, detect, summary, scanProject, text, _psScript: psScript }
