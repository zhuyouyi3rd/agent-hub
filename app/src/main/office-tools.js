'use strict'
/**
 * 内置 Office 文件生成：不依赖本机 Word / PowerPoint / Python。
 * 只负责把结构化内容写成 .docx / .pptx，文件路径限制在当前工作区内。
 */
const fs = require('fs')
const path = require('path')
const { imageSize } = require('image-size')
const {
  Document, Packer, Paragraph, TextRun, ImageRun, Table, TableRow, TableCell, PageBreak,
  AlignmentType, WidthType, ShadingType, BorderStyle, LevelFormat, HeadingLevel
} = require('docx')
const PptxGenJS = require('pptxgenjs')

const DOC_FONT = 'Microsoft YaHei'
const PPT_FONT = 'Microsoft YaHei'
const DOC_COLORS = {
  text: '1F2937', muted: '6B7280', accent: '2563EB', white: 'FFFFFF', line: 'CBD5E1', light: 'F8FAFC'
}
const DOC_MAX_IMAGE_WIDTH = 6.0
const DOC_MAX_IMAGE_HEIGHT = 7.2
const A4 = { width: 11906, height: 16838 }
const DOC_MARGIN = { top: 1134, bottom: 1134, left: 1134, right: 1134, header: 720, footer: 720 }
const PALETTE = {
  accent: '2563EB', dark: '0F172A', muted: '64748B', light: 'F1F5F9', background: 'FFFFFF', font: PPT_FONT
}

function text(v, fallback = '') {
  return v == null ? fallback : String(v)
}

function trim(v, fallback = '') {
  return text(v, fallback).trim()
}

function isNum(v) {
  return v !== null && v !== '' && Number.isFinite(Number(v))
}

function safeJoin(root, p) {
  const base = path.resolve(root)
  const target = path.resolve(base, String(p || '.'))
  const rel = path.relative(base, target)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`路径越界：${p}（只能写当前工作区内的文件）`)
  }
  return target
}

function normalizeOutput(raw, ext, defaultPrefix) {
  let p = trim(raw)
  if (!p) p = `${defaultPrefix}-${Date.now()}${ext}`
  if (path.isAbsolute(p)) throw new Error('输出路径必须是当前工作区内的相对路径')
  const e = path.extname(p).toLowerCase()
  if (!e) p += ext
  else if (ext === '.docx' && e === '.doc') p = p.slice(0, -e.length) + ext
  else if (ext === '.pptx' && e === '.ppt') p = p.slice(0, -e.length) + ext
  else if (e !== ext) throw new Error(`输出文件必须使用 ${ext} 扩展名`)
  return p
}

function prepareTarget(root, raw, ext, defaultPrefix, overwrite) {
  const rel = normalizeOutput(raw, ext, defaultPrefix)
  const target = safeJoin(root, rel)
  let existed = false
  try {
    const st = fs.statSync(target)
    if (st.isDirectory()) throw new Error('输出路径是一个目录，请给一个文件名')
    existed = true
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  if (existed && !overwrite) {
    throw new Error(`文件已存在：${rel}。请换一个文件名，或明确传 overwrite:true 覆盖`)
  }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true })
  } catch (err) {
    throw new Error('创建输出目录失败：' + (err?.message || err))
  }
  return { target, rel: path.relative(path.resolve(root), target).split(path.sep).join('/'), existed }
}

function writeOfficeFile(target, buffer) {
  try {
    fs.writeFileSync(target, buffer)
  } catch (err) {
    const msg = err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES'
      ? '文件可能正被 Word/PowerPoint 或杀毒软件占用，请先关闭那个文件再试'
      : (err?.message || String(err))
    throw new Error(`保存文件失败：${msg}`)
  }
}

function readOfficeImage(root, rawPath) {
  const p = trim(rawPath)
  if (!p) throw new Error('图片缺少 path')
  const target = safeJoin(root, p)
  let st
  try { st = fs.statSync(target) } catch { throw new Error(`图片不存在：${p}`) }
  if (!st.isFile()) throw new Error(`图片不是文件：${p}`)
  let buffer
  try { buffer = fs.readFileSync(target) } catch (err) { throw new Error(`读取图片失败：${p}（${err?.message || err}）`) }
  let dim
  try { dim = imageSize(buffer) } catch { throw new Error(`无法识别图片格式：${p}`) }
  if (!dim || !dim.width || !dim.height) throw new Error(`无法识别图片尺寸：${p}`)
  let type = String(dim.type || path.extname(target).slice(1)).toLowerCase()
  if (type === 'jpeg') type = 'jpg'
  if (!['png', 'jpg', 'gif', 'bmp'].includes(type)) {
    throw new Error(`Office 工具只支持 PNG/JPG/GIF/BMP 图片：${p}`)
  }
  return {
    path: target,
    rel: path.relative(path.resolve(root), target).split(path.sep).join('/'),
    width: Number(dim.width),
    height: Number(dim.height),
    type,
    buffer
  }
}

// ─────────────────────────────── Word

function docRuns(value, opts = {}) {
  const str = text(value).replace(/\r\n?/g, '\n')
  const lines = str.split('\n')
  return lines.map((line, i) => new TextRun({
    text: line,
    font: DOC_FONT,
    size: opts.size || 22,
    bold: !!opts.bold,
    italics: !!opts.italics,
    color: opts.color || DOC_COLORS.text,
    ...(i > 0 ? { break: 1 } : {})
  }))
}

function docParagraph(value, opts = {}) {
  return new Paragraph({
    heading: opts.heading,
    alignment: opts.align,
    spacing: opts.spacing || { line: 360, after: 120 },
    indent: opts.indent,
    border: opts.border,
    children: docRuns(value, opts)
  })
}

function docHeading(value, level) {
  const lv = Math.max(1, Math.min(3, Number(level) || 1))
  const heading = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3][lv - 1]
  const size = lv === 1 ? 32 : lv === 2 ? 28 : 24
  return new Paragraph({
    heading,
    spacing: { before: lv === 1 ? 260 : lv === 2 ? 180 : 130, after: lv === 1 ? 120 : 80, line: 300 },
    children: docRuns(value, { size, bold: true, color: DOC_COLORS.text })
  })
}

function docAlign(value) {
  const v = String(value || '').toLowerCase()
  if (v === 'center') return AlignmentType.CENTER
  if (v === 'right') return AlignmentType.RIGHT
  return AlignmentType.LEFT
}

function docBullets(items, opts = {}) {
  const list = Array.isArray(items) ? items : text(items).split(/\r?\n/)
  const out = []
  for (const item of list) {
    const s = text(item)
    if (!s.trim()) continue
    out.push(new Paragraph({
      ...(opts.numbering ? { numbering: { reference: opts.numbering, level: 0 } } : { bullet: { level: 0 } }),
      spacing: { line: 360, after: 50 },
      children: docRuns(s, { size: 22 })
    }))
  }
  return out
}

function docImage(block, root) {
  const info = readOfficeImage(root, block.path)
  const maxW = Math.min(DOC_MAX_IMAGE_WIDTH, 6.2)
  const hasW = isNum(block.width) && Number(block.width) > 0
  const hasH = isNum(block.height) && Number(block.height) > 0
  let wIn
  let hIn
  if (hasW && hasH) {
    wIn = Number(block.width)
    hIn = Number(block.height)
  } else if (hasW) {
    wIn = Number(block.width)
    hIn = wIn * info.height / info.width
  } else if (hasH) {
    hIn = Number(block.height)
    wIn = hIn * info.width / info.height
  } else {
    wIn = 5.5
    hIn = wIn * info.height / info.width
  }
  const scale = Math.min(1, maxW / wIn, DOC_MAX_IMAGE_HEIGHT / hIn)
  wIn *= scale
  hIn *= scale
  const width = Math.max(24, Math.round(wIn * 96))
  const height = Math.max(24, Math.round(hIn * 96))
  const img = new ImageRun({
    type: info.type,
    data: info.buffer,
    transformation: { width, height },
    altText: {
      name: trim(block.caption, path.basename(info.path)),
      title: trim(block.caption, path.basename(info.path)),
      description: trim(block.caption, path.basename(info.path))
    }
  })
  const children = [new Paragraph({
    alignment: AlignmentType.CENTER,
    spacing: { before: 80, after: block.caption ? 30 : 140 },
    children: [img]
  })]
  if (block.caption) {
    children.push(new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 160 },
      children: docRuns(block.caption, { size: 19, italics: true, color: DOC_COLORS.muted })
    }))
  }
  return { children, image: true }
}

function docTable(block, root) {
  const headers = Array.isArray(block.headers) ? block.headers.map(x => text(x)) : []
  const rawRows = Array.isArray(block.rows) ? block.rows : []
  const rows = rawRows.map(r => (Array.isArray(r) ? r.map(x => text(x)) : [text(r)]))
  const cols = Math.max(headers.length, ...rows.map(r => r.length), 0)
  if (!cols || (!headers.length && !rows.length)) throw new Error('表格至少要有 headers 或 rows')
  const pad = (arr) => { const a = arr.slice(); while (a.length < cols) a.push(''); return a.slice(0, cols) }
  const border = { style: BorderStyle.SINGLE, size: 4, color: DOC_COLORS.line }
  const borders = { top: border, bottom: border, left: border, right: border, insideHorizontal: border, insideVertical: border }
  const trs = []
  if (headers.length) {
    trs.push(new TableRow({
      children: pad(headers).map(cell => new TableCell({
        shading: { fill: DOC_COLORS.accent, type: ShadingType.CLEAR },
        children: [new Paragraph({
          spacing: { line: 280, after: 0 },
          children: docRuns(cell, { size: 21, bold: true, color: DOC_COLORS.white })
        })]
      }))
    }))
  }
  rows.forEach((row, ri) => {
    trs.push(new TableRow({
      children: pad(row).map(cell => new TableCell({
        shading: { fill: ri % 2 ? DOC_COLORS.light : DOC_COLORS.white, type: ShadingType.CLEAR },
        children: [new Paragraph({
          spacing: { line: 280, after: 0 },
          children: docRuns(cell, { size: 21, color: DOC_COLORS.text })
        })]
      }))
    }))
  })
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders,
    rows: trs
  })
}

async function writeDocx(spec, root) {
  const s = spec && typeof spec === 'object' ? spec : {}
  const overwrite = !!s.overwrite
  const blocks = s.blocks === undefined ? [] : s.blocks
  if (!Array.isArray(blocks)) throw new Error('blocks 必须是数组')
  const title = trim(s.title)
  const subtitle = trim(s.subtitle)
  const author = trim(s.author)
  const date = trim(s.date)
  if (!blocks.length && !title && !subtitle && !author && !date) {
    throw new Error('Word 文档没有内容：至少要提供 title、subtitle 或 blocks')
  }
  const prepared = prepareTarget(root, s.path, '.docx', 'document', overwrite)
  const children = []
  const numbering = []
  const stats = { images: 0, tables: 0, blocks: 0 }
  let numberingSeq = 0

  if (title) {
    children.push(new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 80, line: 320 },
      children: docRuns(title, { size: 56, bold: true, color: DOC_COLORS.text })
    }))
  }
  if (subtitle) {
    children.push(new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 80, line: 300 },
      children: docRuns(subtitle, { size: 28, color: DOC_COLORS.muted })
    }))
  }
  const byline = [author, date].filter(Boolean).join(' · ')
  if (byline) {
    children.push(new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 220, line: 260 },
      children: docRuns(byline, { size: 21, color: DOC_COLORS.muted })
    }))
  }

  for (let bi = 0; bi < blocks.length; bi++) {
    const b = blocks[bi]
    if (!b || typeof b !== 'object') throw new Error(`blocks[${bi}] 格式不对`)
    const type = text(b.type, 'paragraph')
    const align = docAlign(b.align)
    try {
      if (type === 'heading') {
        if (!trim(b.text)) throw new Error('heading 缺少 text')
        children.push(docHeading(b.text, b.level))
      } else if (type === 'paragraph') {
        if (!text(b.text).trim()) continue
        children.push(docParagraph(b.text, { size: 22, align, bold: !!b.bold, italics: !!b.italic }))
      } else if (type === 'bullets') {
        children.push(...docBullets(b.items))
      } else if (type === 'numbered') {
        const ref = 'numbered-' + (++numberingSeq)
        numbering.push({
          reference: ref,
          levels: [{
            level: 0, format: LevelFormat.DECIMAL, text: '%1.', alignment: AlignmentType.LEFT,
            style: { paragraph: { indent: { left: 720, hanging: 360 } } }
          }]
        })
        children.push(...docBullets(b.items, { numbering: ref }))
      } else if (type === 'quote') {
        if (!text(b.text).trim()) continue
        children.push(docParagraph(b.text, {
          size: 22, italics: true, color: DOC_COLORS.muted,
          indent: { left: 360 },
          border: { left: { style: BorderStyle.SINGLE, size: 18, space: 8, color: DOC_COLORS.accent } }
        }))
      } else if (type === 'image') {
        const img = docImage(b, root)
        if (img.image) stats.images++
        children.push(...img.children)
      } else if (type === 'table') {
        children.push(docTable(b, root))
        stats.tables++
      } else if (type === 'pageBreak') {
        children.push(new Paragraph({ children: [new PageBreak()] }))
      } else {
        throw new Error(`不支持的块类型：${type}`)
      }
      stats.blocks++
    } catch (err) {
      throw new Error(`blocks[${bi}]（${type}）失败：${err?.message || err}`)
    }
  }

  const doc = new Document({
    creator: author || 'Agent Hub',
    title: title || 'Word 文档',
    description: subtitle || '',
    styles: {
      default: {
        document: {
          run: { font: DOC_FONT, size: 22, color: DOC_COLORS.text },
          paragraph: { spacing: { line: 360, after: 120 } }
        }
      }
    },
    ...(numbering.length ? { numbering: { config: numbering } } : {}),
    sections: [{
      properties: {
        page: { size: A4, margin: DOC_MARGIN }
      },
      children
    }]
  })
  const buffer = await Packer.toBuffer(doc)
  writeOfficeFile(prepared.target, buffer)
  return { path: prepared.rel, kind: 'docx', bytes: buffer.length, stats, text: `已生成 Word 文档：${prepared.rel}（${(buffer.length / 1024).toFixed(1)} KB，${stats.images} 张图片，${stats.tables} 个表格）` }
}

// ─────────────────────────────── PowerPoint

function safeHex(v, fallback) {
  const s = String(v || '').trim().replace(/^#/, '')
  return /^[0-9a-f]{6}$/i.test(s) ? s.toUpperCase() : fallback
}

function pptTheme(spec) {
  const src = spec && typeof spec.theme === 'object' && spec.theme ? spec.theme : {}
  return {
    accent: safeHex(src.accent, PALETTE.accent),
    dark: safeHex(src.dark, PALETTE.dark),
    muted: safeHex(src.muted, PALETTE.muted),
    light: safeHex(src.light, PALETTE.light),
    background: safeHex(src.background, PALETTE.background),
    font: trim(src.font) || PALETTE.font
  }
}

function normalizeBullets(v) {
  if (Array.isArray(v)) return v.map(x => text(x)).filter(x => x.trim())
  if (v == null || v === '') return []
  return text(v).split(/\r?\n/).map(x => x.trim()).filter(Boolean)
}

function pptImages(slide, root) {
  const list = []
  if (slide.image) list.push(typeof slide.image === 'string' ? { path: slide.image } : slide.image)
  if (Array.isArray(slide.images)) {
    for (const im of slide.images) {
      if (typeof im === 'string') list.push({ path: im })
      else if (im && typeof im === 'object') list.push(im)
    }
  }
  return list.map(im => {
    const info = readOfficeImage(root, im.path)
    return { ...info, caption: trim(im.caption || im.alt) }
  })
}

function pptTable(spec) {
  if (!spec || typeof spec !== 'object') return null
  const headers = Array.isArray(spec.headers) ? spec.headers.map(x => text(x)) : []
  const rows = (Array.isArray(spec.rows) ? spec.rows : []).map(r =>
    (Array.isArray(r) ? r.map(x => text(x)) : [text(r)])
  )
  const cols = Math.max(headers.length, ...rows.map(r => r.length), 0)
  if (!cols) return null
  const pad = (arr) => { const a = arr.slice(); while (a.length < cols) a.push(''); return a.slice(0, cols) }
  return { headers: pad(headers), rows: rows.map(pad), cols, widths: Array.isArray(spec.widths) ? spec.widths : [] }
}

function pptChart(spec) {
  if (!spec || typeof spec !== 'object') return null
  const type = ['bar', 'line', 'pie', 'doughnut'].includes(spec.type) ? spec.type : 'bar'
  const categories = Array.isArray(spec.categories) ? spec.categories.map(x => text(x)) : []
  const series = Array.isArray(spec.series) ? spec.series.map(s => ({
    name: text(s && s.name, '系列'),
    values: Array.isArray(s && s.values) ? s.values.map(Number) : []
  })) : []
  if (!categories.length || !series.length) throw new Error('chart 需要 categories 和 series')
  if (series.some(s => s.values.length !== categories.length || s.values.some(v => !Number.isFinite(v)))) {
    throw new Error('chart 的每个 series.values 都要是数字，且长度与 categories 一致')
  }
  if ((type === 'pie' || type === 'doughnut') && series.length !== 1) {
    throw new Error('饼图/环形图只支持一个 series')
  }
  return { type, title: trim(spec.title), categories, series }
}

function normalizeSlide(slide, index, root) {
  if (!slide || typeof slide !== 'object') throw new Error(`slides[${index}] 格式不对`)
  const n = index + 1
  const title = trim(slide.title)
  if (!title) throw new Error(`第 ${n} 页缺少 title`)
  const subtitle = trim(slide.subtitle)
  const bullets = normalizeBullets(slide.bullets)
  const images = pptImages(slide, root)
  const table = pptTable(slide.table)
  const chart = pptChart(slide.chart)
  const has = { bullets: bullets.length > 0, images: images.length > 0, table: !!table, chart: !!chart }
  const explicit = trim(slide.layout)
  const layouts = ['title', 'section', 'bullets', 'image', 'chart', 'table', 'twoColumn']
  if (explicit && !layouts.includes(explicit)) throw new Error(`第 ${n} 页 layout 无效：${explicit}`)
  let layout = explicit
  if (!layout) {
    if (table && (has.bullets || has.images || has.chart)) {
      throw new Error(`第 ${n} 页同时有表格和其他内容，请拆成多页或在 table 页只放表格`)
    }
    if (has.images && has.chart) throw new Error(`第 ${n} 页同时有图片和图表，请拆成两页`)
    if (table) layout = 'table'
    else if (has.images) layout = has.bullets ? 'twoColumn' : 'image'
    else if (has.chart) layout = has.bullets ? 'twoColumn' : 'chart'
    else if (has.bullets) layout = 'bullets'
    else if (subtitle) layout = 'title'
    else layout = 'section'
  }

  if (layout === 'title' || layout === 'section') {
    if (has.bullets || has.images || has.table || has.chart) {
      throw new Error(`第 ${n} 页 ${layout} 版式不能带正文/图片/图表/表格；请改用 bullets、image、chart、table 或 twoColumn`)
    }
  } else if (layout === 'bullets') {
    if (!has.bullets) throw new Error(`第 ${n} 页 bullets 版式缺少 bullets`)
    if (has.images || has.table || has.chart) throw new Error(`第 ${n} 页 bullets 版式不能再带图片/图表/表格`)
  } else if (layout === 'image') {
    if (!has.images) throw new Error(`第 ${n} 页 image 版式缺少 images`)
    if (has.bullets || has.table || has.chart) throw new Error(`第 ${n} 页 image 版式不能再带要点/图表/表格`)
  } else if (layout === 'chart') {
    if (!has.chart) throw new Error(`第 ${n} 页 chart 版式缺少 chart`)
    if (has.bullets || has.table || has.images) throw new Error(`第 ${n} 页 chart 版式不能再带要点/图片/表格`)
  } else if (layout === 'table') {
    if (!has.table) throw new Error(`第 ${n} 页 table 版式缺少 table`)
    if (has.bullets || has.images || has.chart) throw new Error(`第 ${n} 页 table 版式不能再带要点/图片/图表`)
  } else if (layout === 'twoColumn') {
    if (!has.bullets) throw new Error(`第 ${n} 页 twoColumn 版式缺少左侧 bullets`)
    if (has.images === has.chart) throw new Error(`第 ${n} 页 twoColumn 右侧必须恰好放 images 或 chart 之一`)
  }

  return {
    index: n - 1, layout, title, subtitle, bullets, images, table, chart,
    notes: trim(slide.notes),
    background: slide.background ? safeHex(slide.background, '') : ''
  }
}

function addBullets(slide, bullets, box, theme, fontSize) {
  const items = bullets.map((b, i) => ({
    text: text(b),
    options: { bullet: true, breakLine: i < bullets.length - 1, color: theme.dark }
  }))
  slide.addText(items, {
    x: box.x, y: box.y, w: box.w, h: box.h,
    fontFace: theme.font, fontSize, color: theme.dark,
    margin: 0, valign: 'top', fit: 'shrink',
    lineSpacingMultiple: 1.22, paraSpaceAfter: 8
  })
}

function addImages(slide, images, box, theme, maxCols) {
  const n = images.length
  if (!n) return
  let cols = n === 1 ? 1 : (n <= 4 ? 2 : 3)
  if (maxCols) cols = Math.min(cols, maxCols)
  const rows = Math.ceil(n / cols)
  const gap = 0.14
  const cellW = (box.w - gap * (cols - 1)) / cols
  const cellH = (box.h - gap * (rows - 1)) / rows
  images.forEach((im, i) => {
    const cx = box.x + (i % cols) * (cellW + gap)
    const cy = box.y + Math.floor(i / cols) * (cellH + gap)
    const capH = im.caption ? Math.min(0.36, cellH * 0.28) : 0.06
    const imgH = cellH - capH
    const scale = Math.min(cellW / im.width, imgH / im.height)
    const w = Math.max(0.1, im.width * scale)
    const h = Math.max(0.1, im.height * scale)
    slide.addImage({
      path: im.path,
      x: cx + (cellW - w) / 2,
      y: cy + (imgH - h) / 2,
      w, h
    })
    if (im.caption) {
      slide.addText(im.caption, {
        x: cx, y: cy + imgH, w: cellW, h: capH,
        fontFace: theme.font, fontSize: 10, color: theme.muted,
        align: 'center', valign: 'top', margin: 0, fit: 'shrink'
      })
    }
  })
}

function addChart(slide, pptx, chart, box, theme) {
  const data = chart.series.map(s => ({ name: s.name, labels: chart.categories, values: s.values }))
  const options = {
    x: box.x, y: box.y, w: box.w, h: box.h,
    showTitle: !!chart.title, title: chart.title || '',
    showLegend: chart.type === 'pie' || chart.type === 'doughnut' || data.length > 1,
    fontFace: theme.font, fontSize: 12, color: theme.muted,
    chartColors: [theme.accent, theme.dark, theme.muted, '0EA5E9', '14B8A6', 'F59E0B', 'EF4444']
  }
  slide.addChart(pptx.ChartType[chart.type], data, options)
}

function addTable(slide, table, box, theme) {
  const rows = []
  if (table.headers.some(Boolean)) {
    rows.push(table.headers.map(cell => ({
      text: cell,
      options: {
        bold: true, color: 'FFFFFF', fill: { color: theme.accent },
        fontSize: 13, fontFace: theme.font, align: 'left', valign: 'middle'
      }
    })))
  }
  table.rows.forEach((row, ri) => {
    rows.push(row.map(cell => ({
      text: cell,
      options: {
        color: theme.dark, fill: { color: ri % 2 ? theme.light : 'FFFFFF' },
        fontSize: 13, fontFace: theme.font, align: 'left', valign: 'middle'
      }
    })))
  })
  if (!rows.length) return
  let weights = table.widths.length ? table.widths.map(Number) : []
  while (weights.length < table.cols) weights.push(1)
  weights = weights.slice(0, table.cols).map(w => Number.isFinite(w) && w > 0 ? w : 1)
  const sum = weights.reduce((a, b) => a + b, 0) || 1
  const colW = weights.map(w => box.w * w / sum)
  slide.addTable(rows, {
    x: box.x, y: box.y, w: box.w, colW,
    fontFace: theme.font, fontSize: 13, color: theme.dark,
    border: { type: 'solid', color: 'CBD5E1', pt: 0.5 },
    autoPage: false
  })
}

function addContentTitle(slide, pptx, s, theme) {
  const yTitle = 0.35
  slide.addShape(pptx.ShapeType.rect, {
    x: 0, y: 0, w: 13.333, h: 0.07,
    fill: { color: theme.accent }, line: { color: theme.accent }
  })
  slide.addText(s.title, {
    x: 0.6, y: yTitle, w: 12.1, h: 0.78,
    fontFace: theme.font, fontSize: 26, bold: true, color: theme.dark,
    margin: 0, valign: 'middle', fit: 'shrink'
  })
  if (s.subtitle) {
    slide.addText(s.subtitle, {
      x: 0.6, y: 1.12, w: 12.1, h: 0.36,
      fontFace: theme.font, fontSize: 14, color: theme.muted,
      margin: 0, valign: 'middle', fit: 'shrink'
    })
  }
  slide.addText(String(s.index + 1).padStart(2, '0'), {
    x: 12.35, y: 7.02, w: 0.55, h: 0.25,
    fontFace: theme.font, fontSize: 10, color: theme.muted,
    align: 'right', margin: 0
  })
}

function addTitleSlide(slide, pptx, s, theme) {
  slide.background = { color: theme.dark }
  const titleY = s.subtitle ? 1.9 : 2.65
  slide.addText(s.title, {
    x: 0.9, y: titleY, w: 11.5, h: 1.3,
    fontFace: theme.font, fontSize: 40, bold: true, color: 'FFFFFF',
    margin: 0, valign: 'middle', fit: 'shrink'
  })
  slide.addShape(pptx.ShapeType.rect, {
    x: 0.92, y: titleY + 1.42, w: 1.5, h: 0.08,
    fill: { color: theme.accent }, line: { color: theme.accent }
  })
  if (s.subtitle) {
    slide.addText(s.subtitle, {
      x: 0.92, y: titleY + 1.68, w: 11.0, h: 0.75,
      fontFace: theme.font, fontSize: 20, color: 'D1D5DB',
      margin: 0, valign: 'top', fit: 'shrink'
    })
  }
}

function addSectionSlide(slide, pptx, s, theme) {
  slide.background = { color: theme.background }
  slide.addShape(pptx.ShapeType.rect, {
    x: 0.82, y: 2.15, w: 0.1, h: 1.95,
    fill: { color: theme.accent }, line: { color: theme.accent }
  })
  slide.addText(s.title, {
    x: 1.12, y: 2.1, w: 11.2, h: 1.1,
    fontFace: theme.font, fontSize: 36, bold: true, color: theme.dark,
    margin: 0, valign: 'middle', fit: 'shrink'
  })
  if (s.subtitle) {
    slide.addText(s.subtitle, {
      x: 1.14, y: 3.32, w: 11.0, h: 0.7,
      fontFace: theme.font, fontSize: 18, color: theme.muted,
      margin: 0, valign: 'top', fit: 'shrink'
    })
  }
}

async function writePptx(spec, root) {
  const s = spec && typeof spec === 'object' ? spec : {}
  if (!Array.isArray(s.slides) || !s.slides.length) throw new Error('PPT 至少需要一页 slides')
  const overwrite = !!s.overwrite
  const prepared = prepareTarget(root, s.path, '.pptx', 'presentation', overwrite)
  const slides = s.slides.map((slide, i) => normalizeSlide(slide, i, root))
  const theme = pptTheme(s)
  const pptx = new PptxGenJS()
  pptx.layout = 'LAYOUT_WIDE'
  pptx.title = trim(s.title, '演示文稿')
  pptx.subject = trim(s.subject)
  pptx.author = trim(s.author, 'Agent Hub')
  pptx.company = 'Agent Hub'
  const stats = { slides: slides.length, images: 0, charts: 0, tables: 0 }

  for (const specSlide of slides) {
    const slide = pptx.addSlide()
    slide.background = { color: specSlide.background || (specSlide.layout === 'title' ? theme.dark : theme.background) }
    if (specSlide.layout === 'title') {
      addTitleSlide(slide, pptx, specSlide, theme)
    } else if (specSlide.layout === 'section') {
      addSectionSlide(slide, pptx, specSlide, theme)
    } else {
      addContentTitle(slide, pptx, specSlide, theme)
      const top = specSlide.subtitle ? 1.58 : 1.36
      const bottom = 6.95
      if (specSlide.layout === 'bullets') {
        addBullets(slide, specSlide.bullets, { x: 0.75, y: top, w: 11.85, h: bottom - top }, theme, 20)
      } else if (specSlide.layout === 'image') {
        addImages(slide, specSlide.images, { x: 0.8, y: top, w: 11.7, h: bottom - top }, theme, 0)
      } else if (specSlide.layout === 'chart') {
        addChart(slide, pptx, specSlide.chart, { x: 0.85, y: top, w: 11.6, h: bottom - top }, theme)
      } else if (specSlide.layout === 'table') {
        addTable(slide, specSlide.table, { x: 0.65, y: top, w: 12.0, h: bottom - top }, theme)
      } else if (specSlide.layout === 'twoColumn') {
        addBullets(slide, specSlide.bullets, { x: 0.65, y: top, w: 6.25, h: bottom - top }, theme, 18)
        const box = { x: 7.15, y: top, w: 5.55, h: bottom - top }
        if (specSlide.images.length) addImages(slide, specSlide.images, box, theme, 1)
        else if (specSlide.chart) addChart(slide, pptx, specSlide.chart, box, theme)
      }
    }
    if (specSlide.notes) slide.addNotes(specSlide.notes)
    stats.images += specSlide.images.length
    if (specSlide.chart) stats.charts++
    if (specSlide.table) stats.tables++
  }

  const buffer = await pptx.write({ outputType: 'nodebuffer' })
  writeOfficeFile(prepared.target, buffer)
  return { path: prepared.rel, kind: 'pptx', bytes: buffer.length, stats, text: `已生成 PPT：${prepared.rel}（${(buffer.length / 1024).toFixed(1)} KB，${stats.slides} 页，${stats.images} 张图片，${stats.charts} 个图表）` }
}

module.exports = {
  writeDocx,
  writePptx,
  // 给测试/其它工具复用
  _readOfficeImage: readOfficeImage,
  _docxRuns: docRuns
}
