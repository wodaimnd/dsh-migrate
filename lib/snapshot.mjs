/**
 * snapshot.mjs —— 配置快照 + 清单元数据
 *
 * 「必须搬的只有 176 KB」这个结论来自实测：DSH_HOME 4.5 GB 里，
 * attachments 1440 MB、purge-core 1073 MB、our-free-model 448 MB、sessions 379 MB、
 * runtimes 260 MB、logs 107 MB —— 这些要么可再生、要么本地缓存，进了包只是拖慢搬运。
 *
 * 所以快照只收两类：
 *   1. profile 的 5 个配置（package.json / lock / workspace / .npmrc / cordis.patch.yml）
 *   2. DSH_HOME 根的散文件（AGENTS.md / prompt-inject.md / desktop-next.json / ...）
 *
 * 凭据文件 .credentials.yaml **只记存在与大小，绝不读内容、绝不拷贝**。
 * 这是硬线：它含真实令牌，一旦进包就有泄到公开仓库的风险。
 */

import fs from 'node:fs'
import path from 'node:path'

/** 必须搬的 profile 配置。顺序即重要性。 */
export const PROFILE_FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.npmrc',
  'cordis.patch.yml',
  'cordis.yml',
]

/** DSH_HOME 根下值得一起搬的散文件（不含凭据） */
export const ROOT_FILES = [
  'AGENTS.md',
  'prompt-inject.md',
  'desktop-next.json',
  'settings-legacy.yaml',
  'desktop-preferences.json',
  'desktop-locale.json',
]

/** 明确不进包的（每一条都对应一次真实教训） */
export const NEVER_COPY = [
  { name: '.credentials.yaml', why: '含真实令牌，只提醒手工搬' },
  { name: 'sessions', why: '会话历史，体积大（379 MB）且可另存' },
  { name: 'attachments', why: '会话附件（1440 MB），可弃' },
  { name: 'dsh-runtimes', why: 'REA 等运行时（260 MB），按 skill 重装' },
  { name: 'logs', why: '日志（107 MB），无价值' },
  { name: 'electron-user-data', why: 'Electron 缓存（103 MB）' },
  { name: 'cache', why: '各类缓存' },
  { name: 'Xsdsh-purge-core', why: 'asar 提取产物（1073 MB），可重新生成' },
  { name: 'our-free-model', why: '账号渠道数据（448 MB），含账号信息，另处理' },
]

function exists(p) {
  try { fs.accessSync(p); return true } catch { return false }
}

function readText(p) {
  try { return fs.readFileSync(p, 'utf8') } catch { return null }
}

/** 读 profile 里的记录文件（保留原始文本，避免解析再序列化丢信息） */
export function readProfileConfig(profileDir) {
  const out = {}
  for (const f of PROFILE_FILES) {
    const p = path.join(profileDir, f)
    if (!exists(p)) continue
    const txt = readText(p)
    if (txt === null) continue
    out[f] = { text: txt, bytes: Buffer.byteLength(txt, 'utf8') }
  }
  return out
}

/** DSH_HOME 根散文件 */
export function readRootFiles(dshHome) {
  const out = {}
  for (const f of ROOT_FILES) {
    const p = path.join(dshHome, f)
    if (!exists(p)) continue
    const txt = readText(p)
    if (txt === null) continue
    out[f] = { text: txt, bytes: Buffer.byteLength(txt, 'utf8') }
  }
  return out
}

/**
 * 凭据只探测存在与大小。
 * 返回里不含任何内容 —— 这是刻意的，别改。
 */
export function inspectCredentials(dshHome) {
  const p = path.join(dshHome, '.credentials.yaml')
  if (!exists(p)) return { exists: false, path: p }
  let bytes = 0
  try { bytes = fs.statSync(p).size } catch { }
  // 只数行数，不读值：行数足以判断「是不是同一个文件」，又不泄漏内容
  let lines = 0
  try { lines = fs.readFileSync(p, 'utf8').split(/\r?\n/).length } catch { }
  return {
    exists: true,
    path: p,
    bytes,
    lines,
    note: '手工拷贝。本工具不读内容、不写内容、不写进任何归档。',
  }
}

/** 技能清单 */
export function inspectSkills(dshHome) {
  const dir = path.join(dshHome, 'skills')
  const local = []
  if (exists(dir)) {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name)
      let st = null
      try { st = fs.statSync(full) } catch { continue }
      if (!st.isDirectory()) continue
      local.push({
        name,
        path: full,
        hasSkillMd: exists(path.join(full, 'SKILL.md')),
        inGit: exists(path.join(full, '.git')),
      })
    }
  }

  // 外部技能根：roots.json 的真实结构是 { version, paths: { 名字: 路径 }, customSources: [] }
  // 早先按数组读，把整个对象转成字符串塞进清单，verify 时必然报缺失（实测出来的坑）
  const externalRoots = []
  const rf = path.join(dshHome, 'skills-manager', 'roots.json')
  if (exists(rf)) {
    const txt = readText(rf)
    if (txt) {
      try {
        const o = JSON.parse(txt)
        for (const [name, p] of Object.entries(o.paths || {})) {
          if (p) externalRoots.push({ name, path: String(p) })
        }
      } catch { /* 坏了就当没有 */ }
    }
  }

  return { local, externalRoots }
}

/** Agent 预设清单 */
export function inspectPresets(dshHome) {
  const dir = path.join(dshHome, '.agent-presets')
  const list = []
  if (!exists(dir)) return list
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name)
    let st = null
    try { st = fs.statSync(full) } catch { continue }
    if (!st.isDirectory()) continue
    let files = []
    try { files = fs.readdirSync(full).filter((f) => !f.endsWith('.bak')) } catch { }
    list.push({ name, path: full, files })
  }
  return list
}

/** 宿主信息 */
export function inspectHost() {
  const out = { installDir: null, updateSource: null, node: null, pnpm: null }
  out.installDir = (process.env.DSH_INSTALL_DIR || '').replace(/[\\/]resources[\\/]app\.asar$/i, '') || null
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(out.installDir || '', 'resources', 'app-update.yml'), 'utf8'))
    out.updateSource = cfg.owner && cfg.repo ? `github/${cfg.owner}/${cfg.repo}` : null
  } catch { }
  return out
}
