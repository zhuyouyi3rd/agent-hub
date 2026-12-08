'use strict'
/** 登录页：本地账号选择 / 新建。没有网络请求，全部走本机 IPC。 */

const $ = (s) => document.querySelector(s)
const $$ = (s) => [...document.querySelectorAll(s)]

// 账号头像底色：按名字稳定取一个
const FACES = ['#525c6e', '#2b7fd4', '#a78bfa', '#ffb454', '#3ddc97', '#ff6b8b', '#22c3d6']
function faceColor(name) {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0
  return FACES[h % FACES.length]
}

let pendingUser = null

function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

async function render() {
  const users = await window.hub.login.list()
  $('#subLine').textContent = users.length ? '选择账号' : '这台电脑上还没有账号'
  const box = $('#users')

  if (!users.length) {
    box.innerHTML = `<div class="empty">还没有账号。<br />建一个就能开始用了。</div>`
    return
  }

  // 最近登录的排前面
  const sorted = [...users].sort((a, b) => (b.lastLoginAt || 0) - (a.lastLoginAt || 0))
  box.innerHTML = sorted.map(u => `
    <button class="user" data-id="${u.id}" data-lock="${u.hasPassword ? '1' : '0'}">
      <span class="face" style="background:${faceColor(u.name)}">${esc(u.name.slice(0, 1))}</span>
      <span class="nm">${esc(u.name)}</span>
      ${u.hasPassword ? '<span class="lock">🔒</span>' : ''}
    </button>`).join('')

  $$('.user').forEach(btn => {
    btn.onclick = () => pick(btn.dataset.id)
  })
}

async function pick(id) {
  const users = await window.hub.login.list()
  const u = users.find(x => x.id === id)
  if (!u) return

  if (!u.hasPassword) {
    await enter(id, '')
    return
  }

  pendingUser = u
  $('#pwdWho').textContent = u.name
  $('#pwdInput').value = ''
  $('#pwdErr').textContent = ''
  $('#maskPwd').hidden = false
  setTimeout(() => $('#pwdInput').focus(), 60)
}

async function enter(id, password) {
  const r = await window.hub.login.pick({ id, password })
  if (!r?.ok) {
    $('#pwdErr').textContent = r?.error || '进不去'
    $('#pwdInput').select?.()
    return
  }
  // 主进程会自己切窗口，这里不用管
}

$('#pwdOk').onclick = async () => {
  if (!pendingUser) return
  $('#pwdOk').disabled = true
  try {
    await enter(pendingUser.id, $('#pwdInput').value)
  } finally {
    $('#pwdOk').disabled = false
  }
}
$('#pwdInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('#pwdOk').click()
})
$('#pwdCancel').onclick = () => { $('#maskPwd').hidden = true; pendingUser = null }

$('#btnAdd').onclick = () => {
  $('#newName').value = ''
  $('#newPwd').value = ''
  $('#newErr').textContent = ''
  $('#maskNew').hidden = false
  setTimeout(() => $('#newName').focus(), 60)
}
$('#newCancel').onclick = () => { $('#maskNew').hidden = true }
$('#newOk').onclick = async () => {
  const name = $('#newName').value.trim()
  const pwd = $('#newPwd').value
  if (!name) { $('#newErr').textContent = '先起个名字'; return }
  $('#newOk').disabled = true
  try {
    const r = await window.hub.login.create({ name, password: pwd })
    if (!r?.ok) { $('#newErr').textContent = r?.error || '创建失败'; return }
    $('#maskNew').hidden = true
    await enter(r.user.id, pwd)
  } finally {
    $('#newOk').disabled = false
  }
}
$('#newName').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#newPwd').focus() })
$('#newPwd').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#newOk').click() })

render()