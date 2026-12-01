<div align="center">

<img src="public/brand/sepio.svg" width="84" height="84" alt="Sepio Logo" />

# Sepio

**本地优先的多 AI 协作桌面工作台。**

把 **Claude Code**、**Codex**、**Gemini**、**DeepSeek**、内嵌 **Pi** 与自定义 **ACP** 智能体放进同一个项目空间，围绕同一个文件夹讨论方案、拆解分工、审查代码并协同交付。

[![Latest Release](https://img.shields.io/github/v/release/xxxpixel-x/sepio?color=1D8468&label=Release)](https://github.com/xxxpixel-x/sepio/releases/latest)
[![CI](https://github.com/xxxpixel-x/sepio/actions/workflows/ci.yml/badge.svg)](https://github.com/xxxpixel-x/sepio/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/License-MIT-173732)](./LICENSE)
![Local-First](https://img.shields.io/badge/Local--First-Desktop_App-1D8468)
![Platforms](https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Linux-4A5B56)
![Engines](https://img.shields.io/badge/Engines-Claude%20%7C%20Codex%20%7C%20Gemini%20%7C%20DeepSeek%20%7C%20Pi%20%7C%20ACP-2C6CB3)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.19.0-4A5B56)

[English](./README.md) · **简体中文**

[为什么做 Sepio](#为什么做-sepio) · [协作模式](#两种协作空间) · [核心特性](#核心特性) · [安装与运行](#安装与运行) · [快速上手](#快速上手) · [权限与安全](#权限安全与本地数据) · [开发与文档](#开发与文档)

</div>

---

## 为什么做 Sepio

大多数 AI 编程与写作工具都把你限制在单一模型或单条对话线程里。当你想听取不同模型的第二意见，或者让一个 AI 负责架构设计、其他 AI 分别负责评审、编码实现和验收测试时，往往只能在不同窗口之间反复复制粘贴提示词和文件路径。

Sepio 为多个 AI 提供了一个共享的协作现场，同时把关键决策权留在你手里：

| 核心设计 | 实际体验 |
| :--- | :--- |
| **同一文件夹，多 AI 混搭** | 本机 CLI 工具（直接复用已有登录账号与订阅额度）、API 模型、内嵌 `pi` 编程代理和自定义 ACP 工具可在同一空间协同工作。 |
| **两种模式无缝衔接** | 在**聊天空间**头脑风暴、交互式改稿；方案敲定后一键转入支持多轮迭代的**任务空间**，按子任务依赖图并行推进。 |
| **结构化记忆，拒绝上下文膨胀** | 自动将讨论共识沉淀为带消息引用（`#N`）的**空间记忆库**，配合滚动更新的**前情提要**与长会话**自动交接**，既省 token 又不丢背景。 |
| **跨软件无缝接力** | 直接读取本机 Claude Code、Codex、Gemini CLI、DeepSeek Harness、WorkBuddy、ZCode 的历史会话，或导入 ChatGPT、Claude.ai 网页导出记录。 |
| **关键节点始终可控** | 四档工作区权限、交互式命令审批卡片、带 SHA-256 防篡改校验的验证命令、Diff 逐行批注与 Git worktree 并行隔离执行。 |

---

## 两种协作空间

```mermaid
flowchart LR
  subgraph Chat["💬 聊天空间"]
    direction TB
    C1["圆桌讨论 / 单人长会话"] --> C2["空间记忆库 & 前情提要"]
    I1["导入外部历史会话"] --> C1
  end

  subgraph Task["⚡ 任务空间（多轮迭代）"]
    direction TB
    T1["1. 澄清问题 & 起草计划"] --> T2["2. 成员互审 & 分歧裁决"]
    T2 --> T3["3. 并行执行 (Git Worktree)"]
    T3 --> T4["4. 验证检查、独立验收 & 合并"]
    B1["待议清单 & 只读讨论串"] -.-> T1
  end

  Chat -- "转到任务空间 / 待议清单" --> Task
  Task -- "本轮总结发回原聊天" --> Chat
```

| 空间类型 | 适用场景 | 协作方式 |
| :--- | :--- | :--- |
| **聊天空间** | 方案讨论、架构评审、协同写作、交互式改文件 | 多名成员围绕共享文件夹依次发言、互相回应。支持 `@成员` 点名、用「只问 TA」指定单人回答，并可随时插话、跳过或停止。支持续接的引擎默认保持**长会话**（每轮仅发送增量消息）。当空间仅配置 1 名成员时，自动切换为无轮次限制的**单人聊天**。 |
| **任务空间** | 多轮开发迭代、代码重构、多模块并行交付 | 在同一项目上按**轮次**推进，可分别指定**起草、审阅、执行、验证**四个阶段的成员。起草人先提出最多 3 个带默认答案的澄清问题，再拆解子任务依赖图与验收标准，经最多两轮成员**互审**（仍有分歧时交由你逐项裁决）。**工作者**按依赖执行（Git 项目在独立的 `git worktree` 中并行运行，普通文件夹按顺序修改），随后执行验证命令与独立验收，通过后合并入主分支。 |

### 从讨论到交付的完整闭环

1. **讨论一键转任务** —— 在聊天空间敲定方案后，勾选关键消息点击「转到任务空间」，既可原样带入，也可指定成员提炼为结构化方案；支持**新建任务空间**，或直接推入**已有任务空间**的待议清单与下一轮计划。
2. **待议清单、讨论串与中途调度** —— 右侧「待议」面板统一收集临时想法、成员顺手发现、聊天转交条目与定时优化建议；随时可针对某个点子、子任务或总结开启只读**讨论串**，将结论转入待议或当前计划。任务运行期间的新消息由协调者自动分流（补充说明、修订计划、记入待议、开讨论串或直接回答），并支持改判与撤回。
3. **验证、合并与多轮迭代** —— 运行经你确认的项目检查命令，并由独立验证者逐项核对验收标准。合并 Git 分支时，协调者会参照仓库近期提交风格自动起草 commit 说明；本轮结束后可将总结发回原聊天空间，继续开启下一轮迭代或随时归档恢复。

---

## 核心特性

### 1. 灵活混搭各类 AI 引擎

同一空间内可混搭不同引擎，也可将同一种引擎添加为多名成员，分别配置名称、角色设定、模型来源、具体型号与思考档位：

| 接入方式 | 支持的引擎与模型 | 配置说明 |
| :--- | :--- | :--- |
| **本机命令行工具** | **Claude Code**、**Codex**、**DeepSeek Harness** (`dsh`)、**Gemini CLI** | 直接复用对应工具的登录状态与订阅额度。支持从 `PATH` 自动检测或手动指定路径；Claude Code 还可绑定第三方 Anthropic 兼容接口作为模型来源。 |
| **内嵌 `pi` 代理** | 任意 OpenAI 兼容接口（获得完整文件读写与命令执行能力） | 随 Sepio 内置打包（`Pi · <接口>`），无需额外安装。为普通 API 模型赋予原生读写文件、运行命令及挂载 Skill / MCP 的能力。 |
| **自定义 AI（ACP）** | 支持 **Agent Client Protocol**（stdio JSON-RPC）的命令行智能体 | 在「设置 → AI 连接 → 自定义 AI（ACP）」中添加。内置 **Cursor**（`agent acp`）、**Antigravity**（`agy acp`）、**CodeBuddy**（`codebuddy --acp`）、**Trae**（`traecli acp serve`）与 **ZCode**（`zcode-acp-server`）预设；保存时自动测试握手，并将文件修改与命令调用接入审批卡片。 |
| **Gemini API** | Google Gemini 系列模型 | 填写 Gemini API 密钥（可选自定义接口地址）。 |
| **OpenAI 兼容接口** | DeepSeek、通义千问、Kimi、智谱、OpenAI、本地 **Ollama** 等 | 配置接口地址、模型名称与密钥（Ollama 等本地服务密钥可留空），可按需勾选「也给 Claude Code 用」。 |

### 2. 空间记忆库与上下文预算管理

针对多 AI 长讨论容易撑爆上下文窗口或遗忘早期决定的痛点，Sepio 内置了完整的上下文治理机制：

- **结构化空间记忆库** —— 自动将讨论共识整理为**决定**（含计划分歧裁决结果）、**约束**、**偏好**、**项目事实**、**否决过**（区分「用户否决」与带引擎/模型快照的「试过走不通」）、**问题 / 提议 / 分歧**和**任务结果**。每条记录保留原因、强制核验出处（`#N`），并在消息完成时零 token 同步归档原文（`messages/<seq>.md`）。
- **分层注入与缓存护航** —— 按成员职责与子任务依赖分层注入，固定公共前缀顺序（`imports → L1 → history → L2/extras`）以提高缓存命中率，预算裁剪时刚性保底必守约束；后台整理采用无工具隔离与空闲防抖节流，支持指定全局低成本 API 模型专职负责记忆整理。
- **前情提要与自动交接** —— 较早的聊天记录滑出窗口时自动生成可编辑、带防覆盖保护的**前情提要**；当长会话上下文占用达到阈值（默认 `50%`，支持按成员单独设置；引擎未报告用量时自动启用内置多语种分词估算），会在空闲间隙自动撰写交接说明并平滑切换至新会话。
- **可交互的上下文与记忆面板** —— 成员标签实时展示上下文占用圆环与额度预警。右侧「上下文」面板可查看最近一轮上下文构成明细或手动重开会话；「记忆库」面板支持一键**采纳 / 驳回**提议与分歧、**回答**问题、**修改**、**作废**及**立即整理**（存在待决事项时亮起红点提醒）。

### 3. 角色卡、团队、Skill 与 MCP 资源库

打开「设置 → 资源库」，统一管理跨空间复用的能力组件：

- **角色卡与预设团队** —— 内置 7 张中英双语角色卡与常用协作团队，支持自定义指令、一键恢复默认、在欢迎页直接从预设团队快速开局，以及单文件 Markdown 导出与带预览导入。
- **Skill 与 MCP 集市** —— 所有空间共用资源库，删除空间后资源仍保留。Sepio 扫描本机已有工具，新安装的 Skill 默认存入 Sepio 数据目录。安装时勾选「同时链接到本机 CLI」，才会把 Skill 链接到 `~/.agents/skills` 和 `~/.claude/skills`。安装 MCP 前可以核对启动命令和参数或 HTTP URL、权限模式，以及需要填写的凭据。
- **成员级隔离挂载** —— 为内嵌 `pi`、Claude Code 和 Codex 成员按需勾选挂载的 Skill 与 MCP；若在低权限空间挂载了包含写操作的 MCP，会自动弹窗提示提权或暂不挂载。

### 4. 导入外部对话与按主题交接

无需重新交代背景，把其他 AI 软件里的对话直接带进新空间或现有空间：

- **自动发现本机会话** —— 只读扫描本机 **Claude Code**、**Codex**、**DeepSeek Harness**、**Gemini CLI**、**WorkBuddy / CodeBuddy** 和 **ZCode** 的本地会话记录，绝不修改原软件数据。
- **粘贴文本或上传导出包** —— 支持直接粘贴聊天文本，或拖入 **ChatGPT**、**Claude.ai**、**Gemini 网页版**等导出的 `.zip`、`.json`、`.md`、`.txt` 文件。
- **Claude Code 原生接续与增量补导** —— 导入 Claude Code 会话时，自动从最后一条消息处分支续聊，保留先前已读文件上下文；若原会话后续又有新增对话，可在空间内一键「补导」同步。
- **4 种上下文整理模式** —— 支持**保留全部原文**、**较早部分压成摘要**、**生成 Markdown 交接文档**，或**按主题提取**（围绕指定关键词提炼背景、决定、约束与待办，在共享文件夹生成 `主题-<名称>.md` 简报供团队接手）。

> [!TIP]
> 各软件会话存储位置与导入细节请参阅 [对话导入指南](docs/usage.md#导入别处的对话) 与 [导入来源列表](docs/importers.md)。

### 5. 文件审阅、逐行批注与定时任务

- **文件树与 Diff 逐行批注** —— 在可拖拽调整宽度的右侧栏直接预览、编辑和新建共享文件；查看每轮改动的 Diff 对比并支持单文件撤销（若文件后续又被修改会先弹窗预警）。在 Diff 行号上点击或按住 `Shift` 连选即可添加多条**逐行批注**，一键汇总为 `@成员` 的修改反馈。
- **图片与文件附件** —— 支持拖拽或粘贴（`Ctrl+V` / `⌘V`）图片与文件到输入框。支持视觉能力的引擎会直接收到新增图片；普通文件会复制到工作区的 `附件/`（英文界面为 `attachments/`，Git 项目自动写入 `.git/info/exclude` 避免污染提交）。
- **定时自动化** —— 支持在空间或全局配置单次、每周或固定间隔调度，自动创建任务空间、向聊天空间发送指令，或定期以只读方式生成**优化建议**并去重写入目标任务空间的待议清单。启用定时任务时，关闭主窗口会自动驻留系统托盘或菜单栏后台待命。

---

## 安装与运行

> [!NOTE]
> 本 README 对应仓库当前源码（`v0.4.1`）。预编译安装包请前往 [**GitHub Releases**](https://github.com/xxxpixel-x/sepio/releases/latest) 下载。
> **从旧版（原 Agenda）升级？** Sepio 安装版使用独立的本地数据目录（`%APPDATA%\Sepio\data`、`~/Library/Application Support/Sepio/data` 或 `~/.config/Sepio/data`）。若从源码运行并复用已有 `data/` 目录，旧版未区分聊天/任务的不兼容空间会自动移入 `data/legacy-backup/<时间戳>/` 备份。

### 下载预编译安装包

前往 [**GitHub Releases**](https://github.com/xxxpixel-x/sepio/releases/latest) 下载对应平台与架构的安装包：

| 系统与架构 | 安装包文件名 |
| :--- | :--- |
| **Windows 10 / 11 (x64)** | `Sepio-<版本>-win-x64.exe` |
| **macOS (Apple 芯片)** | `Sepio-<版本>-mac-arm64.dmg` |
| **macOS (Intel 芯片)** | `Sepio-<版本>-mac-x64.dmg` |
| **Linux (x64)** | `Sepio-<版本>-x86_64.AppImage` / `Sepio-<版本>-linux-amd64.deb` |

<details>
<summary><strong>未签名安装包首次打开说明（Windows / macOS / Linux）</strong></summary>

安装包目前尚未进行代码签名，首次启动请按系统提示放行：

- **Windows**：遇到 Microsoft Defender SmartScreen 提示时，点击「更多信息」→「仍要运行」。
- **macOS**：打开 `.dmg` 后将 **Sepio** 拖入「应用程序」，在「应用程序」中右键点击 **Sepio** 选择「打开」。若提示“应用已损坏”，请在终端执行 `xattr -cr /Applications/Sepio.app` 后再次打开。
- **Linux (AppImage)**：首次运行前赋予可执行权限：`chmod +x Sepio-*.AppImage`。AppImage 内嵌了更新信息，可用 [AppImageUpdate](https://github.com/AppImageCommunity/AppImageUpdate) 直接从 GitHub Releases 增量更新。

</details>

### 从源码运行

需要 **Node.js 22.19.0 或以上**（使用 Git worktree 并行执行任务还需安装 **Git**）。

```sh
git clone https://github.com/xxxpixel-x/sepio.git
cd sepio
npm ci
npm start
```

- **免账号体验演示模式**（内置模拟 AI 引擎，使用独立的 `data-mock/` 存储）：
  ```sh
  npm run mock
  ```
- **Windows 快捷启动**：双击项目根目录下的 `启动.cmd`（首次运行自动安装依赖）；或执行 `npm run build:launcher -- -DesktopShortcut` 生成 `Sepio.exe` 本地启动器与桌面快捷方式。

---

## 快速上手

1. **连接 AI** —— 打开左下角「设置 → AI 连接」。已安装并登录的本机命令行工具会自动识别；按需填写 API 密钥或添加自定义 ACP 工具。
2. **创建空间** —— 点击新建**聊天空间**或**任务空间**、在欢迎页直接选择**预设团队**开局，或点击「从对话开始」导入外部会话；随后指定已有项目文件夹或使用 Sepio 托管文件夹。
3. **协同推进** —— 在聊天空间发消息或 `@` 点名互动；在任务空间回答澄清问题、查看成员互审结果或在右侧「计划」面板调整子任务依赖图，确认验证命令后启动执行。
4. **审阅、批注与合并** —— 在右侧栏（可拖拽边缘调整宽度，双击还原）切换「文件」「改动」「计划 / 待议 / 讨论串」「上下文」与「记忆库」，逐行批注 Diff、验收子任务产物，并在 Git 任务完成后一键合并到当前分支。

> [!TIP]
> 在「设置 → 通用」中，你可以随时切换界面与提示词语言（**中文 / English / 跟随系统**）、切换**浅色 / 深色**主题与**舒适 / 紧凑**界面密度、开关桌面完成提醒与 AI 工作防睡眠、调整自动交接上下文阈值，以及指定全局记忆整理模型。

---

## 权限、安全与本地数据

### 四档工作区权限

| 权限档位 | 作用范围与行为 |
| :--- | :--- |
| **只读** | 仅允许浏览文件与参与讨论，不可修改工作区内的任何文件。 |
| **可改文件** | 允许读写共享工作区文件夹内部的文件。 |
| **可运行命令** | 命令起始目录为共享文件夹。聊天空间中，支持审批的引擎在执行命令前会弹出审批卡片；不支持审批的聊天引擎自动降级为「可改文件」。 |
| **全部权限** | 不受共享文件夹路径范围与命令审批限制。 |

> [!IMPORTANT]
> **内嵌 `pi` 权限边界说明**：`pi` 的终端使用当前操作系统账号运行，可访问共享文件夹以外的路径。在「可运行命令」档位下，每条终端命令与每次可写 MCP 调用均需单次交互批准；在缺少交互审批通道的场景（如后台无人值守的任务子任务）会自动禁用命令执行与可写 MCP。受保护的只读目录（如空间记忆库目录）始终对文件写入工具保持只读保护。

### 验证防护、凭据加密与本地存储

- **验证命令防篡改与凭据剥离** —— 运行任务验证命令时，子进程环境会自动剥离 API Key、令牌、密码、Secret 及 `AWS_*` 等敏感环境变量；项目配置文件、脚本及验证命令引用的定义文件均会记录 **SHA-256** 指纹，一旦被修改必须重新经你确认后才会执行。
- **密钥加密与快照脱敏** —— API 密钥与 MCP 密钥保存在本机数据目录中，系统加密（`Electron safeStorage`）可用时自动加密落盘。向直连 API 模型发送工作区快照时，自动忽略 Git 忽略项并排除 `.env`、`.npmrc`、`.pypirc`、SSH 私钥及 `.pem`/`.key` 等敏感文件；内置文件历史同样会对密钥内容脱敏。
- **本地数据存储位置**：
  - **安装版**：`%APPDATA%\Sepio\data` (Windows) · `~/Library/Application Support/Sepio/data` (macOS) · `~/.config/Sepio/data` (Linux)
  - **源码版**：`./data/`（正常模式） · `./data-mock/`（演示模式）
- **文件历史与超时兜底** —— 内置文件历史最多跟踪 3,000 个不超过 1 MiB 的文本文件。命令行 / `pi` 连续 20 分钟无输出、API 流连续 10 分钟无响应时会自动终止并报错，防止任务无限挂起（可通过环境变量 `RT_IDLE_MINUTES` 调整，等待人工审批期间不计时）。

---

## 验证进展

- **自动化测试与真实账号实测** —— 内嵌 `pi`、Claude Code 绑定第三方接口、长会话自动交接、空间记忆库、多轮任务空间、角色卡挂载 Skill/MCP 及 ACP 接入均已通过模拟引擎自动化测试覆盖；真实 API Key / 真实账号及各 ACP 预设（`Cursor`、`Antigravity`、`CodeBuddy`、`Trae`、`ZCode`）的端到端实测正在持续推进。
- **跨平台真机验证** —— 近期版本主要在 Windows 环境完成完整验证；macOS 与 Linux 安装包由 GitHub Actions 自动构建，完整的跨平台真机验证（含 Claude Code 独立会话目录、系统托盘与原生通知表现）持续推进中。欢迎通过 [GitHub Issues](https://github.com/xxxpixel-x/sepio/issues) 提交反馈。

---

## 开发与文档

```sh
# 执行 JS 语法检查、包元数据校验与完整自动化测试套件（使用模拟 AI）
npm run verify

# 启动演示模式桌面端（不调用真实 AI，数据隔离在 data-mock/）
npm run mock

# 打包当前操作系统的安装包，输出到 dist/
npm run dist

# 按事件时序离线回放指定空间，用于对比与评测记忆整理模型
node scripts/replay-memory.mjs --space data/spaces/<空间ID>.json --mock
```

### 相关文档

- [使用指南](docs/usage.md)
- [支持导入的对话来源与扩展方法](docs/importers.md)
- [架构说明、开发与发布流程](docs/development.md)
- [贡献指南](CONTRIBUTING.md)

---

## 开源许可与致谢

Sepio 采用 [MIT License](LICENSE) 开源。

- AI 品牌图标来自 [LobeHub](public/icons/LICENSE.md)。
- 任务空间的协调者 / 工作者分工与子任务依赖图设计参考了 [Orca](https://github.com/stablyai/orca)。
- 完整第三方依赖声明详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
