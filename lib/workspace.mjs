/**
 * workspace.mjs —— 工作区源码打包
 *
 * 为什么不能整目录打：实测 G:\AI PGRM\games\CK3 有 1241 MB，
 * 其中 1203 MB 是 .probe（临时探测目录）。DSH 206 MB 里 node_modules 占七成。
 * 整包搬 = 把垃圾一起搬，还可能把凭据和日志混进去。
 *
 * 规则三档：
 *   hard  —— 一定不包，每一条都有理由
 *   big   —— 超过阈值单独列出，让人决定（默认 4 MB）
 *   keep  —— 其余全进包
 *
 * 每个工作区额外产出一份 PERISHABLE.md：说明哪些被排除、怎么重建。
 * 那份文件比包本身更重要 —— 半年后没人记得 .probe 是干什么的。
 */

import fs from 'node:fs'
import path from 'node:path'

/** 一定不包的目录。备注是「怎么重建」，会写进 PERISHABLE.md */
export const HARD_SKIP_DIRS = {
  node_modules: 'pnpm install / npm ci',
  '.pnpm-store': '同上',
  '.git': 'git clone（除非显式要求包含）',
  __pycache__: 'Python 会重建',
  '.pytest_cache': '会重建',
  '.next': '重新 build',
  '.nuxt': '重新 build',
  '.turbo': '会重建',
  dist: '重新编译',
  build: '重新编译',
  bin: '重新编译',
  obj: '重新编译',
  '.probe': '临时探测目录，直接删（实测这一个就 1.2 GB）',
  '.cache': '会重建',
  '.tmp': '会重建',
  tmp: '会重建',
  temp: '会重建',
  logs: '日志，无价值',
  attachments: 'DSH 会话附件，可弃',
  '.venv': '重建虚拟环境',
  venv: '重建虚拟环境',
  'site-packages': '随虚拟环境重建',
  '.asar-extract': 'asar 提取产物，可重新生成',
}

/** 一定不包的文件（glob 风格） */
export const HARD_SKIP_FILES = [
  '*.log',
  '*.tmp',
  '.credentials.yaml',
  '*.pfx',
  '*.p12',
  '*.key',
  '*.pem',
  'id_rsa*',
  '*.bak-*',
  '*.before-*',
  '*.orig',
  'Thumbs.db',
  '.DS_Store',
]

/** 疑似凭据的文件名模式：命中就单独报出来，不让它悄悄进包 */
const SECRET_PATTERN = /(credential|secret|token|id_rsa|\.pem$|\.key$|\.p12$|\.pfx$|password|beacon)/i

function matchGlob(name, glob) {
  const re = new RegExp('^' + glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i')
  return re.test(name)
}

function dirSize(p) {
  let total = 0
  const stack = [p]
  while (stack.length) {
    const cur = stack.pop()
    let entries = []
    try { entries = fs.readdirSync(cur, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      const full = path.join(cur, e.name)
      if (e.isDirectory()) stack.push(full)
      else {
        try { total += fs.statSync(full).size } catch { }
      }
    }
  }
  return total
}

/**
 * 扫描一个工作区，返回打包计划（不写盘）。
 * 用显式栈而不是递归：深目录不会爆栈。
 */
export function planWorkspace(root, opts = {}) {
  const maxFileBytes = (opts.maxFileMB ?? 4) * 1024 * 1024
  const includeGit = opts.includeGit === true

  if (!fs.existsSync(root)) throw new Error(`工作区不存在: ${root}`)

  const keep = []
  const skippedDirs = {}
  const bigFiles = []
  const secrets = []
  const byExt = new Map()

  const stack = [root]
  while (stack.length) {
    const cur = stack.pop()
    let entries = []
    try { entries = fs.readdirSync(cur, { withFileTypes: true }) } catch { continue }

    for (const e of entries) {
      const full = path.join(cur, e.name)
      const rel = path.relative(root, full)

      if (e.isDirectory()) {
        const skipReason = HARD_SKIP_DIRS[e.name]
        if (skipReason && !(includeGit && e.name === '.git')) {
          skippedDirs[rel] = { mb: +(dirSize(full) / 1048576).toFixed(1), how: skipReason }
          continue
        }
        stack.push(full)
        continue
      }

      if (!e.isFile()) continue

      let st = null
      try { st = fs.statSync(full) } catch { continue }

      if (HARD_SKIP_FILES.some((g) => matchGlob(e.name, g))) {
        if (SECRET_PATTERN.test(e.name)) secrets.push({ rel, bytes: st.size })
        continue
      }

      if (st.size > maxFileBytes) {
        bigFiles.push({ rel, mb: +(st.size / 1048576).toFixed(2) })
        continue
      }

      const ext = path.extname(e.name).toLowerCase() || '(无扩展名)'
      const acc = byExt.get(ext) || { ext, count: 0, bytes: 0 }
      acc.count++
      acc.bytes += st.size
      byExt.set(ext, acc)

      keep.push({ rel, full, bytes: st.size, ext })
    }
  }

  const keepBytes = keep.reduce((s, k) => s + k.bytes, 0)
  const skipBytes = Object.values(skippedDirs).reduce((s, v) => s + v.mb, 0) * 1048576
  const bigBytes = bigFiles.reduce((s, v) => s + v.mb, 0) * 1048576

  return {
    root,
    name: path.basename(root),
    keep,
    keepBytes,
    keepMB: +(keepBytes / 1048576).toFixed(1),
    skippedDirs,
    skipMB: +(skipBytes / 1048576).toFixed(1),
    bigFiles,
    bigMB: +(bigBytes / 1048576).toFixed(1),
    secrets,
    byExt: [...byExt.values()].sort((a, b) => b.bytes - a.bytes),
    totalMB: +((keepBytes + skipBytes + bigBytes) / 1048576).toFixed(1),
  }
}

/** 生成 PERISHABLE.md：这比包本身更重要，半年后没人记得 .probe 是干什么的 */
export function renderPerishable(plan, env = {}) {
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19)
  const L = []
  L.push('# 这个工作区里哪些东西能扔')
  L.push('')
  L.push(`> 由 dsh-migrate 自动生成于 ${now}。`)
  L.push('> 换机时按这份说明重建，不要指望包里有它们。')
  L.push('')
  L.push(`- 源目录：\`${plan.root}\``)
  L.push(`- 打包内容：**${plan.keepMB} MB / ${plan.keep.length} 个文件**`)
  L.push(`- 排除目录：${plan.skipMB} MB / ${Object.keys(plan.skippedDirs).length} 个`)
  L.push(`- 超大文件：${plan.bigMB} MB / ${plan.bigFiles.length} 个`)
  if (plan.totalMB > 0) {
    L.push(`- 只带走 **${Math.round((100 * plan.keepMB) / plan.totalMB)}%** 的体积`)
  }
  L.push('')

  L.push('## 未打进包的目录')
  L.push('')
  const dirs = Object.entries(plan.skippedDirs).sort((a, b) => b[1].mb - a[1].mb)
  if (dirs.length === 0) {
    L.push('（无）')
  } else {
    L.push('| 目录 | 大小 | 怎么重建 |')
    L.push('|---|---|---|')
    for (const [rel, info] of dirs) {
      L.push(`| \`${rel}\` | ${info.mb} MB | ${info.how} |`)
    }
  }
  L.push('')

  L.push('## 超过阈值的单文件（未打进包）')
  L.push('')
  if (plan.bigFiles.length === 0) {
    L.push('（无）')
  } else {
    L.push('| 文件 | 大小 |')
    L.push('|---|---|')
    for (const b of plan.bigFiles.sort((a, b2) => b2.mb - a.mb).slice(0, 40)) {
      L.push(`| \`${b.rel}\` | ${b.mb} MB |`)
    }
    if (plan.bigFiles.length > 40) {
      L.push(`| …另有 ${plan.bigFiles.length - 40} 个 | 合计 ${plan.bigMB} MB |`)
    }
  }
  L.push('')

  if (plan.secrets.length > 0) {
    L.push('## 被排除的疑似凭据')
    L.push('')
    L.push('> 这些文件命中了凭据模式，已排除。**不要在别处明文存放。**')
    L.push('')
    for (const s of plan.secrets) L.push(`- \`${s.rel}\`（${s.bytes} B）`)
    L.push('')
  }

  L.push('## 包里到底有什么')
  L.push('')
  L.push('| 扩展名 | 文件数 | 体积 |')
  L.push('|---|---|---|')
  for (const e of plan.byExt.slice(0, 20)) {
    L.push(`| \`${e.ext}\` | ${e.count} | ${(e.bytes / 1024).toFixed(1)} KB |`)
  }
  L.push('')
  return L.join('\n')
}

/** 真正拷文件。返回 { copied, failed } */
export function copyWorkspace(plan, destDir) {
  let copied = 0
  const failed = []
  for (const k of plan.keep) {
    const target = path.join(destDir, k.rel)
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.copyFileSync(k.full, target)
      copied++
    } catch (e) {
      failed.push({ rel: k.rel, error: e.message })
    }
  }
  return { copied, failed }
}
