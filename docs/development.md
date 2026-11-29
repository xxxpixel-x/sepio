# 开发说明

[返回中文首页](../README.zh-CN.md) · [English README](../README.md)

## 运行方式

项目使用 Electron 和原生 JavaScript，没有前端打包步骤。`npm ci` 按锁文件安装依赖，`npm start` 打开桌面窗口，`npm run mock` 使用模拟引擎和独立数据目录。

Node.js 最低版本为 22.19.0（内嵌 `@earendil-works/pi-coding-agent` 与 Electron 依赖要求）。

源码运行时数据在项目里的 `data/`；打包后程序目录只读，数据改放在 Electron 的 `userData` 目录（见 `electron/main.cjs`）。macOS / Linux 从图形界面启动时拿不到终端的 PATH，主进程启动时会向登录 shell 要一份补上，否则找不到命令行 AI。

Electron 主进程启动仅监听 `127.0.0.1` 的 HTTP 服务，并以随机端口打开本机界面。界面通过 JSON API 操作空间，通过 SSE 接收消息、文件与任务进度。API 请求通过 Electron `net.fetch` 使用系统代理。

## 模块职责

| 模块 | 职责 |
| --- | --- |
| `electron/main.cjs` | 桌面生命周期、本机服务、系统代理、系统加密 |
| `electron/preload.cjs` | 向界面暴露选择文件夹、主题和点通知打开空间 |
| `src/app-server.mjs` | 静态资源、JSON API、SSE、Host 与跨站请求检查。解析定时任务的所属与目标空间，通过 hooks 转交聊天方案、发回轮次总结。按空间比较前后两次 `taskAlerts`，只通知新出现的事项 |
| `src/space.mjs` | 管理空间数据、保存与事件，提供聊天、轮次、单轮任务、待议清单、讨论串、记忆库和导入的宿主接口，检查归档写权限与动作所属轮次。讨论串有独立的消息、会话和事件，参与空间的运行状态、归档、退出与删除 |
| `src/chat.mjs` | 聊天队列、点名与停止规则、单次发言与会话续接、命令审批 |
| `src/thread.mjs` | 管理任务空间的讨论串，每串使用一个独立的 `Chat`。选参与者、保存引用、构造本串的只读背景，整理结论并在用户确认后交给待议清单 |
| `src/members.mjs` | 成员校验与起名 |
| `src/rounds.mjs` | 管理任务空间的 `runs[]`，从当前 HEAD 开轮，按轮查询历史、归档和恢复空间。结算回到空闲后通知待议清单，确认提议开轮时关联选中的条目 |
| `src/backlog.mjs` | 管理跨轮的待议清单，按文本和有效否决记忆去重。排队的条目在空闲时生成目标提议，确认后记录轮次。跟踪加进本轮的原消息和否决出处，重启时恢复未完成的操作 |
| `src/propose.mjs` | 使用任务宿主的只读项目快照和记忆上下文，独立调用指定成员获取定时优化建议。Space 负责取消调用，并把返回的建议交给待议清单 |
| `src/task-roles.mjs` | 校验四个阶段的成员 ID，迁移旧的 `discuss` 选项，在设置更新和下一轮继承时处理已移除的成员 |
| `src/taskrun.mjs` | 起草人负责澄清和规划，最多两轮互审，有分歧时等待逐项裁决并由起草人定稿。协调者处理中途与空闲消息，按判断交给宿主记录点子或开讨论串，按用户改判重新处理原话，并整理待议目标。按执行名单派活，将成员报告中的顺手发现交给待议清单，按档位推进验证、修复、审查、总结和合并 |
| `src/decision-undo.mjs` | 记录一次改计划涉及的字段和子任务顺序，改判前检查后续编辑和审查状态，撤回该判断仍可恢复的计划字段或补充说明，保留执行记录 |
| `src/verify.mjs` | 过滤检查进程环境，按顺序用系统 shell 执行已确认的命令（`shell: true`，Windows 使用 cmd.exe），管理超时和取消，保留输出末尾并比较失败特征 |
| `src/check-definitions.mjs` | 列出检查命令的定义文件，按原始字节计算 SHA-256，按需为暂停卡片读取改动预览 |
| `src/turn-runner.mjs` | 聊天与任务共用的单次引擎调用、流式输出、日志和文件块 |
| `src/prompts.mjs` | 聊天提示词、发言人标记与附件文本 |
| `src/task-prompts.mjs` | 任务阶段的双语提示词和协议解析，包括澄清、方案与执行名单校验、逐轮互审、分歧整理、验证结论、协调者的 `idea` 和 `discuss` 判断、待议目标和成员报告中的顺手发现。无法识别的互审意见保留原文，分歧整理失败时提供原文供用户裁决 |
| `src/attachments.mjs` | 输入框里的附件：暂存在空间数据目录，图片按文件头识别，普通文件发送时复制到共享文件夹的附件目录 |
| `src/workspace.mjs` | 文件扫描、读写、改动记录、撤销冲突检测 |
| `src/git.mjs` | Git worktree、提交、对比与合并 |
| `src/store.mjs` / `src/settings.mjs` | 空间持久化、连接配置、自定义 ACP 配置、自动交接阈值、密钥编码与界面脱敏 |
| `src/context.mjs` | token 估算、模型上下文窗口预设、总预算缩减顺序与快照拆解 |
| `src/usage.mjs` | 汇总成员和后台用量，判断仍有效的额度是否达到提醒线。界面从 `/api/app` 取得同一提醒线 |
| `src/memory/` | 空间记忆库存储（`store.mjs`）、写入规则（`rules.mjs`）、与前情提要联合整理（`organize.mjs`）和检索。`service.mjs` 的 `recordDropped(item)` 按条目 ID 写一次用户确认的否决，带上原消息或轮次、子任务与尝试的出处 |
| `src/scheduler.mjs` | 单次、每周与固定间隔定时任务调度、跳过重叠与运行记录。定时优化通过 `actions.propose(spaceId, { memberId, max })` 取得实际新增条数，保存为成功记录的 `added` |
| `src/roles.mjs` / `src/extensions.mjs` / `src/library-routes.mjs` | 双语角色卡、团队、Markdown 导入导出、本机 Skill/MCP 扫描安装、集市清单与 `/api/library/*` 路由 |
| `src/imports.mjs` | 导入方式、摘要、主题简报、补导和背景版本 |
| `src/importers/` | 只读解析外部工具的会话记录，以及粘贴文字和导出文件的整理（新增来源见 [importers.md](importers.md)） |
| `src/engines/` | CLI / 内嵌 `pi` / ACP / API 适配器与统一注册表 |
| `public/` | 界面与静态素材：`app.js` 是入口（路由与启动），各部分在 `public/js/`（`util.js` 是工具和全局状态，不依赖其他模块）。样式变量在 `public/css/tokens.css`，其他样式只用变量 |
| `public/js/slots.js` | 挂载点：设置分类（`settings`）、资源库分类（`library`）、空间设置标签（`spaceTabs`）、右侧栏面板（`panels`）都用 `register(slot, def)` 注册，加功能加一个文件，不改布局 |
| `public/js/pages.js` / `rightbar.js` | 整页视图（`#/settings/<id>`、`#/library/<id>`）；右侧栏（一次看一个面板，能收起） |
| `public/js/backlog.js` | 注册任务空间的「待议」面板，处理单条和批量操作、按空间保存本机已读状态，以及从判断卡片定位到条目 |
| `public/js/threads.js` | 注册任务空间的「讨论串」面板，呈现主线引用卡、串内对话和已关闭的讨论，处理选人、发言、停止与结论确认 |

`Chat`、轮次管理、`TaskRun`、待议清单、讨论串和导入流程分别通过 `Space.createChatHost()`、`createRoundsHost()`、`createRunHost()`、`createBacklogHost()`、`createThreadsHost()`、`createImportHost()` 访问空间。任务空间的主线消息带 `roundId`，保存在 `data.messages` 中，由宿主的 `addMessage` / `messageDone` 写入。最后一个 `runs[]` 元素是当前轮。`closed` 表示本轮已结束，空间仍可收消息。`archived` 表示整个空间只读。

讨论串保存在 `data.threads[]`，旧任务空间从空数组开始。`openThread({ title, memberIds, ref })` 记录开串轮次 `roundId`。引用可用 `ideaId`、`roundId + taskId`、`summaryId` 或协调者开串时的 `messageId` 定位，`ref.text` 保存开串时的原文。主线每串只有一张 `kind: 'thread'`、带 `threadId` 的引用卡。协调者的 `discuss` 判断也保存这个 ID，改判时关闭原串。最新一句由界面从串内消息取得。

`createThreadHost(threadId)` 把 `Chat` 的消息和会话分别绑定到该串的 `messages`、`memberState`。发言通过 `resolveTurnAccess` 取得只读权限。记忆条目沿用现有的检索与预算规则，串内不能按主线消息编号回查散话。串内事件包在 `thread` 事件里。主线判断、自动记忆整理、前情提要都继续从 `data.messages` 取消息。Markdown 导出在各轮之后另列讨论串附录。

动作有 `thread-open`、`thread-message`（可带 `only`）、`thread-stop`、`thread-conclude`（可选 `memberId`）、`thread-confirm` 和 `thread-close`。`concludeThread(id, memberId?)` 返回一至两条字符串，将待确认结果保存在 `draft`。确认时传 `id`、`draftId`、编辑后的 `ideas` 和 `when: 'backlog' | 'now'`。确认的条目以 `source: 'discussion'`、`ref: { threadId }` 走待议清单去重；选 `now` 继续走原有的 `change` 流程。关闭会记录 `closedAt`，正文保留。归档会停止发言和整理，恢复空间后仍可接着聊原先开放的讨论串。

待议清单保存在空间的 `backlog[]`，旧空间缺少该字段时从空清单开始。每条有 `id`、`text`、`source`、`status`、`createdAt`，可用 `ref` 追溯原话或成员的子任务尝试。`roundId` 记录条目被采纳的轮次。面板动作 `idea-add`、`idea-next`、`idea-now`、`idea-drop` 和卡片动作 `decision-redo` 都传当前轮次 ID。空闲时，开轮提议用 `decision.ideaIds` 引用选中的 `next` 项，用户确认开轮后再将这些条目标为 `done`。执行中的 `idea-now` 复用中途消息队列，协调者必须按 `change` 处理。改判以原消息为输入，在原卡片上更新，界面传入卡片修订号防止重复操作。

待议判断改判时，`TaskRun` 通过宿主的 `ideaStatus(id)` 查询条目。`open` 和 `next` 可改判，`now`、`done`、`dropped` 和引用否决记忆的卡片保留原判断。若已撤回一次计划变更，替代判断又失败，原卡保留正文，用 `decision.type: 'answer'`、`error` 和递增的修订号记录结果，清除 `decisionUndo`。原话来自「加进这一轮」时，条目回到加入前的状态。

跨空间的事（同一个文件夹的聊天空间暂时只读、聊天方案转到已有任务空间、把本轮总结发回来源聊天空间、删除空间时软件建的文件夹还有没有别的空间在用）由 `app-server.mjs` 通过 `hooks` 交给各个空间。旧任务空间保留，已有的 `runs[0]` 和未标轮次的消息算第 1 轮。缺少 `kind` 但有轮次记录的空间也按任务空间加载。启动时，服务端为其余不兼容的旧空间创建同一批次的 `legacy-backup/<时间戳>/`。Store 将各空间可移动的托管数据和原始 JSON 记录移入该目录，同名批次加数字后缀。其他空间仍引用的目录留在原处。记录最后移动，遇到错误先将本空间已移动的条目移回，保留记录供下次启动重试。`GET /api/app` 用 `backedUpLegacy` 和 `legacyBackupDir` 返回本次成功数和绝对路径，没有成功备份时路径为 `null`。

聊天转交使用 `GET /api/spaces?kind=task&archived=false` 选目标，然后向 `POST /api/spaces/:chatId/transfer` 提交 `{ spaceId, messageIds, text, when: 'backlog' | 'next' }`。聊天空间核对所选消息、按原顺序生成 `ref: { spaceId, messageIds }`。服务端的 `hooks.transferToTask(targetId, { ref, text, when })` 核对目标仍可写，再交给其 `receiveTransfer`。手选和 AI 整理共用这个确认入口。

转入条目的 `source` 是 `chat`。选择下一轮时，清单先标 `next`，空闲后按来源聊天空间分别出提议卡。单条转交保留用户确认的目标原文。与已有条目重复时复用原条目。已有本地条目可用 `alsoFrom` 保留聊天消息引用，必要时用 `nextFrom` 记录明确选择下一轮的来源。确认卡片后，`decision.source` 随目标保存到 `run.source`。从聊天新建的第一轮同样保存来源，读取旧第一轮时用空间级 `source` 补齐。手动结算用 `postBack` 选择是否发回该轮的总结。自动合并后，有来源和总结的轮次保留 `postBackPending`，在总结卡通过 `round-post-back({ roundId, send })` 处理，也可在历史轮次处理。`hooks.postToSpace` 将总结交给来源聊天空间，接收方按 `taskSpaceId` 和 `taskRoundId` 防重。

定时动作 `{ type: 'propose', spaceId, memberId?, max: 5 }` 的 `spaceId` 是目标任务空间，定义最外层的 `spaceId` 仍是所属空间。`max` 默认 5，取值 1–5。每次触发时从目标的当前设置解析验证成员，交还协调者决定时使用协调者。优化成员在目标项目目录中开启独立的只读会话，API 成员从 `readOnlySnapshot()` 取得项目内容。返回的建议以 `source: 'schedule'` 去重入清单，同一轮执行、讨论串和定时优化可以并行。设置页根据 `unavailableReason` 显示归档或已删除的目标。归档期间到点记 `skipped / space_archived`，恢复后继续按原规则调度。目标删除后到点记 `skipped / space_deleted` 并停用。归档、删除和退出都会取消正在进行的优化。

轮次设置 `roles` 中，`plan`、`verify` 是成员 ID，`review`、`execute` 是有序 ID 名单。各项的 `null` 表示协调者决定，`review: []` 表示不审。互审进度保存在 `run.review`，每次意见和修订关联 `planning.messages` 中的发言。第二轮仍有异议时，轮次进入 `dispute`，三档都须等待。动作 `dispute-resolve` 接收 `roundId` 和逐项的 `choices`。决定按轮次与分歧项写入记忆库，定稿后再按档位确认或执行。

互审中断后，留空重新规划会接着完成中断的步骤。裁决前收到用户意见时，`planning.request.redraft` 标记待重写的草案。起草人根据 `review.draft` 和意见写出新草案后清除此标记，从第一轮重新审阅。裁决后的定稿重试沿用已保存的逐项决定。

子任务有验收标准时，独立验证者要逐项给出结论。没有合适成员的条目标为 `unsure`，三档都交给用户审查。起草合并说明、手动结算选合并和实际合并都会核对项目当前分支与开轮时的 `git.baseBranch`。全自动轮因切换分支暂停后，切回目标分支并继续即可重试。

引擎的差异都写在各自模块的 `meta` 里（`kind`、`resume`、`approvals`、`images`、`continuesImports`、`logo` 等），注册表、导入和界面只看这些字段，不按具体引擎 id 判断。

## 引擎接口

接入新引擎时，在 `src/engines/` 添加模块，并在 `index.mjs` 的 `ENGINES` 中注册。

- `meta`：引擎标识、显示信息、默认模型 / 档位和能力；`kind` 区分 `cli` / `api`，`resume` 表示会话接续能力（`privateSessions` 表示还能把会话放在 Sepio 自己的目录里）。两者有一个为真，这个成员在聊天空间里就用长会话：`runTurn` 收到 `keepSession` 时留住新会话并返回 `sessionId`；收到 `sessionId` 时续接，只发 `prompt`（系统提示已在会话里）；接不上时抛出带 `resumeFailed: true` 的错误，聊天会改发完整上下文开新会话。只有部分实例能续接的（ACP 看对方的 `loadSession`），不能续接时不要返回 `sessionId`。
- 用量：`usage.contextUsed` / `contextWindow` 拿不到时不用填，自动交接会改用 Sepio 的估算和型号预设窗口（`src/session-fill.mjs`）。
- `detect(opts)`：返回可用性、登录状态、说明，可附加动态模型、档位与默认模型。
- `runTurn(opts)`：返回 `{ text, sessionId? }`；通过 `onDelta`、`onActivity`、`onRaw` 报告流式文本、动作与原始事件，并响应 `AbortSignal`。
- API 引擎通过 `file-blocks.mjs` 约定的文件块修改共享文件，CLI 引擎在指定工作目录执行。
- 图片：`meta.images` 为 `true` 的引擎会收到 `images: [{ path, type, name }]`（绝对路径，只含这个成员上次发言之后的新图片）。Claude Code 改用 stream-json 输入带 base64 图片块；Codex `exec` 用 `--image=<路径>`，app-server 用 `localImage`；Gemini API 用 `inline_data`；OpenAI 兼容接口用 `image_url`，接口返回 4xx 时去掉图片重发一次，并在设置里把这个接口记成 `images: false`。看不了图时调用 `onNoImages()`，界面在这次发言前显示「X 看不到图片」。
- 命令审批：`meta.approvals` 为 `true` 的引擎，在 `access` 为 `run` 且收到 `onApproval({ command })` 时，运行命令前先 `await` 它，按返回的 `{ allow, note }` 运行或拒绝，并把附言（同意、拒绝都可能有）转告 AI。Claude Code 用 `--input-format stream-json --permission-prompts host --permission-prompt-tool stdio`，先发 `initialize` 握手，再回答 `can_use_tool` 请求：拒绝时附言写进拒绝信息，同意时紧跟着再发一条用户消息；Codex 改走 `codex app-server`（JSON-RPC），回答 `item/commandExecution/requestApproval`，附言用 `turn/steer` 补发。这一轮结束时还没处理的卡片由 `Space` 作废。不支持审批的 CLI 引擎，在这一档由 `Space` 降为 `edit`。放行规则见 `src/approvals.mjs`。任务协作不传 `onApproval`。

调用方通过注册表判断能力，避免在空间和任务调度中散落特定厂商判断。

## 自动检查

```sh
npm run check
npm test
# 或一次执行
npm run verify
```

检查脚本递归检查源码、界面、Electron、脚本和测试文件的 JavaScript 语法，并核对包元数据与锁文件。

测试使用 Node.js 内置的 `node:test`，无需第三方测试框架，覆盖设置持久化与密钥脱敏、文件历史与撤销、导入背景、任务计划、本机 HTTP 接口、模拟讨论以及 Git / 非 Git 任务协作。全部测试数据位于操作系统临时目录，测试后清理；Git 测试只操作自己创建的临时仓库。

GitHub Actions 在 Windows 和 Ubuntu、Node.js 22.19.0 和 24 上执行同样的检查。CI 设置 `ELECTRON_SKIP_BINARY_DOWNLOAD=1`，不下载桌面二进制、不启动窗口，不需要 AI 凭据。后端测试通过不等同于完整桌面兼容性验证。

涉及 UI 时用 `npm run mock` 检查相关流程。涉及真实引擎时，用对应账号验证登录、模型选择、一次发言、中止与权限，并在 PR 中记录验证范围。

## 打包与发布

`npm run dist` 用 electron-builder 打当前系统的安装包，输出到 `dist/`（Windows `.exe`，macOS 两种芯片的 `.dmg`，Linux `.AppImage` 和 `.deb`），配置在 `package.json` 的 `build` 字段。

发布新版本：

1. 改 `package.json` 里的版本号（`npm version <版本> --no-git-tag-version`），提交。
2. 打标签并推送：`git tag -a v<版本> -m "Sepio v<版本>"`，`git push origin main v<版本>`。
3. [`release.yml`](../.github/workflows/release.yml) 会在三个系统上各自跑检查、打包，把安装包上传到同名 release；release 不存在时自动新建，并按提交生成说明。也可以在 Actions 页面手动运行，给已有标签补打。

安装包没有代码签名。要签名的话，按 electron-builder 文档在仓库 Secrets 里配置证书，再去掉 `mac.identity: null`。

## 数据布局

```text
data/                           正常模式（已忽略；安装版在 userData 目录下）
  settings.json                 本机连接设置
  spaces/
    <空间 ID>.json              成员、消息、任务与导入状态
    <空间 ID>/
      history.json              文件改动历史
      attachments/              输入框里的图片，和还没发送的附件
      files/                    软件管理的共享文件夹
      runs/<任务 ID>/           临时 worktree 和任务文件
data-mock/                      演示模式（已忽略）
```

用户选择的外部共享文件夹仍位于原路径，不能只备份 `data/` 就认为备份了整个项目。`settings.json` 的加密数据绑定本机系统环境，换电脑后可能需要重新配置 key。

## 权限与数据边界

- 内部服务不应暴露到局域网或公网，也不是多用户服务。桌面窗口启用上下文隔离、renderer sandbox，并禁用 Node integration。
- 权限档位会传给各引擎；实际约束依赖该引擎的工具白名单、沙箱和提示词。工作目录不是文件访问沙箱。
- 任务协作会写文件；当前工作者阶段至少使用“可改文件”，即使空间聊天设为“只读”。
- Sepio 用当前用户的权限运行检查命令，其中会执行 AI 改过的代码。子进程环境仅去掉凭据类变量，包括 API key、令牌、密码、secret、access key 和 `AWS_*`。PATH、JAVA_HOME、conda、nvm 等工具链变量照常传递。
- 确认命令时，轮次在 `checkDefinitions` 中保存项目根配置、发现的 shell 脚本和命令直接引用的相对路径文件的 SHA-256。这里的根是检查的运行目录，缺失文件用 `null` 表示。每次验证在实际子任务副本或共享目录重新核对。文件新建、修改或删除时，三档都等用户确认改动后再运行。自动拟定的新命令仍从确认后的下一轮生效。下一轮沿用上一轮确认过的指纹，上一轮里改过的定义文件在新一轮第一次跑检查前也要确认。缺少指纹的旧轮次在首次运行检查前建立基线。
- 定义文件名单和脚本扫描上限见 `src/check-definitions.mjs`。普通测试代码本身在确认范围之外，直接写进命令的文件路径会单独跟踪。检查程序仍能按用户权限访问磁盘。彻底隔离需要操作系统级沙盒，目前尚未实现。
- 文件历史只保存扫描范围内普通文本的版本，不能替代 Git 或完整备份。密钥文件按原始字节的 SHA-256 摘要检测变化，历史只保存路径、时间、作者和新建或删除等元数据。打开工作区时会就地脱敏旧记录，这类改动无法撤销。
- 直接改模式丢弃一次执行、手动撤销子任务时，都按历史倒序检查文件的当前版本。遇到冲突或密钥文件就保留该路径的剩余记录，其他文件继续撤销。判断卡片的 `decision.stopped[].keptFiles` 和 `undo-task` 的 `{ ok, keptFiles }` 列出未退回的路径。历史已淘汰的记录仍留在子任务中。全部撤销成功才标记 `undone`。
- 资源库按启动命令和完整参数数组识别同一个 stdio MCP，HTTP MCP 按 URL 的 origin 识别。换目标时重新检查必填项，仅保存本次填写的值和适用的密钥名。带参数说明的安装会保存 `envKeys` 中的键名、必填和保密标记，便于下次编辑时校验。
- 发给 API 成员的文件快照会省略 Git 忽略项。其他密钥文件只列文件名。Git 不可用或共享文件夹不在仓库内时，仍按文件名保护密钥文件。本地文件面板继续显示扫描到的忽略项。
- 真实调用会将聊天、导入背景或共享文件上下文交给所选引擎。模拟引擎不联网调用 AI，但仍会写文件。
- 主进程提供 `safeStorage` 加解密钩子；不可加密或直接使用无钩子的服务时，key 可能明文保存。对外分享前不要复制设置文件。

## 调试

F12 打开开发者工具，Ctrl+R 刷新界面。需要记录 CLI 原始事件时，在 PowerShell 设置：

```powershell
$env:RT_DEBUG_DIR = Join-Path $PWD 'debug'
npm start
```

`debug/` 已忽略。日志可能包含对话和文件内容，提交 Issue 前先脱敏。

命令行 AI 连续 20 分钟没有任何输出，就算卡死：结束进程，这次发言或子任务报错，可以重试。等你确认命令的时间不计入。跑很久的构建或测试需要更长时间时，用环境变量 `RT_IDLE_MINUTES` 修改（`0` 表示不限）。退出软件时，聊天、任务协作和整理导入里所有正在运行的 AI 进程都会被结束；下次打开时，被打断的子任务显示「软件关闭，这一次中断了」，任务处于暂停状态。首次 Electron 下载失败时，设置环境变量 `ELECTRON_MIRROR`（例如 `https://npmmirror.com/mirrors/electron/`）后重新执行 `npm ci`。
