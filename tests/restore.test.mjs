/**
 * 测试：路径重写（换盘）
 *
 * 这块是本项目最容易写错的地方。三条实测教训全部锁死成测试：
 *   1. 全局替换会拼出 E:/AI PGRMC:/Users/... 这种垃圾
 *   2. YAML 折行断点整段匹配打不中
 *   3. JSON 里反斜杠多一层
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rewriteRoots, deriveOldRoots, backupIfExists } from '../lib/restore.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const OLD = ['G:\\AI PGRM']
const NEW = 'E:\\AI PGRM'

test('单反斜杠形态被替换', () => {
  const r = rewriteRoots('p: "G:\\AI PGRM\\DSH"', OLD, NEW)
  assert.equal(r.hits, 1)
  assert.match(r.text, /E:\\AI PGRM\\DSH/)
  assert.doesNotMatch(r.text, /G:\\AI PGRM/)
})

test('双反斜杠（YAML/JSON 转义）形态被替换', () => {
  const r = rewriteRoots('p: "G:\\\\AI PGRM\\\\DSH"', OLD, NEW)
  assert.ok(r.hits >= 1)
  assert.match(r.text, /E:\\\\AI PGRM/)
})

test('正斜杠形态被替换', () => {
  const r = rewriteRoots('"link:G:/AI PGRM/DSH/x"', OLD, NEW)
  assert.ok(r.hits >= 1)
  assert.match(r.text, /link:E:\/AI PGRM\/DSH\/x/)
})

test('不产生重复拼接（关键的回归）', () => {
  // 曾经的做法是「任何 X:\AI PGRM → 新根」，对已经改过的值再拼一次
  const r = rewriteRoots('a: "G:\\AI PGRM\\x"\nb: "C:\\Users\\me"', OLD, NEW)
  assert.doesNotMatch(r.text, /E:\\AI PGRMC:/, '不该把 C: 拼到 E: 后面')
  assert.doesNotMatch(r.text, /E:\\AI PGRM.*E:\\AI PGRM/, '不该重复替换')
  assert.match(r.text, /C:\\Users\\me/, '无关路径要原样留着')
})

test('YAML 折行断点：只换驱动器前缀', () => {
  // 文件里真实的样子：`- "G:\\AI` ⏎ `  PGRM\\..."`，整段匹配打不中
  const input = '- "G:\\\\AI\n  PGRM\\\\plugn\\\\x"\n'
  const r = rewriteRoots(input, OLD, NEW)
  assert.match(r.text, /E:\\\\AI/, '驱动器应改成 E:')
  assert.match(r.text, /PGRM\\\\plugn/, '后半段应留着（折行后的正文不属于前缀）')
  assert.doesNotMatch(r.text, /G:\\\\AI/, '不该残留 G:')
})

test('newRoot 为空时不动', () => {
  const input = 'p: "G:\\AI PGRM\\x"'
  const r = rewriteRoots(input, OLD, '')
  assert.equal(r.hits, 0)
  assert.equal(r.text, input)
})

test('多个旧根都处理', () => {
  const r = rewriteRoots('a: "G:\\AI PGRM\\x"\nb: "H:\\AI PGRM2\\y"',
    ['G:\\AI PGRM', 'H:\\AI PGRM2'], 'E:\\AI PGRM')
  assert.match(r.text, /E:\\AI PGRM\\x/)
  // H:\AI PGRM2 → E:\AI PGRM2（同样的前缀替换逻辑）
  assert.doesNotMatch(r.text, /H:\\AI PGRM2/)
})

test('换驱动器时不碰用户名路径', () => {
  const r = rewriteRoots('"link:C:/Users/me/.dsh/p"', OLD, NEW)
  assert.equal(r.hits, 0, 'C: 盘的用户路径不该被改')
  assert.match(r.text, /C:\/Users\/me/)
})

// ── deriveOldRoots ──

test('从清单里推旧根', () => {
  const manifest = {
    absolutePaths: [{ value: 'G:\\AI PGRM\\plugn\\x.cmd' }],
    deps: { link: [{ linkTarget: 'G:\\AI PGRM\\DSH\\plugins\\a' }] },
    skills: { externalRoots: [{ path: 'G:\\AI PGRM\\skills' }] },
  }
  const roots = deriveOldRoots(manifest)
  assert.deepEqual(roots, ['G:\\AI PGRM'])
})

test('多个不同旧根都推出来', () => {
  const manifest = {
    absolutePaths: [{ value: 'G:\\AI PGRM\\x' }],
    deps: { link: [{ linkTarget: 'H:\\AI PGRM\\y' }] },
  }
  const roots = deriveOldRoots(manifest)
  assert.equal(roots.length, 2)
})

test('清单里没有 AI PGRM 就推不出根', () => {
  const roots = deriveOldRoots({ absolutePaths: [{ value: 'C:\\Users\\me\\x' }] })
  assert.deepEqual(roots, [])
})

// ── backupIfExists ──

test('备份已有文件并保留原内容', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-bak-'))
  const f = path.join(d, 'x.yml')
  fs.writeFileSync(f, 'original', 'utf8')

  const bak = backupIfExists(f, 'test')
  assert.ok(bak, '应返回备份路径')
  assert.ok(fs.existsSync(bak))
  assert.equal(fs.readFileSync(bak, 'utf8'), 'original')
})

test('文件不存在时不备份', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-bak2-'))
  const bak = backupIfExists(path.join(d, 'nope.yml'), 'test')
  assert.equal(bak, null)
})

// ── junction 相对路径解析 ──

test('junction 相对 target 以 junction 自身目录为基准', () => {
  // 真实案例：<profile>\node_modules\@local\dsh-plugin-forge-preset
  //          → ..\..\..\..\plugin-forge-preset
  //          从 node_modules\@local\ 退 4 层正好是 <DSH_HOME>
  const profileDir = 'C:\\Users\\X\\.dsh\\profiles\\next'
  const linkPath = profileDir + '\\node_modules\\@local\\dsh-plugin-forge-preset'
  const target = '..\\..\\..\\..\\plugin-forge-preset'

  const resolved = path.resolve(path.dirname(linkPath), target)
  assert.equal(resolved, 'C:\\Users\\X\\.dsh\\plugin-forge-preset')

  // 用 profileDir 当基准会少退一层 —— 这是实测踩过的错
  const wrong = path.resolve(profileDir, target)
  assert.notEqual(wrong, resolved)
})

test('junction 绝对 target 不被重解析', () => {
  const linkPath = 'C:\\a\\node_modules\\pkg'
  const target = 'G:\\AI PGRM\\DSH\\plugins\\x'
  const resolved = /^[A-Za-z]:[\\/]/.test(target) ? target : path.resolve(path.dirname(linkPath), target)
  assert.equal(resolved, target)
})
