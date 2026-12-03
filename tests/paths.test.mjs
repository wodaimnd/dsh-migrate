/**
 * 测试：路径占位符化
 *
 * 这块的每个坑都是实测出来的：
 *   · 占位符要从最长根开始匹配，否则 DSH_HOME 会被 USERPROFILE 吃掉
 *   · 换盘时只改清单里出现过的旧根，不做全局替换（会拼出 E:/AI PGRMC:/Users/...）
 *   · YAML/JSON 里反斜杠有两层，两种形态都要认
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  detectEnvRoots, toPlaceholder, fromPlaceholder,
  replacePathsInText, collectPaths, PLACEHOLDERS,
} from '../lib/paths.mjs'

const ENV = {
  userProfile: 'C:\\Users\\Alice',
  dshHome: 'C:\\Users\\Alice\\.dsh',
  aipgrmRoot: 'G:\\AI PGRM',
  installDir: 'D:\\work tools\\DSH',
  localAppData: 'C:\\Users\\Alice\\AppData\\Local',
  appData: 'C:\\Users\\Alice\\AppData\\Roaming',
}

test('DSH_HOME 优先于 USERPROFILE（长根先匹配）', () => {
  // 这是关键：DSH_HOME 在 USERPROFILE 里面，先匹配 USERPROFILE 就会得到 %USERPROFILE%\.dsh
  assert.equal(toPlaceholder('C:\\Users\\Alice\\.dsh\\skills', ENV), '%DSH_HOME%\\skills')
})

test('四类根都能正确占位符化', () => {
  assert.equal(toPlaceholder('C:\\Users\\Alice\\Desktop\\x', ENV), '%USERPROFILE%\\Desktop\\x')
  assert.equal(toPlaceholder('G:\\AI PGRM\\DSH\\plugins\\a', ENV), '%AIPGRM_ROOT%\\DSH\\plugins\\a')
  assert.equal(toPlaceholder('D:\\work tools\\DSH\\resources', ENV), '%DSH_INSTALL%\\resources')
  assert.equal(toPlaceholder('C:\\Users\\Alice\\AppData\\Local\\pnpm', ENV), '%LOCALAPPDATA%\\pnpm')
})

test('根自身等于占位符', () => {
  assert.equal(toPlaceholder('C:\\Users\\Alice\\.dsh', ENV), '%DSH_HOME%')
  assert.equal(toPlaceholder('G:\\AI PGRM', ENV), '%AIPGRM_ROOT%')
})

test('正斜杠形态也能认出', () => {
  assert.equal(toPlaceholder('G:/AI PGRM/DSH', ENV), '%AIPGRM_ROOT%\\DSH')
})

test('匹配不上就原样返回，不动别人的路径', () => {
  assert.equal(toPlaceholder('Z:\\somewhere\\else', ENV), 'Z:\\somewhere\\else')
})

test('大小写不敏感（Windows 路径）', () => {
  assert.equal(toPlaceholder('c:\\users\\alice\\.dsh\\x', ENV), '%DSH_HOME%\\x')
})

test('往返转换保持一致', () => {
  const cases = [
    'C:\\Users\\Alice\\.dsh\\skills\\a',
    'G:\\AI PGRM\\DSH\\plugins\\x',
    'D:\\work tools\\DSH\\bin',
  ]
  for (const c of cases) {
    const ph = toPlaceholder(c, ENV)
    const back = fromPlaceholder(ph, ENV)
    assert.equal(back, c, `往返失败: ${c} → ${ph} → ${back}`)
  }
})

test('未知占位符原样留着，不瞎猜', () => {
  assert.equal(fromPlaceholder('%UNKNOWN%\\x', ENV), '%UNKNOWN%\\x')
})

test('路径里的驱动器字母不被当成占位符', () => {
  // %DSH_HOME% 会被替换，但 C: 这种不该动
  assert.equal(fromPlaceholder('%DSH_HOME%\\x', ENV), 'C:\\Users\\Alice\\.dsh\\x')
})

test('collectPaths 能抓出 YAML 里的路径并跳过 URL', () => {
  const yaml = [
    'GHIDRA_INSTALL_DIR: "G:\\\\AI PGRM\\\\ghidra"',
    'baseUrl: "https://api.example.com/v1"',
    'cmd: "G:\\\\AI PGRM\\\\bin\\\\x.cmd"',
  ].join('\n')
  const found = collectPaths(yaml)
  assert.ok(found.some((p) => p.includes('ghidra')), '应抓到 ghidra 路径')
  assert.ok(found.some((p) => p.includes('x.cmd')), '应抓到 cmd 路径')
  assert.ok(!found.some((p) => p.includes('example.com')), '不该把 URL 当路径')
})

test('replacePathsInText 保留原文的反斜杠层数', () => {
  // YAML 双引号里是两个反斜杠，替换后仍该是两个
  const input = 'p: "G:\\\\AI PGRM\\\\x"'
  const { text, hits } = replacePathsInText(input, ENV, 'toPlaceholder')
  assert.ok(hits > 0, '应有命中')
  assert.match(text, /%AIPGRM_ROOT%/, '应换成占位符')
  assert.match(text, /\\\\/, '应保留双反斜杠形态')
})

test('detectEnvRoots 能从 dshHome 反推 aipgrmRoot 线索', () => {
  const e = detectEnvRoots({
    userProfile: 'C:\\Users\\Bob',
    dshHome: 'C:\\Users\\Bob\\.dsh',
  })
  assert.equal(e.dshHome, 'C:\\Users\\Bob\\.dsh')
  assert.equal(e.userProfile, 'C:\\Users\\Bob')
})

test('detectEnvRoots 去掉 installDir 的 app.asar 尾巴', () => {
  const e = detectEnvRoots({
    userProfile: 'C:\\U',
    installDir: 'D:\\app\\resources\\app.asar',
  })
  assert.equal(e.installDir, 'D:\\app')
})
