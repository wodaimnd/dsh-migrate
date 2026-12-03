/**
 * 测试：工作区打包规则
 *
 * 核心判据：该排除的一定排除（否则包体积失控），该留的一定留（否则源码丢了）。
 * 这批测试用真实目录结构验证，不是 mock。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  planWorkspace, renderPerishable, copyWorkspace,
  HARD_SKIP_DIRS, HARD_SKIP_FILES,
} from '../lib/workspace.mjs'

function mk(files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wsp-'))
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(d, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
  return d
}

test('node_modules / .git / 构建产物被排除', () => {
  const d = mk({
    'src/a.js': 'code',
    'node_modules/lib/index.js': 'dep',
    '.git/config': 'gitconfig',
    'dist/bundle.js': 'built',
    'obj/x.o': 'object',
    'bin/x.exe': 'binary',
  })
  const p = planWorkspace(d)
  const kept = p.keep.map((k) => k.rel.replace(/\\/g, '/'))
  assert.deepEqual(kept, ['src/a.js'])
  assert.ok(Object.keys(p.skippedDirs).length >= 4)
})

test('.probe 被排除（本机实测这一个就 1.2 GB）', () => {
  const d = mk({ 'src/a.js': 'x', '.probe/big.bin': 'y'.repeat(1000) })
  const p = planWorkspace(d)
  assert.ok(p.skippedDirs['.probe'], '.probe 应在排除列表')
  assert.deepEqual(p.keep.map((k) => k.rel.replace(/\\/g, '/')), ['src/a.js'])
})

test('日志与备份文件被排除', () => {
  const d = mk({
    'src/a.js': 'x',
    'run.log': 'log',
    'x.bak-20261127': 'bak',
    'y.orig': 'orig',
    '.credentials.yaml': 'secret: xxx',
  })
  const p = planWorkspace(d)
  assert.deepEqual(p.keep.map((k) => k.rel.replace(/\\/g, '/')), ['src/a.js'])
})

test('凭据文件被单独报出来，不静默丢弃', () => {
  const d = mk({
    'src/a.js': 'x',
    '.credentials.yaml': 'token: abc',
    'sub/id_rsa': 'key',
  })
  const p = planWorkspace(d)
  assert.ok(p.secrets.length >= 1, '应记录被排除的凭据文件')
  assert.ok(p.secrets.some((s) => s.rel.includes('credential')))
})

test('源码与文档保留', () => {
  const d = mk({
    'src/a.js': 'x',
    'README.md': 'doc',
    'cfg/x.yml': 'cfg',
    'icon.png': 'png',
  })
  const p = planWorkspace(d)
  const kept = p.keep.map((k) => k.rel.replace(/\\/g, '/')).sort()
  assert.deepEqual(kept, ['README.md', 'cfg/x.yml', 'icon.png', 'src/a.js'])
})

test('大文件按阈值排除并单独记录', () => {
  const d = mk({
    'src/a.js': 'x',
    'big/blob.bin': 'z'.repeat(2048),
  })
  const p = planWorkspace(d, { maxFileMB: 0.001 })  // 1 KB 阈值
  assert.ok(p.bigFiles.length >= 1, '应记录超大文件')
  assert.ok(!p.keep.some((k) => k.rel.includes('blob')))
})

test('includeGit 时 .git 保留', () => {
  const d = mk({ 'src/a.js': 'x', '.git/config': 'g' })
  const p = planWorkspace(d, { includeGit: true })
  assert.ok(p.keep.some((k) => k.rel.includes('.git')))
})

test('统计字段自洽', () => {
  const d = mk({ 'src/a.js': 'x'.repeat(100), 'node_modules/x/y.js': 'y'.repeat(2000) })
  const p = planWorkspace(d)
  assert.ok(p.keepMB >= 0)
  assert.ok(p.skipMB >= 0)
  assert.ok(p.totalMB >= p.keepMB)
  assert.equal(p.keep.length, 1)
})

test('扩展名分布统计正确', () => {
  const d = mk({ 'a.js': 'x', 'b.js': 'y', 'c.md': 'z' })
  const p = planWorkspace(d)
  const js = p.byExt.find((e) => e.ext === '.js')
  assert.equal(js.count, 2)
})

test('工作区不存在时抛明确错误', () => {
  assert.throws(() => planWorkspace('Z:\\nope\\nope'), /工作区不存在/)
})

// ── PERISHABLE.md ──

test('PERISHABLE 说明哪些被排除、怎么重建', () => {
  const d = mk({
    'src/a.js': 'x',
    'node_modules/lib/x.js': 'y',
    '.probe/big.bin': 'z',
  })
  const p = planWorkspace(d)
  const md = renderPerishable(p)
  assert.match(md, /哪些东西能扔/)
  assert.match(md, /node_modules/)
  assert.match(md, /pnpm install/, '要写明怎么重建')
  assert.match(md, /\.probe/)
  assert.match(md, /直接删/, '.probe 要说明可直接删')
})

test('PERISHABLE 不含凭据内容', () => {
  const d = mk({ 'src/a.js': 'x', '.credentials.yaml': 'token: SUPER_SECRET' })
  const p = planWorkspace(d)
  const md = renderPerishable(p)
  assert.doesNotMatch(md, /SUPER_SECRET/, '绝不能把凭据内容写进文档')
})

// ── 拷贝 ──

test('copyWorkspace 保留相对路径结构', () => {
  const d = mk({ 'src/a/b/c.js': 'deep', 'README.md': 'r' })
  const p = planWorkspace(d)
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'wsp-dest-'))
  const r = copyWorkspace(p, dest)
  assert.equal(r.copied, 2)
  assert.ok(fs.existsSync(path.join(dest, 'src', 'a', 'b', 'c.js')))
  assert.ok(fs.existsSync(path.join(dest, 'README.md')))
})

test('排除规则表本身合理（防止手滑删规则）', () => {
  assert.ok('node_modules' in HARD_SKIP_DIRS)
  assert.ok('.git' in HARD_SKIP_DIRS)
  assert.ok('.probe' in HARD_SKIP_DIRS)
  assert.ok(HARD_SKIP_FILES.includes('.credentials.yaml'))
})
