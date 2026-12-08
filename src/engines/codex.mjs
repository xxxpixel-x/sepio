// OpenAI Codex 命令行（codex exec）。使用 Codex 自己的登录（ChatGPT 账号或其配置的服务商）。
import { t as tr } from '../i18n.mjs';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dirs, hasSkill, parseCodexServers } from '../extension-scan.mjs';
import { mountedSkills, skillPrompt } from './mounted-skills.mjs';
import { approvalNote, mcpApproval, readonlyServers, refusal } from './tool-approval.mjs';
import { AbortedError, editActivity, findOnPath, isFile, isWin, capture, runJsonl, nodeShimCommand, brief } from './proc.mjs';
import { usageOf, quotaOf, uncached } from './usage-fields.mjs';

export const meta = {
  skills: true, mcp: true, noTools: false,
  images: true,
  id: 'codex',
  label: 'Codex',
  kind: 'cli',
  vendor: 'OpenAI',
  defaultName: 'Codex',
  color: '#10a37f',
  logo: 'codex',
  get models() { return [['', tr('默认')]]; },
  freeModel: true, // 允许手动填模型名
  efforts: ['', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'], // 具体型号支持哪些，detect 时从 codex debug models 查
  get capabilities() { return tr('读写共享文件、在共享文件夹内运行命令（沙箱）、联网搜索'); },
  approvals: true, // 运行命令前可以先问你（走 app-server）
  // 长会话：codex exec resume / app-server thread/resume（0.169 实测）。会话只能写在 CODEX_HOME/sessions，会出现在你的 Codex 历史里
  resume: true,
  // codex exec 的输出只有 token；上下文窗口和账号额度只有走 app-server（运行命令前先问你）时才有（0.169 实测）
  usage: { tokens: true, context: true, quota: true },
};

// Codex 的输入 token 含缓存命中（0.169 实测：total = input + output），换成没命中的部分
const tokensOf = (input, cached, cacheWrite, output) => ({
  input: uncached(input, cached, cacheWrite), output, cacheRead: cached, cacheWrite,
});

/** codex exec 的 turn.completed.usage：{ input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens, reasoning_output_tokens }（0.169 实测） */
export function execUsage(u) {
  if (!u) return undefined;
  return usageOf(tokensOf(u.input_tokens, u.cached_input_tokens, u.cache_write_input_tokens, u.output_tokens));
}

// Windows 上 Codex 桌面版是应用商店应用，codex.exe 在包目录里，需要问系统要安装位置
let storeLookup = null;
function findInStorePackage() {
  if (!isWin) return Promise.resolve(null);
  storeLookup ||= new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '(Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation'],
    { windowsHide: true, timeout: 20000 }, (err, stdout) => {
      const loc = String(stdout || '').trim();
      const exe = loc ? path.join(loc, 'app', 'resources', 'codex.exe') : null;
      resolve(exe && isFile(exe) ? exe : null);
    });
  });
  return storeLookup;
}

export async function findBin(override) {
  if (override && isFile(override)) return override;
  if (process.env.CODEX_BIN && isFile(process.env.CODEX_BIN)) return process.env.CODEX_BIN;
  const onPath = findOnPath('codex');
  if (onPath) return onPath;
  const found = await findInStorePackage();
  if (!found) storeLookup = null; // 之后装了还能再找到
  return found;
}

export async function detect({ binOverride } = {}) {
  const bin = await findBin(binOverride);
  if (!bin) return { available: false, ready: false, note: tr('没有找到 Codex。安装 Codex 桌面版或 Codex 命令行后重新检测。') };
  const [ver, login, catalog] = await Promise.all([capture(bin, ['--version']), capture(bin, ['login', 'status']), capture(bin, ['debug', 'models'])]);
  const status = brief(login.stdout || login.stderr, 120);
  const loggedIn = login.ok && /logged in/i.test(status) && !/not logged in/i.test(status);
  return {
    available: true,
    ready: loggedIn,
    bin,
    version: brief(ver.stdout, 40),
    ...modelsOf(catalog.stdout),
    note: loggedIn ? tr('已登录（{0}）', [status]) : tr('还没有登录（{0}）。打开 Codex 桌面版登录，或在终端运行：', [status || tr('未知状态')]),
    command: loggedIn ? null : `& "${bin}" login`,
  };
}

// codex debug models 输出的型号目录：可选的型号，以及每个型号支持的思考档位
function modelsOf(json) {
  let list;
  try { list = JSON.parse(json).models; } catch { return {}; }
  if (!Array.isArray(list)) return {};
  const shown = list.filter((m) => m?.slug && m.visibility !== 'hide').sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
  return {
    models: shown.map((m) => [m.slug, m.display_name || m.slug]),
    efforts: Object.fromEntries(shown.map((m) => [m.slug, (m.supported_reasoning_levels || []).map((l) => l.effort).filter(Boolean)])),
  };
}

// Codex 在 Windows 上用 PowerShell 包了一层，去掉外壳只留真正的命令
function unwrapCommand(cmd) {
  const c = String(cmd || '');
  const m = c.match(/powershell(?:\.exe)?"?\s+-Command\s+(.*)$/is);
  return m ? m[1].replace(/^['"]|['"]$/g, '') : c;
}
const shortCommand = (cmd) => brief(unwrapCommand(cmd).replace(/\s+/g, ' '), 70);

// 审批使用完整命令，活动摘要可能省略外层 shell 或程序路径。
export function approvalCommand({ command, commandActions }) {
  return command || (commandActions || []).map((a) => a.command).filter(Boolean).join(' && ');
}

// 除了「全部权限」，不让 Codex 用上你账号和个人配置里的外部连接：
// 应用连接器（Gmail、Slack、GitHub…）、插件、hooks、MCP 服务。型号、登录等其余设置照旧。
const disableExtensions = ['--disable', 'apps', '--disable', 'plugins', '--disable', 'hooks'];
const codexHome = () => process.env.SEPIO_CODEX_HOME || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
function skillIsolationArgs(skills, home, agentsSkillsDir) {
  const selected = new Set(mountedSkills(skills).map(dir => fs.realpathSync(path.join(dir, 'SKILL.md'))));
  const disabled = new Set();
  for (const root of [agentsSkillsDir, path.join(home, 'skills')]) for (const name of dirs(root)) {
    const dir = path.resolve(root, name);
    if (!hasSkill(dir)) continue;
    const file = path.join(dir, 'SKILL.md'), real = fs.realpathSync(file);
    if (!selected.has(real)) {
      // Codex can discover a linked skill by its CLI path or by its resolved path.
      disabled.add(file); disabled.add(real);
    }
  }
  const entries = [...disabled].map(file => `{path=${JSON.stringify(file)},enabled=false}`);
  return entries.length ? ['-c', `skills.config=[${entries.join(',')}]`] : [];
}
const agentsSkillsRoot = home => process.env.SEPIO_AGENTS_SKILLS_DIR || path.join(home ? path.dirname(home) : os.homedir(), '.agents', 'skills');
export function isolationArgs(home, { skills = [], mcp = {}, configuredServers, agentsSkillsDir = agentsSkillsRoot(home) } = {}) {
  home ??= codexHome();
  const args = [...disableExtensions, '-c', 'notify=[]'];
  if (!configuredServers) {
    let config = '';
    try { config = fs.readFileSync(path.join(home, 'config.toml'), 'utf8'); } catch { /* 没有个人配置 */ }
    configuredServers = Object.keys(parseCodexServers(config));
  }
  args.push(...mountedServerArgs(mcp, configuredServers.filter(name => !Object.hasOwn(mcp, name))));
  args.push(...skillIsolationArgs(skills, home, agentsSkillsDir));
  return args;
}

const tomlKey = key => /^[\w-]+$/.test(key) ? key : JSON.stringify(key);
// 0.169 的 -c 会按点拆左侧键名，即使键上有引号。把服务名、环境变量名和请求头名放在右侧 TOML 表里。
function tomlValue(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return JSON.stringify(value);
  return '{' + Object.entries(value).map(([key, v]) => `${tomlKey(key)}=${tomlValue(v)}`).join(',') + '}';
}
function mountedServerArgs(mcp, disabled = []) {
  const servers = Object.create(null);
  for (const id of disabled) servers[id] = { enabled: false };
  for (const [id, config] of Object.entries(mcp)) {
    const fields = { enabled: true };
    for (const key of ['command','args','url','env']) if (config[key] !== undefined) fields[key] = config[key];
    if (config.headers) fields.http_headers = config.headers;
    servers[id] = fields;
  }
  return Object.keys(servers).length ? ['-c', 'mcp_servers=' + tomlValue(servers)] : [];
}
export { skillPrompt };
// 受信任项目自己的 .codex/config.toml 也可能挂载服务。按 CLI 在本轮 cwd 看到的有效配置禁用其余服务。
async function isolatedTurnArgs(bin, cwd, skills, mcp, signal) {
  const list = await capture(bin, ['mcp', 'list', '--json', ...disableExtensions], { cwd, signal });
  if (signal?.aborted) throw new AbortedError();
  let servers;
  if (list.ok) {
    try { servers = JSON.parse(list.stdout); } catch { /* 无法核实清单 */ }
  }
  if (!Array.isArray(servers) || !servers.every(s => typeof s?.name === 'string' && s.name)) {
    throw new Error(tr('无法读取 Codex 的 MCP 服务列表，请检查 Codex 配置。'));
  }
  return isolationArgs(undefined, { skills, mcp, configuredServers: servers.map(s => s.name) });
}
function emit(text, message, onDelta) {
  if (typeof message !== 'string' || !message) return text;
  const piece = (text ? '\n\n' : '') + message.trim();
  onDelta(piece);
  return text + piece;
}

/** 接不上上次的会话（被删了、过期了）：调用方据此改发完整上下文开新会话。 */
const resumeFailedError = (why) => Object.assign(new Error(tr('Codex 接不上上次的会话：{0}', [brief(why, 200)])), { resumeFailed: true });

/**
 * sessionId：续接这个会话（只发新内容，系统提示不再重复）；keepSession：新开的会话要留着，返回它的 sessionId。
 * 两者都没有时照旧一次性（--ephemeral）。
 */
export async function runTurn({ system, prompt, images = [], skills = [], mcp = {}, readonlyMcp = [], model, effort, cwd, access = 'edit', noTools = false, signal, onDelta = () => {}, onActivity = () => {}, onRaw, onApproval, binOverride, sessionId, keepSession = false }) {
  const bin = await findBin(binOverride);
  if (!bin) throw new Error(tr('没有找到 Codex'));
  if (noTools) { skills = []; mcp = {}; access = 'read'; }
  // 0.169 的 untrusted 仍会按工具注解或个人审批配置直接执行 MCP。两种 run 入口都只挂资源库标为只读的服务。
  if (access !== 'full') mcp = readonlyServers(mcp, readonlyMcp);
  const mountArgs = access === 'full' ? [...mountedServerArgs(mcp), ...skillIsolationArgs(skills, codexHome(), agentsSkillsRoot())]
    : await isolatedTurnArgs(bin, cwd, skills, mcp, signal);
  system += skillPrompt(skills);
  const persist = !!sessionId || !!keepSession;
  const input = sessionId ? prompt : `${system}\n\n${prompt}`;
  if (!noTools && access === 'run' && onApproval) return runAsking({ bin, images, mountArgs, mcp, input, model, effort, cwd, signal, onDelta, onActivity, onRaw, onApproval, sessionId, persist });

  // Codex 的沙箱：只读档 = read-only；全部权限 = 不设沙箱；其余 = 只能写共享文件夹（它运行命令也被限制在这个沙箱里）
  const sandbox = access === 'read' ? 'read-only' : access === 'full' ? 'danger-full-access' : 'workspace-write';
  // exec resume 不认 -s / -C：沙箱走配置项，目录靠进程的工作目录
  const args = [...(noTools ? [] : ['--search']), 'exec', ...(sessionId ? ['resume'] : []), '--json', '--skip-git-repo-check',
    ...(persist ? [] : ['--ephemeral']), ...(sessionId ? ['-c', `sandbox_mode="${sandbox}"`] : ['-s', sandbox, '-C', cwd])];
  args.push(...mountArgs);
  if (model) args.push('-m', model);
  if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
  // 图片由 Codex 自己读取，不需要给沙箱内的命令开放数据目录。等号避免吞掉 stdin 的「-」。
  args.push(...images.map((i) => `--image=${i.path}`), ...(sessionId ? [sessionId] : []), '-');

  let text = '';
  let failure = null;
  let usage;
  let threadId = null;
  const warnings = [];

  const r = await runJsonl({
    ...nodeShimCommand(bin, args),
    cwd,
    input,
    signal,
    onRaw,
    onEvent(ev, ctl) {
      const item = ev.item || {};
      if (ev.type === 'thread.started') threadId = ev.thread_id || null;
      else if (ev.type === 'item.started') {
        if (item.type === 'command_execution') onActivity({ kind: 'command', label: tr('运行 {0}', [shortCommand(item.command)]) });
        else if (item.type === 'web_search' && item.query) onActivity({ kind: 'search', label: tr('搜索：{0}', [brief(item.query, 60)]) });
      } else if (ev.type === 'item.completed') {
        if (item.type === 'agent_message') text = emit(text, item.text, onDelta);
        else if (item.type === 'file_change') {
          // changes 可能是数组 [{ path }]，也可能是 { 路径: {...} }
          const list = Array.isArray(item.changes) ? item.changes.map((c) => c.path) : Object.keys(item.changes || {});
          for (const p of list) onActivity(editActivity(p, tr('修改 {0}', [path.basename(p || '')])));
        } else if (item.type === 'web_search' && item.query) onActivity({ kind: 'search', label: tr('搜索：{0}', [brief(item.query, 60)]) });
        else if (item.type === 'mcp_tool_call') onActivity({ kind: 'tool', label: `${item.server || ''} ${item.tool || ''}`.trim() || tr('工具') });
        else if (item.type === 'error' && !/Ignored unsupported/i.test(item.message || '')) warnings.push(item.message);
      } else if (ev.type === 'turn.completed') {
        usage = execUsage(ev.usage);
        ctl.finish(); // 回合结束后进程还会逗留几十秒，不等它
      } else if (ev.type === 'turn.failed') {
        failure = ev.error?.message || tr('回合失败');
        ctl.finish();
      } else if (ev.type === 'error') {
        failure = ev.message || tr('未知错误');
      }
    },
  });

  if (sessionId && !threadId) throw resumeFailedError(failure || warnings[0] || r.stderr);
  if (failure) throw new Error(`Codex：${brief(failure, 300)}`);
  if (!text.trim()) {
    const why = warnings[0] || r.stderr || tr('退出码 {0}', [r.code]);
    throw new Error(tr('Codex 没有返回内容：{0}', [brief(why, 300)]));
  }
  return { text, trackedWrites: true, ...(persist ? { sessionId: threadId || sessionId } : {}), ...(usage ? { usage } : {}) };
}

// ---------- 运行命令前先问你：app-server ----------
// codex exec 没法中途问人。「可运行命令」档改用 app-server（JSON-RPC，每行一条消息）：
// 它在运行命令之前发来审批请求，回答之后才继续。只读的常见命令（ls、cat 之类）它自己判断为安全，不会来问。

const rpc = (obj) => ({ jsonrpc: '2.0', ...obj });

// app-server 的用量（0.169 实测）：thread/tokenUsage/updated 里 total 是这个会话的合计，
// last 是最后一次请求，modelContextWindow 是窗口；account/rateLimits/updated 里 primary / secondary 是各个额度窗口。
// 续接的会话 total 含以前几轮：base 是这一轮开始前的合计（第一次更新的 total 减去它的 last），减掉后才是这一轮的。
const TOKEN_KEYS = ['inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens'];
const contextUsed = (last) => last ? (last.inputTokens || 0) + (last.outputTokens || 0) : undefined;
export function tokensBefore(first) {
  if (!first?.total) return null;
  return Object.fromEntries(TOKEN_KEYS.map((k) => [k, Math.max(0, (first.total[k] || 0) - (first.last?.[k] || 0))]));
}
export function appServerUsage(tokens, limits, base = null) {
  if (!tokens && !limits) return undefined;
  const t = base ? Object.fromEntries(TOKEN_KEYS.map((k) => [k, Math.max(0, (tokens?.total?.[k] || 0) - base[k])])) : tokens?.total || {};
  const windows = limits ? [limits.primary, limits.secondary] : [];
  return usageOf({
    ...(tokens ? tokensOf(t.inputTokens, t.cachedInputTokens, t.cacheWriteInputTokens, t.outputTokens) : {}),
    contextUsed: contextUsed(tokens?.last),
    contextWindow: tokens?.modelContextWindow,
    quota: quotaOf(windows.map((w) => ({ usedPct: w?.usedPercent, resetsAt: w?.resetsAt }))),
  });
}

async function runAsking({ bin, images, mountArgs, mcp, input, model, effort, cwd, signal, onDelta, onActivity, onRaw, onApproval, sessionId, persist }) {
  let threadId = null;
  let resumeFailed = false;
  let tokens = null;
  let base = null;
  const compactions = [];
  let compactStart, compactRecorded = false;
  let limits = null;
  let text = '';
  let failure = null;
  const warnings = [];

  async function answer(m, ctl) {
    const p = m.params || {};
    const reply = (result) => ctl.send(rpc({ id: m.id, result }));
    let request, decision;
    if (m.method === 'item/commandExecution/requestApproval') {
      request = { command: approvalCommand(p) };
      decision = await ctl.hold(onApproval(request));
      reply({ decision: decision.allow ? 'accept' : 'decline' });
    } else if (m.method === 'mcpServer/elicitation/request') {
      // 即使资源库标为只读，Codex 也可能为普通工具发来确认。其他表单或登录请求不代答。
      const meta = p._meta;
      const confirmation = p.mode === 'form' && p.requestedSchema?.type === 'object' && !Object.keys(p.requestedSchema.properties || {}).length;
      if (!confirmation || !Object.hasOwn(mcp, p.serverName) || meta?.codex_approval_kind !== 'mcp_tool_call'
          || typeof meta.tool_name !== 'string' || !meta.tool_name) {
        return reply({ action: 'decline', content: null });
      }
      request = mcpApproval(p.serverName, meta.tool_name, meta.tool_params ?? {});
      decision = await ctl.hold(onApproval(request));
      reply({ action: decision.allow ? 'accept' : 'decline', content: decision.allow ? {} : null });
    } else if (m.method === 'item/fileChange/requestApproval') {
      return reply({ decision: 'decline' }); // 共享文件夹里的修改不会来问；来问的是文件夹以外的，超出权限
    } else {
      return ctl.send(rpc({ id: m.id, error: { code: -32601, message: tr('这里不支持这个请求') } }));
    }
    // 附的话（同意、拒绝都可以）：用 turn/steer 插进这一轮
    if (decision.note) {
      const text = decision.allow ? approvalNote(request.kind, decision.note) : refusal(request.kind, decision.note);
      ctl.send(rpc({ id: `steer-${m.id}`, method: 'turn/steer', params: { threadId: p.threadId, expectedTurnId: p.turnId, input: [{ type: 'text', text, text_elements: [] }] } }));
    }
  }

  const r = await runJsonl({
    ...nodeShimCommand(bin, ['app-server', ...mountArgs, '-c', 'web_search="live"']),
    cwd,
    keepInput: true,
    signal,
    onRaw,
    input: [
      rpc({ id: 'init', method: 'initialize', params: { clientInfo: { name: 'sepio', title: 'Sepio', version: '1' } } }),
      rpc({ method: 'initialized' }),
      sessionId
        ? rpc({ id: 'thread', method: 'thread/resume', params: { threadId: sessionId, cwd, sandbox: 'workspace-write', approvalPolicy: 'untrusted', excludeTurns: true, ...(model ? { model } : {}) } })
        : rpc({ id: 'thread', method: 'thread/start', params: { cwd, sandbox: 'workspace-write', approvalPolicy: 'untrusted', ephemeral: !persist, ...(model ? { model } : {}) } }),
    ],
    onEvent(m, ctl) {
      if (m.method && m.id != null) {
        answer(m, ctl).catch(err => { failure = err.message || tr('请求失败'); ctl.finish(); });
        return;
      }
      if (m.id != null) {                                                // 我们请求的结果
        if (m.error && !String(m.id).startsWith('steer-')) {
          failure = m.error.message || tr('请求失败');
          resumeFailed = !!sessionId && m.id === 'thread';
          ctl.finish();
        } else if (m.id === 'thread') {
          threadId = m.result.thread.id;
          const params = { threadId, input: [
            { type: 'text', text: input, text_elements: [] }, ...images.map((i) => ({ type: 'localImage', path: i.path })),
          ] };
          if (effort) params.effort = effort;
          ctl.send(rpc({ id: 'turn', method: 'turn/start', params }));
        }
        return;
      }
      const p = m.params || {};
      const item = p.item || {};
      if (m.method === 'thread/compacted' || (m.method === 'item/completed' && item.type === 'contextCompaction')) {
        // 同一次压缩可能发两种通知；两者之间没有新的用量时只记录一次。
        if (!compactRecorded) {
          const preTokens = compactStart ?? contextUsed(tokens?.last);
          compactions.push({ trigger: 'auto', ...(preTokens > 0 ? { preTokens } : {}) });
          compactRecorded = true;
        }
        compactStart = undefined;
      } else if (m.method === 'item/started') {
        if (item.type === 'contextCompaction') compactStart = contextUsed(tokens?.last);
        if (item.type === 'commandExecution') onActivity({ kind: 'command', label: tr('运行 {0}', [shortCommand(item.command)]) });
      } else if (m.method === 'item/completed') {
        if (item.type === 'agentMessage') text = emit(text, item.text, onDelta);
        else if (item.type === 'fileChange') for (const c of item.changes || []) onActivity(editActivity(c.path, tr('修改 {0}', [path.basename(c.path || '')])));
        else if (item.type === 'webSearch' && item.query) onActivity({ kind: 'search', label: tr('搜索：{0}', [brief(item.query, 60)]) });
        else if (item.type === 'mcpToolCall') onActivity({ kind: 'tool', label: `${item.server || ''} ${item.tool || ''}`.trim() || tr('工具') });
      } else if (m.method === 'thread/tokenUsage/updated') {
        compactRecorded = false;
        if (sessionId && !base) base = tokensBefore(p.tokenUsage);
        tokens = p.tokenUsage || tokens;
      } else if (m.method === 'account/rateLimits/updated') {
        limits = p.rateLimits || limits;
      } else if (m.method === 'error' && !p.willRetry) {
        warnings.push(p.error?.message);
      } else if (m.method === 'turn/completed') {
        if (p.turn?.status === 'failed') failure = p.turn.error?.message || tr('回合失败');
        ctl.finish();
      }
    },
  });

  if (resumeFailed) throw resumeFailedError(failure);
  if (failure) throw new Error(`Codex：${brief(failure, 300)}`);
  if (!text.trim()) {
    const why = warnings.find(Boolean) || r.stderr || tr('退出码 {0}', [r.code]);
    throw new Error(tr('Codex 没有返回内容：{0}', [brief(why, 300)]));
  }
  const usage = appServerUsage(tokens, limits, base);
  return { text, trackedWrites: true, ...(persist ? { sessionId: threadId } : {}),
    ...(usage ? { usage } : {}), ...(compactions.length ? { compactions } : {}) };
}
