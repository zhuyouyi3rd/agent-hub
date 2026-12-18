'use strict'
/**
 * HTML → PDF：用应用自带的 Chromium 隐藏窗口渲染，不依赖本机 Office/LibreOffice。
 * 适合把报告、简历、已经排好版的 HTML 导出成 A4 PDF。
 */
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { pathToFileURL } = require('url')

const FONT = 'Microsoft YaHei, "PingFang SC", "SimSun", sans-serif'
const DEFAULT_CSS = `
* { box-sizing: border-box; }
body { margin: 0; color: #1f2937; font-family: ${FONT}; font-size: 12pt; line-height: 1.65; }
h1 { font-size: 22pt; margin: 0 0 14pt; color: #0f172a; }
h2 { font-size: 16pt; margin: 18pt 0 8pt; color: #0f172a; }
h3 { font-size: 13pt; margin: 14pt 0 6pt; color: #0f172a; }
p { margin: 0 0 9pt; }
ul, ol { margin: 0 0 10pt 18pt; padding: 0; }
li { margin: 0 0 4pt; }
table { width: 100%; border-collapse: collapse; margin: 8pt 0 12pt; }
th, td { border: 1px solid #cbd5e1; padding: 6pt 8pt; text-align: left; vertical-align: top; }
th { background: #2563eb; color: #fff; font-weight: 600; }
img { max-width: 100%; height: auto; }
blockquote { margin: 8pt 0; padding: 6pt 12pt; border-left: 3pt solid #2563eb; color: #475569; background: #f8fafc; }
pre { background: #0f172a; color: #e2e8f0; padding: 10pt; border-radius: 6pt; overflow-wrap: anywhere; font-size: 9.5pt; white-space: pre-wrap; }
code { font-family: Consolas, "Cascadia Code", monospace; }
a { color: #2563eb; text-decoration: none; }
@media print {
  h1, h2, h3 { break-after: avoid; }
  table, img, pre, blockquote { break-inside: avoid; }
  tr { break-inside: avoid; }
}
`

function safeJoin(root, p) {
  const base = path.resolve(root)
  const target = path.resolve(base, String(p || '.'))
  const rel = path.relative(base, target)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`路径越界：${p}（只能写当前工作区内的文件）`)
  return target
}

function normalizeOutput(raw) {
  let p = String(raw || '').trim()
  if (!p) p = `document-${Date.now()}.pdf`
  if (path.isAbsolute(p)) throw new Error('输出路径必须是当前工作区内的相对路径')
  const e = path.extname(p).toLowerCase()
  if (!e) p += '.pdf'
  else if (e !== '.pdf') throw new Error('PDF 输出必须使用 .pdf 扩展名')
  return p
}

function prepareTarget(root, raw, overwrite) {
  const rel = normalizeOutput(raw)
  const target = safeJoin(root, rel)
  let existed = false
  try {
    const st = fs.statSync(target)
    if (st.isDirectory()) throw new Error('输出路径是一个目录，请给一个文件名')
    existed = true
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  if (existed && !overwrite) throw new Error(`文件已存在：${rel}。请换一个文件名，或明确传 overwrite:true 覆盖`)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  return { target, rel: path.relative(path.resolve(root), target).split(path.sep).join('/') }
}

function escAttr(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]))
}

function makeHtml(spec, root) {
  const raw = String(spec.html ?? '')
  if (!raw.trim()) throw new Error('缺少参数 html（PDF 内容）')
  const title = String(spec.title || 'PDF 文档')
  const author = String(spec.author || '')
  const base = pathToFileURL(path.resolve(root) + path.sep).href
  const extraCss = spec.css ? String(spec.css) : ''
  const isFull = /<!doctype|<html\b/i.test(raw)
  if (isFull) {
    let html = raw
    const bits = []
    if (!/<meta[^>]+charset/i.test(html)) bits.push('<meta charset="utf-8">')
    if (!/<title\b/i.test(html)) bits.push(`<title>${escAttr(title)}</title>`)
    if (author && !/<meta[^>]+name=["']author["']/i.test(html)) bits.push(`<meta name="author" content="${escAttr(author)}">`)
    if (!/<base\b/i.test(html)) bits.push(`<base href="${escAttr(base)}">`)
    if (bits.length) {
      const add = bits.join('\n')
      if (/<head\b[^>]*>/i.test(html)) html = html.replace(/<head\b[^>]*>/i, m => m + '\n' + add)
      else if (/<html\b[^>]*>/i.test(html)) html = html.replace(/<html\b[^>]*>/i, m => m + '\n<head>' + add + '</head>')
      else html = `<head>${add}</head>\n` + html
    }
    if (extraCss && /<\/head>/i.test(html)) html = html.replace(/<\/head>/i, `<style>${extraCss}</style></head>`)
    return html
  }
  const head = [
    '<meta charset="utf-8">',
    `<title>${escAttr(title)}</title>`,
    author ? `<meta name="author" content="${escAttr(author)}">` : '',
    `<base href="${escAttr(base)}">`,
    extraCss ? `<style>${extraCss}</style>` : '',
    `<style>${DEFAULT_CSS}</style>`
  ].filter(Boolean).join('\n')
  return `<!doctype html><html><head>${head}</head><body>${raw}</body></html>`
}

async function writePdf(spec, root) {
  const s = spec && typeof spec === 'object' ? spec : {}
  const prepared = prepareTarget(root, s.path, !!s.overwrite)
  const html = makeHtml(s, root)
  const { BrowserWindow } = require('electron')
  const dir = path.join(path.resolve(root), '.hub', 'pdf')
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `pdf-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.html`)
  fs.writeFileSync(tmp, html, 'utf8')
  let win = null
  try {
    win = new BrowserWindow({
      show: false,
      width: 1100,
      height: 1400,
      backgroundColor: '#ffffff',
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
    })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    await win.loadFile(tmp)
    // 等字体和本地/远程图片尽量加载完；最多 5 秒，避免坏链接卡住
    await Promise.race([
      win.webContents.executeJavaScript(`
        Promise.all([
          (document.fonts && document.fonts.ready) ? document.fonts.ready : Promise.resolve(),
          ...Array.from(document.images).map(img => img.complete ? Promise.resolve() : new Promise(resolve => {
            img.addEventListener('load', resolve, { once: true });
            img.addEventListener('error', resolve, { once: true });
          }))
        ]).then(() => true)
      `, true),
      new Promise(resolve => setTimeout(resolve, 5000))
    ])
    await new Promise(resolve => setTimeout(resolve, 200))
    const pdf = await win.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      margins: { top: 0.7, bottom: 0.7, left: 0.65, right: 0.65 },
      preferCSSPageSize: false
    })
    fs.writeFileSync(prepared.target, pdf)
    return {
      path: prepared.rel,
      kind: 'pdf',
      bytes: pdf.length,
      stats: {},
      text: `已生成 PDF：${prepared.rel}（${(pdf.length / 1024).toFixed(1)} KB）`
    }
  } finally {
    try { if (win && !win.isDestroyed()) win.destroy() } catch {}
    try { fs.rmSync(tmp, { force: true }) } catch {}
  }
}

module.exports = { writePdf, _makeHtml: makeHtml }
