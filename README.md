# AgentCache —— 通用 AI Agent 缓存迁移器

[![CI](https://github.com/cv-superding/agent-cache-migrator/actions/workflows/ci.yml/badge.svg)](https://github.com/cv-superding/agent-cache-migrator/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/cv-superding/agent-cache-migrator?label=release)](https://github.com/cv-superding/agent-cache-migrator/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-0078D4)
![Rust](https://img.shields.io/badge/Rust-1.85%2B-000000?logo=rust)
![Tauri](https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri)

把各种 AI Agent（WorkBuddy / Codex / Claude Code / Cursor / CodeBuddy / ZCode / DeepSeek Harness / Trae …）
的数据目录**迁到别的盘**，腾出系统盘空间。

做法是在原路径留一个**重定向点**：原路径原地不动、对应用完全透明，实际文件落到目标盘。
迁移前完整校验、原目录只改名不删除（可回滚），随时能退回去。

> **Windows / macOS / Linux 都支持**，同一套内核，各平台用各自的机制（见 [各平台用的机制](#各平台用的机制)）。

---

## 下载

到 [**Releases**](https://github.com/cv-superding/agent-cache-migrator/releases) 取对应平台的包：

| 平台 | 产物 |
|---|---|
| Windows 10 / 11 | NSIS 安装包（`.exe`）· MSI（`.msi`） |
| macOS | `.dmg` —— Apple Silicon 与 Intel **各一个**，按自己的芯片下载 |
| Linux | `.AppImage` · `.deb` · `.rpm` |

> 打 tag（`v*`）会自动触发三平台构建并发布。构建前先跑一遍完整检查 ——
> 其中包含 **unix 迁移的端到端测试**（复制 → 校验 → 建符号链接 → 回滚），
> 所以 mac/linux 这条路是**被真实跑过**的，不是纸面实现。

---

## 界面

![已迁移状态](docs/screenshot-migrated.png)

左栏自动列出**检测到的 Agent**（图标 / 名称 / 体积 / 状态点：绿=已迁移、橙=运行中、空=未安装），
右栏四块卡片：**当前状态 → 迁移到（盘符卡片带容量条）→ 执行（进度+步骤+日志）→ 快照清理**。

遇到拦路虎会直接说清楚要怎么处理，而不是让你猜为什么点不动：

![有拦路虎](docs/screenshot-blocked.png)

> 上面两张图来自 `VITE_DEMO_MODE=1` 的演示模式（右下角有角标）——
> 这样界面能脱离 Rust 壳在浏览器里渲染，改样式不用每次等 `cargo` 编译。

界面样式集中在 [`src/styles.css`](src/styles.css) —— 设计变量（配色 / 圆角 / 阴影）都在 `:root`，
改皮肤只动那一段；Agent 图标在 [`src/icons.tsx`](src/icons.tsx)，用的是各家**真实的应用图标 / 官方矢量标志**。

> 早期还有一份静态布局稿 `mockup.html`，样式已被正式界面取代，只当历史留存。

---

## 为什么不是「写个脚本搬一下」

搬目录本身不难，难的是**搬完不出事**。这个工具专门解决下面这些坑 ——
它们都是实际踩出来、并已固化成回归测试的：

| 坑 | 现象 | 处理 |
|---|---|---|
| **目标盘不是 NTFS** | exFAT/FAT32 无法保留属性与 ACL（robocopy /COPY:DAT 失败），FAT32 还有 4GB 单文件上限 | 计划阶段读目标卷文件系统，**非 NTFS 直接拦下** |
| **robocopy 预演混入目标侧路径** | `/L` 清单里会打印**目标盘多出来的文件**（应用轮转掉的旧缓存）。按行数当计数，判定永远不收敛 → 每次都报「还有 N 个没搬过去」 | 只统计**源树里**的路径（剥 `\\?\`、盘符大小写不敏感、要求跟分隔符） |
| **应用在跑，目录一直在变** | 只比「文件数 + 字节」看不出变化（同尺寸文件被改写），会被误判成「源目录没动过」 | 额外采集**最新改动时间**，三元组比较 |
| **断链联接挡住运行时解压** | Electron 应用常把运行时做成联接指向安装目录；重装后目标消失 → 应用「解压到临时名再改名落地」永久 `EPERM`，每次启动重做 | 检测断链联接并提示摘除 |
| **ACL 权限位设过头** | 冻结更新缓存时若把「删除」也设成继承，连自己的改名都做不了 | `DE` 只加在目录本身、不继承；隔离时临时解冻再冻回去 |
| **迁移到一半被应用更新重启** | 更新程序把应用拉起来 → 源目录持续改写 → 永远不收敛 | 迁移前检测更新相关计划任务/服务与进程 |

---

## 可扩展性

**加一个 Agent 只改配置，不改代码。** 核心只认「一个或多个数据目录 + 一条进程规则」：

```toml
[[agent]]
id        = "codex"
name      = "Codex CLI"
kind      = "cli"                     # cli | electron | generic
category  = "agent"                   # agent（默认）| cache（纯缓存/工具链目录，不是 Agent）
paths     = ["~/.codex"]              # 支持 ~ / %APPDATA% / %LOCALAPPDATA%
processes = ["codex*"]                # 迁移前要退出的进程，可留空
skip      = ["**/node_modules"]       # 可选：这些不进校验
# 可选：判断「应用本身还装没装」（不配 = 不判断，界面不会说「已卸载」）
install   = { uninstall = ["Codex"], exe = ["%LOCALAPPDATA%/Programs/codex/codex.exe"] }
```

内置一份 [`agents.toml`](agents.toml)，用户目录下的同名文件可以**覆盖或追加**。

### 任意 Agent / 任意目录（不用改配置）

内置列表之外、或者装在自定义位置的 Agent，直接在界面左侧点 **「添加任意目录」**，选它的数据目录即可 ——
之后和内置 Agent 走完全同一条链路：自动检测 → 目录联接迁移 → 穿过联接校验 → 快照回滚 → 迁移历史。
登记结果存在 `%APPDATA%\AgentCache\custom.toml`（与手写的 `agents.toml` 分开，界面增删不会覆盖手写配置里的注释）。
会拒绝盘符根、系统目录、家目录 / `AppData` 根、UNC 网络路径，以及已存在的联接。

命令行同样可用：`acm add <目录> [--name <显示名>]` 登记、`acm remove <id>` 移除、`acm plan <id>` 先看计划。

### 迁移策略

| 策略 | 状态 | 说明 |
|---|---|---|
| **搬目录 + 建重定向点**（默认） | ✅ 已实现 | 原路径留一个重定向点，对应用透明，**不需要管理员权限** |
| **改环境变量** | ✅ 已实现 | `acm env <id> [--dest <根>]` 自动设置 Agent 官方声明的重定位变量（Windows 写用户级注册表并广播生效；重启应用后生效），`--unset` 恢复默认路径。仅限配了 `env_relocate` 的 Agent；**同一程序多版本共用一个变量会互相踩数据**（如 WorkBuddy 双版本故意不提供），这类只能用联接 |
| **清理缓存（卸载残留）** | ✅ 已实现 | `acm purge <id> [--yes]` / 界面「清理缓存」：把该 Agent 的数据目录 + 更新器目录**整体移入回收站**，清完重扫就落回「未安装」。只动 `agents.toml` 声明过的路径、悬挂/已迁移的联接一律跳过、有进程在跑先拒绝 |

### 各平台用的机制

| 平台 | 重定向方式 | 复制方式 |
|---|---|---|
| **Windows** | **NTFS 目录联接**（`mklink /J`） | `robocopy /E /COPY:DAT /DCOPY:DAT /R:0 /W:0 /XJ` |
| **macOS / Linux** | **符号链接** | 内置递归复制（**不用 rsync** —— 各平台参数/是否预装都不一致） |

两平台上**语义完全对齐**的两点（改动时别破坏）：

- 🔴 **都不跟随**源目录里已有的符号链接/重解析点（对应 Windows 的 `/XJ`）——
  否则会把链接指向的整棵树也复制一遍，可能是几十 GB 且在另一块盘上。
- 🔴 **摘除时都只摘链接本身**，绝不递归进目标删真实数据。

> ⚠️ 一个**必须说清的差别**：Windows 的目录联接是文件系统层的「目录别名」，对应用
> **完全透明**；而 unix 的符号链接是一个真实存在的链接文件，绝大多数程序会正常跟随，
> 但少数会 `O_NOFOLLOW` 或 `lstat` 检测到它。这是 unix 上的通行做法，
> 但比 Windows 那份多一个前提条件。

`env_relocate` 用来标记后者。已在**应用自己的文件里**核实过的：

- `CLAUDE_CONFIG_DIR` —— Claude Code 的 changelog 明确提到（另支持 `XDG_CONFIG_HOME`）
- `CODEX_HOME` —— Codex 自带插件配置里以 `env_vars` 声明

> ⚠️ **不能滥用环境变量**：它是**用户级**的。同一程序若有多个版本（例如 WorkBuddy 国内版/国际版），
> 一个变量会把两份数据指到同一个目录、**互相踩数据**。这种情况只能用联接 ——
> 所以 `workbuddy-*` 故意不提供 `env_relocate`。

### 检测是怎么做的

两条线索并用：

1. **路径存在性** —— `~/.codex`、`%APPDATA%\Cursor` 这类约定目录
2. **Electron 更新器指纹** —— `%LOCALAPPDATA%\<appId>-updater`（或 `@<appId>-updater`）。
   应用可能从没启动过、数据目录还没生成，但**只要装过就有这个更新器目录**，所以它更可靠。

> ⚠️ **appId ≠ 数据目录名**，实测踩过：`@zcodedesktop-updater` 对应的数据目录是
> `%APPDATA%\ZCode`，`@deepseek-aidsh-desktop-updater` 对应 `%APPDATA%\@deepseek-ai`。
> 所以**不能靠 appId 猜路径**，必须显式映射。

---

## 调研：同类项目与已知做法

动手前把同类开源项目翻了一遍（这个领域并不拥挤，★0~4 为主，没有统治级项目）。
已经吸收进设计的：

| 项目 | 借鉴点 |
|---|---|
| [`zennos0609-dotcom/AppDataMover`](https://github.com/zennos0609-dotcom/AppDataMover)（C#, MIT） | **占用检测用 Windows Restart Manager API**（精确到「谁锁着这个文件夹」，比按进程名匹配可靠）；**迁移建议分级** safe/normal/special/system；软件归因（读卸载注册表）；中英双语并跟随系统语言。**0.9.2 实读源码后额外修正两处**：RM 的 `RmRegisterResources` 只收文件路径（混入目录整个注册失败）；注册前要把目录展开成文件（`ExpandToFiles`，上限 5000、跳联接）—— 我们的 `locks.rs` 据此修复了「深层文件锁漏报」 |
| [`pratham15541/windows-appdata-migrator`](https://github.com/pratham15541/windows-appdata-migrator)（PowerShell） | 「先校验、再切换」的两段式流程 |
| [`snomiao/junction-move`](https://github.com/snomiao/junction-move)（JS） | 「搬走 + 建联接回来」的最小实现，可作对照 |
| [`hwl513782273/WorkBuddyUpdateBlocker`](https://github.com/hwl513782273/WorkBuddyUpdateBlocker)（Swift, macOS） | 同类项目的**免责与边界写法**：写清「依赖内部机制，厂商改版就可能失效」，并在应用升级后提示重新检查 |
| [`OPTOPIA/appdata-migrate-tool`](https://github.com/OPTOPIA/appdata-migrate-tool)（PowerShell） | **回滚前先把目标数据备份到恢复目录**（迁移后新增的数据不因回滚丢失）；迁移状态清单落盘（`.AppDataMigrateState`）—— 值得列入后续方向 |
| [`zhao-wuyan/directory-migration-tool`](https://github.com/zhao-wuyan/directory-migration-tool)（C#/PowerShell） | **实时进度**（本项目的复制阶段真实进度即同类做法）；`-Repair` 修复模式（目标数据还在、只是链接丢了时只重建链接不复制）—— 值得列入后续方向 |
| [`linad3d/drivekeeper`](https://github.com/linad3d/drivekeeper)（PowerShell, MIT） | 「独立重数校验，不信复制工具自己的汇总」「确认活写入」的验证哲学 —— 与本项目一致，作为交叉印证；**`app-cache-atlas.md` 应用缓存地图**：Chromium profile 子目录级「可删/必留」判决表、微信/企业微信/QQ「仅本机存在的用户数据，勿动、用应用内设置」、飞书 `%APPDATA%\LarkShell` 联接实证（登录保留）；**`relocation-methods.md` 机制优先级**：应用内设置 > 环境变量 > NTFS 联接（联接是万能兜底而非首选）—— 已写入 `agents.toml` 头部注释 |
| [`taod518/cursor-appdata-mover`](https://github.com/taod518/cursor-appdata-mover)（Python） | Cursor 数据在 **Roaming 与 Local 两侧**（`%APPDATA%\Cursor` + `%LOCALAPPDATA%\Cursor`）—— 已据此补全 cursor 条目的第二个路径 |
| [`Saqoosha/ccmv`](https://github.com/Saqoosha/ccmv)（JS） | Claude Code `~/.claude`、Cursor 三平台路径（macOS `~/Library/Application Support/Cursor`、Linux `~/.config/Cursor`）交叉印证 |

### 源码对照结论（五轮，截至 v0.9.4）

| 对照项 | 结论 |
|---|---|
| 迁移五步流程 | AppDataMover / OPTOPIA / 我们三方一致；我们的快照永久保留 + 增量续传更稳 |
| robocopy 参数 | 我们多 `/XJ`（AppDataMover 没加，是它的坑）、`/DCOPY:DAT`（比 OPTOPIA 的 `/DCOPY:T` 全）、`/MT:16` 已对齐 |
| robocopy 退出码 | 0–7 成功 / ≥8 失败 —— 三方一致，我们实现正确 |
| 占用检测 | Restart Manager 两段式 + 目录展开成文件（cap、跳联接）—— 已按 AppDataMover 修正 |
| 校验 | robocopy `/L` 独立重数 0 差异（OPTOPIA 的逐文件路径+大小+mtime 等价） |
| 状态机 | `MigrationStateDetector` 四态全部等价覆盖（detect + doctor） |
| FreeMove（★2285） | 无校验/无快照/无回滚/不跳联接 —— 交叉印证本项目的流程更完整；其"同盘直接改名"优化不采纳（会破坏"永远有快照可回滚"的不变量） |
| 社区目录库 | winapp2.ini（★1061）无 AI 应用条目 —— 条目库靠各应用专属项目 + 本项目 `agents.toml` |

**条目来源与验证状态**（也写在 `agents.toml` 头部）：
✅ 本机实测（workbuddy 双版本、codex、claude、deepseek、cherry、npm-cache）；
📄 官方文档（gemini-cli、lingma、env_relocate 变量）；
📚 开源实证（cursor 双路径、飞书 LarkShell）；
⚠️ Electron 约定推断、未实测（codebuddy-cn、trae、zcode、doubao、windsurf、chatbox、jan 等）——路径模式可靠，但欢迎报 issue 反馈修正。

**默认目标目录**（三选一，界面上可改）：

1. 该应用主程序不在系统盘 → 搬到 `<主程序目录>\AgentCache\`
2. 否则 → 剩余空间最大的非系统盘 `X:\AgentCache\`
3. 手动指定任意目录

---

## 已内置（22 个；标 ✅ 的在本机实测过，其余为官方文档/开源实证/Electron 约定，详见 `agents.toml` 头部）

| Agent | 数据目录 | 验证 |
|---|---|---|
| WorkBuddy 国内版 | `~/.workbuddy` | ✅ |
| WorkBuddy 国际版 | `~/.workbuddy-ai` | ✅ |
| Codex CLI | `~/.codex` | ✅ |
| Claude Code | `~/.claude` | ✅ |
| Cursor | `%APPDATA%\Cursor` · `%LOCALAPPDATA%\Cursor` | 📚 |
| CodeBuddy 国内版 | `%APPDATA%\CodeBuddy CN` | ⚠️ |
| Trae CN | `%APPDATA%\Trae CN` | ⚠️ |
| ZCode | `%APPDATA%\ZCode` | ⚠️ |
| DeepSeek Harness | `%APPDATA%\@deepseek-ai` | ✅ |
| Cherry Studio | `%APPDATA%\CherryStudio` | ✅ |
| 豆包 | `%LOCALAPPDATA%\Doubao` · `%APPDATA%\Doubao` | ✅ |
| Windsurf | `%APPDATA%\Windsurf` | ⚠️ |
| CodeBuddy 国际版 | `%APPDATA%\CodeBuddy` | ⚠️ |
| Trae 国际版 | `%APPDATA%\Trae` | ⚠️ |
| 通义灵码 | `~/.lingma` | 📄 |
| Gemini CLI | `~/.gemini` | 📄 |
| LM Studio | `~/.lmstudio` | 📄 |
| Ollama（`class=safe`） | `~/.ollama` | 📄 |
| Chatbox | `%APPDATA%\Chatbox` | ⚠️ |
| Jan | `%APPDATA%\Jan` | ⚠️ |
| uTools | `%APPDATA%\uTools` | ⚠️ |
| npm 缓存（`class=safe`） | `%LOCALAPPDATA%\npm-cache` · `~/.npm/_cacache` | ✅ |
| 飞书 | `%APPDATA%\LarkShell` | 📚 |

---

## 迁移流程

```
① 扫描    列目录、算体积/文件数、列出联接、检测进程与断链
② 复制    robocopy /E /COPY:DAT /DCOPY:DAT /R:0 /W:0 /XJ
③ 校验    预演一遍，确认「源树里还有 0 个文件没搬过去」；不通过原样退出
④ 联接    原目录改名 <名称>.moved-<时间>，原地建 NTFS 目录联接指向目标
⑤ 完成    重启应用生效
```

**任意一步失败都不动原目录。** 回滚 = 删联接 + 把 `.moved-*` 改回原名；
迁移期间应用新写的数据会在回滚前**先备份到恢复目录**（`<名字>.rescued-<时间戳>`），零丢失。

**链接坏了/被误删？** 目标数据还在就行 —— 界面上点「修复链接（不动数据）」，
或 `acm repair <id>`：只重建链接，不复制任何数据。

---

## 项目结构

```
agent-cache-migrator/
├─ agents.toml                内置注册表（加 Agent 只改这里）
├─ crates/
│  ├─ acm-core/               内核：零 GUI、纯逻辑、可单测
│  │  ├─ paths.rs             路径模板展开（~ / %APPDATA% / %LOCALAPPDATA%）
│  │  ├─ fsutil.rs            重解析点判定、联接目标、体积统计
│  │  ├─ locks.rs             Windows Restart Manager —— 精确占用检测
│  │  ├─ procs.rs             进程名匹配（兜底手段）
│  │  ├─ agents.rs            注册表加载/合并/检测/断链检查
│  │  ├─ model.rs             输入输出模型
│  │  └─ migrate.rs           迁移：复制 → 校验 → 快照 → 联接 → 验证（含回滚）
│  └─ acm-cli/                `acm` 命令行 —— **内核可脱离 GUI 验证**
├─ src/                       前端（React + Vite，无 UI 框架，纯 CSS）
└─ src-tauri/                 Tauri 壳：命令层 + 进度事件
```

**为什么先做 CLI**：界面上看到的数据，命令行能原样打出来。出问题时不用猜是内核错了还是界面错了。

```bash
acm                        # 交互式向导（不用读文档：编号迁移 / r 回滚 / f 修复 / d 体检）
acm detect                 # 检测本机 Agent（--json 给脚本用）
acm plan codex             # 生成迁移计划 —— **不动任何文件**
acm migrate codex --dest D:\AgentCache --yes   # 执行迁移（多目录 Agent 逐个迁，失败即停）
                               # --with-env：成功后顺带设置官方重定位环境变量（双保险）
                               # --verify-hash：校验阶段逐文件 SHA-256（更严但慢）
acm rollback codex         # 回滚：快照改回原位（迁移后新数据先备份到恢复目录）
acm repair codex           # 修复：目标数据还在但链接坏了，只重建链接
acm purge utools           # 清理缓存：数据目录 / 更新器目录移入回收站（卸载残留 → 未安装）
acm doctor                 # 体检：断链 / 运行中 / 快照脏状态 / 孤儿快照 + 修复命令
acm snapshots              # 列出迁移快照（可回滚的那份）
acm history                # 迁移历史（何时对哪个目录做过什么）
acm drives                 # 盘符 + 剩余空间 + 自动挑的目标根
```

---

## 构建

```bash
# 依赖（React 19 / Vite 7 / Tauri 2）
npm install

# 只跑内核的测试
cargo test --workspace

# 命令行
cargo build -p acm-cli && ./target/debug/acm detect

# 桌面端（开发）
npm run tauri:dev

# 桌面端（打包）
npm run tauri:build
```

## 许可

[MIT](LICENSE) —— 可自由使用、修改、再分发，保留版权与许可声明即可。
