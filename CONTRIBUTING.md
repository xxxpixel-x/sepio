# 贡献指南

欢迎提交问题反馈、功能建议和 Pull Request。新功能可以先用 Issue 说明使用场景和预期行为。

## 本地开发

1. 安装 Node.js 22.19.0 或以上，以及 Git。
2. 克隆仓库，执行 `npm ci`。
3. 用 `npm run mock` 体验不需要账号的演示模式，或用 `npm start` 接入本机 AI。
4. 修改后执行 `npm run verify`；涉及界面时，手动检查相应操作。

模块分工和测试范围见 [开发说明](docs/development.md)。想让 Sepio 能导入某个 AI 软件的对话，见 [导入来源与新增方法](docs/importers.md)。

## 改动约定

- 使用 ES modules（`.mjs`）；Electron 入口与 preload 保持 CommonJS（`.cjs`）。
- 沿用现有风格：两个空格缩进、单引号、分号；按 `.editorconfig` 保存。
- 只在新增行为或修复回归时补充有意义的测试；普通文案无需专门测试。
- 新增依赖时同时更新 `package.json` 和 `package-lock.json`，说明引入原因。
- 用户可见行为变化时，同步更新 README 或使用指南。
- 一个 PR 聚焦一个问题，说明改前、改后和验证结果。真实 AI 没有实测时请明确写出。
- 欢迎帮忙实测这些还只在 Windows 上验证过、或完全没实测的部分：Claude Code 长会话放在 Sepio 数据目录（`CLAUDE_CONFIG_DIR` 做法）在 macOS / Linux 上是否可用；“设置 → 自定义 AI”里 Cursor、Antigravity、CodeBuddy、Trae、ZCode 预设的启动命令和续接会话（`session/load`）。预设在 `public/js/settings/connections.js` 的 `ACP_PRESETS`，改命令或新增一家只需改这一处。

## Adding a language / translations

UI translations live in `public/i18n.js`. Backend messages, Electron dialog text and AI prompts live in `src/i18n.mjs`. Both export `zh`, `en` and `t(key, vars)` (usually imported as `tr`). Short keys use the Chinese source text, which also supplies the fallback. Long prompts have named keys with explicit Chinese entries. Add the English entry alongside each new key and keep `{0}` / `{name}` placeholders consistent. Add static HTML labels with `data-i18n`, or `data-i18n-title`, `data-i18n-placeholder` and `data-i18n-aria-label` for attributes.

To add a language, extend the tables, locale resolver, settings validation and language selector in `public/js/engines.js`. Backend translations run in a language context that reads the current settings, so queued turns use the latest choice. Keep parsers compatible with every supported protocol marker, including stored Chinese history. Add made-up fixtures in `test/i18n.test.mjs` and run `npm run verify`.

## 反馈与数据

Issue 中附上复现步骤、Windows / Node.js / CLI 版本、脱敏报错。不要提交 `data/`、`data-mock/`、API key、真实会话或原始调试日志；测试样例应自行构造。

提交的贡献按本项目 [MIT License](LICENSE) 发布。第三方代码或素材需要保留来源与原许可。
