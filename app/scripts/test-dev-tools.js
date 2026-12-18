'use strict'
/**
 * 程序任务工具链回归：edit_file、run_command（cwd/超时/取消/非零退出/长输出）、
 * 后台进程（启动/读日志/停止）、环境探测。
 * 运行：node scripts/test-dev-tools.js
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const assert = require('assert')
const tools = require('../src/main/tools')
const background = require('../src/main/background')
const { Runtime } = require('../src/main/runtime')

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-dev-tools-'))
  try {
    // 1) edit_file：精确替换、CRLF、多处、歧义、all、路径限制
    fs.writeFileSync(path.join(root, 'a.txt'), 'hello\r\nworld\r\n世界\r\n', 'utf8')
    const e1 = await tools.execute('edit_file', { path: 'a.txt', old: 'world', new: 'there' }, { root })
    assert(e1.ok && fs.readFileSync(path.join(root, 'a.txt'), 'utf8').includes('hello\r\nthere\r\n'), 'edit_file single failed')
    fs.writeFileSync(path.join(root, 'a.txt'), 'x x x\n', 'utf8')
    const ambiguous = await tools.execute('edit_file', { path: 'a.txt', old: 'x', new: 'y' }, { root })
    assert(!ambiguous.ok && /匹配到 3 处/.test(ambiguous.text), 'edit_file should reject ambiguous match')
    const all = await tools.execute('edit_file', { path: 'a.txt', old: 'x', new: 'y', all: true }, { root })
    assert(all.ok && fs.readFileSync(path.join(root, 'a.txt'), 'utf8') === 'y y y\n', 'edit_file all failed')
    fs.writeFileSync(path.join(root, 'a.txt'), 'one two three\n', 'utf8')
    const multi = await tools.execute('edit_file', {
      path: 'a.txt',
      edits: [{ old: 'one', new: '1' }, { old: 'three', new: '3' }]
    }, { root })
    assert(multi.ok && fs.readFileSync(path.join(root, 'a.txt'), 'utf8') === '1 two 3\n', 'edit_file multiple failed')
    const missing = await tools.execute('edit_file', { path: 'a.txt', old: 'not-there', new: 'x' }, { root })
    assert(!missing.ok && /没找到 old/.test(missing.text), 'edit_file should show missing old')
    const noFile = await tools.execute('edit_file', { path: 'missing.txt', old: 'a', new: 'b' }, { root })
    assert(!noFile.ok && /文件不存在/.test(noFile.text), 'edit_file should reject missing file')
    const escaped = await tools.execute('edit_file', { path: '../a.txt', old: 'a', new: 'b' }, { root })
    assert(!escaped.ok, 'edit_file should reject path escape')

    // 2) run_command：普通命令、cwd、非零退出、超时、取消
    const simple = await tools.execute('run_command', { command: "Write-Output 'dev-tools-ok'" }, { root })
    assert(simple.ok && simple.text.includes('dev-tools-ok'), 'run_command simple failed: ' + simple.text)
    fs.mkdirSync(path.join(root, 'sub'))
    const cwd = await tools.execute('run_command', { command: '(Get-Location).Path', cwd: 'sub' }, { root })
    assert(cwd.ok && cwd.text.includes(path.join(root, 'sub')), 'run_command cwd failed: ' + cwd.text)
    const nonzero = await tools.execute('run_command', { command: 'Write-Output hi; exit 3' }, { root })
    assert(nonzero.ok && /\[退出码 3\]/.test(nonzero.text), 'run_command nonzero exit should be visible: ' + nonzero.text)
    const started = Date.now()
    const timeout = await tools.execute('run_command', { command: 'Start-Sleep -Seconds 8', timeoutSec: 1 }, { root })
    assert(!timeout.ok && /超时/.test(timeout.text), 'run_command timeout failed: ' + timeout.text)
    assert(Date.now() - started < 7000, 'run_command timeout took too long')
    const ac = new AbortController()
    const pending = tools.execute('run_command', { command: 'Start-Sleep -Seconds 8' }, { root, signal: ac.signal })
    setTimeout(() => ac.abort(), 350)
    const aborted = await pending
    assert(!aborted.ok && /已取消/.test(aborted.text), 'run_command abort failed: ' + aborted.text)

    // 长输出应被截断并写日志
    const long = await tools.execute('run_command', { command: '1..6000 | ForEach-Object { "line-$_" }' }, { root })
    assert(long.ok && long.text.includes('已截断'), 'run_command long output should be truncated')
    assert(long.text.includes('.hub/logs/'), 'run_command long output should mention log file')
    const logs = fs.readdirSync(path.join(root, '.hub', 'logs'))
    assert(logs.length === 1 && logs[0].startsWith('cmd-'), 'run_command long log missing')

    // 3) 后台进程：启动、读日志、列表、停止
    const bg = await tools.execute('run_command', {
      command: "Write-Output 'ready http://127.0.0.1:59999'; Start-Sleep -Seconds 30",
      background: true
    }, { root })
    assert(bg.ok && /已在后台启动：bg-/.test(bg.text), 'background start failed: ' + bg.text)
    assert(bg.text.includes('http://127.0.0.1:59999'), 'background start should detect URL')
    const bgId = (bg.text.match(/已在后台启动：(bg-[a-z0-9]+)/) || [])[1]
    assert(bgId, 'background id missing')
    assert(bg.preview && bg.preview.processId === bgId && bg.preview.url === 'http://127.0.0.1:59999', 'background preview metadata missing')
    assert(background.urlsFrom('http://0.0.0.0:5173/').includes('http://127.0.0.1:5173/'), '0.0.0.0 URL should normalize to loopback')
    const read = await tools.execute('read_process', { id: bgId }, { root })
    assert(read.ok && read.text.includes('ready http://127.0.0.1:59999'), 'read_process failed: ' + read.text)
    const list = await tools.execute('list_processes', {}, { root })
    assert(list.ok && list.text.includes(bgId), 'list_processes failed: ' + list.text)
    const stop = await tools.execute('stop_process', { id: bgId }, { root })
    assert(stop.ok, 'stop_process failed: ' + stop.text)
    await sleep(500)
    const after = background.info(bgId)
    assert(after && after.status !== 'running', 'background process should be stopped')
    assert(fs.existsSync(path.join(root, '.hub', 'processes', `process-${bgId}.log`)), 'background log file missing')

    // 4) 环境探测
    const env = await tools.execute('check_environment', {}, { root })
    assert(env.ok && env.text.includes('本机运行时') && /node\s+v?\d/.test(env.text), 'check_environment failed: ' + env.text)

    // 5) 批量授权：confirmAnswer(allowAll) 设置本次运行的命令放行标记
    const rt = new Runtime(() => {})
    rt.emit = () => {}
    const fake = { id: 'a', name: 'A', permission: 'standard' }
    rt.agents.set('a', fake)
    let resolved = null
    fake._confirm = (v) => { resolved = v }
    rt.confirmAnswer('a', true, true)
    assert(resolved === true && fake._allowCommands === true, 'allowAll should set command allowance')
    const fake2 = { id: 'b', name: 'B', permission: 'standard' }
    rt.agents.set('b', fake2)
    let resolved2 = null
    fake2._confirm = (v) => { resolved2 = v }
    rt.confirmAnswer('b', true, false)
    assert(resolved2 === true && !fake2._allowCommands, 'normal allow should not set command allowance')

    console.log('PASS test-dev-tools: edit_file, run_command, background processes, environment, batch approval')
  } finally {
    try { background.stopAll() } catch {}
    await sleep(300)
    fs.rmSync(root, { recursive: true, force: true })
  }
}

main().catch(err => {
  console.error('FAIL test-dev-tools:', err?.stack || err)
  process.exit(1)
})
