'use strict'
/**
 * Office 工具回归：Word/PPT 真实文件生成、前端产物字段、覆盖保护、路径限制、版式校验。
 * 运行：node scripts/test-office.js
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const assert = require('assert')
const JSZip = require('jszip')
const ExcelJS = require('exceljs')
const tools = require('../src/main/tools')
const office = require('../src/main/office-tools')
const pdfTools = require('../src/main/pdf-tools')
const { Runtime } = require('../src/main/runtime')

const icon = path.join(__dirname, '..', 'build', 'icon.png')

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-office-test-'))
  try {
    fs.mkdirSync(path.join(root, 'images'))
    fs.copyFileSync(icon, path.join(root, 'images', 'icon.png'))

    // 1) 工具注册与系统提示：标准成员能看到 Office 工具，只读成员看不到
    assert(tools.SCHEMAS.some(t => t.function.name === 'write_docx'), 'write_docx schema missing')
    assert(tools.SCHEMAS.some(t => t.function.name === 'write_pptx'), 'write_pptx schema missing')
    assert(tools.OFFICE_TOOL_NAMES.has('write_docx'), 'office name set missing write_docx')
    const rt = new Runtime(() => {})
    rt.workspace = root
    rt.cfg = { maxSteps: 14, temperature: 0.7, computerUse: false }
    rt.agents.set('a1', { id: 'a1', name: '测试成员', permission: 'standard' })
    const prov = { enableSearch: false, imageModel: '' }
    const standardPrompt = rt.systemPrompt({ id: 'a1', name: '测试成员' }, prov, 'standard', false)
    assert(standardPrompt.includes('write_docx') && standardPrompt.includes('write_pptx'), 'standard prompt missing office line')
    assert(standardPrompt.includes('check_environment') && standardPrompt.includes('edit_file'), 'standard prompt missing program line')
    assert(standardPrompt.includes('write_xlsx') && standardPrompt.includes('write_pdf'), 'standard prompt missing Excel/PDF tools')
    rt.envInfo = { versions: { node: 'vX.Y.Z', npm: 'nX', python: 'pX', git: 'gX', dotnet: 'dX' }, paths: {} }
    const withEnv = rt.systemPrompt({ id: 'a1', name: '测试成员' }, prov, 'standard', false)
    assert(withEnv.includes('本机可用运行时（实测）') && withEnv.includes('node vX.Y.Z'), 'env summary not injected into prompt')
    const readPrompt = rt.systemPrompt({ id: 'a1', name: '测试成员' }, prov, 'read', false)
    assert(!readPrompt.includes('write_docx') && !readPrompt.includes('check_environment'), 'read prompt should not mention write/dev tools')

    // 2) Word：结构化内容 -> 真正的 .docx，图片/表格/编号都在
    const doc = await tools.execute('write_docx', {
      path: '报告/测试.docx',
      title: '测试报告',
      subtitle: 'Word 工具验证',
      author: 'Agent Hub',
      date: '2026-12-18',
      blocks: [
        { type: 'heading', level: 1, text: '一、概述' },
        { type: 'paragraph', text: '这是一段正文。' },
        { type: 'bullets', items: ['要点一', '要点二'] },
        { type: 'numbered', items: ['编号一', '编号二'] },
        { type: 'quote', text: '引用一句。' },
        { type: 'image', path: 'images/icon.png', caption: '图 1  测试图片' },
        { type: 'table', headers: ['名称', '数值'], rows: [['示例', '42'], ['另一项', '7']] },
        { type: 'pageBreak' },
        { type: 'paragraph', text: '第二页内容。' }
      ]
    }, { root })
    assert(doc.ok, 'write_docx failed: ' + doc.text)
    assert(doc.artifact && doc.artifact.kind === 'docx' && doc.artifact.path === '报告/测试.docx', 'docx artifact missing')
    const docPath = path.join(root, '报告', '测试.docx')
    assert(fs.existsSync(docPath), 'docx file missing')
    const docZip = await JSZip.loadAsync(fs.readFileSync(docPath))
    const docXml = await docZip.file('word/document.xml').async('string')
    assert(docXml.includes('测试报告'), 'docx title missing')
    assert(docXml.includes('这是一段正文'), 'docx paragraph missing')
    assert(docXml.includes('<w:tbl>'), 'docx table missing')
    assert(docZip.file('word/media/image1.png'), 'docx image missing')
    assert(docZip.file('word/numbering.xml'), 'docx numbering missing')
    assert(docXml.includes('numPr'), 'docx numbered list missing')
    assert(docZip.file('word/document.xml'), 'docx document.xml missing')

    // 3) 输出路径归一化与覆盖保护 / 路径越界
    const converted = await tools.execute('write_docx', {
      path: '改名.doc', title: '改名', blocks: [{ type: 'paragraph', text: '内容' }]
    }, { root })
    assert(converted.ok && fs.existsSync(path.join(root, '改名.docx')), 'doc -> docx conversion failed')
    const blocked = await tools.execute('write_docx', {
      path: '报告/测试.docx', title: '重复', blocks: [{ type: 'paragraph', text: 'x' }]
    }, { root })
    assert(!blocked.ok && /overwrite/.test(blocked.text), 'docx overwrite protection failed')
    const escaped = await tools.execute('write_docx', {
      path: '../escape.docx', title: '越界', blocks: [{ type: 'paragraph', text: 'x' }]
    }, { root })
    assert(!escaped.ok, 'docx path escape should be rejected')

    // 3.5) Excel：多工作表、标题、表头样式、公式、列宽
    const xlsx = await tools.execute('write_xlsx', {
      path: '报表/测试.xlsx',
      title: '测试报表',
      author: 'Agent Hub',
      sheets: [
        {
          name: '销售', title: '销售汇总', headers: ['区域', '金额'],
          rows: [['华东', 1200], ['华北', 900], ['合计', '=SUM(B2:B3)']], widths: [18, 12]
        },
        { name: '库存', headers: ['商品', '数量'], rows: [['A', 5], ['B', 8]] }
      ]
    }, { root })
    assert(xlsx.ok, 'write_xlsx failed: ' + xlsx.text)
    assert(xlsx.artifact && xlsx.artifact.kind === 'xlsx' && xlsx.artifact.path === '报表/测试.xlsx', 'xlsx artifact missing')
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(fs.readFileSync(path.join(root, '报表', '测试.xlsx')))
    assert(wb.worksheets.length === 2, 'xlsx sheet count wrong')
    const sales = wb.getWorksheet('销售')
    assert(sales.getCell('A1').value === '销售汇总', 'xlsx title cell wrong')
    assert(sales.getCell('A2').font && sales.getCell('A2').font.bold, 'xlsx header should be bold')
    assert(sales.getCell('B5').value && sales.getCell('B5').value.formula === 'SUM(B2:B3)', 'xlsx formula missing')
    assert(sales.getColumn(1).width === 18, 'xlsx column width wrong')
    const xls = await tools.execute('write_xlsx', { path: '改名.xls', sheets: [{ rows: [['x']] }] }, { root })
    assert(xls.ok && fs.existsSync(path.join(root, '改名.xlsx')), 'xls -> xlsx conversion failed')

    // 3.6) PDF：HTML 片段/完整文档的 head/base/charset 处理（真实渲染在安装版 e2e 验证）
    const fragment = pdfTools._makeHtml({ html: '<h1>测试 PDF</h1><p>中文</p>', title: '测试 PDF', author: 'Agent Hub' }, root)
    assert(fragment.includes('<meta charset="utf-8">') && fragment.includes('<base href="file:///'), 'pdf fragment head missing')
    assert(fragment.includes('<style>') && fragment.includes('测试 PDF'), 'pdf default style/title missing')
    const full = pdfTools._makeHtml({ html: '<!doctype html><html><head><title>已有</title></head><body>x</body></html>', title: '补标题' }, root)
    assert(full.includes('<base href="file:///') && full.includes('<meta charset="utf-8">'), 'pdf full document base/charset missing')
    assert(!full.includes('补标题'), 'pdf full document should keep existing title')
    assert(tools.SCHEMAS.some(t => t.function.name === 'write_xlsx') && tools.SCHEMAS.some(t => t.function.name === 'write_pdf'), 'xlsx/pdf schemas missing')
    assert(tools.OFFICE_TOOL_NAMES.has('write_xlsx') && tools.OFFICE_TOOL_NAMES.has('write_pdf'), 'office tool name set missing xlsx/pdf')

    // 4) PPT：封面/章节/要点/图片/图表/表格/双栏
    const ppt = await tools.execute('write_pptx', {
      path: '演示/测试.pptx',
      title: '测试演示',
      author: 'Agent Hub',
      theme: { accent: '#0EA5E9' },
      slides: [
        { layout: 'title', title: '测试演示', subtitle: 'PptxGenJS 工具验证', notes: '封面备注' },
        { layout: 'section', title: '第一部分', notes: '章节备注' },
        { layout: 'bullets', title: '要点', subtitle: '说明', bullets: ['第一条', '第二条', '第三条'], notes: '正文备注' },
        { layout: 'image', title: '图片', images: [{ path: 'images/icon.png', caption: '图 1' }] },
        { layout: 'chart', title: '图表', chart: { type: 'bar', title: '销量', categories: ['甲', '乙', '丙'], series: [{ name: '系列 1', values: [10, 20, 15] }] } },
        { layout: 'table', title: '表格', table: { headers: ['名称', '数值'], rows: [['示例', '42'], ['另一项', '7']], widths: [2, 1] } },
        { layout: 'twoColumn', title: '双栏', bullets: ['左边要点一', '左边要点二'], images: [{ path: 'images/icon.png', caption: '右图' }] }
      ]
    }, { root })
    assert(ppt.ok, 'write_pptx failed: ' + ppt.text)
    assert(ppt.artifact && ppt.artifact.kind === 'pptx' && ppt.artifact.path === '演示/测试.pptx', 'pptx artifact missing')
    const pptPath = path.join(root, '演示', '测试.pptx')
    assert(fs.existsSync(pptPath), 'pptx file missing')
    const pptZip = await JSZip.loadAsync(fs.readFileSync(pptPath))
    assert(pptZip.file('ppt/slides/slide1.xml'), 'pptx slide1 missing')
    assert(pptZip.file('ppt/slides/slide7.xml'), 'pptx slide7 missing')
    assert(pptZip.file('ppt/charts/chart1.xml'), 'pptx chart missing')
    const bulletXml = await pptZip.file('ppt/slides/slide3.xml').async('string')
    assert(bulletXml.includes('buChar'), 'pptx bullets should use buChar')
    assert(bulletXml.includes('第一条') && bulletXml.includes('第三条'), 'pptx bullets missing')
    const notesFiles = Object.keys(pptZip.files).filter(n => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(n))
    assert(notesFiles.length >= 3, 'pptx notes should be saved for title/section/content slides')
    assert(notesFiles.includes('ppt/notesSlides/notesSlide1.xml'), 'pptx title slide notes missing')

    // 5) 版式校验：bullets 页不能带图片；错误应返回 ok:false 而不是写坏文件
    const bad = await tools.execute('write_pptx', {
      slides: [{ layout: 'bullets', title: 'x', bullets: ['a'], images: [{ path: 'images/icon.png' }] }]
    }, { root })
    assert(!bad.ok && /不能再带图片/.test(bad.text), 'invalid pptx layout should be rejected')

    // 6) 汇总
    assert(tools.summarize('write_docx', { path: 'a.docx' }).includes('a.docx'), 'docx summarize')
    assert(tools.summarize('write_pptx', { path: 'b.pptx', slides: [1, 2] }).includes('2 页'), 'pptx summarize')

    console.log('PASS test-office: docx/pptx/xlsx generation, pdf html prep, artifact, overwrite, path guard, layouts, prompt')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

main().catch(err => {
  console.error('FAIL test-office:', err?.stack || err)
  process.exit(1)
})
