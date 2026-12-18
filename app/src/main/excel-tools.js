'use strict'
/**
 * 内置 Excel 生成：用 ExcelJS 直接写 .xlsx，不依赖本机 Office/Python。
 * 支持多工作表、标题行、表头样式、数字/字符串/公式和列宽。
 */
const fs = require('fs')
const path = require('path')
const ExcelJS = require('exceljs')

const FONT = 'Microsoft YaHei'
const ACCENT = 'FF2563EB'
const DARK = 'FF1F2937'
const LIGHT = 'FFF8FAFC'
const LINE = 'FFCBD5E1'

function safeJoin(root, p) {
  const base = path.resolve(root)
  const target = path.resolve(base, String(p || '.'))
  const rel = path.relative(base, target)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`路径越界：${p}（只能写当前工作区内的文件）`)
  return target
}

function normalizeOutput(raw) {
  let p = String(raw || '').trim()
  if (!p) p = `workbook-${Date.now()}.xlsx`
  if (path.isAbsolute(p)) throw new Error('输出路径必须是当前工作区内的相对路径')
  const e = path.extname(p).toLowerCase()
  if (!e) p += '.xlsx'
  else if (e === '.xls') p = p.slice(0, -e.length) + '.xlsx'
  else if (e !== '.xlsx') throw new Error('Excel 输出必须使用 .xlsx 扩展名')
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

function sheetName(raw, index, used) {
  let name = String(raw || `Sheet${index + 1}`)
    .replace(/[\\/?*\[\]:]/g, ' ')
    .replace(/^'+|'+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 31)
  if (!name) name = `Sheet${index + 1}`
  let candidate = name
  let n = 2
  while (used.has(candidate.toLowerCase())) {
    const tail = ` (${n++})`
    candidate = name.slice(0, 31 - tail.length) + tail
  }
  used.add(candidate.toLowerCase())
  return candidate
}

function cellValue(v) {
  if (v == null) return null
  if (typeof v === 'string' && v.length > 1 && v[0] === '=') {
    return { formula: v.slice(1) }
  }
  return v
}

function displayLength(v) {
  if (v == null) return 0
  if (typeof v === 'number' || typeof v === 'boolean') return String(v).length
  if (typeof v === 'string') {
    let n = 0
    for (const ch of v) n += /[\u2e80-\u9fff]/.test(ch) ? 2 : 1
    return Math.min(n, 60)
  }
  if (v && typeof v === 'object' && v.formula) return String(v.formula).length
  return 0
}

function border() {
  return {
    top: { style: 'thin', color: { argb: LINE } },
    left: { style: 'thin', color: { argb: LINE } },
    bottom: { style: 'thin', color: { argb: LINE } },
    right: { style: 'thin', color: { argb: LINE } }
  }
}

function styleHeader(cell) {
  cell.font = { name: FONT, size: 11, bold: true, color: { argb: 'FFFFFFFF' } }
  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: ACCENT } }
  cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }
  cell.border = border()
}

function styleBody(cell, value, rowIndex) {
  cell.font = { name: FONT, size: 11, color: { argb: DARK } }
  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: rowIndex % 2 ? LIGHT : 'FFFFFFFF' } }
  const numeric = typeof value === 'number'
  cell.alignment = { horizontal: numeric ? 'right' : 'left', vertical: 'middle', wrapText: true }
  cell.border = border()
}

async function writeXlsx(spec, root) {
  const s = spec && typeof spec === 'object' ? spec : {}
  if (!Array.isArray(s.sheets) || !s.sheets.length) throw new Error('Excel 至少需要一页 sheets')
  const prepared = prepareTarget(root, s.path, !!s.overwrite)
  const wb = new ExcelJS.Workbook()
  wb.creator = String(s.author || 'Agent Hub')
  wb.title = String(s.title || 'Excel 工作簿')
  wb.subject = String(s.subject || '')
  wb.created = new Date()
  const usedNames = new Set()
  const stats = { sheets: 0, rows: 0 }
  let firstSheet = true

  for (let si = 0; si < s.sheets.length; si++) {
    const sh = s.sheets[si]
    if (!sh || typeof sh !== 'object') throw new Error(`sheets[${si}] 格式不对`)
    const headers = Array.isArray(sh.headers) ? sh.headers.map(x => String(x ?? '')) : []
    const rawRows = Array.isArray(sh.rows) ? sh.rows : []
    const rows = rawRows.map(r => (Array.isArray(r) ? r : [r]))
    const cols = Math.max(headers.length, ...rows.map(r => r.length), 0)
    if (!cols) throw new Error(`sheets[${si}] 至少要有 headers 或 rows`)
    const name = sheetName(sh.name, si, usedNames)
    const ws = wb.addWorksheet(name)
    let rowIndex = 1
    const title = String(sh.title ?? '').trim()
    if (title) {
      ws.mergeCells(1, 1, 1, cols)
      const c = ws.getCell(1, 1)
      c.value = title
      c.font = { name: FONT, size: 16, bold: true, color: { argb: DARK } }
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: LIGHT } }
      c.alignment = { horizontal: 'left', vertical: 'middle' }
      ws.getRow(1).height = 30
      rowIndex++
    }
    let headerRow = 0
    if (headers.length) {
      headerRow = rowIndex
      const row = ws.addRow(headers.map(cellValue))
      row.height = 23
      for (let c = 1; c <= cols; c++) styleHeader(row.getCell(c))
      rowIndex++
    }
    const startBody = rowIndex
    for (let ri = 0; ri < rows.length; ri++) {
      const values = rows[ri].map(cellValue)
      const row = ws.addRow(values)
      for (let c = 1; c <= cols; c++) styleBody(row.getCell(c), values[c - 1], ri)
      rowIndex++
    }
    for (let c = 1; c <= cols; c++) {
      const provided = Array.isArray(sh.widths) ? Number(sh.widths[c - 1]) : 0
      if (Number.isFinite(provided) && provided > 0) {
        ws.getColumn(c).width = Math.min(60, Math.max(6, provided))
        continue
      }
      let max = displayLength(headers[c - 1])
      for (let ri = 0; ri < Math.min(rows.length, 300); ri++) max = Math.max(max, displayLength(cellValue(rows[ri][c - 1])))
      ws.getColumn(c).width = Math.min(45, Math.max(10, max + 2))
    }
    const freeze = headerRow || (title ? 1 : 0)
    if (freeze) ws.views = [{ state: 'frozen', ySplit: freeze, showGridLines: true }]
    if (headerRow && rows.length) {
      const from = ws.getCell(headerRow, 1).address
      const to = ws.getCell(headerRow + rows.length, cols).address
      ws.autoFilter = `${from}:${to}`
    }
    if (firstSheet) {
      ws.pageSetup = { orientation: cols > 6 ? 'landscape' : 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
      firstSheet = false
    }
    stats.sheets++
    stats.rows += rows.length
  }

  const buffer = await wb.xlsx.writeBuffer()
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  try {
    fs.writeFileSync(prepared.target, buf)
  } catch (err) {
    throw new Error('保存文件失败：' + (err?.message || err))
  }
  return {
    path: prepared.rel,
    kind: 'xlsx',
    bytes: buf.length,
    stats,
    text: `已生成 Excel：${prepared.rel}（${(buf.length / 1024).toFixed(1)} KB，${stats.sheets} 个工作表，${stats.rows} 行数据）`
  }
}

module.exports = { writeXlsx }
