/**
 * archive.mjs —— 7z 归档
 *
 * 为什么是 7z 而不是 zip：
 *   · 这台机器上 skills 目录 13,176 个文件，zip 出的包大一圈
 *   · 7z 支持 -mx=9 与固实压缩，源码文本压得动
 *   · 7-Zip 的 t（测试）命令能验证完整性，zip 没有等价物
 *
 * 7z 二进制探测顺序：显式参数 → PATH → 已知随包附带的副本。
 * 找不到就明确跳过并告知，不静默失败也不去下载（下载是另一件事，不该藏在打包里）。
 */

import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

/** 已知的 7z 位置（这台机器上 DSH O 目录里随包带了一个） */
const KNOWN_7Z = [
  'C:\\Program Files\\7-Zip\\7z.exe',
  'C:\\Program Files (x86)\\7-Zip\\7z.exe',
  'D:\\work tools\\AI\\DSH\\DSH O\\resources\\open-design\\bin\\7z.exe',
]

function exists(p) {
  try { fs.accessSync(p); return true } catch { return false }
}

/** 找 7z。返回 { exe, source } 或 null */
export function find7z(explicit) {
  if (explicit && exists(explicit)) return { exe: explicit, source: 'explicit' }

  // PATH 里找
  const pathDirs = (process.env.PATH || '').split(path.delimiter)
  for (const d of pathDirs) {
    for (const name of ['7z.exe', '7zz.exe', '7za.exe', '7z', '7zz']) {
      const p = path.join(d, name)
      if (exists(p)) return { exe: p, source: 'PATH' }
    }
  }

  for (const p of KNOWN_7Z) {
    if (exists(p)) return { exe: p, source: 'known-location' }
  }
  return null
}

/**
 * 打包一个目录成 7z。
 * 返回 { ok, output, bytes, error }。
 */
export function archiveDir(sourceDir, outputFile, opts = {}) {
  const z = find7z(opts.sevenZip)
  if (!z) {
    return { ok: false, error: '找不到 7z（7z.exe / 7zz / 7za）。装 7-Zip 或用 --no-archive 跳过归档。' }
  }

  const level = String(opts.level ?? 9)
  const outDir = path.dirname(outputFile)
  fs.mkdirSync(outDir, { recursive: true })
  if (fs.existsSync(outputFile)) fs.unlinkSync(outputFile)

  // add: <7z> a -t7z -mx=<level> -y <out> <src>\*
  const args = ['a', '-t7z', `-mx=${level}`, '-y', '-bsp1', outputFile, path.join(sourceDir, '*')]
  try {
    const stdout = execFileSync(z.exe, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    const bytes = fs.existsSync(outputFile) ? fs.statSync(outputFile).size : 0
    return { ok: bytes > 0, output: outputFile, bytes, exe: z.exe, source: z.source, log: stdout.slice(-2000) }
  } catch (e) {
    return { ok: false, error: `7z 打包失败: ${e.message}`, exe: z.exe }
  }
}

/** 用 7z t 验证归档完整性 */
export function testArchive(file, opts = {}) {
  const z = find7z(opts.sevenZip)
  if (!z) return { ok: false, error: '找不到 7z' }
  try {
    const out = execFileSync(z.exe, ['t', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { ok: /Everything is Ok/i.test(out), log: out.slice(-1000) }
  } catch (e) {
    return { ok: false, error: e.message }
  }
}

/** 列出归档里的文件（用于校验"不该带的有没有混进去"） */
export function listArchive(file, opts = {}) {
  const z = find7z(opts.sevenZip)
  if (!z) return { ok: false, error: '找不到 7z', files: [] }
  try {
    const out = execFileSync(z.exe, ['l', file, '-ba', '-slt'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    const files = []
    let cur = null
    for (const line of out.split(/\r?\n/)) {
      if (line.startsWith('Path = ')) {
        if (cur) files.push(cur)
        cur = line.slice(7).trim()
      }
    }
    if (cur) files.push(cur)
    return { ok: true, files }
  } catch (e) {
    return { ok: false, error: e.message, files: [] }
  }
}

/**
 * 校验归档里没有不该带的东西。
 * 判据与 workspace.mjs 的 HARD_SKIP_DIRS 同一套 —— 打包时排除了，压缩包里也不该出现。
 */
export function auditArchiveContents(files) {
  const bad = []
  const rules = [
    { re: /(^|\/)node_modules\//, why: 'node_modules 不该进包（应由 pnpm install 重建）' },
    { re: /(^|\/)\.git\//, why: '.git 不该进包（能 clone）' },
    { re: /\.credentials\.yaml$/i, why: '凭据文件绝不能进包' },
    { re: /(^|\/)\.probe\//, why: '.probe 是临时目录' },
    { re: /\.log$/i, why: '日志无价值' },
    { re: /(__pycache__|\.pytest_cache)\//, why: 'Python 缓存' },
  ]
  for (const f of files) {
    for (const r of rules) {
      if (r.re.test(f)) { bad.push({ file: f, why: r.why }); break }
    }
  }
  return { ok: bad.length === 0, bad }
}
