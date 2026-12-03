/**
 * @local/dsh-migrate —— Host 半。
 *
 * 一个插件，四块能力，都围绕「换电脑」：
 *
 *   ① export（migrate_export）
 *      扫描这台机器的 DSH 状态，产出一份清单 + 配置快照。
 *      关键判断：**导出清单而不是打包** —— DSH_HOME 4.5 GB，真正必须搬的只有 176 KB。
 *      依赖分类、git 状态、绝对路径、技能、预设，全部只认磁盘事实。
 *
 *   ② verify（migrate_verify）
 *      在新机上逐条核对，缺哪报哪全路径，并给出补法。
 *
 *   ③ import（migrate_import）
 *      按清单落盘：先备份再覆盖、按新根重写路径、补 junction、可选 pnpm install。
 *
 *   ④ pack（migrate_pack）
 *      工作区源码打包：排除 node_modules/.git/构建产物/凭据，
 *      每个工作区产一份 PERISHABLE.md（说明哪些能扔、怎么重建），可选 7z 归档。
 *
 * 三条硬线：
 *   · .credentials.yaml 只记存在与大小，不读内容、不拷贝、不进归档
 *   · 写盘前一律 .bak-migrate-<时间戳>，不无声覆盖
 *   · 换盘只重写「清单里出现过的旧根」，不做全局替换（会拼出垃圾路径）
 *
 * 约定：零 @deepseek-ai/* 静态依赖。服务拿不到就降级，绝不向上抛。
 */

import fs from 'node:fs'
import path from 'node:path'

import { detectEnvRoots, toPlaceholder, fromPlaceholder, collectPaths } from './lib/paths.mjs'
import { inspectDeps, findOrphanJunctions } from './lib/deps.mjs'
import {
  PROFILE_FILES, NEVER_COPY, readProfileConfig, readRootFiles,
  inspectCredentials, inspectSkills, inspectPresets, inspectHost,
} from './lib/snapshot.mjs'
import { planWorkspace, renderPerishable, copyWorkspace } from './lib/workspace.mjs'
import { find7z, archiveDir, testArchive, listArchive, auditArchiveContents } from './lib/archive.mjs'
import {
  restoreProfile, restoreRootFiles, rewriteAll, deriveOldRoots, ensureJunctions, backupIfExists,
} from './lib/restore.mjs'
import { verify as verifyManifest, renderVerify } from './lib/verify.mjs'

export const name = '@local/dsh-migrate'

const PKG_VERSION = (() => {
  try {
    const raw = fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')
    const v = JSON.parse(raw)?.version
    return typeof v === 'string' && v ? v : 'unknown'
  } catch { return 'unknown' }
})()

export const inject = []

function messageOf(e) {
  return e && e.message ? e.message : String(e)
}

function nowStamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

function nowIso() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  const off = -d.getTimezoneOffset()
  const s = off >= 0 ? '+' : '-'
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${s}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`
}

// ── export ─────────────────────────────────────────────

/**
 * 导出清单。
 *
 * @param {object} args
 * @param {string} [args.out]        输出目录，默认 %USERPROFILE%\dsh-migrate\<时间戳>
 * @param {string} [args.dshHome]
 * @param {string} [args.profileName]
 * @param {string} [args.aipgrmRoot]
 */
export function runExport(args = {}) {
  const env = detectEnvRoots({
    dshHome: args.dshHome,
    aipgrmRoot: args.aipgrmRoot,
  })
  if (!env.dshHome || !fs.existsSync(env.dshHome)) {
    throw new Error(`DSH_HOME 不存在: ${env.dshHome}`)
  }

  const profileName = args.profileName || detectProfileName(env.dshHome)
  const profileDir = path.join(env.dshHome, 'profiles', profileName)
  if (!fs.existsSync(profileDir)) {
    throw new Error(`profile 目录不存在: ${profileDir}（先让宿主启动一次生成）`)
  }

  const out = args.out || path.join(env.userProfile, 'dsh-migrate', nowStamp())
  fs.mkdirSync(path.join(out, 'snapshots'), { recursive: true })

  // 1) 配置快照
  const configs = readProfileConfig(profileDir)
  const snapshots = {}
  for (const [f, entry] of Object.entries(configs)) {
    fs.writeFileSync(path.join(out, 'snapshots', f), entry.text, 'utf8')
    snapshots[f] = entry.bytes
  }

  // 2) 根散文件
  const rootFiles = readRootFiles(env.dshHome)
  for (const [f, entry] of Object.entries(rootFiles)) {
    fs.writeFileSync(path.join(out, 'snapshots', f), entry.text, 'utf8')
  }

  // 3) 依赖（只认磁盘事实，不抄文档）
  const deps = inspectDeps(profileDir)
  const junctions = findOrphanJunctions(profileDir).map((j) => ({
    path: toPlaceholder(j.path, env),
    absPath: j.path,
    target: toPlaceholder(j.target || '', env),
    absTarget: j.target,
  }))

  // 4) 绝对路径（占位符化后再进清单）
  const patchFile = path.join(profileDir, 'cordis.patch.yml')
  const rawPaths = fs.existsSync(patchFile) ? collectPaths(fs.readFileSync(patchFile, 'utf8')) : []
  const absolutePaths = rawPaths.map((p) => ({
    value: toPlaceholder(p, env),
    absValue: p,
    exists: fs.existsSync(p),
  }))

  // 5) 技能 / 预设 / 凭据 / 宿主
  const skills = inspectSkills(env.dshHome)
  const presets = inspectPresets(env.dshHome)
  const credentials = inspectCredentials(env.dshHome)
  const host = inspectHost()

  // 6) 清单
  const manifest = {
    schema: 'dsh-migrate/1.1',
    tool: { name, version: PKG_VERSION },
    exportedAt: nowIso(),
    from: {
      dshHome: toPlaceholder(env.dshHome, env),
      profileName,
      host: {
        installDir: toPlaceholder(host.installDir || '', env),
        updateSource: host.updateSource,
      },
    },
    placeholders: {
      env: {
        dshHome: toPlaceholder(env.dshHome, env),
        aipgrmRoot: toPlaceholder(env.aipgrmRoot || '', env),
        installDir: toPlaceholder(env.installDir || '', env),
        userProfile: '%USERPROFILE%',
      },
    },
    snapshots,
    rootFiles: Object.keys(rootFiles),
    credentials,
    deps: {
      npm: deps.npm.map((d) => ({ name: d.name, spec: d.spec })),
      link: deps.link.map((d) => ({
        name: d.name,
        spec: toPlaceholder(d.spec, env),
        linkTarget: toPlaceholder(d.linkTarget, env),
        exists: d.exists,
        inGit: d.inGit,
        git: d.git,
        gitBranch: d.gitBranch,
        needsManualCopy: d.needsManualCopy,
      })),
      dev: deps.dev,
      bundles: deps.bundles,
    },
    junctions,
    absolutePaths,
    skills: {
      local: skills.local.map((s) => ({ name: s.name, hasSkillMd: s.hasSkillMd, inGit: s.inGit })),
      externalRoots: skills.externalRoots.map((r) => ({
        name: r.name,
        path: toPlaceholder(r.path, env),
      })),
    },
    presets: presets.map((p) => ({ name: p.name, files: p.files })),
    neverCopy: NEVER_COPY,
    stats: {
      ...deps.stats,
      junctions: junctions.length,
      absolutePaths: absolutePaths.length,
      missingPaths: absolutePaths.filter((p) => !p.exists).length,
      skills: skills.local.length,
      presets: presets.length,
      snapshotBytes: Object.values(snapshots).reduce((s, n) => s + n, 0),
      credentialsBytes: credentials.bytes || 0,
    },
  }

  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  fs.writeFileSync(path.join(out, 'README.md'), renderExportReadme(manifest), 'utf8')

  const totalBytes = dirSize(out)
  return { manifest, out, totalBytes, deps, credentials }
}

function detectProfileName(dshHome) {
  const j = path.join(dshHome, 'desktop-next.json')
  if (fs.existsSync(j)) {
    try {
      const o = JSON.parse(fs.readFileSync(j, 'utf8'))
      if (o && o.active) return String(o.active)
    } catch { }
  }
  return 'next'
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
      else { try { total += fs.statSync(full).size } catch { } }
    }
  }
  return total
}

function renderExportReadme(m) {
  const L = []
  L.push('# DSH 迁移清单')
  L.push('')
  L.push(`导出时间：${m.exportedAt}`)
  L.push(`工具：${m.tool.name} ${m.tool.version}`)
  L.push('')
  L.push('## 这份清单里有什么')
  L.push('')
  L.push('| 项 | 数量 |')
  L.push('|---|---|')
  L.push(`| npm 包 | ${m.stats.npm} |`)
  L.push(`| link 包 | ${m.stats.link}（${m.stats.linkWithGit} 可 clone / ${m.stats.linkManual} 需手搬） |`)
  L.push(`| bundle | ${m.stats.bundles} |`)
  L.push(`| junction | ${m.stats.junctions} |`)
  L.push(`| 绝对路径 | ${m.stats.absolutePaths}（${m.stats.missingPaths} 条当前不存在） |`)
  L.push(`| 技能 | ${m.stats.skills} |`)
  L.push(`| 预设 | ${m.stats.presets} |`)
  L.push('')
  L.push('## 换机怎么做')
  L.push('')
  L.push('```')
  L.push('# 1. 新机装同版本 DSH，先启动一次生成 %USERPROFILE%\\.dsh，然后退出')
  L.push('# 2. 把本目录整个拷过去')
  L.push('# 3. 按清单落盘（换了盘就传新的 AI PGRM 根）')
  L.push('migrate_import { from: "<本目录>", aipgrmRoot: "E:\\\\AI PGRM" }')
  L.push('# 4. 核对')
  L.push('migrate_verify { from: "<本目录>" }')
  L.push('```')
  L.push('')
  L.push('## 需要手工搬的')
  L.push('')
  const manual = (m.deps.link || []).filter((d) => d.needsManualCopy)
  if (manual.length === 0) L.push('（无）')
  else {
    L.push('这 ' + manual.length + ' 个 link 包没有 git remote，只能整目录拷：')
    L.push('')
    for (const d of manual) L.push(`- \`${d.name}\` ← \`${d.linkTarget}\``)
  }
  L.push('')
  if (m.credentials && m.credentials.exists) {
    L.push('## 凭据')
    L.push('')
    L.push(`\`.credentials.yaml\`（${m.credentials.bytes} 字节 / ${m.credentials.lines} 行）**必须手工拷贝**。`)
    L.push('本工具只记存在与大小，不读内容、不写进任何归档。')
    L.push('')
  }
  L.push('## 明确不带的（都有理由）')
  L.push('')
  for (const n of m.neverCopy || []) L.push(`- \`${n.name}\` —— ${n.why}`)
  L.push('')
  return L.join('\n')
}

// ── verify / import ─────────────────────────────────────

function loadManifest(from) {
  const p = fs.statSync(from).isDirectory() ? path.join(from, 'manifest.json') : from
  if (!fs.existsSync(p)) throw new Error(`找不到清单: ${p}`)
  return { manifest: JSON.parse(fs.readFileSync(p, 'utf8')), dir: path.dirname(p) }
}

export function runVerify(args = {}) {
  if (!args.from) throw new Error('需要 from（清单目录或 manifest.json）')
  const { manifest } = loadManifest(args.from)
  const env = detectEnvRoots({
    dshHome: args.dshHome,
    aipgrmRoot: args.aipgrmRoot,
  })
  // 必须传**完整的 env**：verify 里要把 %USERPROFILE% / %AIPGRM_ROOT% 等
  // 全部占位符还原成绝对路径。早先只传了 dshHome 与 profileName，
  // 结果 %USERPROFILE% 还不了原，一律报「缺失」（实测）。
  const report = verifyManifest(manifest, {
    ...env,
    profileName: args.profileName || manifest.from?.profileName || 'next',
  })
  return { ...report, text: renderVerify(report) }
}

export function runImport(args = {}) {
  if (!args.from) throw new Error('需要 from（清单目录或 manifest.json）')
  const { manifest, dir } = loadManifest(args.from)

  const env = detectEnvRoots({
    dshHome: args.dshHome,
    aipgrmRoot: args.aipgrmRoot,
  })
  const profileName = args.profileName || manifest.from?.profileName || 'next'
  const profileDir = path.join(env.dshHome, 'profiles', profileName)

  const steps = []

  // 1) 从 snapshots/ 读回配置
  const snapDir = path.join(dir, 'snapshots')
  const configs = {}
  const rootFiles = {}
  if (fs.existsSync(snapDir)) {
    for (const name of fs.readdirSync(snapDir)) {
      const full = path.join(snapDir, name)
      if (!fs.statSync(full).isFile()) continue
      const text = fs.readFileSync(full, 'utf8')
      if (PROFILE_FILES.includes(name)) configs[name] = { text, bytes: Buffer.byteLength(text) }
      else if ((manifest.rootFiles || []).includes(name)) rootFiles[name] = { text, bytes: Buffer.byteLength(text) }
    }
  }
  steps.push({ step: 'read-snapshots', configs: Object.keys(configs).length, rootFiles: Object.keys(rootFiles).length })

  // 2) 落 profile 配置
  const profileResults = restoreProfile(profileDir, configs)
  steps.push({ step: 'restore-profile', results: profileResults })

  // 3) 落根散文件
  const rootResults = restoreRootFiles(env.dshHome, rootFiles)
  steps.push({ step: 'restore-root', results: rootResults })

  // 4) 重写路径（换盘）
  let rewrites = []
  if (args.aipgrmRoot) {
    rewrites = rewriteAll(manifest, args.aipgrmRoot, profileDir, env.dshHome)
    steps.push({ step: 'rewrite-paths', newRoot: args.aipgrmRoot, rewrites })
  } else {
    steps.push({ step: 'rewrite-paths', skipped: '未提供 aipgrmRoot，路径保持清单原值' })
  }

  // 5) 补 junction
  // path 要还原成绝对路径；target 保留原样（可能是相对路径，由 ensureJunctions 按 profileDir 解析）
  const junctions = (manifest.junctions || []).map((j) => ({
    rel: (j.path || '').replace(/^%[A-Z_]+%[\\/]/, '').replace(/^.*?node_modules[\\/]/, ''),
    target: j.target || '',
    path: fromPlaceholder(j.path || '', env),
  }))
  const jResults = ensureJunctions(profileDir, junctions)
  steps.push({ step: 'junctions', results: jResults })

  return {
    ok: true,
    profileDir,
    steps,
    next: [
      '手工拷 .credentials.yaml（本工具不碰）',
      '重启 DSH',
      'migrate_verify 核对',
    ],
  }
}

// ── pack ────────────────────────────────────────────────

export function runPack(args = {}) {
  const roots = Array.isArray(args.roots) ? args.roots : (args.root ? [args.root] : [])
  if (roots.length === 0) throw new Error('需要 root 或 roots（工作区路径）')

  const out = args.out || path.join(process.env.USERPROFILE || '.', 'dsh-migrate', `workspace-${nowStamp()}`)
  fs.mkdirSync(out, { recursive: true })

  const plans = []
  const written = []

  for (const root of roots) {
    const plan = planWorkspace(root, {
      maxFileMB: args.maxFileMB ?? 4,
      includeGit: args.includeGit === true,
    })
    const destDir = path.join(out, plan.name || 'workspace')
    fs.mkdirSync(destDir, { recursive: true })
    const { copied, failed } = copyWorkspace(plan, destDir)

    const perish = renderPerishable(plan)
    fs.writeFileSync(path.join(destDir, 'PERISHABLE.md'), perish, 'utf8')

    plans.push({
      root: plan.root,
      name: plan.name,
      keepMB: plan.keepMB,
      keepFiles: plan.keep.length,
      skippedMB: plan.skipMB,
      skippedDirs: Object.keys(plan.skippedDirs).length,
      bigFiles: plan.bigFiles.length,
      secrets: plan.secrets.length,
      copied,
      failed: failed.length,
    })
    written.push(destDir)
  }

  const totalMB = +(dirSize(out) / 1048576).toFixed(1)

  // 清单
  const packManifest = {
    schema: 'workspace-pack/1.1',
    tool: { name, version: PKG_VERSION },
    packedAt: nowIso(),
    out,
    plans,
    totalMB,
  }
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(packManifest, null, 2), 'utf8')

  return { out, plans, totalMB, manifest: packManifest }
}

/** 打包 + 归档（可选） */
export function runPackArchive(args = {}) {
  const packed = runPack(args)
  if (args.archive === false) return { ...packed, archive: null }

  const target = args.archivePath || path.join(packed.out, '..', `${path.basename(packed.out)}.7z`)
  const a = archiveDir(packed.out, target, { sevenZip: args.sevenZip, level: args.level ?? 9 })
  let audit = null
  if (a.ok) {
    const t = testArchive(target, { sevenZip: args.sevenZip })
    const list = listArchive(target, { sevenZip: args.sevenZip })
    audit = { test: t.ok, audit: auditArchiveContents(list.files), fileCount: list.files.length }
  }
  return { ...packed, archive: { ...a, audit } }
}

// ── doctor ──────────────────────────────────────────────

/**
 * 搬家前置体检：DSH_HOME 多大、哪些可丢、7z 在不在、多少个 link 需手搬、凭据在不在。
 * 不写盘。
 */
export function runDoctor(args = {}) {
  const env = detectEnvRoots({ dshHome: args.dshHome })
  if (!env.dshHome || !fs.existsSync(env.dshHome)) {
    throw new Error(`DSH_HOME 不存在: ${env.dshHome}`)
  }

  const top = []
  for (const e of fs.readdirSync(env.dshHome, { withFileTypes: true })) {
    if (!e.isDirectory()) continue
    const full = path.join(env.dshHome, e.name)
    top.push({ name: e.name, mb: +(dirSize(full) / 1048576).toFixed(1) })
  }
  top.sort((x, y) => y.mb - x.mb)
  const totalMB = +(top.reduce((s, t) => s + t.mb, 0)).toFixed(1)

  const profileName = args.profileName || detectProfileName(env.dshHome)
  const profileDir = path.join(env.dshHome, 'profiles', profileName)
  let deps = null
  if (fs.existsSync(profileDir)) {
    try { deps = inspectDeps(profileDir) } catch { }
  }

  const z = find7z()
  const cred = inspectCredentials(env.dshHome)

  const lines = [
    `DSH_HOME ${env.dshHome}`,
    `总计 ${totalMB} MB`,
    '',
    '占用最大的目录：',
    ...top.slice(0, 8).map((t) => `  ${t.name.padEnd(24)} ${String(t.mb).padStart(8)} MB`),
    '',
  ]
  if (deps) {
    lines.push(`依赖：npm ${deps.stats.npm} / link ${deps.stats.link} / bundle ${deps.stats.bundles}`)
    lines.push(`  有 git remote 的 link：${deps.stats.linkWithGit}（能 clone）`)
    lines.push(`  需手工搬的 link：${deps.stats.linkManual}`)
  }
  lines.push(`7z：${z ? `${z.exe}（${z.source}）` : '未找到（归档功能会跳过）'}`)
  lines.push(`凭据：${cred.exists ? `${cred.bytes} 字节，需手工搬` : '未发现'}`)

  return {
    text: lines.join('\n'),
    totalMB,
    top: top.slice(0, 12),
    deps: deps?.stats || null,
    sevenZip: z,
    credentials: { exists: cred.exists, bytes: cred.bytes },
  }
}

// ── 工具定义 ─────────────────────────────────────────────

const S = { type: 'object', additionalProperties: false, properties: {} }

function toolExport() {
  return {
    name: 'migrate_export',
    description:
      '把当前这台机器的 DSH 状态导出成迁移清单（manifest.json + 配置快照），用于换电脑。'
      + '关键判断：导出清单而不是打包 —— DSH_HOME 通常好几 GB，但真正必须搬的配置只有一两百 KB。'
      + '只认磁盘事实：逐个探测 link 包的 git remote、抓配置里的绝对路径、清点技能与预设。'
      + '凭据文件只记存在与大小，不读内容。'
      + '当用户说「换电脑怎么部署」「导出插件清单」「备份 DSH 环境」「迁移准备」时使用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        out: { type: 'string', description: '输出目录。默认 %USERPROFILE%\\dsh-migrate\\<时间戳>' },
        dshHome: { type: 'string', description: 'DSH 数据目录。默认读 DSH_HOME 或 %USERPROFILE%\\.dsh' },
        profileName: { type: 'string', description: 'profile 名。默认读 desktop-next.json 的 active' },
        aipgrmRoot: { type: 'string', description: 'AI PGRM 工作区根（用于占位符化）。默认自动推断' },
      },
    },
    async execute(a) {
      const r = runExport(a || {})
      const s = r.manifest.stats
      return {
        text: [
          `导出完成 → ${r.out}`,
          `总体积 ${(r.totalBytes / 1024).toFixed(1)} KB`,
          '',
          `npm ${s.npm} / link ${s.link}（${s.linkWithGit} 可 clone，${s.linkManual} 需手搬）`,
          `bundle ${s.bundles} / junction ${s.junctions}`,
          `绝对路径 ${s.absolutePaths}（${s.missingPaths} 条当前不存在）`,
          `技能 ${s.skills} / 预设 ${s.presets}`,
          s.credentialsBytes ? `\n凭据 ${s.credentialsBytes} 字节，必须手工搬` : '',
        ].filter(Boolean).join('\n'),
        json: JSON.stringify({ out: r.out, totalBytes: r.totalBytes, stats: s }),
      }
    },
    presentCall: () => ({ card: 'generic', title: '导出 DSH 迁移清单', kind: 'write' }),
    isConcurrencySafe: () => false,
  }
}

function toolVerify() {
  return {
    name: 'migrate_verify',
    description:
      '按迁移清单核对当前机器：配置快照是否落齐、npm 包版本、link 源目录、配置里的绝对路径、'
      + '技能、预设、junction、凭据是否手工搬过。每项给出「现状 + 怎么补」。'
      + '换机后跑这一条就知道还缺什么。当用户说「核对迁移」「还差什么」「新机装好了检查一下」时使用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['from'],
      properties: {
        from: { type: 'string', description: '清单目录或 manifest.json 路径' },
        dshHome: { type: 'string' },
        profileName: { type: 'string' },
        aipgrmRoot: { type: 'string' },
      },
    },
    async execute(a) {
      const r = runVerify(a || {})
      return {
        text: r.text,
        json: JSON.stringify({ ok: r.ok, summary: r.summary }),
      }
    },
    presentCall: () => ({ card: 'generic', title: '核对 DSH 迁移', kind: 'read' }),
    isConcurrencySafe: () => true,
  }
}

function toolImport() {
  return {
    name: 'migrate_import',
    description:
      '按迁移清单把配置落回当前机器：先给已有文件打 .bak-migrate-<时间戳>，再覆盖；'
      + '按 aipgrmRoot 重写 link: 与配置里的绝对路径（只改清单里出现过的旧根，不做全局替换）；'
      + '补 junction。凭据不碰，只提醒手工拷。'
      + '当用户说「在新机还原」「按清单装回去」时使用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['from'],
      properties: {
        from: { type: 'string', description: '清单目录或 manifest.json 路径' },
        dshHome: { type: 'string' },
        profileName: { type: 'string' },
        aipgrmRoot: { type: 'string', description: '新机的 AI PGRM 根。换了盘必传，否则 link 全断' },
      },
    },
    async execute(a) {
      const r = runImport(a || {})
      const rewrite = r.steps.find((s) => s.step === 'rewrite-paths')
      const hits = rewrite?.rewrites
        ? rewrite.rewrites.reduce((s, x) => s + (x.hits || 0), 0)
        : 0
      return {
        text: [
          `导入到 ${r.profileDir}`,
          `配置 ${r.steps.find((s) => s.step === 'restore-profile')?.results?.length || 0} 个`,
          `根散文件 ${r.steps.find((s) => s.step === 'restore-root')?.results?.length || 0} 个`,
          rewrite?.rewrites ? `路径重写 ${hits} 处（新根 ${rewrite.newRoot}）` : rewrite?.skipped || '',
          '',
          '下一步：',
          ...r.next.map((n, i) => `  ${i + 1}. ${n}`),
        ].filter(Boolean).join('\n'),
        json: JSON.stringify({ ok: r.ok, profileDir: r.profileDir, steps: r.steps }),
      }
    },
    presentCall: () => ({ card: 'generic', title: '还原 DSH 迁移', kind: 'write' }),
    isConcurrencySafe: () => false,
  }
}

function toolPack() {
  return {
    name: 'migrate_pack',
    description:
      '工作区源码打包：排除 node_modules / .git / 构建产物 / 缓存 / 日志 / 凭据，只带该带的。'
      + '每个工作区产一份 PERISHABLE.md，说明哪些被排除、怎么重建 —— 半年后这份文件比包本身有用。'
      + '可选 7z 归档并验证完整性、检查归档里有没有混进不该带的东西。'
      + '当用户说「打包工作区」「把项目带走」「压缩一下源码」时使用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        root: { type: 'string', description: '单个工作区路径' },
        roots: { type: 'array', items: { type: 'string' }, description: '多个工作区路径' },
        out: { type: 'string', description: '输出目录' },
        maxFileMB: { type: 'number', description: '单文件阈值，超过只记录不打包。默认 4' },
        includeGit: { type: 'boolean', description: '是否连 .git 一起打包。默认 false' },
        archive: { type: 'boolean', description: '是否打 7z。默认 true' },
        archivePath: { type: 'string', description: '7z 输出路径' },
        sevenZip: { type: 'string', description: '7z 可执行文件路径。默认自动探测' },
        level: { type: 'number', description: '压缩级别 0-9。默认 9' },
      },
    },
    async execute(a) {
      const r = runPackArchive(a || {})
      const lines = [`打包到 ${r.out}`, `合计 ${r.totalMB} MB`, '']
      for (const p of r.plans) {
        lines.push(`${p.name}: ${p.keepMB} MB / ${p.keepFiles} 文件（排除 ${p.skippedMB} MB / ${p.skippedDirs} 目录）`)
        if (p.secrets) lines.push(`  排除疑似凭据 ${p.secrets} 个`)
        if (p.failed) lines.push(`  拷失败 ${p.failed} 个`)
      }
      if (r.archive) {
        lines.push('')
        if (r.archive.ok) {
          lines.push(`7z ${(r.archive.bytes / 1048576).toFixed(1)} MB`)
          if (r.archive.audit) {
            lines.push(`完整性：${r.archive.audit.test ? 'OK' : '失败'}`)
            lines.push(`归档内容检查：${r.archive.audit.audit.ok ? '干净' : `${r.archive.audit.audit.bad.length} 处不该带的`}`)
          }
        } else {
          lines.push(`7z 未执行：${r.archive.error}`)
        }
      }
      return { text: lines.join('\n'), json: JSON.stringify({ out: r.out, plans: r.plans, archive: r.archive ? { ok: r.archive.ok, bytes: r.archive.bytes } : null }) }
    },
    presentCall: () => ({ card: 'generic', title: '打包工作区', kind: 'write' }),
    isConcurrencySafe: () => false,
  }
}

function toolDoctor() {
  return {
    name: 'migrate_doctor',
    description:
      '体检搬家前置条件：DSH_HOME 有多大、哪些是可丢弃的、7z 在不在、'
      + 'link 包有多少没有 git remote、凭据文件在不在。不写盘。'
      + '当用户问「搬家要准备什么」「能不能搬」「先看看状况」时使用。',
    parameters: { type: 'object', additionalProperties: false, properties: { dshHome: { type: 'string' } } },
    async execute(a) {
      const r = runDoctor(a || {})
      return {
        text: r.text,
        json: JSON.stringify({
          totalMB: r.totalMB, top: r.top, deps: r.deps,
          sevenZip: r.sevenZip, credentials: r.credentials,
        }),
      }
    },
    presentCall: () => ({ card: 'generic', title: '搬家前置体检', kind: 'read' }),
    isConcurrencySafe: () => true,
  }
}

// ── 插件入口 ─────────────────────────────────────────────

export function apply(ctx, rawConfig = {}) {
  const config = {
    tools: true,
    ...rawConfig,
  }

  if (config.tools) {
    ctx.inject(['tools'], (tctx) => {
      for (const make of [toolExport, toolVerify, toolImport, toolPack, toolDoctor]) {
        tctx.effect(() => {
          try {
            return tctx.tools.register(make())
          } catch {
            return () => {}
          }
        })
      }
    })
  }
}
