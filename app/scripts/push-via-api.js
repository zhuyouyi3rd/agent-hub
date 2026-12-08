'use strict'
/**
 * 走 GitHub 的 Git Data API 推送。
 * github.com 的 443 被阻断，但 api.github.com 通，
 * 所以用 blob → tree → commit → ref 这一套把提交顶上去。
 */
const { execFileSync } = require('child_process')
const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const OWNER = 'zhuyouyi3rd'
const REPO = 'agent-hub'
const BRANCH = 'main'
// 远端当前停在最初那个提交
const BASE_SHA = '47c02a7'

const TOKEN = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim()

async function api(p, opts = {}) {
  const res = await fetch(`https://api.github.com${p}`, {
    ...opts,
    headers: {
      Authorization: `bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'agent-hub-push',
      ...(opts.headers || {})
    }
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${opts.method || 'GET'} ${p} → ${res.status} ${text.slice(0, 300)}`)
  return text ? JSON.parse(text) : null
}

function git(...args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim()
}

;(async () => {
  console.log('① 确认远端 ref')
  const ref = await api(`/repos/${OWNER}/${REPO}/git/ref/heads/${BRANCH}`)
  console.log('   远端 HEAD:', ref.object.sha.slice(0, 7))
  if (!ref.object.sha.startsWith(BASE_SHA)) {
    throw new Error(`远端 HEAD 不是预期的 ${BASE_SHA}，实际 ${ref.object.sha.slice(0, 7)}`)
  }

  console.log('\n② 算出本地相对远端的改动')
  const diff = git('diff', '--name-status', BASE_SHA, 'HEAD').split('\n').filter(Boolean)
  const changes = diff.map(line => {
    const parts = line.split('\t')
    return { status: parts[0][0], file: parts[parts.length - 1] }
  })
  console.log('   改动文件:', changes.length, '个')

  console.log('\n③ 上传文件内容（blob）')
  const treeItems = []
  let done = 0
  for (const c of changes) {
    done++
    if (c.status === 'D') {
      treeItems.push({ path: c.file, mode: '100644', type: 'blob', sha: null })
      continue
    }
    const full = path.join(ROOT, c.file)
    const buf = fs.readFileSync(full)
    const blob = await api(`/repos/${OWNER}/${REPO}/git/blobs`, {
      method: 'POST',
      body: JSON.stringify({ content: buf.toString('base64'), encoding: 'base64' })
    })
    const mode = c.file.includes('.sh') || c.file.startsWith('app/scripts/') ? '100755' : '100644'
    treeItems.push({ path: c.file, mode: '100644', type: 'blob', sha: blob.sha })
    if (done % 8 === 0 || done === changes.length) console.log(`   ${done}/${changes.length}`)
  }

  console.log('\n④ 建树')
  const tree = await api(`/repos/${OWNER}/${REPO}/git/trees`, {
    method: 'POST',
    body: JSON.stringify({
      base_tree: ref.object.sha ? (await api(`/repos/${OWNER}/${REPO}/git/commits/${ref.object.sha}`)).tree.sha : undefined,
      tree: treeItems
    })
  })
  console.log('   新 tree:', tree.sha.slice(0, 7))

  console.log('\n⑤ 建提交')
  const message = `feat: 本地多账号、界面重做、SQLite 数据层

本地多账号（app/src/main/accounts.js, login.html/js）
- 按账号分区存配置和工作区，一台电脑可以让几个人各用各的
- 老版本升级时自动收编成「本机」账号，数据一点不搬
- 密码可选，scrypt 哈希存本地；没有注册、没有云端、没有 token

界面（style.css, index.html）
- 白/蓝/粉/绿四套主色，默认白；左右两栏比主背景深一档
- 成员头像：圆角方块脸 + 七种眼型，会眨眼、会东张西望
- 行宽收到 880px，输入框和聊天内容左对齐
- 修了暗色主题 23 个 CSS 变量自引用导致配色失效的 bug
- 修了 textarea content-box 导致高度撑破底部的 bug

数据层（db.js）
- 用 Electron 自带的 node:sqlite，零依赖
- 7 张表：workspaces / agents / providers / sessions / messages / snapshots / settings
- 数据库管元数据，git 管文件版本，文件本身留在磁盘
- 首次启动自动迁移 config.json 和 session.json，行数校验不过就回滚

顺带补的：
- 删除单条消息、FTS5 + LIKE 全文检索、快照索引落库
- 单实例锁、临时文件自动清理、消息里的文件名可点开`

  const commit = await api(`/repos/${OWNER}/${REPO}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({ message, tree: tree.sha, parents: [ref.object.sha] })
  })
  console.log('   新 commit:', commit.sha.slice(0, 7))

  console.log('\n⑥ 更新分支引用')
  const updated = await api(`/repos/${OWNER}/${REPO}/git/refs/heads/${BRANCH}`, {
    method: 'PATCH',
    body: JSON.stringify({ sha: commit.sha, force: false })
  })
  console.log('   完成:', updated.ref, '→', updated.object.sha.slice(0, 7))
  console.log('\n仓库地址: https://github.com/' + OWNER + '/' + REPO)
})().catch(err => {
  console.error('\n失败:', err.message)
  process.exit(1)
})