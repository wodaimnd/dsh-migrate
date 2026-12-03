/**
 * restore.mjs —— 还原（把清单落回新机）
 *
 * 三个原则：
 *   1. **写之前先备份**。已有文件一律打 `.bak-migrate-<时间戳>`，不覆盖得无声无息。
 *   2. **只改该改的**。换盘只重写「清单里出现过的旧根」，不做全局替换 ——
 *      全局替换会把子串再拼一次，产出 `E:/AI PGRMC:/Users/...` 这种垃圾（实测踩过）。
 *   3. **凭据不碰**。只提醒，不读不写。
 *
 * 换机时最容易错的三处，都在这文件里：
 *   · YAML 折行：`"G:\\AI` ⏎ `PGRM\\..."` 是两个物理行，整段匹配打不中
 *   · JSON 转义：package.json 里反斜杠多一层（`link:G:\\AI PGRM` vs 清单的 `G:\AI PGRM`）
 *   · 反斜杠写法混用：同一台机器上 link: 有的用 `\` 有的用 `/`
 */

import fs from 'node:fs'
import path from 'node:path'
import { fromPlaceholder } from './paths.mjs'

function exists(p) {
  try { fs.accessSync(p); return true } catch { return false }
}

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** 写文件前备份已有版本。返回备份路径（没备份则 null） */
export function backupIfExists(file, ts = stamp()) {
  if (!exists(file)) return null
  const bak = `${file}.bak-migrate-${ts}`
  try {
    fs.copyFileSync(file, bak)
    return bak
  } catch {
    return null
  }
}

/** 落 profile 配置。返回每个文件的处理结果 */
export function restoreProfile(profileDir, config, ts = stamp()) {
  fs.mkdirSync(profileDir, { recursive: true })
  const results = []
  for (const [name, entry] of Object.entries(config || {})) {
    const dst = path.join(profileDir, name)
    const bak = backupIfExists(dst, ts)
    try {
      fs.writeFileSync(dst, entry.text, 'utf8')
      results.push({ name, ok: true, bytes: entry.bytes, backup: bak })
    } catch (e) {
      results.push({ name, ok: false, error: e.message, backup: bak })
    }
  }
  return results
}

/** 落 DSH_HOME 根散文件 */
export function restoreRootFiles(dshHome, rootFiles, ts = stamp()) {
  const results = []
  for (const [name, entry] of Object.entries(rootFiles || {})) {
    const dst = path.join(dshHome, name)
    const bak = backupIfExists(dst, ts)
    try {
      fs.writeFileSync(dst, entry.text, 'utf8')
      results.push({ name, ok: true, bytes: entry.bytes, backup: bak })
    } catch (e) {
      results.push({ name, ok: false, error: e.message, backup: bak })
    }
  }
  return results
}

/**
 * 按新机位置重写文本里的路径。
 *
 * 关键：只替换**清单里真正出现过的旧根**。
 * 早先做成「任何 X:\AI PGRM → 新根」，结果把已经改好的值再拼一次，
 * 产出 E:/AI PGRMC:/Users/Shinelon/... 这种（实测）。
 *
 * @param {string} text      原始文本
 * @param {Array}  oldRoots  清单里出现过的旧根（绝对路径，如 'G:\\AI PGRM'）
 * @param {object} env       新机环境（含 aipgrmRoot 等）
 * @param {string} newRoot   新根（如 'E:\\AI PGRM'）；为空则不替换
 */
export function rewriteRoots(text, oldRoots, newRoot) {
  if (!newRoot) return { text, hits: 0 }
  let out = text
  let hits = 0

  const newBs = newRoot.replace(/\//g, '\\')
  const newSl = newRoot.replace(/\\/g, '/')

  for (const old of oldRoots) {
    if (!old) continue
    const oldBs = old.replace(/\//g, '\\')
    const oldSl = old.replace(/\\/g, '/')

    // ── 形态 1：单反斜杠（YAML 非转义 / 内存里的值）
    // 用 split/join 而不是 replace()：String.replace 的 $& 之类的模式会吃到反斜杠
    if (out.includes(oldBs)) {
      const n = out.split(oldBs).length - 1
      out = out.split(oldBs).join(newBs)
      hits += n
    }

    // ── 形态 2：双反斜杠（YAML 双引号内 / JSON 内的转义形态）
    const oldEsc = oldBs.replace(/\\/g, '\\\\')
    const newEsc = newBs.replace(/\\/g, '\\\\')
    if (oldEsc !== oldBs && out.includes(oldEsc)) {
      const n = out.split(oldEsc).length - 1
      out = out.split(oldEsc).join(newEsc)
      hits += n
    }

    // ── 形态 3：正斜杠形态
    if (oldSl !== oldBs && out.includes(oldSl)) {
      const n = out.split(oldSl).length - 1
      out = out.split(oldSl).join(newSl)
      hits += n
    }

    // ── 形态 4：YAML 折行断点 —— 只有驱动器前缀落在断点前
    //     文件里是 `"G:\\AI` ⏎ `PGRM\\..."`（注意：真两个反斜杠字符），
    //     整段匹配打不中。只替换断点前那一段的驱动器字母。
    const drvOld = oldBs.slice(0, 2)          // "G:"
    const drvNew = newBs.slice(0, 2)          // "E:"
    if (drvOld !== drvNew) {
      // 反斜杠层数要分两处算清楚，这是最容易错的地方：
      //   · 正则源：'\\\\'（4 个）→ 正则里 \\\\ → 匹配 2 个字面反斜杠
      //   · 替换串：String.replace 的替换串**不做转义处理**，
      //             写 4 个就真的插入 4 个反斜杠（实测把它写成 4 结果变成 E:\\\\AI）
      //     所以正则源用 4 个、替换串用 2 个。
      const patterns = [
        { from: `${drvOld}\\\\\\\\AI(\\r?\\n)`, to: `${drvNew}\\\\AI$1` },
        { from: `${drvOld}/AI(\\r?\\n)`, to: `${drvNew}/AI$1` },
      ]
      for (const p of patterns) {
        try {
          const re = new RegExp(p.from, 'g')
          const matched = out.match(re)
          if (matched) {
            hits += matched.length
            out = out.replace(re, p.to)
          }
        } catch { /* 构造失败就跳过这一形态 */ }
      }
    }
  }

  return { text: out, hits }
}

/** 从清单里推出现过的旧根（去重） */
export function deriveOldRoots(manifest) {
  const roots = new Set()

  const push = (p) => {
    if (!p) return
    // 取到 AI PGRM 这一层（或前两级目录）
    const m = /^([A-Za-z]:[\\/]AI PGRM)/i.exec(String(p))
    if (m) roots.add(m[1].replace(/\//g, '\\'))
  }

  for (const p of manifest.absolutePaths || []) push(p.value || p)
  for (const d of manifest.deps?.link || []) push(d.linkTarget)
  for (const s of manifest.skills?.externalRoots || []) push(s.path || s)

  return [...roots]
}

/**
 * 补 junction（不在 dependencies 里的本地包）。
 * 实测 @local/ggbh-mod-forge 就靠这个路径解析。
 */
export function ensureJunctions(profileDir, junctions) {
  const results = []
  for (const j of junctions || []) {
    const linkPath = j.path || path.join(profileDir, 'node_modules', j.rel || '')
    const rawTarget = j.target

    if (!rawTarget) {
      results.push({ path: linkPath, ok: false, error: '没有目标路径' })
      continue
    }

    // 目标可能是**相对路径**（..\..\..\..\plugin-forge-preset）。
    //
    // 基准是 **junction 自己所在目录**，不是 profile 目录 —— 这是 npm/pnpm 的语义：
    // 相对 target 是相对符号链接本身所在的位置记录的。
    //   例：<profile>\node_modules\@local\<name> → ..\..\..\..\x
    //       ..\..\..\..\ 从 node_modules\@local\ 往上是 .dsh，于是得到 <DSH_HOME>\x
    // 用 profileDir 当基准会少退一层，解析成 AppData\Local\x（实测错位）。
    const target = /^[A-Za-z]:[\\/]/.test(rawTarget)
      ? rawTarget
      : path.resolve(path.dirname(linkPath), rawTarget)

    if (!exists(target)) {
      results.push({ path: linkPath, ok: false, error: `目标不存在: ${target}（原值 ${rawTarget}）` })
      continue
    }

    try {
      fs.mkdirSync(path.dirname(linkPath), { recursive: true })
      if (exists(linkPath)) {
        results.push({ path: linkPath, ok: true, skipped: '已存在', target })
        continue
      }
      fs.symlinkSync(target, linkPath, 'junction')
      results.push({ path: linkPath, ok: true, target })
    } catch (e) {
      results.push({ path: linkPath, ok: false, error: e.message, target })
    }
  }
  return results
}

/** 计算需要改路径的目标文件（profile 配置 + 根散文件） */
export function rewriteAll(manifest, newRoot, profileDir, dshHome) {
  const oldRoots = deriveOldRoots(manifest)
  const results = []

  const targets = [
    ...Object.keys(manifest.snapshots || {}).map((n) => path.join(profileDir, n)),
  ]
  for (const t of targets) {
    if (!exists(t)) continue
    const text = fs.readFileSync(t, 'utf8')
    const { text: out, hits } = rewriteRoots(text, oldRoots, newRoot)
    if (hits > 0) {
      backupIfExists(t)
      fs.writeFileSync(t, out, 'utf8')
    }
    results.push({ file: path.relative(dshHome, t), hits, oldRoots })
  }
  return results
}
