/**
 * paths.mjs —— 路径占位符化
 *
 * 换机的核心难点不是「拷文件」，是「拷过去的路径全是错的」。
 * 这台机器上实测有两类硬编码：
 *   · 用户名       C:\Users\Shinelon\...
 *   · 工作区根     G:\AI PGRM\...
 *   · 宿主安装目录 D:\work tools\AI\DSH\DSH N\DSH NEXT
 *
 * 导出的清单里如果存的是原始绝对路径，换机后要么全断、要么得手工改十几处。
 * 所以统一换成占位符：
 *
 *   C:\Users\Shinelon\.dsh\skills   →  %DSH_HOME%\skills
 *   G:\AI PGRM\DSH\plugins\x        →  %AIPGRM_ROOT%\DSH\plugins\x
 *
 * 还原时再按新机的真实位置替换回来。占位符同时解决「盘符变了」和「用户名变了」。
 */

import path from 'node:path'

/** 占位符定义：从最长前缀开始匹配，避免 %...% 互相吃掉 */
export const PLACEHOLDERS = [
  { key: '%DSH_HOME%',   pick: (e) => e.dshHome },
  { key: '%AIPGRM_ROOT%', pick: (e) => e.aipgrmRoot },
  { key: '%DSH_INSTALL%', pick: (e) => e.installDir },
  { key: '%USERPROFILE%', pick: (e) => e.userProfile },
  { key: '%LOCALAPPDATA%', pick: (e) => e.localAppData },
  { key: '%APPDATA%',     pick: (e) => e.appData },
]

/**
 * 从环境探测出这几种根。
 * 顺序有意义：越具体的先试（DSH_HOME 在 USERPROFILE 里面，先匹配它才不会被子串吃掉）。
 */
export function detectEnvRoots(over = {}) {
  const userProfile = over.userProfile || process.env.USERPROFILE || ''
  const isWin = process.platform === 'win32'
  const dshHome = over.dshHome || process.env.DSH_HOME || (userProfile ? path.join(userProfile, '.dsh') : '')

  // AI PGRM 根：本机惯例是「<盘>:\\AI PGRM」，也允许显式给
  let aipgrmRoot = over.aipgrmRoot || process.env.AIPGRM_ROOT || ''
  if (!aipgrmRoot && dshHome) {
    // 插件在 <AIPGRM>\DSH\plugins\<名字>，或者 <AIPGRM>\DSH\plugins\...
    const m = /^(.*?)[\\/]DSH[\\/]/i.exec(dshHome)
    if (m) aipgrmRoot = m[1]
  }
  if (!aipgrmRoot && userProfile) {
    // 回退：常见位置 G:\AI PGRM，但只作为候选，不硬编码断言
    aipgrmRoot = ''
  }

  return {
    userProfile,
    dshHome,
    aipgrmRoot: aipgrmRoot.replace(/[\\/]+$/, ''),
    installDir: (over.installDir || process.env.DSH_INSTALL_DIR || '').replace(/[\\/]resources[\\/]app\.asar$/i, ''),
    localAppData: process.env.LOCALAPPDATA || (userProfile && isWin ? path.join(userProfile, 'AppData', 'Local') : ''),
    appData: process.env.APPDATA || (userProfile && isWin ? path.join(userProfile, 'AppData', 'Roaming') : ''),
  }
}

/** 把绝对路径换成占位符。匹配不上就原样返回（不动别人的东西）。 */
export function toPlaceholder(absPath, env) {
  if (!absPath) return absPath
  const norm = String(absPath).replace(/\//g, '\\')

  // 按「根的字符长度从长到短」排序，确保长前缀优先
  const cands = PLACEHOLDERS
    .map((p) => ({ key: p.key, root: p.pick(env) }))
    .filter((c) => c.root && c.root.length > 1)
    .sort((a, b) => b.root.length - a.root.length)

  for (const c of cands) {
    const root = c.root.replace(/\//g, '\\').replace(/\\+$/, '')
    if (norm.toLowerCase() === root.toLowerCase()) return c.key
    if (norm.toLowerCase().startsWith(root.toLowerCase() + '\\')) {
      return c.key + norm.slice(root.length)
    }
  }
  return absPath
}

/** 反向：把占位符换回绝对路径。未知占位符原样留着（宁可报错也不要瞎猜）。 */
export function fromPlaceholder(tpl, env) {
  if (!tpl) return tpl
  let out = String(tpl)
  for (const p of PLACEHOLDERS) {
    if (!out.includes(p.key)) continue
    const root = p.pick(env)
    if (!root) continue
    out = out.split(p.key).join(root.replace(/[\\/]+$/, ''))
  }
  return out
}

/**
 * 把 YAML 折行还原成逻辑行。
 *
 * 两种折行，靠断点行尾区分（cordis.patch.yml 里两种都有）：
 *   A. 行尾无反斜杠 —— 普通折行，换行折叠成**一个空格**
 *      "G:\\AI ⏎ PGRM\\..."  →  G:\AI PGRM\...
 *   B. 行尾以反斜杠结尾 —— 转义续行，换行被**吃掉**
 *      "...plugin-m\ ⏎ cp-launcher.mjs"  →  ...plugin-mcp-launcher.mjs
 *
 * 不还原的话，含空格的路径会被截成 "G:\AI"，或者拼成 "G:\AIPGRM"（都实测过）。
 */
export function joinFoldedLines(text) {
  const lines = String(text).split(/\r?\n/)
  const out = []
  let i = 0
  while (i < lines.length) {
    let cur = lines[i]
    const startLine = i + 1
    // 只有「引号未闭合」才可能是折行；正常行直接走
    let quotes = (cur.match(/"/g) || []).length
    while (quotes % 2 === 1 && i + 1 < lines.length) {
      const next = lines[i + 1].trim()
      if (/\\$/.test(cur)) {
        // 类型 B：反斜杠续行，吃掉换行
        cur = cur.slice(0, -1) + next
      } else {
        // 类型 A：普通折行，换行变空格
        cur = cur + ' ' + next
      }
      i++
      quotes = (cur.match(/"/g) || []).length
    }
    out.push({ line: startLine, text: cur })
    i++
  }
  return out
}

/**
 * 从文本里抽绝对路径。
 *
 * 关键：Windows 路径**可以含空格**（G:\AI PGRM、D:\work tools），
 * 所以不能用「遇到空白就截断」的正则 —— 那只会得到 G:\AI（实测踩过）。
 *
 * 策略：先还原折行，再优先取双引号内的内容，最后才看裸值。
 * 注释行整行跳过：`# （"D:\work tools\..."），直接塞进 cmd /c ...` 这种是说明文字，
 * 不是配置值，扫进去会变成一条永远"不存在"的假阻断（实测踩过）。
 */
export function collectPaths(text) {
  const found = []

  for (const { text: line } of joinFoldedLines(text)) {
    const trimmed = line.trimStart()
    // YAML / shell 风格的整行注释直接跳过
    if (trimmed.startsWith('#') || trimmed.startsWith(';') || trimmed.startsWith('//')) continue

    // 1) 优先双引号内：YAML / JSON 里的路径基本都是这个形态
    const quoted = /"((?:[^"\\]|\\.)*)"/g
    let m
    while ((m = quoted.exec(line)) !== null) {
      const raw = m[1]
      // 双引号内 \\ 是转义，还原成单反斜杠
      const plain = raw.replace(/\\\\/g, '\\').trim()
      pushPath(found, plain)
    }

    // 2) 再看裸值：`Key: X:\path` 这种没引号的
    const bare = /:\s*([A-Za-z]:[\\/][^,;]*?)\s*$/
    const bm = bare.exec(line)
    if (bm) pushPath(found, bm[1].replace(/\\\\/g, '\\').trim())
  }

  return found
}

function pushPath(found, plain) {
  if (!plain) return
  if (!/^[A-Za-z]:[\\/]/.test(plain)) return   // 必须是 Windows 绝对路径
  if (plain.includes('://')) return            // URL 残渣（s://... 这种）
  // 省略号是文档里的举例（D:\work tools\...），不是真路径
  if (plain.includes('...')) return
  if (!found.includes(plain)) found.push(plain)
}

/**
 * 找出所有绝对路径并占位符化。
 *
 * 与 collectPaths 共用同一套「折行还原 + 引号优先」的解析，
 * 保证「抓到的」和「会替换的」是同一批 —— 早先两处各写一套正则，
 * 抓的时候截断在空格、替换的时候命中 0，两边都不报错（实测）。
 */
export function replacePathsInText(text, env, direction = 'toPlaceholder') {
  const conv = direction === 'toPlaceholder' ? toPlaceholder : fromPlaceholder
  let hits = 0
  let out = String(text)

  for (const plain of collectPaths(text)) {
    const replaced = conv(plain, env)
    if (replaced === plain) continue

    // 三种写法都要换：单反斜杠 / 双反斜杠（YAML·JSON 转义）/ 正斜杠
    const variants = [
      { from: plain, to: replaced },
      { from: plain.replace(/\\/g, '\\\\'), to: replaced.replace(/\\/g, '\\\\') },
      { from: plain.replace(/\\/g, '/'), to: replaced.replace(/\\/g, '/') },
    ]
    for (const v of variants) {
      if (!v.from || !out.includes(v.from)) continue
      const n = out.split(v.from).length - 1
      out = out.split(v.from).join(v.to)
      hits += n
    }
  }

  return { text: out, hits }
}
