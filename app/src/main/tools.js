'use strict'
const fs = require('fs')
const path = require('path')
const { execFile, spawn } = require('child_process')
const officeTools = require('./office-tools')
const background = require('./background')
const environment = require('./environment')
const runtimeEnv = require('./runtime-env')

// 模型默认写的多是 PowerShell 语法，所以命令交给 PowerShell 执行（cmd 的 dir/type 在 PS 里也有别名）
const PS = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const PS_PREFIX = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; '

const MAX_READ_CHARS = 30_000
const MAX_CMD_CHARS = 24_000
const CMD_TIMEOUT = 120_000
const CMD_TIMEOUT_MAX = 1_800_000

function safeJoin(root, p) {
  const target = path.resolve(root, p || '.')
  const rel = path.relative(root, target)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`路径越界：${p}（只能在工作区内操作）`)
  }
  return target
}

/**
 * 解析工具参数。模型偶尔会把 arguments 生成坏：末尾多一个 }、或长内容被截断。
 * 直接 JSON.parse 失败就静默变成空对象，会表现为「参数 undefined」，非常难排查。
 */
function parseArgs(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return {}
  try { return JSON.parse(s) } catch {}

  // 修法一：末尾多余的闭合括号
  let t = s
  for (let i = 0; i < 5 && t.length; i++) {
    if (!/[}\]]$/.test(t)) break
    t = t.slice(0, -1).trim()
    try { return JSON.parse(t) } catch {}
  }

  // 修法二：被截断的长内容，补回结尾
  for (const suffix of ['"}', '"}]', '"} }', '}}']) {
    try { return JSON.parse(s.endsWith('"') ? s + '}' : s + suffix) } catch {}
  }

  // 修法三：从尾部逐字裁剪后补齐
  for (let cut = 1; cut <= 40 && cut < s.length; cut++) {
    const base = s.slice(0, s.length - cut).trim()
    for (const suffix of ['"}', '"} }', '"}}']) {
      try { return JSON.parse(base + suffix) } catch {}
    }
  }
  return null
}

/** 杀掉一个 PowerShell 进程及其子进程；用于超时、用户停止和后台进程。 */
function killProcessTree(pid) {
  if (!pid) return
  try {
    if (process.platform === 'win32') execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {})
    else process.kill(pid, 'SIGKILL')
  } catch {}
}

function commandLogFile(root, text) {
  const dir = path.join(root, '.hub', 'logs')
  fs.mkdirSync(dir, { recursive: true })
  const name = `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`
  const file = path.join(dir, name)
  fs.writeFileSync(file, text, 'utf8')
  return path.relative(root, file).split(path.sep).join('/')
}

/**
 * 前台执行 PowerShell。支持超时、用户停止（AbortSignal）和完整输出收集。
 * 退出码非 0 时仍视为「工具执行了」，把退出码和输出交给模型判断；超时/取消才是 ok:false。
 */
function runPowerShell(command, { cwd, timeoutMs, signal } = {}) {
  return new Promise(resolve => {
    if (signal?.aborted) {
      resolve({ ok: false, text: '[已取消]', stdout: '', stderr: '', exitCode: null })
      return
    }
    let child
    try {
      child = spawn(PS, ['-NoProfile', '-NonInteractive', '-Command', PS_PREFIX + command], {
        cwd,
        windowsHide: true,
        env: runtimeEnv.env(),
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (err) {
      resolve({ ok: false, text: '启动命令失败：' + (err?.message || err), stdout: '', stderr: '', exitCode: null })
      return
    }
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let cancelled = false
    let spawnError = null
    let finished = false
    let timer = null
    let graceTimer = null

    const finish = (code, sig) => {
      if (finished) return
      finished = true
      if (timer) clearTimeout(timer)
      if (graceTimer) clearTimeout(graceTimer)
      try { signal?.removeEventListener('abort', onAbort) } catch {}
      let text = ''
      if (stdout) text += stdout
      if (stderr) text += (text ? '\n[stderr]\n' : '[stderr]\n') + stderr
      let ok = true
      if (spawnError) {
        ok = false
        text += `\n[启动失败] ${spawnError?.message || spawnError}`
      } else if (cancelled) {
        ok = false
        text += '\n[已取消]'
      } else if (timedOut) {
        ok = false
        text += `\n[超时 ${Math.round(timeoutMs / 1000)} 秒，已终止]`
      } else if (sig || code) {
        text += `\n[退出码 ${code ?? 1}]`
      }
      resolve({ ok, text: text || '（无输出）', stdout, stderr, exitCode: typeof code === 'number' ? code : null })
    }
    const onAbort = () => {
      if (finished) return
      cancelled = true
      killProcessTree(child.pid)
      try { child.kill() } catch {}
      if (!graceTimer) graceTimer = setTimeout(() => finish(null, null), 1500)
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    timer = setTimeout(() => {
      if (finished) return
      timedOut = true
      killProcessTree(child.pid)
      try { child.kill() } catch {}
      if (!graceTimer) graceTimer = setTimeout(() => finish(null, null), 1500)
    }, timeoutMs)
    child.stdout.on('data', d => {
      stdout += d.toString('utf8')
      if (stdout.length > MAX_CMD_CHARS * 2) stdout = stdout.slice(0, MAX_CMD_CHARS * 2)
    })
    child.stderr.on('data', d => {
      stderr += d.toString('utf8')
      if (stderr.length > MAX_CMD_CHARS * 2) stderr = stderr.slice(0, MAX_CMD_CHARS * 2)
    })
    child.on('error', err => { spawnError = err; finish(null, null) })
    child.on('close', (code, sig) => finish(code, sig))
  })
}

function normalizeLineEndings(s, eol) {
  return String(s).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').join(eol)
}

const WEB_SEARCH = {
  type: 'function',
  function: {
    name: 'web_search',
    description:
      '联网检索实时信息。用于新闻、价格、版本号、天气、赛事等有时效性的问题。' +
      'query 用 3~6 个词的简短自然语言，例如「人工智能 最新消息」「AI 日报」「英伟达 股价」。' +
      '不要在 query 里写年份、日期、site:、OR —— 这些会让搜索结果严重跑偏。' +
      '如果结果不相关，最多换一次问法；还不行就如实告诉用户没查到，不要反复重试，绝不编造。',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: '简短的自然语言检索词，不要带年份/日期/搜索语法' } },
      required: ['query']
    }
  }
}

const GENERATE_IMAGE = {
  type: 'function',
  function: {
    name: 'generate_image',
    description:
      '用图像模型画一张图并保存到工作区。生成很慢，通常 30~90 秒，要耐心等。' +
      '适合做配图、封面、插图、示意图。画文字不要指望它，图像模型写不清楚汉字。',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '画面描述，中文英文都行，越具体越好（主体、风格、光线、构图）' },
        filename: { type: 'string', description: '保存的文件名，例如 cover.png；不填自动生成' }
      },
      required: ['prompt']
    }
  }
}

const SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: '列出工作区某个目录下的文件与子目录。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '相对工作区的目录路径，默认 "."' } }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '读取工作区内的文本文件内容。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对路径' },
          offset: { type: 'number', description: '起始行号，从 1 开始，可选' },
          limit: { type: 'number', description: '最多读多少行，可选' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: '写入（覆盖或新建）工作区内的文本文件。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对路径' },
          content: { type: 'string', description: '完整文件内容' }
        },
        required: ['path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description:
        '在工作区执行一条命令。环境是 Windows PowerShell（5.1），用 PowerShell 语法，别用 bash 语法。' +
        '默认超时 120 秒，可用 timeoutSec 调大（最长 1800 秒）；cwd 可指定工作区内的子目录。' +
        '常驻服务（开发服务器、监听任务）用 background:true，启动后会返回后台 id、PID、日志路径和检测到的 URL；' +
        '之后用 list_processes / read_process / stop_process 管理。普通命令不要加 background。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的 PowerShell 命令' },
          cwd: { type: 'string', description: '工作区内的工作目录，相对路径，默认工作区根目录' },
          timeoutSec: { type: 'integer', description: '超时秒数，默认 120，最大 1800；background 时不生效' },
          background: { type: 'boolean', description: '是否在后台常驻运行，默认 false' }
        },
        required: ['command']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'say',
      description: '在群里发一句话（不结束任务）。用于向用户汇报进展或向其他成员说明。',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: '要说的话' } },
        required: ['text']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'handoff',
      description:
        '把当前任务的后续交给群里另一位成员。交接包会自动带上：原始要求、你的产出、你的交接说明。适合流水线接力。',
      parameters: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: '接收方成员名' },
          note: { type: 'string', description: '交接说明：你做了什么、产出在哪、要注意什么、还没做什么' },
          task: { type: 'string', description: '要求对方做的那一步' }
        },
        required: ['agent', 'task']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'ask_user',
      description:
        '在一个关键分叉点上停住，请用户拍板。用于方案选择、方向确认。会显示为可点击的决策点。',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: '你在哪个分叉点上，需要用户决定什么' },
          options: {
            type: 'array',
            items: { type: 'string' },
            description: '候选方案，2~4 个短语'
          }
        },
        required: ['question']
      }
    }
  }
]

// ── 电脑操作（默认关闭，设置里开了才出现）
const SEE_SCREEN = {
  type: 'function',
  function: {
    name: 'see_screen',
    description:
      '截取当前屏幕画面并返回图片，用来"看"用户电脑上现在是什么样子。返回里会告诉你图片尺寸和缩放比——后续点击坐标都按这张图的坐标给。',
    parameters: {
      type: 'object',
      properties: {
        maxWidth: { type: 'number', description: '截图最大宽度，默认 1280。看不清细节时提到 1600' }
      }
    }
  }
}

const CONTROL_COMPUTER = {
  type: 'function',
  function: {
    name: 'control_computer',
    description:
      '直接操作用户的电脑：移动鼠标、点击、拖动、滚轮、输入文字、按快捷键。' +
      '坐标用 see_screen 那张截图的坐标系（左上角 0,0）。' +
      '操作用户的东西要谨慎：一次只做一小步，做完用 see_screen 确认结果，别盲目连点。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['click', 'double_click', 'right_click', 'move', 'drag', 'scroll', 'type', 'key'],
          description: '要做的动作'
        },
        x: { type: 'number', description: '横坐标（截图坐标系）' },
        y: { type: 'number', description: '纵坐标（截图坐标系）' },
        toX: { type: 'number', description: 'drag 的终点横坐标' },
        toY: { type: 'number', description: 'drag 的终点纵坐标' },
        amount: { type: 'number', description: 'scroll 的格数，正数向下、负数向上' },
        text: { type: 'string', description: 'type 动作要输入的文字（支持中文）' },
        key: { type: 'string', description: 'key 动作的按键，例如 enter / ctrl+c / alt+tab / f5' }
      },
      required: ['action']
    }
  }
}

const CANVAS_NODE_PROPERTIES = {
  id: { type: 'string', description: '节点 id，同一画布内唯一；用 edges 连线时必须先用 id。不填会自动生成。' },
  title: { type: 'string', description: '节点标题，建议写清楚，例如「写散文」「配插画」「Word 交付」' },
  type: {
    type: 'string',
    enum: ['agent', 'branch', 'approval', 'subflow'],
    description: 'agent=成员任务；branch=条件分支（只选一条）；approval=人工确认；subflow=调用另一张画布。普通节点有多条出边时会并行执行。'
  },
  prompt: { type: 'string', description: '交给节点成员的任务说明。写清楚只做什么、产出什么、不要做什么。' },
  agentId: { type: 'string', description: '负责成员的 id，从 canvas_list 的 agents 里选。approval 和 branch(manual) 不需要。' },
  branchMode: { type: 'string', enum: ['ai', 'manual'], description: 'branch 的判断方式：ai=让成员选，manual=运行时让用户选；默认 ai' },
  subflowId: { type: 'string', description: 'subflow 节点要调用的另一张画布 id' },
  outputMode: { type: 'string', enum: ['full', 'summary', 'files', 'none'], description: '传给下游的内容，默认 full' },
  allowEdit: { type: 'boolean', description: 'approval 节点确认时是否允许用户修改内容' },
  providerId: { type: 'string', description: '可选：节点单独覆盖的通道 id' },
  model: { type: 'string', description: '可选：节点单独覆盖的模型名' },
  permission: { type: 'string', enum: ['read', 'standard', 'full'], description: '可选：这个节点的权限上限，只能比成员权限更严格' },
  onError: { type: 'string', enum: ['stop', 'retry', 'skip'], description: '节点失败时：停止/重试/跳过，默认停止' },
  retries: { type: 'integer', description: '失败重试次数，默认 1' },
  timeoutSec: { type: 'integer', description: '单次超时秒数，0=不限' },
  maxSteps: { type: 'integer', description: '最多步数，0=沿用全局' },
  maxCalls: { type: 'integer', description: '模型请求次数上限，0=不限' },
  maxTokens: { type: 'integer', description: '本节点 token 上限，0=不限' },
  maxCost: { type: 'number', description: '本节点费用上限（元），0=不限' },
  x: { type: 'number', description: '可选：节点横坐标；通常不填，平台会自动排版' },
  y: { type: 'number', description: '可选：节点纵坐标' }
}

const OFFICE_TOOL_NAMES = new Set(['write_docx', 'write_pptx', 'write_xlsx', 'write_pdf'])

const OFFICE_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'write_docx',
      description:
        '生成并保存一个真正的 Word 文档（.docx）到工作区，不需要本机装 Word 或 Python，也不要自己写 Python/Word 脚本。' +
        '适合写笔记、报告、方案、信件、说明文档。正文按 blocks 顺序生成，支持标题、正文、无序/有序列表、引用、图片、表格、分页。' +
        '插画先用 generate_image 生成，再把保存的文件名放进 image.path。文件名用相对路径（不填会自动生成）。' +
        '同名文件默认不覆盖，要覆盖就传 overwrite:true。生成后把文件相对路径写进最终答复。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '输出路径，相对工作区，例如 报告/项目总结.docx；不填自动生成' },
          title: { type: 'string', description: '文档主标题（大号居中显示）' },
          subtitle: { type: 'string', description: '副标题（可选）' },
          author: { type: 'string', description: '作者（可选）' },
          date: { type: 'string', description: '日期文字（可选）' },
          overwrite: { type: 'boolean', description: '同名文件存在时是否覆盖，默认 false' },
          blocks: {
            type: 'array',
            description:
              '正文块数组。每块用 type 指定：heading{text,level}、paragraph{text,bold?,italic?,align?}、bullets{items}、numbered{items}、quote{text}、image{path,width?,height?,caption?}、table{headers,rows}、pageBreak。text 用纯文本，不要写 Markdown 标记。',
            items: {
              type: 'object',
              properties: {
                type: {
                  type: 'string',
                  enum: ['heading', 'paragraph', 'bullets', 'numbered', 'quote', 'image', 'table', 'pageBreak'],
                  description: '块类型'
                },
                text: { type: 'string', description: 'heading/paragraph/quote 的文字' },
                level: { type: 'integer', description: 'heading 的级别 1~3，默认 1' },
                items: { type: 'array', items: { type: 'string' }, description: 'bullets/numbered 的列表项' },
                path: { type: 'string', description: 'image 的图片路径，必须是工作区内的相对路径，例如 images/封面.png' },
                width: { type: 'number', description: 'image 宽度（英寸），默认 5.5；高度不填时按图片比例自动算' },
                height: { type: 'number', description: 'image 高度（英寸），可选' },
                caption: { type: 'string', description: 'image 图注，可选' },
                headers: { type: 'array', items: { type: 'string' }, description: 'table 表头；可以为空数组' },
                rows: {
                  type: 'array',
                  items: { type: 'array', items: { type: 'string' } },
                  description: 'table 数据行，每行是一个字符串数组'
                },
                bold: { type: 'boolean', description: 'paragraph 是否整段加粗' },
                italic: { type: 'boolean', description: 'paragraph 是否整段斜体' },
                align: { type: 'string', enum: ['left', 'center', 'right'], description: 'paragraph 对齐方式' }
              },
              required: ['type']
            }
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_pptx',
      description:
        '生成并保存一个真正的 PowerPoint 演示文稿（.pptx）到工作区，不需要本机装 PowerPoint 或 Python，也不要自己写脚本。' +
        '每页 slide 用 layout 指定版式（不填会按内容推断）：' +
        'title=封面（title+subtitle，不能带正文）、section=章节页（不能带正文）、bullets=标题+要点、image=标题+图片、chart=标题+图表、table=标题+表格、twoColumn=左侧要点+右侧图片或图表。' +
        '版式要求：bullets 页只能有 bullets；image 页只能有 images；chart 页只能有 chart；table 页只能有 table；twoColumn 必须有 bullets，右侧恰好放 images 或 chart 之一。' +
        '图片路径用工作区相对路径，插画先用 generate_image 生成。图表 type 支持 bar/line/pie/doughnut，每个 series.values 都是数字且长度等于 categories。同名文件默认不覆盖，需要覆盖就传 overwrite:true。生成后把相对路径写进最终答复。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '输出路径，相对工作区，例如 演示/产品介绍.pptx；不填自动生成' },
          title: { type: 'string', description: '演示文稿元数据标题' },
          subject: { type: 'string', description: '演示文稿主题（可选）' },
          author: { type: 'string', description: '作者（可选）' },
          overwrite: { type: 'boolean', description: '同名文件存在时是否覆盖，默认 false' },
          theme: {
            type: 'object',
            description: '可选配色/字体覆盖',
            properties: {
              accent: { type: 'string', description: '强调色，例如 2563EB' },
              dark: { type: 'string', description: '深色文字/封面背景' },
              muted: { type: 'string', description: '次要文字颜色' },
              light: { type: 'string', description: '浅色填充' },
              background: { type: 'string', description: '内容页背景色' },
              font: { type: 'string', description: '字体名，默认 Microsoft YaHei' }
            }
          },
          slides: {
            type: 'array',
            description: '幻灯片数组，至少一页。每页必须有 title。',
            items: {
              type: 'object',
              properties: {
                layout: {
                  type: 'string',
                  enum: ['title', 'section', 'bullets', 'image', 'chart', 'table', 'twoColumn'],
                  description: '版式；不填按内容推断'
                },
                title: { type: 'string', description: '这一页的标题' },
                subtitle: { type: 'string', description: '副标题/说明，可选' },
                bullets: { type: 'array', items: { type: 'string' }, description: '要点列表' },
                images: {
                  type: 'array',
                  description: '图片列表',
                  items: {
                    type: 'object',
                    properties: {
                      path: { type: 'string', description: '工作区相对路径' },
                      caption: { type: 'string', description: '图注，可选' }
                    },
                    required: ['path']
                  }
                },
                image: { type: 'string', description: '单图简写：图片路径（等价于 images 里放一张）' },
                chart: {
                  type: 'object',
                  properties: {
                    type: { type: 'string', enum: ['bar', 'line', 'pie', 'doughnut'], description: '图表类型，默认 bar' },
                    title: { type: 'string', description: '图表标题，可选' },
                    categories: { type: 'array', items: { type: 'string' }, description: '分类/横轴标签' },
                    series: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          name: { type: 'string', description: '系列名' },
                          values: { type: 'array', items: { type: 'number' }, description: '数值，长度与 categories 一致' }
                        },
                        required: ['name', 'values']
                      },
                      description: '数据系列；饼图/环形图只能有一个'
                    }
                  },
                  required: ['categories', 'series']
                },
                table: {
                  type: 'object',
                  properties: {
                    headers: { type: 'array', items: { type: 'string' }, description: '表头' },
                    rows: { type: 'array', items: { type: 'array', items: { type: 'string' } }, description: '数据行' },
                    widths: { type: 'array', items: { type: 'number' }, description: '列宽比例，可选，例如 [2,1]' }
                  }
                },
                notes: { type: 'string', description: '演讲者备注，可选' },
                background: { type: 'string', description: '这一页背景色，例如 F8FAFC；可选' }
              },
              required: ['title']
            }
          }
        },
        required: ['slides']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_xlsx',
      description:
        '生成并保存一个真正的 Excel 工作簿（.xlsx）到工作区，不需要本机装 Office 或 Python，也不要自己写脚本。' +
        '支持多个工作表：每个 sheet 可用 name、title（表内大标题）、headers（表头）、rows（数据行）、widths（列宽）。' +
        '单元格可以是字符串、数字或布尔值；字符串以 = 开头会写成 Excel 公式（如 "=SUM(B2:B10)"）。' +
        '表头会自动加样式、冻结首行并开启筛选。文件名用相对路径，同名默认不覆盖，要覆盖就传 overwrite:true。生成后把相对路径写进最终答复。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '输出路径，相对工作区，例如 报表/销售数据.xlsx；不填自动生成' },
          title: { type: 'string', description: '工作簿元数据标题' },
          subject: { type: 'string', description: '工作簿主题，可选' },
          author: { type: 'string', description: '作者，可选' },
          overwrite: { type: 'boolean', description: '同名文件存在时是否覆盖，默认 false' },
          sheets: {
            type: 'array',
            description: '工作表数组，至少一个。每页用 headers 或 rows 放数据。',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: '工作表名（最多 31 字，不能含 \\ / ? * [ ] :）' },
                title: { type: 'string', description: '表格上方的大标题，可选' },
                headers: { type: 'array', items: { type: 'string' }, description: '表头；可以为空' },
                rows: {
                  type: 'array',
                  items: { type: 'array' },
                  description: '数据行；每行是单元格数组，单元格可以是字符串、数字或布尔值；字符串以 = 开头会作为 Excel 公式'
                },
                widths: { type: 'array', items: { type: 'number' }, description: '列宽（Excel 字符宽），可选；不填自动估算' }
              }
            }
          }
        },
        required: ['sheets']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_pdf',
      description:
        '用应用内置 Chromium 把 HTML 渲染成 A4 PDF，不需要本机 Office/LibreOffice。' +
        'html 可以是 HTML 片段（自动加中文字体、表格/图片/标题默认排版），也可以是完整 HTML 文档（按你自己的样式，工具只补 charset/base/缺失标题）。' +
        'HTML 里的本地图片/文件用工作区相对路径，会自动以工作区为 base。可以用 css 追加样式。同名默认不覆盖，要覆盖就传 overwrite:true。生成后把相对路径写进最终答复。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '输出路径，相对工作区，例如 导出/报告.pdf；不填自动生成' },
          html: { type: 'string', description: 'HTML 片段或完整 HTML 文档' },
          title: { type: 'string', description: '文档标题/元数据标题' },
          author: { type: 'string', description: '作者，可选' },
          css: { type: 'string', description: '追加 CSS，可选' },
          overwrite: { type: 'boolean', description: '同名文件存在时是否覆盖，默认 false' }
        },
        required: ['html']
      }
    }
  }
]

const DEV_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description:
        '对工作区已有的文本文件做精确替换，适合改代码、配置和长文档。改代码优先用它做小块修改，不要整文件重写。' +
        'old 必须和文件里的原文完全一致；默认只替换一处，匹配到多处时要么加更多上下文，要么 all:true。' +
        '一次可以传 edits 数组做多处替换（按顺序执行），也可以用顶层 old/new/all 做单处替换。路径必须是工作区相对路径。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '工作区内的相对路径' },
          edits: {
            type: 'array',
            description: '多处替换；每项按顺序应用',
            items: {
              type: 'object',
              properties: {
                old: { type: 'string', description: '原文片段，必须与文件内容一致' },
                new: { type: 'string', description: '替换成的新文本' },
                all: { type: 'boolean', description: '是否替换所有匹配，默认 false' }
              },
              required: ['old', 'new']
            }
          },
          old: { type: 'string', description: '单处替换的原文（不传 edits 时使用）' },
          new: { type: 'string', description: '单处替换的新文本（不传 edits 时使用）' },
          all: { type: 'boolean', description: '单处替换时是否替换所有匹配，默认 false' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'check_environment',
      description:
        '检查本机可用的运行时和包管理器（node、npm、python、pip、git、dotnet、java、tsc、pnpm、yarn）以及工作区里的常见项目配置文件。' +
        '做程序任务前先用它，不要猜命令是否存在；它只读版本和路径，不安装任何东西。',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_processes',
      description: '列出当前应用启动过的后台进程（由 run_command background:true 启动），包含 id、PID、命令、状态和日志路径。',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_process',
      description: '读取一个后台进程的最近日志，用来确认开发服务器启动成功、端口/URL 或报错。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '后台进程 id（run_command 返回的 bg-...）' },
          lines: { type: 'integer', description: '读取最后多少行，默认 80，最多 500' }
        },
        required: ['id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'stop_process',
      description: '停止一个由 run_command background:true 启动的后台进程（连同它的子进程）。',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: '后台进程 id' } },
        required: ['id']
      }
    }
  }
]

const CANVAS_TOOL_NAMES = new Set(['canvas_list', 'canvas_get', 'canvas_create', 'canvas_update', 'canvas_run'])

const CANVAS_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'canvas_list',
      description:
        '查看当前工作区的画布、成员和通道能力。返回画布 id/名称/节点数/通路数、当前画布 id、成员 id/名字/模型/权限/是否能画图、通道的模型和绘图模型（不含密钥）。' +
        '要搭画布或运行画布前，先用它拿画布 id 和成员 id。',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'canvas_get',
      description:
        '读取一张画布的完整定义（节点配置和通路），并返回校验问题。默认不包含运行结果；includeResults=true 时会带上节点状态和输出。' +
        '修改已有画布前必须先调用它，拿完整 nodes/edges 再改。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '画布 id 或完整名称；不填=当前画布' },
          includeResults: { type: 'boolean', description: '是否带上节点运行状态和输出，默认 false' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'canvas_create',
      description:
        '新建一张画布。普通节点有多条出边时会并行触发下游；多个入边会等所有上游完成后再汇合；branch 节点只选择一条出边。' +
        '要“同时写文章和画插画”，用普通节点分成两条支路再汇合，不要用 branch 节点二选一。' +
        'agent 节点需要 prompt 和 agentId；branch(ai) 需要 agentId；subflow 需要 subflowId。成员和画布 id 必须来自 canvas_list。' +
        '节点会自动排版（也可以传 x/y）。返回画布 id 和校验问题；问题不为空时仍会保存，方便后续修正。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '画布名称' },
          nodes: { type: 'array', description: '节点列表', items: { type: 'object', properties: CANVAS_NODE_PROPERTIES, required: ['title'] } },
          edges: {
            type: 'array',
            description: '通路列表，from/to 使用节点 id',
            items: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] }
          }
        },
        required: ['name']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'canvas_update',
      description:
        '修改一张已有画布。传入 nodes 或 edges 就是整张替换（不会和旧节点合并）；不传的部分保持不变。只改名字可以只传 name。' +
        '修改结构会清空已有运行结果。操作前会请用户确认（完整权限成员除外）。要修改已有画布，先用 canvas_get 拿完整定义。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '画布 id 或完整名称' },
          name: { type: 'string', description: '新画布名；不传=不改' },
          nodes: { type: 'array', description: '新的完整节点列表；传了就是整张替换', items: { type: 'object', properties: CANVAS_NODE_PROPERTIES, required: ['title'] } },
          edges: {
            type: 'array',
            description: '新的完整通路列表；传了就是整张替换',
            items: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] }
          }
        },
        required: ['id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'canvas_run',
      description:
        '从对话里运行一张画布，等它跑完后返回执行状态和节点产出。会真实调用成员、消耗 API 额度，运行前会请用户确认（完整权限成员除外）。' +
        '包含人工确认或手动分支节点的画布暂不支持从对话里运行；请让用户打开画布手动运行。当前正在对话的成员不能在它自己参与运行。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '画布 id 或完整名称；不填=当前画布' },
          resume: { type: 'boolean', description: 'true=只续跑未完成节点；默认从头运行' }
        }
      }
    }
  }
]

SCHEMAS.push(...CANVAS_SCHEMAS, ...OFFICE_SCHEMAS, ...DEV_SCHEMAS)

function summarize(name, args) {
  switch (name) {
    case 'list_files': return args.path || '.'
    case 'read_file': return args.path || ''
    case 'write_file': return `${args.path} · ${String(args.content || '').length} 字符`
    case 'run_command': {
      const tail = (args.background ? ' · 后台' : '') + (args.cwd ? ' · ' + String(args.cwd) : '')
      return String(args.command || '').slice(0, 120) + tail
    }
    case 'say': return String(args.text || '').slice(0, 80)
    case 'web_search': return String(args.query || '').slice(0, 80)
    case 'generate_image': return String(args.prompt || '').slice(0, 60)
    case 'handoff': return `→ ${args.agent}`
    case 'ask_user': return String(args.question || '').slice(0, 80)
    case 'canvas_list': return '画布列表'
    case 'canvas_get': return String(args.id || '当前画布')
    case 'canvas_create': return `${String(args.name || '未命名')} · ${Array.isArray(args.nodes) ? args.nodes.length : 0} 节点`
    case 'canvas_update': return `${String(args.id || '')}${args.name ? ' → ' + String(args.name) : ''}`
    case 'canvas_run': return `${String(args.id || '当前画布')}${args.resume ? ' · 续跑' : ''}`
    case 'write_docx': return String(args.path || args.title || 'Word 文档').slice(0, 90)
    case 'write_pptx': return `${String(args.path || args.title || 'PPT').slice(0, 70)}${Array.isArray(args.slides) ? ' · ' + args.slides.length + ' 页' : ''}`
    case 'write_xlsx': return `${String(args.path || args.title || 'Excel 工作簿').slice(0, 70)}${Array.isArray(args.sheets) ? ' · ' + args.sheets.length + ' 表' : ''}`
    case 'write_pdf': return String(args.path || args.title || 'PDF').slice(0, 90)
    case 'edit_file': return `${String(args.path || '').slice(0, 80)}${Array.isArray(args.edits) ? ' · ' + args.edits.length + ' 处' : ''}`
    case 'check_environment': return '检查运行时环境'
    case 'list_processes': return '后台进程列表'
    case 'read_process': return String(args.id || '')
    case 'stop_process': return String(args.id || '')
    case 'see_screen': return '截屏'
    case 'control_computer': {
      const a = args.action || ''
      const pos = args.x !== undefined ? ` (${Math.round(args.x)},${Math.round(args.y)})` : ''
      const extra = a === 'type' ? ' ' + String(args.text || '').slice(0, 24)
        : a === 'key' ? ' ' + String(args.key || '')
        : a === 'scroll' ? ' ' + (args.amount > 0 ? '↓' : '↑') + Math.abs(args.amount || 1) + ' 格'
        : ''
      return a + pos + extra
    }
    default: return ''
  }
}

async function execute(name, rawArgs, ctx) {
  const args = typeof rawArgs === 'string' ? parseArgs(rawArgs) : (rawArgs || {})
  if (args === null) {
    return {
      text: '你给的 arguments 不是合法 JSON（常见原因：末尾多打了括号，或者内容太长被截断）。' +
        '请重新调用这个工具，确保 arguments 是一个完整、合法的 JSON 对象。如果内容确实很长，先写前半部分，后面再追加。',
      ok: false
    }
  }

  const root = ctx.root

  switch (name) {
    case 'see_screen': {
      const computer = require('./computer')
      const shot = await computer.capture({
        maxWidth: Math.min(1920, Math.max(640, Number(args.maxWidth) || 1280))
      })
      const title = computer.activeWindow()
      return {
        text:
          `屏幕截图（${shot.width}×${shot.height}，物理像素 ${shot.physicalWidth}×${shot.physicalHeight}）。` +
          `\n你看到的这张图坐标就是操作坐标：点哪里就用这张图上的 x,y，我会自动换算。` +
          (title ? `\n当前前台窗口：${title}` : ''),
        image: { base64: shot.base64, mime: shot.mime },
        ok: true
      }
    }

    case 'control_computer': {
      if (!ctx.computerEnabled) {
        return { text: '电脑操作没有开启。请让用户在「设置 → 允许 AI 操作电脑」里打开后再试。', ok: false }
      }
      const computer = require('./computer')
      const action = String(args.action || '')
      const x = Number(args.x)
      const y = Number(args.y)

      const needPoint = ['click', 'double_click', 'right_click', 'move', 'drag', 'scroll'].includes(action)
      if (needPoint && (!Number.isFinite(x) || !Number.isFinite(y))) {
        return { text: `${action} 需要 x 和 y 坐标（用 see_screen 那张图的坐标系）。`, ok: false }
      }
      const last = ctx.lastShot
      const toPhys = (v, axis) => {
        if (!last) return v
        const ratio = axis === 'x' ? last.physicalWidth / last.width : last.physicalHeight / last.height
        return v * ratio
      }
      const px = needPoint ? toPhys(x, 'x') : 0
      const py = needPoint ? toPhys(y, 'y') : 0

      switch (action) {
        case 'click':
          computer.click(px, py, 'left', false)
          return { text: `已在 (${Math.round(x)}, ${Math.round(y)}) 单击。`, ok: true }
        case 'double_click':
          computer.click(px, py, 'left', true)
          return { text: `已在 (${Math.round(x)}, ${Math.round(y)}) 双击。`, ok: true }
        case 'right_click':
          computer.click(px, py, 'right', false)
          return { text: `已在 (${Math.round(x)}, ${Math.round(y)}) 右键。`, ok: true }
        case 'move':
          computer.moveMouse(px, py)
          return { text: `鼠标已移到 (${Math.round(x)}, ${Math.round(y)})。`, ok: true }
        case 'drag': {
          const tx = Number(args.toX)
          const ty = Number(args.toY)
          if (!Number.isFinite(tx) || !Number.isFinite(ty)) return { text: 'drag 需要 toX 和 toY。', ok: false }
          computer.drag(px, py, toPhys(tx, 'x'), toPhys(ty, 'y'))
          return { text: `已从 (${Math.round(x)},${Math.round(y)}) 拖到 (${Math.round(tx)},${Math.round(ty)})。`, ok: true }
        }
        case 'scroll':
          computer.scroll(px, py, Number(args.amount) || 3)
          return { text: `已在 (${Math.round(x)}, ${Math.round(y)}) 滚动 ${Number(args.amount) || 3} 格。`, ok: true }
        case 'type':
          computer.typeText(String(args.text || ''))
          return { text: `已输入：${String(args.text || '').slice(0, 60)}`, ok: true }
        case 'key':
          computer.pressKey(String(args.key || ''))
          return { text: `已按 ${args.key}。`, ok: true }
        default:
          return { text: `不认识的 action：${action}`, ok: false }
      }
    }

    case 'list_files': {
      const dir = safeJoin(root, args.path)
      const entries = fs.readdirSync(dir, { withFileTypes: true })
      if (!entries.length) return { text: '（空目录）', ok: true }
      const lines = entries
        .filter(e => e.name !== 'node_modules' && e.name !== '.git')
        .map(e => (e.isDirectory() ? `[目录] ${e.name}/` : `${e.name}  (${fs.statSync(path.join(dir, e.name)).size} B)`))
      return { text: lines.join('\n'), ok: true }
    }

    case 'read_file': {
      if (typeof args.path !== 'string' || !args.path.trim()) {
        return { text: '缺少参数 path。', ok: false }
      }
      const file = safeJoin(root, args.path)
      const stat = fs.statSync(file)
      if (stat.isDirectory()) return { text: '这是一个目录，请用 list_files。', ok: false }
      if (stat.size > 2_000_000) return { text: `文件太大（${stat.size} B），拒绝读取。`, ok: false }
      let content = fs.readFileSync(file, 'utf8')
      if (args.offset || args.limit) {
        const all = content.split(/\r?\n/)
        const start = Math.max(1, Number(args.offset) || 1) - 1
        const end = args.limit ? start + Number(args.limit) : all.length
        content = all.slice(start, end).map((l, i) => `${start + i + 1}\t${l}`).join('\n')
      }
      if (content.length > MAX_READ_CHARS) content = content.slice(0, MAX_READ_CHARS) + '\n…（已截断）'
      return { text: content || '（空文件）', ok: true }
    }

    case 'write_file': {
      if (typeof args.path !== 'string' || !args.path.trim()) {
        return { text: '缺少参数 path。正确格式：{"path":"文件名","content":"内容"}', ok: false }
      }
      if (typeof args.content !== 'string') {
        return { text: '缺少参数 content（必须是字符串）。正确格式：{"path":"文件名","content":"内容"}', ok: false }
      }
      const file = safeJoin(root, args.path)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, args.content, 'utf8')
      return { text: `已写入 ${args.path}（${args.content.length} 字符）`, ok: true }
    }

    case 'edit_file': {
      try {
        if (typeof args.path !== 'string' || !args.path.trim()) return { text: '缺少参数 path。', ok: false }
        const file = safeJoin(root, args.path)
        let st
        try { st = fs.statSync(file) } catch { return { text: `文件不存在：${args.path}。新建文件请用 write_file。`, ok: false } }
        if (st.isDirectory()) return { text: '这是一个目录，不是文本文件。', ok: false }
        if (st.size > 2_000_000) return { text: `文件太大（${st.size} B），edit_file 只处理 2MB 以内的文本文件。`, ok: false }
        const original = fs.readFileSync(file, 'utf8')
        if (original.includes('\u0000')) return { text: '这个文件看起来是二进制文件，edit_file 只处理文本文件。', ok: false }
        let edits = Array.isArray(args.edits) ? args.edits.slice() : []
        if (!edits.length && (args.old !== undefined || args.new !== undefined)) {
          edits = [{ old: args.old, new: args.new, all: !!args.all }]
        }
        if (!edits.length) return { text: '没有要替换的内容：请传 edits 数组，或同时传 old 和 new。', ok: false }
        const eol = original.includes('\r\n') ? '\r\n' : '\n'
        let content = original
        let replaced = 0
        for (let i = 0; i < edits.length; i++) {
          const e = edits[i] || {}
          if (typeof e.old !== 'string' || typeof e.new !== 'string') {
            return { text: `第 ${i + 1} 处替换缺少 old 或 new（都必须是字符串）。`, ok: false }
          }
          if (!e.old) return { text: `第 ${i + 1} 处 old 不能为空。`, ok: false }
          const oldText = normalizeLineEndings(e.old, eol)
          const newText = normalizeLineEndings(e.new, eol)
          const count = content.split(oldText).length - 1
          if (!count) {
            return { text: `第 ${i + 1} 处替换没找到 old 原文。请先用 read_file 确认原文，包括空格和换行。`, ok: false }
          }
          if (count > 1 && !e.all) {
            return { text: `第 ${i + 1} 处 old 匹配到 ${count} 处；请加更多上下文，或设置 all:true。`, ok: false }
          }
          if (e.all) {
            content = content.split(oldText).join(newText)
            replaced += count
          } else {
            const idx = content.indexOf(oldText)
            content = content.slice(0, idx) + newText + content.slice(idx + oldText.length)
            replaced += 1
          }
        }
        fs.writeFileSync(file, content, 'utf8')
        return { text: `已修改 ${args.path}（${replaced} 处替换）`, ok: true }
      } catch (err) {
        return { text: '修改文件失败：' + (err?.message || err), ok: false }
      }
    }

    case 'run_command': {
      const cmd = String(args.command || '').trim()
      if (!cmd) return { text: '命令为空', ok: false }
      let cwd
      try {
        cwd = safeJoin(root, args.cwd || '.')
        if (!fs.statSync(cwd).isDirectory()) return { text: `工作目录不是目录：${args.cwd}`, ok: false }
      } catch (err) {
        return { text: '工作目录无效：' + (err?.message || err), ok: false }
      }

      if (args.background) {
        let job
        try {
          job = background.start(cmd, { root, cwd })
        } catch (err) {
          return { text: '启动后台进程失败：' + (err?.message || err), ok: false }
        }
        await new Promise(resolve => {
          const t = setTimeout(resolve, 1200)
          if (ctx.signal) {
            const onAbort = () => { clearTimeout(t); resolve() }
            if (ctx.signal.aborted) onAbort()
            else ctx.signal.addEventListener('abort', onAbort, { once: true })
          }
        })
        if (ctx.signal?.aborted) {
          background.stop(job.id)
          return { text: '已取消，刚启动的后台进程已停止。', ok: false }
        }
        const r = background.read(job.id, 80)
        const urls = background.urlsFrom(r?.text || '')
        const last = background.info(job.id) || r?.job || { status: job.status, pid: job.pid }
        let text = `已在后台启动：${job.id}（PID ${job.pid}，当前状态：${last.status || job.status}）。\n命令：${cmd}\n日志：${job.logRel}\n`
        text += r?.text ? '当前输出：\n' + r.text + '\n' : '（暂无输出）\n'
        if (urls.length) text += '检测到地址：' + urls.join(' ') + '\n'
        text += '用 list_processes / read_process / stop_process 管理。开发服务地址可以写进最终答复，例如 [打开预览](URL)。'
        return {
          text,
          ok: last.status !== 'failed',
          preview: { processId: job.id, url: urls[0] || '', log: job.logRel, command: cmd }
        }
      }

      const requestedSec = Number(args.timeoutSec)
      const timeoutMs = Math.min(CMD_TIMEOUT_MAX, Math.max(1000, Number.isFinite(requestedSec) && requestedSec > 0 ? requestedSec * 1000 : CMD_TIMEOUT))
      const r = await runPowerShell(cmd, { cwd, timeoutMs, signal: ctx.signal })
      let text = r.text
      if (text.length > MAX_CMD_CHARS) {
        let logRel = ''
        try { logRel = commandLogFile(root, text) } catch {}
        text = text.slice(0, MAX_CMD_CHARS) + '\n…（已截断' + (logRel ? `，输出日志：${logRel}，可用 read_file 查看` : '') + '）'
      }
      return { text, ok: r.ok, exitCode: r.exitCode }
    }

    case 'check_environment': {
      try {
        runtimeEnv.ensure()
        const info = await environment.detect(runtimeEnv.env())
        const project = environment.scanProject(root)
        return { text: environment.text(info, project), ok: true }
      } catch (err) {
        return { text: '检查环境失败：' + (err?.message || err), ok: false }
      }
    }

    case 'list_processes': {
      const list = background.list()
      if (!list.length) return { text: '没有后台进程。', ok: true }
      const rows = list.map(j => {
        const code = j.exitCode != null && j.status !== 'running' ? `（退出码 ${j.exitCode}）` : ''
        return `${j.id}  ${j.status}${code}  PID ${j.pid}  ${String(j.command || '').slice(0, 140)}\n    日志：${j.log}`
      })
      return { text: rows.join('\n'), ok: true }
    }

    case 'read_process': {
      const id = String(args.id || '').trim()
      if (!id) return { text: '缺少参数 id（后台进程 id）。', ok: false }
      const r = background.read(id, Number(args.lines) || 80)
      if (!r) return { text: '找不到这个后台进程：' + id, ok: false }
      const status = r.job.status + (r.job.exitCode != null ? `（退出码 ${r.job.exitCode}）` : '')
      return { text: `后台进程 ${id}：${status}\n${r.text || '（暂无输出）'}`, ok: true }
    }

    case 'stop_process': {
      const id = String(args.id || '').trim()
      if (!id) return { text: '缺少参数 id（后台进程 id）。', ok: false }
      const r = background.stop(id)
      if (!r.ok) return { text: r.error || '停止后台进程失败', ok: false }
      if (r.already) return { text: `后台进程 ${id} 已经结束（${r.job.status}）。`, ok: true }
      return { text: `已请求停止后台进程 ${id}（PID ${r.job.pid}）。`, ok: true }
    }

    case 'say': {
      ctx.emit({ type: 'agent_say', agentId: ctx.agent.id, text: String(args.text || '') })
      return { text: '已发送', ok: true }
    }

    case 'web_search': {
      const q = String(args.query || '').trim()
      if (!q) return { text: '检索词为空', ok: false }
      if (!ctx.webSearch) return { text: '当前通道没有开启联网检索能力。', ok: false }
      const r = await ctx.webSearch(q)
      return { text: r, ok: true }
    }

    case 'generate_image': {
      const prompt = String(args.prompt || '').trim()
      if (!prompt) return { text: '缺少参数 prompt（画面描述）。', ok: false }

      if (!ctx.generateImage) {
        return {
          text:
            '这个群现在**没有配置图像模型**，所以画不了图。这不是你的能力问题。\n' +
            '请这样告诉用户：打开「设置」→ 找到该成员的通道 → 在「绘图」一栏填一个图像模型名（例如 qwen-image-3.0），保存后就能画。\n' +
            '如果群里有其他成员的通道路径支持画图，也可以用 handoff 交给它。',
          ok: false
        }
      }

      const started = Date.now()
      ctx.emit({ type: 'system', text: `${ctx.agent.name} 正在生成图片，通常要 30~90 秒…` })

      let imgUrl
      try {
        imgUrl = await ctx.generateImage(prompt)
      } catch (err) {
        return { text: '图像生成失败：' + (err?.message || err), ok: false }
      }

      const name = String(args.filename || `image-${Date.now()}.png`)
        .replace(/[\\/:*?"<>|]/g, '_')
        .replace(/^(?!.*\.)/, '') || `image-${Date.now()}.png`
      const safeName = /\.[a-z0-9]{2,5}$/i.test(name) ? name : name + '.png'
      const file = safeJoin(root, safeName)

      let bytes = 0
      try {
        if (imgUrl.startsWith('data:')) {
          const b64 = imgUrl.split(',')[1] || ''
          const buf = Buffer.from(b64, 'base64')
          fs.writeFileSync(file, buf)
          bytes = buf.length
        } else {
          const r = await fetch(imgUrl, { signal: AbortSignal.timeout(60_000) })
          if (!r.ok) throw new Error('下载图片失败 HTTP ' + r.status)
          const buf = Buffer.from(await r.arrayBuffer())
          fs.writeFileSync(file, buf)
          bytes = buf.length
        }
      } catch (err) {
        return { text: '图片生成成功但保存失败：' + (err?.message || err) + `\n图片链接（临时有效）：${imgUrl}`, ok: false }
      }

      return {
        text: `已生成并保存为 ${safeName}（${(bytes / 1024).toFixed(0)} KB，耗时 ${((Date.now() - started) / 1000).toFixed(0)}s）`,
        ok: true
      }
    }

    case 'write_docx': {
      try {
        const r = await officeTools.writeDocx(args, root)
        return { text: r.text, ok: true, artifact: { path: r.path, kind: 'docx' } }
      } catch (err) {
        return { text: '生成 Word 文档失败：' + (err?.message || err), ok: false }
      }
    }

    case 'write_pptx': {
      try {
        const r = await officeTools.writePptx(args, root)
        return { text: r.text, ok: true, artifact: { path: r.path, kind: 'pptx' } }
      } catch (err) {
        return { text: '生成 PPT 失败：' + (err?.message || err), ok: false }
      }
    }

    case 'write_xlsx': {
      try {
        const excel = require('./excel-tools')
        const r = await excel.writeXlsx(args, root)
        return { text: r.text, ok: true, artifact: { path: r.path, kind: 'xlsx' } }
      } catch (err) {
        return { text: '生成 Excel 失败：' + (err?.message || err), ok: false }
      }
    }

    case 'write_pdf': {
      try {
        const pdf = require('./pdf-tools')
        const r = await pdf.writePdf(args, root)
        return { text: r.text, ok: true, artifact: { path: r.path, kind: 'pdf' } }
      } catch (err) {
        return { text: '生成 PDF 失败：' + (err?.message || err), ok: false }
      }
    }

    case 'canvas_list': {
      try {
        const data = await ctx.canvasList()
        return { text: JSON.stringify(data), ok: true }
      } catch (err) {
        return { text: '读取画布列表失败：' + (err?.message || err), ok: false }
      }
    }

    case 'canvas_get': {
      try {
        const data = await ctx.canvasGet(String(args.id || ''), { includeResults: !!args.includeResults })
        return { text: JSON.stringify(data), ok: true }
      } catch (err) {
        return { text: '读取画布失败：' + (err?.message || err), ok: false }
      }
    }

    case 'canvas_create': {
      try {
        const data = await ctx.canvasCreate(args)
        return { text: JSON.stringify(data), ok: true }
      } catch (err) {
        return { text: '新建画布失败：' + (err?.message || err), ok: false }
      }
    }

    case 'canvas_update': {
      try {
        const data = await ctx.canvasUpdate(args)
        return { text: JSON.stringify(data), ok: data?.ok !== false }
      } catch (err) {
        return { text: '修改画布失败：' + (err?.message || err), ok: false }
      }
    }

    case 'canvas_run': {
      try {
        const data = await ctx.canvasRun(String(args.id || ''), { resume: !!args.resume })
        return { text: JSON.stringify(data), ok: data?.ok !== false }
      } catch (err) {
        return { text: '运行画布失败：' + (err?.message || err), ok: false }
      }
    }

    case 'handoff': {
      const res = await ctx.handoff(String(args.agent || ''), String(args.note || ''), String(args.task || ''))
      return { text: res, ok: true }
    }

    case 'ask_user': {
      const answer = await ctx.askUser(String(args.question || ''), Array.isArray(args.options) ? args.options : [])
      return { text: `用户选择了：${answer}`, ok: true }
    }

    default:
      return { text: `未知工具：${name}`, ok: false }
  }
}

module.exports = { SCHEMAS, CANVAS_TOOL_NAMES, OFFICE_TOOL_NAMES, WEB_SEARCH, GENERATE_IMAGE, SEE_SCREEN, CONTROL_COMPUTER, execute, summarize, safeJoin, parseArgs }