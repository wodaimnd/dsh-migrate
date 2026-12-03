/**
 * deps.mjs —— 依赖盘点
 *
 * 判据只认磁盘事实，不认文档。这台机器上实测出来的教训：
 *   · skill 文档写「16 npm + 17 link = 33」，实际是 16 + 19 = 35
 *     （新增了 rea-vault、disk-detective，文档没跟）
 *   · 19 个 link 里只有 9 个有 git remote，另外 10 个换机必须手工搬
 *   · 有 1 个 junction（ggbh-mod-forge）不在 dependencies 里，纯靠 junction 解析
 *
 * 所以每次都重新探测，把结果写进清单，而不是抄文档。
 */

import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null }
}

function exists(p) {
  try { fs.accessSync(p); return true } catch { return false }
}

/** 读 profile 的 package.json，拆成 npm / link 两类，并逐个探测 link 的 git 状态 */
export function inspectDeps(profileDir) {
  const pkgPath = path.join(profileDir, 'package.json')
  const pkg = readJson(pkgPath)
  if (!pkg) throw new Error(`读不到 ${pkgPath}`)

  const npm = []
  const link = []

  for (const [name, rawSpec] of Object.entries(pkg.dependencies || {})) {
    const spec = String(rawSpec)

    if (spec.startsWith('link:')) {
      const target = spec.slice(5).replace(/\//g, path.sep)
      const hasDir = exists(target)
      const hasGit = hasDir && exists(path.join(target, '.git'))
      let git = null
      let branch = null
      if (hasGit) {
        try {
          git = execFileSync('git', ['-C', target, 'remote', 'get-url', 'origin'],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null
        } catch { git = null }
        try {
          branch = execFileSync('git', ['-C', target, 'rev-parse', '--abbrev-ref', 'HEAD'],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null
        } catch { branch = null }
      }
      link.push({
        name,
        spec,
        kind: 'link',
        linkTarget: target,
        exists: hasDir,
        inGit: hasGit,
        git,
        gitBranch: branch,
        // 没有 remote 的就是换机必须手工搬的那批 —— 这是最容易漏的
        needsManualCopy: !git,
      })
    } else {
      npm.push({ name, spec, kind: 'npm' })
    }
  }

  // devDependencies 单独记：它们不出现在 bundle 里，但 install 需要
  const dev = Object.entries(pkg.devDependencies || {}).map(([name, spec]) => ({ name, spec: String(spec) }))

  // bundle 列表：宿主按这个加载
  const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []

  // bundle 里哪些是本 profile 提供的（在 dependencies 里），其余算宿主内置
  const depNames = new Set([...npm, ...link].map((d) => d.name))
  const fromProfile = bundles.filter((b) => depNames.has(b))
  const fromHost = bundles.filter((b) => !depNames.has(b))

  return {
    npm, link, dev, bundles, fromProfile, fromHost,
    stats: {
      npm: npm.length,
      link: link.length,
      linkWithGit: link.filter((l) => l.inGit).length,
      linkManual: link.filter((l) => l.needsManualCopy).length,
      linkMissing: link.filter((l) => !l.exists).length,
      bundles: bundles.length,
      bundlesFromProfile: fromProfile.length,
      bundlesFromHost: fromHost.length,
    },
  }
}

/**
 * 找不在 dependencies 里的 junction 包。
 * 实测这台机器上 @local/ggbh-mod-forge 就是这种：不在 dependencies，
 * 但 node_modules/@local/ggbh-mod-forge 是个 junction。只看 dependencies 会漏掉它。
 */
export function findOrphanJunctions(profileDir) {
  const found = []
  const walk = (dir, depth = 0) => {
    if (depth > 2 || !exists(dir)) return
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      let st = null
      try { st = fs.lstatSync(full) } catch { continue }
      if (st.isSymbolicLink()) {
        let target = null
        try { target = fs.readlinkSync(full) } catch { }
        found.push({ path: full, target, depth })
      } else if (e.isDirectory() && e.name.startsWith('@')) {
        walk(full, depth + 1)
      }
    }
  }
  walk(path.join(profileDir, 'node_modules'))
  return found
}
