/**
 * verify.mjs —— 校验
 *
 * 校验的价值在于「换机后能独立跑一遍，告诉你还缺什么」。
 * 所以每条都要给：判据、实际值、期望值、怎么补。
 *
 * 已知会踩的坑都在这：
 *   · skill 文档的数字会过时（写 33 实际 35）→ 以清单为准，不信文档
 *   · roots.json 是 { paths: {...} } 不是数组 → 按已知字段取
 *   · junction 不在 dependencies 里 → 单独查
 *   · @local/* 但不在 dependencies 的包会以 junction 形式存在
 */

import fs from 'node:fs'
import path from 'node:path'
import { fromPlaceholder } from './paths.mjs'

function exists(p) {
  try { fs.accessSync(p); return true } catch { return false }
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null }
}

/** 一条检查结果 */
function check({ id, ok, severity, title, detail, fix }) {
  return { id, ok, severity: ok ? 'pass' : severity, title, detail, fix }
}

/**
 * 把清单里的路径换成当前机器的绝对路径。
 *
 * 清单里存的是占位符（%DSH_HOME%\...），不还原就 existsSync 永远为假 ——
 * 这是最容易漏的一步：导出时占位符化是对的，校验时忘了反解就变成"全缺失"。
 */
function resolve(p, env) {
  if (!p) return p
  return fromPlaceholder(String(p), env)
}

export function verify(manifest, env) {
  const results = []
  const profileDir = path.join(env.dshHome, 'profiles', env.profileName)

  // ── 1. 快照文件是否都落下来了
  for (const name of Object.keys(manifest.snapshots || {})) {
    const p = path.join(profileDir, name)
    results.push(check({
      id: `snapshot:${name}`,
      ok: exists(p),
      severity: 'block',
      title: `配置快照 ${name}`,
      detail: p,
      fix: `把清单里 snapshots/${name} 拷到 ${profileDir}`,
    }))
  }

  // ── 2. npm 包版本
  const nm = path.join(profileDir, 'node_modules')
  for (const d of manifest.deps?.npm || []) {
    const pj = path.join(nm, d.name, 'package.json')
    if (!exists(pj)) {
      results.push(check({
        id: `npm:${d.name}`, ok: false, severity: 'block',
        title: `npm 包未安装 ${d.name}`,
        detail: `期望 ${d.spec}`,
        fix: 'cd <profile> && pnpm install',
      }))
      continue
    }
    const got = readJson(pj)?.version || '?'
    // ^0.3.62 这类范围：只比前缀，不假装能精确判断
    const want = String(d.spec)
    const ok = got === want || want.replace(/^[\^~]/, '') === got ||
      (want.startsWith('^') && got.startsWith(want.slice(1).split('.').slice(0, 2).join('.')))
    results.push(check({
      id: `npm:${d.name}`, ok, severity: 'warn',
      title: `npm 包 ${d.name}`,
      detail: `期望 ${want} / 实际 ${got}`,
      fix: ok ? null : `pnpm install 或指定版本 ${want}`,
    }))
  }

  // ── 3. link 源目录（清单里是占位符，先还原成当前机器的绝对路径）
  for (const d of manifest.deps?.link || []) {
    const target = resolve(d.linkTarget, env)
    if (exists(target)) {
      results.push(check({ id: `link:${d.name}`, ok: true, title: `link ${d.name}`, detail: target }))
      continue
    }
    const how = d.git
      ? `git clone ${d.git} "${target}"`
      : '没有 git remote，必须手工搬目录'
    results.push(check({
      id: `link:${d.name}`, ok: false, severity: 'block',
      title: `link 源缺失 ${d.name}`,
      detail: d.needsManualCopy ? `${target}（需手工搬）` : target,
      fix: how,
    }))
  }

  // ── 4. 绝对路径（配置里硬编码的那些）
  for (const p of manifest.absolutePaths || []) {
    const val = resolve(p.value || p, env)
    results.push(check({
      id: `path:${val}`, ok: exists(val), severity: 'block',
      title: '配置里的绝对路径',
      detail: val,
      fix: exists(val) ? null : '该路径不存在：换盘后用 migrate_import 传 aipgrmRoot 重写，或把对应软件装到同一位置',
    }))
  }

  // ── 5. 技能
  const skillsDir = path.join(env.dshHome, 'skills')
  for (const s of manifest.skills?.local || []) {
    const p = path.join(skillsDir, s.name)
    results.push(check({
      id: `skill:${s.name}`, ok: exists(p), severity: 'block',
      title: `技能 ${s.name}`,
      detail: p,
      fix: exists(p) ? null : '把 skills 目录整体拷回',
    }))
  }
  for (const r of manifest.skills?.externalRoots || []) {
    const p = resolve(r.path || r, env)
    results.push(check({
      id: `skillroot:${r.name || p}`, ok: exists(p), severity: 'warn',
      title: `外部技能根 ${r.name || ''}`.trim(),
      detail: p,
      fix: exists(p) ? null : '该目录不存在；在 skills-manager/roots.json 里改路径',
    }))
  }

  // ── 6. 预设
  const presetDir = path.join(env.dshHome, '.agent-presets')
  for (const p of manifest.presets || []) {
    const full = path.join(presetDir, p.name)
    results.push(check({
      id: `preset:${p.name}`, ok: exists(full), severity: 'block',
      title: `预设 ${p.name}`,
      detail: full,
      fix: exists(full) ? null : '把 .agent-presets 目录整体拷回',
    }))
  }

  // ── 7. junction（不在 dependencies 里的本地包）
  //
  // 注意：junction 的 target 可能是**相对路径**（..\..\..\..\plugin-forge-preset），
  // 那样 exists 要相对于 junction 自己所在目录解析，不能当成绝对路径查。
  for (const j of manifest.junctions || []) {
    const full = resolve(j.path, env)
    let isLink = false
    try { isLink = fs.lstatSync(full).isSymbolicLink() } catch { }

    const rawTarget = j.target || ''
    const targetAbs = /^[A-Za-z]:[\\/]/.test(rawTarget)
      ? resolve(rawTarget, env)
      : path.resolve(path.dirname(full), rawTarget)   // 相对 → 相对 junction 的父目录

    const ok = exists(full) && isLink && (!targetAbs || exists(targetAbs))
    results.push(check({
      id: `junction:${j.rel || full}`,
      ok,
      severity: 'warn',
      title: `junction ${j.rel || j.name || path.basename(full)}`,
      detail: `${full} → ${rawTarget}`,
      fix: ok ? null : `New-Item -ItemType Junction -Path "${full}" -Target "${targetAbs || rawTarget}"`,
    }))
  }

  // ── 8. 凭据：只提醒，不校验内容
  if (manifest.credentials?.exists) {
    const p = path.join(env.dshHome, '.credentials.yaml')
    results.push(check({
      id: 'credentials', ok: exists(p), severity: 'warn',
      title: '凭据文件（必须手工搬）',
      detail: p,
      fix: exists(p) ? null : '.credentials.yaml 含真实令牌，本工具不碰。请手工拷贝。',
    }))
  }

  const block = results.filter((r) => !r.ok && r.severity === 'block')
  const warn = results.filter((r) => !r.ok && r.severity === 'warn')
  return {
    ok: block.length === 0,
    results,
    summary: {
      total: results.length,
      pass: results.filter((r) => r.ok).length,
      block: block.length,
      warn: warn.length,
    },
  }
}

/** 渲染成人类可读文本 */
export function renderVerify(report) {
  const L = []
  L.push(`检查 ${report.summary.total} 项：通过 ${report.summary.pass} / 阻断 ${report.summary.block} / 提示 ${report.summary.warn}`)
  L.push('')

  const blocks = report.results.filter((r) => !r.ok && r.severity === 'block')
  const warns = report.results.filter((r) => !r.ok && r.severity === 'warn')

  if (blocks.length) {
    L.push('## 必须先补的')
    L.push('')
    for (const b of blocks) {
      L.push(`- **${b.title}**`)
      if (b.detail) L.push(`  - 现状：\`${b.detail}\``)
      if (b.fix) L.push(`  - 怎么补：${b.fix}`)
    }
    L.push('')
  }

  if (warns.length) {
    L.push('## 值得看一眼的')
    L.push('')
    for (const w of warns) {
      L.push(`- ${w.title}`)
      if (w.detail) L.push(`  - \`${w.detail}\``)
      if (w.fix) L.push(`  - ${w.fix}`)
    }
    L.push('')
  }

  if (report.ok && warns.length === 0) {
    L.push('全部对得上。')
  }
  return L.join('\n')
}
