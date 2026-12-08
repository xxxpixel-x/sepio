// 聊天：轮流发言的调度、单次发言（含会话续接）和运行命令前的审批。
// 发言规则：依次发言（同一时间只有一个 AI 在说话、改文件）；被 @ 的成员优先；
// 所有成员连续表示“没有补充”，或者达到每轮来回上限，就停下来等你。
// 只有一个成员时是单人聊天：你说一句它回一句，不轮流、不限轮次、不认 [跳过] / [结束]。
// 「只问某个人」（userMessage 的 only）：只让这个成员回答，其他人不接话，回答大家照样看得到。
//
// 会话：能续接的成员（meta.resume，或会话放在 Sepio 自己地方的 meta.privateSessions）单人、多人聊天里都用长会话。
// 续接时只发上次之后的新消息（你和其他成员说的都在里面）；单人 / 多人、引擎、型号、档位、设定、权限变了就换新会话，
// 新的长会话先带最近几轮原文。memberState.est 是 Sepio 对这个会话已占上下文的估算，引擎不报用量时用它判断何时交接。
//
// 依赖的是一个很窄的“宿主”接口（见 space.mjs 的 createChatHost），不直接碰 Space：
//   host.members / messages / memberState / access / maxTurns / allowedPrograms（可写）
//   host.registry / ws / workspacePath / promptView() / assertAllowed()
//   host.track(promise) / emit(ev) / save()
import { t as tr } from './i18n.mjs';
import { randomUUID } from 'node:crypto';
import { systemPrompt, buildTurnContext, parseMarkers, mentionsIn, recentStart } from './prompts.mjs';
import { runAgentTurn } from './turn-runner.mjs';
import { resolveTurnAccess } from './access.mjs';
import { importBlocks, briefVersions, resumeNote, resumeOpts } from './imports.mjs';
import { isPreapproved, parseCommand, normalizeAllowed } from './approvals.mjs';

import { withOverflowRetry, estimateTokens, contextWindowFor } from './context.mjs';

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
// 新开的长会话先带最近几轮原文（更早的等第三批的交接说明和记忆库）
const RECENT_ROUNDS = 3;
// 这些变了，之前的会话就不再适用（续接的会话不会再收到新的系统提示）
const sessionSig = (member, solo, access, asks) => JSON.stringify([solo, member.engine, member.source || '', member.model || '', member.effort || '', member.persona || '', access, asks]);

export class Chat {
  constructor(host) {
    this.host = host;
    this.running = false;
    this.queue = [];
    this.current = null;
    this.approvals = new Map(); // 等你确认的命令：id -> { ap, msg, resolve }
  }

  /** 给界面的发言状态。 */
  get status() {
    return { running: this.running, speaking: this.current?.msg.id || null, queue: this.queue.map((q) => q.memberId) };
  }

  /** 只有一个成员：单人聊天。 */
  get solo() { return this.host.members.length === 1; }

  // ---------- 对外操作 ----------
  /** opts.only：成员 id，只让他回答这一条，其他人不接话。 */
  userMessage(text, attachments = [], { only = null } = {}) {
    const h = this.host;
    text = str(text, 20000);
    if (!text && !attachments.length) throw new Error(tr('消息不能为空'));
    if (only != null && !h.members.some((m) => m.id === only)) throw new Error(tr('没有这个成员'));
    h.assertAllowed();
    const msg = { id: randomUUID(), kind: 'user', name: tr('我'), text, ts: Date.now() };
    if (attachments.length) msg.attachments = attachments;
    if (only && !this.solo) msg.only = only;
    h.messages.push(msg);
    h.emit({ type: 'message', message: msg });
    h.save();

    const mentioned = mentionsIn(text, h.members, null);
    this.turns = 0;
    this.passesInRow = 0;
    if (this.solo || msg.only) {
      // 单人聊天：你说一句它回一句（它正在说时发的，等它说完再回一次）；只问某人：其他人这次都不接话
      const id = msg.only || h.members[0].id;
      this.queue = [{ memberId: id, reason: msg.only ? 'only' : 'turn' }];
      this.onlyQueued = true;
      this.onlyMember = msg.only || null;
    } else if (mentioned.length) {
      // 点名了：只让被点名的人回应（他们之间再互相 @ 会继续）
      this.queue = [...mentioned.map((id) => ({ memberId: id, reason: 'mention' })), ...(this.running ? this.queue : [])];
      if (!this.running) this.onlyQueued = true;
    } else if (!this.running) {
      this.onlyQueued = false;
      this.queue = this.rotation({ includeLast: true });
    } else {
      this.onlyQueued = false; // 进行中插话：下一位就会看到并回应
    }
    this.emitState();
    h.track(this.pump());
    return msg;
  }

  continueDiscussion() {
    if (this.running) return;
    this.host.assertAllowed();
    this.turns = 0;
    this.passesInRow = 0;
    this.onlyQueued = false;
    this.queue = this.rotation({ includeLast: this.host.members.length === 1 });
    this.host.track(this.pump());
  }

  /** 让某个成员发言（点头像旁的“让 TA 说”）。 */
  ask(memberId) {
    if (!this.host.members.some((m) => m.id === memberId)) throw new Error(tr('没有这个成员'));
    this.host.assertAllowed();
    this.queue = [{ memberId, reason: 'mention' }, ...this.queue.filter((q) => q.memberId !== memberId)];
    if (!this.running) { this.turns = 0; this.passesInRow = 0; this.onlyQueued = true; }
    this.emitState();
    this.host.track(this.pump());
  }

  stop() {
    this.stopRequested = true;
    this.queue = [];
    this.current?.controller.abort();
    this.emitState();
  }

  skip() {
    this.current?.controller.abort();
  }

  /** 软件退出：结束正在进行的发言，不再推送状态。 */
  shutdown() {
    this.stopRequested = true;
    this.queue = [];
    this.current?.controller.abort();
  }

  // ---------- 调度 ----------
  /** 从上一位发言者之后开始，轮一圈。 */
  rotation({ includeLast = false } = {}) {
    const ms = this.host.members;
    const lastAi = [...this.host.messages].reverse().find((m) => m.kind === 'ai' && !m.error);
    const lastIdx = lastAi ? ms.findIndex((m) => m.id === lastAi.memberId) : -1;
    const order = ms.map((_, i) => ms[(lastIdx + 1 + i) % ms.length]);
    const list = includeLast || ms.length === 1 ? order : order.filter((m) => m.id !== lastAi?.memberId);
    return list.map((m) => ({ memberId: m.id, reason: 'turn' }));
  }

  async pump() {
    if (this.running) return;
    this.running = true;
    this.stopRequested = false;
    this.emitState();
    const n = this.host.members.length;
    let failed = null; // 出错停下的成员名
    try {
      while (!this.stopRequested) {
        if (!this.queue.length) {
          if (this.onlyQueued || n === 1) break;
          if (this.passesInRow >= n) break;
          this.queue = this.rotation();
          if (!this.queue.length) break;
        }
        if (n > 1 && this.turns >= this.host.maxTurns) break;
        const item = this.queue.shift();
        const member = this.host.members.find((m) => m.id === item.memberId);
        if (!member) continue;
        const handoff = this.host.waitHandoff?.(member.id);
        if (handoff) await handoff;
        if (this.stopRequested) break;
        const r = await this.runTurn(member, item.reason);
        this.turns++;
        if (r.error) { failed = member.name; break; } // 出错就停下，等你处理
        if (r.passed || r.done) this.passesInRow++;
        else this.passesInRow = 0;
        if (this.passesInRow >= n) break;
        if (r.mentions.length && !this.onlyMember) {
          // AI 点名了别人：被点名的人接着说（只问某人时不接）
          const rest = this.queue.filter((q) => !r.mentions.includes(q.memberId));
          this.queue = [...r.mentions.map((id) => ({ memberId: id, reason: 'mention' })), ...rest];
        }
        this.emitState();
      }
    } finally {
      this.running = false;
      this.queue = [];
      this.onlyQueued = false;
      this.onlyMember = null;
      this.host.save();
      this.emitState();
      // 这一轮停下了（宿主据此提醒你；你自己点的停止不算）
      this.host.emit({ type: 'round_end', failed, stopped: !!this.stopRequested });
    }
  }

  longSession(member) {
    const r = this.host.registry;
    return !!(r.supportsResume(member.engine) || r.supportsPrivateSessions(member.engine));
  }

  turnAccess(member, isApi) {
    const h = this.host;
    return resolveTurnAccess({
      spaceKind: 'chat', spaceAccess: h.access, role: 'chat', isApi,
      supportsApproval: h.registry.supportsApproval(member.engine), folderLocked: !!h.readOnly,
    });
  }

  buildContext(member, { reason, resume, tokenBudget, state = this.host.memberState[member.id] || {}, turnAccess, space = this.host.promptView() } = {}) {
    const h = this.host, api = h.registry.isApi(member.engine);
    const { access, asks } = turnAccess ?? this.turnAccess(member, api);
    const long = this.longSession(member);
    resume ??= !!state.sessionId && state.seen != null && (!!state.importId || (long && state.sig === sessionSig(member, this.solo, access, asks)));
    const system = systemPrompt(space, member, { api, access, approvals: asks, solo: this.solo }) + (resume && state.importId
      ? `\n${resumeNote(space.messages.find((m) => m.id === state.importId) || { sourceLabel: member.engineLabel }, h.workspacePath)}\n` : '');
    // 新开的长会话：单人聊天只带最近几轮原文；多人空间像每轮重组一样从整段历史往回装（装不下的进前情提要），
    // 预算最多用交接点的六成，免得新会话一开就反复交接（至少留 8000，装得下必需的指令）
    const fresh = !resume && long && !state.importId;
    if (fresh && !this.solo && tokenBudget) {
      const pct = h.handoffPct?.(member);
      const cap = h.handoffAt ? h.handoffAt(member) * 0.6 : contextWindowFor(member, h.contextOptions?.(member)) * (pct || 0) * 0.006;
      if (cap || pct) tokenBudget = Math.min(tokenBudget, Math.max(Math.floor(cap), 8000));
    }
    return buildTurnContext(space, member, {
      system, reason: this.solo ? 'solo' : reason, api, canReadMemoryDir: !!h.memoryDir && h.registry.supportsReadOnlyDirs(member.engine),
      files: api ? (h.ws.readOnlySnapshot?.() ?? h.ws.snapshot()) : null,
      since: resume ? state.seen : null, reanchor: resume && !!state.reanchor, recent: fresh && this.solo ? recentStart(space.messages, RECENT_ROUNDS) : null,
      importBlocks: importBlocks(space.messages, { from: resume ? state.seen : 0, excludeId: resume ? state.importId : null, briefs: resume ? state.briefs || {} : null }),
      memory: h.memory, memoryDir: h.memoryDir, recap: h.recap?.text, recapUptoSeq: h.recap?.uptoSeq || 0, lastMemoryId: state.lastMemoryId,
      handoffNote: !resume && long ? state.pendingHandoff : '', tokenBudget,
    });
  }

  async runTurn(member, reason) {
    const h = this.host;
    const api = h.registry.isApi(member.engine);
    const state = h.memberState[member.id] || {};
    const imported = state.importId ? state : null; // 接续导入对话的成员
    const solo = h.members.length === 1;
    const longSession = this.longSession(member);
    const canResume = longSession || !!imported;
    try {
      const outside = h.ws.begin?.() || [];
      if (outside.length) h.emit({ type: 'files_changed', changes: outside });
    } catch (err) { h.reportStorageError?.('history', err); }
    const turnAccess = this.turnAccess(member, api);
    const { access, asks } = turnAccess;
    const sig = sessionSig(member, solo, access, asks);
    const stale = !imported && state.sig !== sig; // 设定变了：换新会话

    const msg = { id: randomUUID(), kind: 'ai', memberId: member.id, name: member.name, engine: member.engine, text: '', ts: Date.now(), streaming: true, activities: [] };
    const last = h.messages.findLastIndex((m) => m.kind === 'ai' && m.memberId === member.id);
    const images = h.images(h.messages.slice(last + 1).filter((m) => m.kind === 'user').flatMap((m) => m.attachments || []));
    const space = { ...h.promptView(), messages: h.messages.slice() };
    const seen = space.messages.length + 1;
    const retry = { used: false };
    if (member.model) msg.model = member.model;
    const controller = new AbortController();
    this.current = { msg, controller, member };
    h.messages.push(msg);
    h.emit({ type: 'message', message: msg });
    this.emitState();

    const started = Date.now();
    const writeTrace = {};
    const result = { passed: false, done: false, mentions: [], error: false };
    let sent = 0; // 这次实际发出的估算 token
    const call = (resume) => {
      const build = (budget) => this.buildContext(member, { reason, resume, tokenBudget: budget, state, turnAccess, space });
      return withOverflowRetry(h, member, msg, build, ({ system, prompt }) => (sent = estimateTokens(prompt) + (resume ? 0 : estimateTokens(system)), runAgentTurn(h.registry, member, {
        system, prompt, cwd: h.workspacePath, access, ...resumeOpts(resume, state),
        keepSession: longSession && !imported, imported: !!imported, readOnlyDirs: h.memoryDir ? [h.memoryDir] : [],
        signal: controller.signal, sink: msg, images,
        onNoImages: () => h.emit({ type: 'no_images', id: msg.id }),
        ws: h.ws, writeTrace,
        onDelta: (t) => h.emit({ type: 'delta', id: msg.id, text: t }),
        onActivity: (a) => h.emit({ type: 'activity', id: msg.id, activity: a }),
        onApproval: asks ? (req) => this.requestApproval(msg, req, controller.signal) : undefined,
      })), controller.signal, retry);
    };

    try {
      const resume = canResume && !!state.sessionId && state.seen != null && !stale;
      let outcome;
      let fellBack = false;
      try {
        outcome = await call(resume);
      } catch (e) {
        if (!resume || !e.resumeFailed) throw e;
        msg.text = '';
        fellBack = true;
        outcome = await call(false);
      }
      const { result: r, meta: { lastMemoryId, omittedSeq } } = outcome;
      const compacted = Array.isArray(r.compactions) && r.compactions.length > 0;
      // 挪档副作用后置：仅在非续接调用成功返回后触发 rollover，防止溢出重试或失败污染全局状态。
      if ((!resume || fellBack) && omittedSeq) h.rollover?.(omittedSeq);
      const mk = parseMarkers(r.text, { markers: !solo });
      msg.text = mk.text;
      msg.passed = mk.passed;
      msg.done = mk.done;
      if (r.model && !member.model) msg.model = r.model;
      result.passed = mk.passed;
      result.done = mk.done;
      result.mentions = mk.passed ? [] : mentionsIn(mk.text, h.members, member.id);
      if (imported && fellBack) {
        delete h.memberState[member.id];
        h.emit({ type: 'notice', level: 'error', text: tr('{0} 接不上导入的原会话了，之后按普通成员发言。', [member.name]) });
      } else if (canResume) {
        const next = imported ? { ...imported, sessionId: r.sessionId || imported.sessionId, fork: false } : { sessionId: r.sessionId, sig };
        const postTokens = compacted && r.compactions.at(-1).postTokens;
        const est = postTokens > 0 ? postTokens : (resume && !fellBack ? state.est || 0 : 0) + sent + estimateTokens(r.text);
        if (compacted) {
          if (resume && !fellBack) next.sessionId ||= state.sessionId;
          next.reanchor = true;
          delete next.lastMemoryId;
        } else {
          next.lastMemoryId = lastMemoryId;
          delete next.reanchor;
        }
        h.memberState[member.id] = { ...next, seen, briefs: briefVersions(space.messages), est };
      } else {
        delete h.memberState[member.id]; // 切回一次性对话（比如单人聊天加了成员）：之前的长会话不再用
      }
      if (compacted) h.recordCompactions?.(member, r.compactions);
    } catch (e) {
      if (e.aborted) {
        msg.interrupted = true;
        msg.text = msg.text.trim();
      } else {
        msg.error = e.message;
        result.error = true;
        h.emit({ type: 'notice', level: 'error', text: `${member.name}：${e.message}` });
      }
      if (!imported) {
        if (state.pendingHandoff) h.memberState[member.id] = { pendingHandoff: state.pendingHandoff };
        else delete h.memberState[member.id];
      } // 下次开新会话（接续导入对话的保留，下次接着试）
    } finally {
      this.expireApprovals(msg);
      // 就算出错或被打断，它已经改了的文件也要记下来
      const recordChanges = changes => {
        if (!changes?.length) return;
        msg.changes = changes;
        h.emit({ type: 'files_changed', changes });
      };
      try {
        recordChanges(h.ws.commit?.(member.name, msg.id, { access, writeTrace,
          onExternal: changes => h.emit({ type: 'files_changed', changes }),
          onRecovered: changes => {
            recordChanges(changes);
            if (!msg.streaming) h.emit({ type: 'message_done', message: msg });
          } }));
      } catch (err) { h.reportStorageError?.('history', err); }
      msg.streaming = false;
      msg.durationMs = Date.now() - started;
      this.current = null;
      h.emit({ type: 'message_done', message: msg });
      h.save();
    }
    return result;
  }

  emitState() {
    this.host.emit({ type: 'state', ...this.status });
  }

  // ---------- 命令审批 ----------
  /** AI 想运行命令：放行过的程序直接允许，否则在它的发言里出一张卡片，等你决定。 */
  requestApproval(msg, { command, kind = 'command', canAlways: remember = true }, signal) {
    command = String(command || '').trim();
    const opts = { cwd: this.host.workspacePath };
    if (remember && kind === 'command' && isPreapproved(command, this.host.allowedPrograms, opts)) return Promise.resolve({ allow: true });
    if (signal?.aborted) return Promise.resolve({ allow: false });
    const { programs, canAlways } = kind === 'command' ? parseCommand(command, opts) : { programs: [], canAlways: false };
    const ap = { id: randomUUID().slice(0, 8), kind, command, programs, canAlways: remember && kind === 'command' && canAlways, status: 'pending', ts: Date.now() };
    (msg.approvals ||= []).push(ap);
    return new Promise((resolve) => {
      this.approvals.set(ap.id, { ap, msg, resolve });
      signal?.addEventListener('abort', () => this.settleApproval(ap.id, 'cancelled'), { once: true });
      this.host.emit({ type: 'approval', id: msg.id, approval: ap });
    });
  }

  /** decision：allow / always（这些程序以后都不问）/ deny。note：附给 AI 的一句话，同意、拒绝都可以带 */
  decideApproval(id, decision, note) {
    const p = this.approvals.get(id);
    if (!p) throw new Error(tr('这条请求已经处理过了'));
    if (!['allow', 'always', 'deny'].includes(decision)) throw new Error(tr('未知的决定'));
    if (decision === 'always' && p.ap.canAlways === false) decision = 'allow';
    if (decision === 'always') this.host.allowedPrograms = normalizeAllowed([...this.host.allowedPrograms, ...p.ap.programs]);
    const status = { allow: 'allowed', always: 'always', deny: 'denied' }[decision];
    this.settleApproval(id, status, str(note, 500));
    return p.ap;
  }

  settleApproval(id, status, note = '') {
    const p = this.approvals.get(id);
    if (!p) return;
    this.approvals.delete(id);
    p.ap.status = status;
    if (note) p.ap.note = note;
    this.host.emit({ type: 'approval', id: p.msg.id, approval: p.ap, allowedPrograms: this.host.allowedPrograms });
    this.host.save();
    p.resolve({ allow: status === 'allowed' || status === 'always', note });
  }

  /** 这一轮发言结束了（包括 AI 进程自己退出）：还没处理的卡片作废，不再显示“等你确认” */
  expireApprovals(msg) {
    for (const [id, p] of this.approvals) if (p.msg === msg) this.settleApproval(id, 'cancelled');
  }
}
