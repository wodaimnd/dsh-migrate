# @local/dsh-migrate —— DSH 全面搬家插件

换电脑时真正需要的是**能还原**，不是**文件都在**。

这个插件解决四件事：导出清单、校验、还原、打包工作区。核心判断只有一句：
**导出清单而不是打包** —— 本机 DSH_HOME 有 4.5 GB，但真正必须搬的配置只有 182 KB。

## 五个工具

| 工具 | 做什么 | 写盘 |
|---|---|---|
| `migrate_doctor` | 体检前置条件：DSH_HOME 多大、哪些可丢、7z 在不在、多少 link 需手搬 | 否 |
| `migrate_export` | 导出清单 + 配置快照（约 180 KB） | 是 |
| `migrate_verify` | 按清单逐条核对，缺哪报哪全路径 | 否 |
| `migrate_import` | 按清单落盘：先备份、改盘符、补 junction | 是 |
| `migrate_pack` | 工作区源码打包（排除垃圾），可选 7z 归档 | 是 |

## 典型流程

```
# 旧机
migrate_doctor                                             # 先看状况
migrate_export { out: "D:\\backup\\dsh" }                   # 导出清单

# 新机（先装同版本 DSH，启动一次生成 %USERPROFILE%\.dsh，再退出）
migrate_import { from: "D:\\backup\\dsh", aipgrmRoot: "E:\\AI PGRM" }
migrate_verify { from: "D:\\backup\\dsh" }                  # 核对
# 手工拷 .credentials.yaml → 重启 DSH
```

## 实测数字（2026-12-03，本机）

| 项 | 值 |
|---|---|
| DSH_HOME 总量 | **4,548.9 MB** |
| 导出清单体积 | **182.7 KB**（占 0.004%） |
| npm / link 包 | 16 / 19（其中 **9 个有 git remote，10 个必须手工搬**） |
| bundle | 41 条 |
| junction | 21 个 |
| 绝对路径 | 8 条（全部存在） |
| 技能 / 预设 | 16 / 5 |
| `verify` 结果 | **93/93 通过** |
| 换盘模拟 G:→E: | **59 处路径重写干净，残留 0** |
| CK3 工作区打包 | 1259 MB → **21.5 MB（2%）**，`.probe` 1213.9 MB 被排除 |
| 测试 | **42 个全绿** |

## 三条硬线

### 1. 凭据只记存在，不读内容

`.credentials.yaml` 含真实令牌。本插件只记录它的**字节数与行数**（用来判断是不是同一个文件），
不读内容、不拷贝、不写进任何归档。`migrate_export` 会在清单里留一条提醒，`verify` 会检查你是否手工搬过。

### 2. 写盘前一律备份

`migrate_import` 覆盖任何已有文件前，先写成 `.bak-migrate-<时间戳>`。
不留「悄悄被改了」的可能。

### 3. 换盘只改清单里出现过的旧根

不做全局替换。全局替换会把子串再拼一次，产出 `E:/AI PGRMC:/Users/...` 这种垃圾（实测踩过）。

## 换机时最容易错的四个地方

这些都在代码里有注释，也都有测试锁死：

### ① YAML 折行有两种

```
- "G:\\AI            ← 行尾无反斜杠：普通折行，换行变成【一个空格】
   PGRM\\plugn\\..."     → G:\AI PGRM\plugn\...

- "G:\\AI            ← 行尾有反斜杠：转义续行，换行被【吃掉】
   PGRM\\plugin-m\       → ...plugin-mcp-launcher.mjs
   cp-launcher.mjs"
```

只认一种就会把路径拼成 `G:\AIPGRM`（两条路都不通）。

### ② YAML/JSON 里反斜杠是两层的

文件里写的是 `"G:\\AI PGRM\\..."`（两个反斜杠字符），
而代码里拿到的值是一个。替换时两种形态都要认，否则一条都改不到。

### ③ `String.replace` 的替换串不做转义

```js
// 错：以为 4 个反斜杠输入 2 个反斜杠
str.replace(re, 'E:\\\\AI')     // 实际插入 4 个 → E:\\\\AI
// 对：正则源写 4 个（匹配 2 个字面反斜杠），替换串写 2 个（就插 2 个）
```

### ④ 相对 junction 的基准是 junction 自己

```
<profile>\node_modules\@local\dsh-plugin-forge-preset → ..\..\..\..\plugin-forge-preset
从 node_modules\@local\ 退 4 层 = <DSH_HOME>  ✓
用 profileDir 当基准会少退一层 → AppData\Local\x  ✗
```

## 什么不进包（每条都有理由）

| 目录 | 为什么不带 | 怎么重建 |
|---|---|---|
| `attachments` | 1457 MB 会话附件 | 可弃 |
| `Xsdsh-purge-core` | 1072 MB asar 提取产物 | 可重新生成 |
| `sessions` | 381 MB 会话历史 | 另存或用归档插件 |
| `our-free-model` | 448 MB 账号渠道数据 | 含账号信息，另处理 |
| `dsh-runtimes` | 260 MB REA 运行时 | 按 `rea-install` 重装 |
| `node_modules` | 由 lockfile 重建 | `pnpm install` |
| `.probe` | 临时探测目录（CK3 里这一个就 1213.9 MB） | 直接删 |
| `logs` / `cache` / `bin` / `obj` / `dist` | 可再生 | 自动重建 |

## 每个工作区会多一份 PERISHABLE.md

那份文件比包本身重要 —— 半年后没人记得 `.probe` 是干什么的。

```markdown
# 这个工作区里哪些东西能扔

- 打包内容：**21.5 MB / 1421 个文件**
- 排除目录：1237.5 MB / 11 个
- 只带走 **2%** 的体积

## 未打进包的目录
| 目录 | 大小 | 怎么重建 |
|---|---|---|
| `.probe` | 1213.9 MB | 临时探测目录，直接删 |
| `_research\...\.git` | 20.7 MB | git clone |
```

## 为什么不用现成方案

- **不用整目录 tar/zip**：4.5 GB 里 82% 是垃圾，还会把令牌、日志、构建产物混进去。
- **不抄文档里的数字**：本机 skill 文档写「16 npm + 17 link = 33」，实际是 16 + 19 = 35。
  每次 `migrate_export` 都重新探测磁盘，清单是事实而不是记忆。
- **不下载 7z**：找不到就明确跳过并告知。下载是另一件事，不该藏在打包里。

## 已知边界

- **7z 可选**：找不到就跳过归档，源码目录仍然完整。
- **不处理多 profile**：默认只处理 `desktop-next.json` 里 active 的那个，可用 `profileName` 指定。
- **不校验凭据内容**：只确认文件在场。令牌是否仍有效要自己试。
- **相对 junction 依赖原目录结构**：`..\..\..\..\x` 这类在源目录整体迁移后仍成立；
  若只搬了部分目录，需要手工重建。
- **`pnpm install` 不在本插件内**：`migrate_import` 只落文件，装包由用户执行
  （避免插件在你不知情时联网）。

## License

MIT
