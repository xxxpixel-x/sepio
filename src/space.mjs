// 一个“空间”：一组 AI 成员 + 一个共享文件夹 + 一串消息。空间分两类：
//   聊天空间（kind: 'chat'）：自由讨论，输入框发给所有成员，按轮流和 @ 规则发言（chat.mjs）
//   任务空间（kind: 'task'）：项目按轮执行，每轮一个目标，输入框只发给协调者
// Space 负责数据、保存和事件，并把聊天、任务、导入（imports.mjs）接到一起：它们各自只通过 Space 给的宿主接口读写空间。
import { t as tr, getLanguage } from './i18n.mjs';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Workspace } from './workspace.mjs';
import { SPACE_LAYOUT, isSpaceInternal } from './space-layout.mjs';
import { assertSpaceId, KINDS, spaceDirectory, storedKind } from './store.mjs';
import { containsPath, directChild, physicalPath } from './paths.mjs';
import { attachmentText, visible } from './prompts.mjs';
import { assertTaskSpaceAccess, isAccessLevel, resolveTurnAccess } from './access.mjs';
import { Attachments } from './attachments.mjs';
import { excludeFolder } from './git.mjs';
import { Chat } from './chat.mjs';
import { preflight, cleanupRunFiles, runDir, roundSettings } from './taskrun.mjs';
import { latest } from './usage.mjs';
import { createRounds } from './rounds.mjs';
import { createBacklog } from './backlog.mjs';
import { findImprovements } from './propose.mjs';
import { createThreads } from './thread.mjs';
import { syncBriefs } from './imports.mjs';
import { runAgentTurn } from './turn-runner.mjs';
import { distillSystem, distillPrompt } from './task-prompts.mjs';
import { normalizeAllowed } from './approvals.mjs';
import { normalizeMembers } from './members.mjs';
import { createMemoryService, messagesSince } from './memory/service.mjs';

import { handoffSystem, handoffPrompt, budgetFor, contextWindowFor, limitKeyFor } from './context.mjs';
import { sessionFill, effectiveHandoffPct, effectiveCompactAt, handoffAt, reachedHandoff, validHandoffPct } from './session-fill.mjs';

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const clampInt = (v, lo, hi, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const SAVE_RETRY_MS = [2000, 5000, 15000, 30000];
const seqOf = n => Number.isSafeInteger(n) && n > 0 ? n : 0;
export { KINDS, storedKind };
/** 比较两个文件夹是不是同一个（Windows / macOS 不分大小写）。 */
export const folderKey = (p) => {
  const r = path.resolve(p);
  return process.platform === 'linux' ? r : r.toLowerCase();
};

/** 任务在等你：确认计划（含改过的计划）、审查、回答问题、处理失败、合并。 */
export const runNeedsUser = (r, messages = []) => !!r && (r.closed ? messages.some(m => m.roundId === r.id && m.decision?.type === 'propose' && !m.decision.withdrawn) :
  (r.status === 'clarifying' || r.status === 'dispute' || r.status === 'plan_review' || !!r.paused || !!r.hold || !!r.pendingChecks.length
  || r.tasks.some(t => ['blocked', 'failed'].includes(t.status) || (t.status === 'review' && (t.manualReview || r.autonomy === 'step')))
  || (r.status === 'done' && r.mode === 'git' && !r.merged && (r.autonomy !== 'auto' || !!r.summary?.error) && r.tasks.some(t => t.status === 'approved'))));

export class Space extends EventEmitter {
  static memoryAuto = true;
  static memoryDebounceMs = 75_000;
  static memoryMaxWaitMs = 5 * 60_000;
  static memoryMinUserMessages = 2;
  static memoryMinChars = 3000;
  static memoryCompactThreshold = 3;
  static clock = {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (t) => clearTimeout(t),
  };

  constructor(data, { registry, store, dataDir, hooks = {} }) {
    super();
    this.setMaxListeners(100);
    this.data = data;
    this.registry = registry;
    this.store = store;
    this.hooks = hooks; // 共享目录、转交方案和发回总结由 app-server 协调。
    this.dir = spaceDirectory(path.join(dataDir, 'spaces'), data.id);
    data.kind = storedKind(data) || 'chat';
    data.memberState = Object.assign(Object.create(null), data.memberState);
    data.recap ||= { text: '', uptoSeq: 0, version: 0, editedByUser: false, updatedAt: null };
    data.memberContext = Object.assign(Object.create(null), data.memberContext);
    data.handoffs = Object.assign(Object.create(null), data.handoffs);
    data.organizeLogs ||= [];
    data.handoffLogs ||= [];
    data.recapTargetSeq ||= 0;
    data.lastCompactedSeq ||= 0;
    if (typeof data.memoryAuto !== 'boolean') data.memoryAuto = true;
    this.pendingHandoffNotes = data.pendingHandoffNotes ||= [];
    this.handoffing = new Set();
    this.handoffJobs = new Map();
    this.handoffControllers = new Set();
    data.pendingConfigHandoffs = Object.assign(Object.create(null), data.pendingConfigHandoffs);
    for (const [id, snapshot] of Object.entries(data.pendingConfigHandoffs)) data.memberState[id] ??= snapshot.oldState;
    data.allowedPrograms = normalizeAllowed(data.allowedPrograms);
    data.status = 'idle';
    for (const m of data.messages) {
      if (m.streaming && data.kind === 'chat') { m.streaming = false; m.interrupted = true; }
      for (const a of m.approvals || []) if (a.status === 'pending') a.status = 'cancelled';
    }
    data.runs ||= [];
    if (this.isTask) {
      data.backlog ??= [];
      data.threads ??= [];
      data.checks ??= data.nextRoundSettings?.checks ?? data.runs.at(-1)?.checks ?? data.pendingTask?.checks ?? [];
      if (data.runs.length) {
        for (const msg of data.messages) msg.roundId ??= data.runs[0].id;
        if (data.closed && data.runs.length === 1) { data.runs[0].closed = true; delete data.closed; }
      }
    }
    this.saveError = null;
    this.saveGen = 0;
    this.saveRetry = null;
    this.retryStep = 0;
    this.memoryHost = this.createMemoryHost();
    this.memoryService = createMemoryService(this.memoryHost);
    this.reconcileCursors();
    this.numberMessages(); // 高水位确定后，才为旧空间补号
    this.ws = new Workspace(this.workspacePath, path.join(this.dir, SPACE_LAYOUT.history));
    this.attachments = new Attachments(this.dir, (a) => this.checkAttachment(a));
    this.chatHost = this.createChatHost();
    this.chat = new Chat(this.chatHost);
    this.importHost = this.createImportHost();
    this.pendingOperations = new Set();
    this.proposalControllers = new Set();
    this.deleting = false;
    this.deleted = false;
    this.runHost = this.createRunHost();
    this.backlog = createBacklog(this.createBacklogHost());
    this.rounds = createRounds(this.createRoundsHost());
    this.threads = createThreads(this.createThreadsHost());
    this.memoryService.restore(this.isTask ? data.runs : []);
    if (this.isTask && !this.archived) this.backlog.restore();
  }

  get isTask() { return this.data.kind === 'task'; }
  get archived() { return this.isTask && !!this.data.archived; }
  assertUnarchived() {
    if (this.archived) throw Object.assign(new Error(tr('空间已归档')), { status: 409 });
  }
  /** 同一个文件夹正被某个任务空间“依次直接改”：这个聊天空间暂时只能读。 */
  get readOnly() { return this.isTask ? null : this.hooks.folderLock?.(this) || null; }

  contextOptions(member) {
    const settings = this.registry.settings.get();
    const providerId = member.source || member.engine.replace(/^openai:/, '');
    return { provider: settings.providers.find((p) => p.id === providerId), learnedLimits: settings.contextLimits, learnedCompactLimits: settings.compactLimits };
  }

  contextHost() {
    const space = this;
    return {
      memory: space.memory,
      memoryDir: space.memoryDir,
      contextOptions: (member) => space.contextOptions(member),
      rememberContextLimit: (key, n) => space.registry.settings.rememberContextLimit(key, n),
      recordContext: (id, breakdown) => { space.data.memberContext[id] = { lastTurnAt: Date.now(), breakdown }; },
    };
  }

  /** 任务看到的空间：只暴露它需要的这些，不把整个 Space 交出去。 */
  createRunHost() {
    const space = this;
    return {
      ...this.contextHost(),
      reportStorageError: (source, err) => space.reportStorageError(source, err),
      recordApprovedTask: (task) => space.memoryService.recordApproved([space.memoryTask(task)]),
      recordPlanDecisions: (run) => space.memoryService.recordPlan(run),
      recordRoundSummary: (run) => space.memoryService.recordRoundSummary(run),
      addIdea: item => space.backlog.add(item),
      ideaStatus: id => space.backlog.status(id),
      openThread: opts => space.openThread(opts),
      closeThread: id => space.threads.close(id),
      withdrawIdea: (id, messageId) => space.backlog.withdraw(id, messageId),
      markIdeasNow: msg => space.backlog.markNow(msg),
      reopenIdeas: msg => space.backlog.reopenNow(msg),
      memoryTaskId: (id) => space.memoryTaskId(id),
      latestUsage: id => latest(space.data, id),
      get confirmedChecks() { return space.data.checks; },
      set confirmedChecks(value) { space.data.checks = value; },
      autoMerge: run => space.rounds.autoMerge(run),
      get idleCoordinatorId() { return space.rounds.settings.coordinatorId; },
      get members() { return space.data.members; },
      get access() { return space.data.access; },
      get workspacePath() { return space.workspacePath; },
      get workspaceType() { return space.data.workspace.type; },
      get dir() { return space.dir; },
      get registry() { return space.registry; },
      get ws() { return space.ws; },
      get messages() { return space.data.messages; },
      images: (items) => space.attachments.images(items),
      get deleting() { return space.deleting || space.closing || space.archived || space.rounds?.stopping; },
      addMessage: (msg) => {
        space.data.messages.push(msg);
        space.emitEvent({ type: 'message', message: msg });
      },
      messageDone: (msg) => {
        space.emitEvent({ type: 'message_done', message: msg });
        space.save();
      },
      track: (operation) => space.rounds.track(operation),
      emit: (ev) => space.emitEvent(ev.type === 'run' ? { ...ev, taskSettings: space.rounds.settings } : ev),
      save: () => space.save(),
      saveAsync: () => space.saveAsync(),
    };
  }

  createBacklogHost() {
    const space = this;
    return {
      get items() { return space.data.backlog; },
      get roundId() { return space.run?.id; },
      get closed() { return !!space.run?.data.closed; },
      get completed() { return space.run?.data.status === 'done'; },
      get idle() { return this.closed && !space.runHost.deleting; },
      rejected: () => space.memory.active().filter(e => e.type === 'rejected'),
      recordDropped: item => space.memoryService.recordDropped(item),
      otherIdeaMessage(id, except) {
        const card = space.data.messages.find(m => m.decision?.ideaId === id && m.replyTo !== except);
        return card && space.data.messages.find(m => m.id === card.replyTo);
      },
      changeNow: items => space.run.userMessage(items.map(i => i.text).join('\n'), [], { ideaIds: items.map(i => i.id) }),
      nowDecision(id) {
        return { request: space.data.messages.find(m => m.id === id),
          applied: space.data.messages.some(m => m.replyTo === id && m.decision?.type === 'change') };
      },
      proposals: () => space.data.messages.filter(m => m.roundId === space.run.id && m.decision?.type === 'propose' && !m.decision.withdrawn),
      withdrawProposal(card) { card.decision.withdrawn = true; space.runHost.messageDone(card); },
      draftGoal: items => space.run.draftBacklogGoal(items),
      propose(objective, ideaIds, sourceId) {
        const coord = space.run.member(space.rounds.settings.coordinatorId) || space.run.coordinator;
        const source = sourceId && { spaceId: sourceId, title: space.hooks.spaceTitle?.(sourceId) };
        space.runHost.addMessage({ id: randomUUID(), kind: 'ai', memberId: coord.id, name: coord.name, engine: coord.engine,
          text: '', ts: Date.now(), decision: { type: 'propose', objective, ideaIds, ...(source && { source }) } });
        space.save();
      },
      changed() { space.save(); space.emitEvent({ type: 'backlog', items: space.data.backlog }); },
      track: work => space.rounds.track(work),
    };
  }

  createRoundsHost() {
    const space = this;
    return {
      runs: space.data.runs,
      isTask: space.isTask,
      source: space.data.source,
      runHost: space.runHost,
      get current() { return space.run; },
      set current(run) { space.run = run; },
      get initial() { return space.data.pendingTask; },
      get nextSettings() { return space.data.nextRoundSettings; },
      set nextSettings(value) { space.data.nextRoundSettings = value; },
      get archived() { return space.archived; },
      set archived(value) { space.data.archived = value; },
      assertWritable() {
        space.assertUnarchived();
        if (space.deleting || space.closing || space.deleted) throw new Error(tr('这个空间正在关闭'));
      },
      started(ideaIds) {
        space.backlog.started(ideaIds, space.run.id);
        space.data.checks = [...space.run.data.checks];
        delete space.data.pendingTask;
        delete space.data.nextRoundSettings;
      },
      idle: () => space.backlog.idle(),
      changed() { space.save(); space.emitEvent({ type: 'snapshot', space: space.toJSON() }); },
      track: work => space.track(work),
      postBack: round => space.postBack(round),
      async stopBackground() {
        space.threads.shutdown();
        space.stopProposals();
        space.importController?.abort();
        space.memoryService.abort();
        for (const c of space.handoffControllers) c.abort();
        await Promise.allSettled([...space.pendingOperations]);
      },
      restored: () => space.memoryService.schedule(),
    };
  }

  // 第 1 轮沿用旧记忆引用 T1/1。之后的轮次给子任务编号加上轮号，避免重复的 T1 覆盖旧结果。
  memoryTaskId(id, round = this.run?.data) {
    const n = this.data.runs.indexOf(round) + 1;
    return n > 1 ? `R${n}-${id}` : id;
  }

  memoryTask(task, round) { return { ...task, id: this.memoryTaskId(task.id, round) }; }

  /** 聊天用的宿主接口：chat.mjs 只通过它读写空间，不直接碰 Space。 */
  createChatHost() {
    const space = this;
    return {
      ...this.contextHost(),
      reportStorageError: (source, err) => space.reportStorageError(source, err),
      get recap() { return space.data.recap; },
      rollover: (seq) => space.rollover(seq),
      handoffPct: (member) => effectiveHandoffPct(member, space.getAutoHandoffPct()),
      handoffAt: (member) => space.memberHandoffTarget(member).tokens,
      recordCompactions: (member, compactions) => space.recordCompactions(member, compactions),
      waitHandoff: (id) => space.handoffJobs.get(id)?.catch(() => {}) || (space.data.pendingConfigHandoffs[id]
        ? space.handoffMember(id, 'config_changed', space.data.pendingConfigHandoffs[id]) : null),
      get registry() { return space.registry; },
      get ws() { return space.ws; },
      get workspacePath() { return space.workspacePath; },
      get members() { return space.data.members; },
      get messages() { return space.data.messages; },
      get memberState() { return space.data.memberState; },
      get access() { return space.data.access; },
      get readOnly() { return space.readOnly; },
      get maxTurns() { return space.data.maxTurns; },
      get allowedPrograms() { return space.data.allowedPrograms; },
      set allowedPrograms(v) { space.data.allowedPrograms = v; },
      images: (items) => space.attachments.images(items),
      promptView: () => space.toJSON(),
      assertAllowed: () => space.assertChatAllowed(),
      track: (operation) => space.track(operation),
      emit: (ev) => space.emitEvent(ev),
      save: () => space.save(),
    };
  }

  createThreadsHost() {
    const space = this;
    return {
      get items() { return space.isTask ? space.data.threads : []; },
      get members() { return space.data.members; },
      get settings() { return space.rounds.settings; },
      get roundId() { return space.run?.id; },
      round: id => space.data.runs.find(r => r.id === id),
      idea: id => space.backlog.list().find(i => i.id === id),
      message: id => space.data.messages.find(m => m.id === id),
      assertWritable() {
        space.assertUnarchived();
        if (!space.isTask || !space.run) throw new Error(tr('没有进行中的任务'));
        if (space.deleting || space.deleted || space.closing) throw new Error(tr('这个空间正在关闭'));
      },
      chatHost: id => space.createThreadHost(id),
      addCard: msg => space.runHost.addMessage(msg),
      addIdea: item => space.backlog.add(item),
      acceptNow: ids => space.backlog.accept(ids, 'now'),
      emit: (threadId, event) => space.emitEvent({ type: 'thread', threadId, event }),
      save: () => space.save(),
    };
  }

  /** 串内只能检索记忆条目；原话归档、主线提要、交接及执行者的文件基线均不交给这个宿主。 */
  createThreadHost(threadId) {
    const space = this, thread = this.threads.find(threadId);
    const { entries, render, renderWithIds, search, get } = this.memory;
    return {
      registry: this.registry, workspacePath: this.workspacePath, access: 'read', readOnly: true,
      ws: { snapshot: () => space.ws.readOnlySnapshot() },
      memory: { entries, render, renderWithIds, search, get, get latestId() { return space.memory.latestId; } },
      contextOptions: m => space.contextOptions(m),
      get members() { return thread.memberIds.map(id => space.data.members.find(m => m.id === id)).filter(Boolean); },
      messages: thread.messages, memberState: thread.memberState,
      get maxTurns() { return space.data.maxTurns; },
      images: items => space.attachments.images(items),
      promptView() {
        return { title: thread.title, workspacePath: this.workspacePath, access: this.access, members: this.members,
          messages: thread.messages, background: space.threads.background(thread), readOnlyNote: tr('这是讨论，文件只读。') };
      },
      assertAllowed: () => space.threads.assertOpen(threadId),
      track: job => space.track(job),
      emit: ev => space.threads.onChatEvent(threadId, ev),
      save: () => space.save(),
    };
  }

  openThread(opts) { return this.threads.openThread(opts); }
  concludeThread(id, memberId) { return this.track(this.threads.concludeThread(id, memberId)); }

  /** 导入流程用的宿主接口：imports.mjs 只通过它读写空间，不直接碰 Space。 */
  createImportHost() {
    const space = this;
    return {
      get registry() { return space.registry; },
      get ws() { return space.ws; },
      get workspacePath() { return space.workspacePath; },
      get members() { return space.data.members; },
      set members(v) { space.data.members = v; },
      get messages() { return space.data.messages; },
      set messages(v) { space.data.messages = v; },
      get memberState() { return space.data.memberState; },
      get chatRunning() { return space.running; },
      get importing() { return space.importing; },
      set importing(v) { space.importing = v; },
      get importController() { return space.importController; },
      set importController(v) { space.importController = v; },
      get deleting() { return space.deleting; },
      assertChatAllowed: () => space.assertChatAllowed(),
      assertWritable: () => space.assertUnarchived(),
      snapshot: () => space.toJSON(),
      track: (operation) => space.track(operation),
      emit: (ev) => space.emitEvent(ev),
      save: () => space.save(),
    };
  }

  /** 记忆库宿主：服务和整理者均通过这里读取当前空间与运行期配置。 */
  createMemoryHost() {
    const space = this;
    return {
      reportStorageError: (source, err) => space.reportStorageError(source, err),
      get dir() { return space.dir; },
      get clock() { return Space.clock; },
      get memoryAuto() { return Space.memoryAuto; },
      get memoryDebounceMs() { return Space.memoryDebounceMs; },
      get memoryMaxWaitMs() { return Space.memoryMaxWaitMs; },
      get memoryMinUserMessages() { return Space.memoryMinUserMessages; },
      get memoryMinChars() { return Space.memoryMinChars; },
      get memoryCompactThreshold() { return Space.memoryCompactThreshold; },
      get isTask() { return space.isTask; },
      get deleting() { return space.deleting; },
      get deleted() { return space.deleted; },
      get closing() { return space.closing; },
      get archived() { return space.archived; },
      get allMessages() { return space.data.messages; },
      get recap() { return space.data.recap; },
      get recapTargetSeq() { return space.data.recapTargetSeq; },
      set recapTargetSeq(seq) { space.data.recapTargetSeq = seq; },
      get lastCompactedSeq() { return space.data.lastCompactedSeq; },
      set lastCompactedSeq(seq) { space.data.lastCompactedSeq = seq; },
      get organizeLogs() { return space.data.organizeLogs; },
      get pendingHandoffNotes() { return space.pendingHandoffNotes; },
      get auto() { return space.data.memoryAuto; },
      set auto(enabled) { space.data.memoryAuto = enabled; },
      get writerId() { return space.data.memoryWriterId; },
      set writerId(id) {
        if (id) space.data.memoryWriterId = id;
        else delete space.data.memoryWriterId;
      },
      emit: (ev) => space.emitEvent(ev),
      save: () => space.save(),
      track: (operation) => space.track(operation),
      get registry() { return space.registry; },
      get members() { return space.data.members; },
      get workspacePath() { return space.workspacePath; },
      get kind() { return space.data.kind; },
      get access() { return space.data.access; },
      contextOptions: (member) => space.contextOptions(member),
      messages: (since) => messagesSince(space.data.messages, since),
      tasks: () => (space.run?.data.tasks || []).map(t => space.memoryTask(t)),
      memoryTasks: round => round.tasks.map(t => space.memoryTask(t, round)),
      taskRef: (roundId, taskId) => space.memoryTaskId(taskId, space.data.runs.find(r => r.id === roundId)),
    };
  }

  /**
   * 新建空间。任务空间要另外调用 startTask() 开始规划（要先检查文件夹是不是 git 项目）。
   * input.kind：'chat' | 'task'
   * 任务空间：目标、协调者、澄清、审阅、自动化档位、检查命令、修复和并行上限、可选的来源聊天空间。

   */
  static create(input, deps, workspaceOwnerId) {
    const engines = deps.registry.list();
    const id = randomUUID();
    const kind = input.kind === 'task' ? 'task' : 'chat';
    if (kind === 'task') assertTaskSpaceAccess(input.access);
    const objective = str(input.objective, 8000);
    if (kind === 'task' && !objective) throw new Error(tr('请写下这次要完成的目标'));
    const members = normalizeMembers(input.members, engines);
    let workspace;
    if (input.workspace?.type === 'folder') {
      const p = str(input.workspace.path, 1000);
      if (!p || !path.isAbsolute(p)) throw new Error(tr('请选择一个文件夹'));
      if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) throw new Error(tr('这个文件夹不存在'));
      const authorizedPath = deps.hooks?.assertFolderAllowed?.(p, kind === 'task' ? workspaceOwnerId ?? input.source?.spaceId : undefined);
      workspace = { type: 'folder', path: authorizedPath ?? path.resolve(p) };
      if (authorizedPath && kind === 'task' && containsPath(physicalPath(deps.dataDir), authorizedPath)) {
        workspace.managedSpaceId = path.basename(path.dirname(authorizedPath));
      }
    } else {
      workspace = { type: 'managed', path: physicalPath(directChild(spaceDirectory(deps.store.dir, id), SPACE_LAYOUT.files)) };
    }
    const title = str(input.title, 60) || (kind === 'task' ? objective.split('\n')[0].replace(/^#+\s*/, '').slice(0, 60) : '') || tr('新的空间');
    const now = Date.now();
    const data = {
      id,
      kind,
      title,
      members,
      workspace,
      access: isAccessLevel(input.access) ? input.access : 'edit',
      maxTurns: clampInt(input.maxTurns, 1, 30, 6),
      messages: [],
      memberState: {},
      createdAt: now,
      updatedAt: now,
    };
    // 定时任务建出来的空间记住是哪个定时任务建的（侧栏按它分组）
    const scheduleId = str(input.scheduleId, 100);
    if (scheduleId) data.scheduleId = scheduleId;
    if (kind === 'task') {
      const src = input.source && deps.hooks?.spaceTitle?.(input.source.spaceId);
      if (src) data.source = { spaceId: input.source.spaceId, title: src, messages: clampInt(input.source.messages, 0, 9999, 0) };
      data.pendingTask = {
        ...roundSettings(input, members),
        objective,
        clarify: !input.source && input.clarify !== false,
        coordinatorId: members.some((m) => m.id === input.coordinatorId) ? input.coordinatorId : members[Math.max(0, clampInt(input.coordinatorIndex, 0, members.length - 1, 0))].id,
      };
    }
    if (workspace.type === 'managed') {
      fs.mkdirSync(workspace.path, { recursive: true });
      if (kind === 'chat') fs.writeFileSync(path.join(workspace.path, tr('共享文档.md')), `# ${title}\n\n`, 'utf8');
    }
    const space = new Space(data, deps);
    space.save();
    return space;
  }

  /** 任务空间：建好之后直接进入规划，不用再填一遍目标。 */
  async startTask() {
    if (!this.isTask) throw new Error(tr('只有任务空间能开始任务'));
    if (this.run) throw new Error(tr('这个任务空间已经有任务了'));
    const opts = this.data.pendingTask;
    if (!opts) throw new Error(tr('请写下这次要完成的目标'));
    return this.track(this.rounds.start(opts.objective));
  }

  get id() { return this.data.id; }
  get workspacePath() { return this.data.workspace.path; }
  get running() { return this.chat.running || this.threads.running; }
  get approvals() { return this.chat.approvals; }

  toJSON() {
    const { runs, pendingTask, nextRoundSettings, pendingConfigHandoffs, pendingHandoffNotes, ...rest } = this.data;
    const views = this.isTask ? this.rounds.list() : [];
    return {
      ...rest,
      saveError: this.saveError,
      ...(this.isTask && { runs: views, archived: this.archived, taskSettings: this.rounds.settings,
        threads: this.data.threads.map(t => this.threads.view(t)), defaultThreadMemberIds: this.threads.defaults() }),
      run: views.at(-1) || null,
      workspacePath: this.workspacePath,
      folderSharedWith: this.data.workspace.type === 'managed' ? this.hooks.folderSharedWith?.(this.workspacePath, this.id) || [] : [],
      readOnly: this.readOnly,
      ...this.chat.status,
      running: this.running,
    };
  }

  listItem() {
    const d = this.data;
    const last = [...d.messages].reverse().find((m) => (m.text || m.attachments?.length) && m.kind !== 'import');
    const r = this.run?.data;
    const memoryAskCount = this.memoryAskCount;
    return {
      id: d.id, kind: d.kind, title: d.title, updatedAt: d.updatedAt,
      saveError: !!this.saveError,
      running: !this.archived && (this.running || this.proposalControllers.size > 0 || (!!r && !r.closed && ['planning', 'executing', 'summarizing'].includes(r.status) && !r.paused && !r.hold) || !!this.run?.thinking),
      waiting: this.approvals.size > 0,
      needsYou: !this.archived && (this.approvals.size > 0 || runNeedsUser(r, d.messages) || memoryAskCount > 0),
      memoryAskCount,
      finished: !!r?.closed,
      archived: this.archived,
      lastAt: last?.ts || null,
      members: d.members.map((m) => ({ id: m.id, name: m.name, color: m.color, engine: m.engine })),
      preview: last ? `${last.kind === 'user' ? tr('我') : last.name}：${(last.text || last.attachments[0].name).slice(0, 40)}` : (r ? r.objective.split('\n')[0].slice(0, 60) : ''),
      workspaceType: d.workspace.type,
      readOnly: !!this.readOnly,
      scheduleId: d.scheduleId || null,
    };
  }

  // ---------- 修改设置 ----------
  update(patch) {
    this.assertUnarchived();
    this.rounds.assertReady();
    if (this.isTask && patch.access !== this.data.access) assertTaskSpaceAccess(patch.access);
    if (this.running) throw new Error(tr('请先停止当前讨论再修改设置'));
    if (this.run?.active && 'members' in patch) throw new Error(tr('任务进行中，不能修改成员'));
    if ('title' in patch) this.data.title = str(patch.title, 60) || this.data.title;
    const previous = this.data.members;
    const oldAccess = this.data.access;
    if ('members' in patch) {
      const next = normalizeMembers(patch.members, this.registry.list());
      this.data.members = next;
    }
    if (isAccessLevel(patch.access) && patch.access !== this.data.access) {
      this.data.access = patch.access;
    }
    this.resetChangedSessions(previous, oldAccess);
    if ('maxTurns' in patch) this.data.maxTurns = clampInt(patch.maxTurns, 1, 30, this.data.maxTurns);
    if ('allowedPrograms' in patch) this.data.allowedPrograms = normalizeAllowed(patch.allowedPrograms);
    this.memoryService.updateSettings(patch);
    if (this.run && (patch.task || 'members' in patch)) this.rounds.updateSettings(patch.task || {});
    this.save();
    this.emitEvent({ type: 'snapshot', space: this.toJSON() });
  }

  resetChangedSessions(previous, oldAccess) {
    for (const old of previous) {
      const state = this.data.memberState[old.id];
      const member = this.data.members.find((m) => m.id === old.id);
      if (!member) { delete this.data.memberState[old.id]; delete this.data.pendingConfigHandoffs[old.id]; continue; }
      if (!state) continue;
      const changed = ['engine', 'source', 'persona', 'model', 'effort'].some((k) => old[k] !== member[k])
        || ['skills', 'mcp'].some((k) => JSON.stringify(old[k] || []) !== JSON.stringify(member[k] || []));
      const soloChanged = (previous.length === 1) !== this.chat.solo;
      if (!(changed || soloChanged || oldAccess !== this.data.access)) continue;
      if (state.importId && old.engine === member.engine && old.source === member.source && !soloChanged) continue;
      if (this.memberBusy(old.id)) continue;
      delete this.data.memberState[old.id];
      if (state.sessionId && !this.handoffing.has(old.id)) this.handoffMember(old.id, 'config_changed', { oldMember: old, oldState: state });
    }
  }

  /**
   * 换某个成员的型号 / 思考档位：讨论进行中也可以，下一次发言生效。
   * handoffPct：这个成员的自动交接比例（0 = 不自动交接，null = 跟随全局），不会换新会话。
   */
  updateMember(memberId, patch = {}) {
    this.assertUnarchived();
    const i = this.data.members.findIndex((m) => m.id === memberId);
    if (i < 0) throw new Error(tr('没有这个成员'));
    if ('handoffPct' in patch && patch.handoffPct !== null && !validHandoffPct(patch.handoffPct)) {
      throw new Error(tr('自动交接阈值必须是 0（关闭）或 10 到 95 之间的整数'));
    }
    const next = this.data.members.map((m, k) => {
      if (k !== i) return m;
      const { handoffPct, ...rest } = m;
      const pct = 'handoffPct' in patch ? patch.handoffPct : handoffPct;
      return { ...rest, model: patch.model ?? m.model, effort: patch.effort ?? m.effort, ...(pct != null ? { handoffPct: pct } : {}) };
    });
    const previous = this.data.members;
    this.data.members = normalizeMembers(next, this.registry.list());
    this.resetChangedSessions(previous, this.data.access);
    this.save();
    this.emitEvent({ type: 'members', members: this.data.members });
    return this.data.members[i];
  }

  // ---------- 对外操作 ----------
  assertChatAllowed() {
    this.assertUnarchived();
    if (this.isTask) throw new Error(tr('任务空间的消息只发给协调者'));
    if (this.importing) throw new Error(tr('正在整理导入的对话，稍等一下'));
  }

  /** 输入框：聊天空间发给所有成员（opts.only：只问这个成员）；任务空间只发给协调者。 */
  userMessage(text, ids = [], opts = {}) {
    this.assertUnarchived();
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length) throw new Error(tr('附件列表不合法'));
    if (ids.length) return this.track(this.sendAttachments(text, ids, opts));
    return this.postMessage(text, [], opts);
  }

  postMessage(text, attachments, opts = {}) {
    if (!this.isTask) return this.chat.userMessage(text, attachments, opts);
    this.assertUnarchived();
    this.rounds.assertReady();
    if (!this.run) throw new Error(tr('任务还没开始'));
    return this.run.userMessage(text, attachments);
  }

  checkAttachment(a) {
    if (this.deleting || this.deleted) throw new Error(tr('这个空间正在删除'));
    this.assertUnarchived();
    const lock = a.kind === 'file' && this.readOnly;
    if (lock) throw new Error(tr('任务空间「{0}」正在依次修改这个文件夹，现在不能加附件', [lock.title]));
  }

  staged(id) {
    const a = this.attachments.get(id);
    if (a.kind === 'image' && this.data.messages.some((m) => m.attachments?.some((item) => item.id === id)))
      throw new Error(tr('附件已经发送'));
    return a;
  }

  async sendAttachments(text, ids, opts = {}) {
    const items = ids.map((id) => this.staged(id));
    for (const a of items) this.checkAttachment(a);
    if (items.filter((a) => a.kind === 'image').length > 10) throw new Error(tr('每条消息最多 10 张图片'));
    const folder = tr('附件');
    if (items.some((a) => a.kind === 'file')) await excludeFolder(this.workspacePath, folder);

    // Git 查询期间可能又发送、删除或锁定了空间。重新检查后同步复制并发消息。
    const copied = [];
    let msg;
    try {
      const attachments = items.map(({ id }) => {
        const a = this.staged(id);
        this.checkAttachment(a);
        if (a.kind === 'image') return a;
        const file = this.attachments.copyFile(a, this.workspacePath, folder);
        copied.push(file.path);
        return file;
      });
      for (const rel of copied) {
        this.ws.acceptCopy(rel);
        this.hooks.acceptCopy?.(this, rel);
      }
      msg = this.postMessage(text, attachments, opts);
    } catch (e) {
      for (const rel of copied) {
        fs.unlinkSync(this.ws.resolve(rel));
        this.ws.acceptCopy(rel);
        this.hooks.acceptCopy?.(this, rel);
      }
      throw e;
    }
    for (const a of items) if (a.kind === 'file') this.attachments.remove(a);
    if (copied.length) this.emitEvent({ type: 'files_changed', changes: [] });
    return msg;
  }
  continueDiscussion() { this.chat.continueDiscussion(); }
  ask(memberId) { this.chat.ask(memberId); }
  stop() { this.chat.stop(); }
  skip() { this.chat.skip(); }
  decideApproval(id, decision, note) { return this.chat.decideApproval(id, decision, note); }

  /** 选出的消息（转到任务空间时用）。 */
  pickMessages(ids) {
    const want = new Set(Array.isArray(ids) ? ids : []);
    const list = this.data.messages.filter((m) => want.has(m.id) && (m.kind === 'user' || m.kind === 'ai' || m.kind === 'task') && m.text?.trim() && !m.passed);
    if (!list.length) throw new Error(tr('先选几条消息'));
    return list;
  }

  transfer({ spaceId, messageIds, text, when = 'backlog' }) {
    if (this.isTask) throw new Error(tr('只能从聊天空间转到任务空间'));
    const messages = this.pickMessages(messageIds);
    if (messages.length !== new Set(messageIds).size) throw new Error(tr('选中的消息已变更，请重新选择'));
    const ref = { spaceId: this.id, messageIds: messages.map(m => m.id) };
    return this.hooks.transferToTask(spaceId, { text, ref, when });
  }

  receiveTransfer(proposal) {
    this.assertUnarchived();
    this.rounds.assertReady();
    if (!this.isTask || !this.run) throw new Error(tr('请选择目标任务空间'));
    return this.backlog.transfer(proposal);
  }

  async proposeImprovements({ memberId, max }) {
    this.assertUnarchived();
    const { roles, coordinatorId } = this.rounds.settings;
    const member = this.data.members.find(m => m.id === (memberId ?? roles.verify ?? coordinatorId));
    if (!member) throw new Error(tr('没有这个成员'));
    const controller = new AbortController();
    this.proposalControllers.add(controller);
    try {
      const items = this.backlog.list();
      const ideas = await findImprovements(this.runHost, { member, max, items, objective: this.run?.data.objective || this.data.title, signal: controller.signal });
      controller.signal.throwIfAborted();
      const before = items.length;
      for (const text of ideas) this.backlog.add({ text, source: 'schedule' });
      return items.length - before;
    } finally { this.proposalControllers.delete(controller); }
  }

  stopProposals() {
    for (const controller of this.proposalControllers) controller.abort();
  }

  /** 让一个成员把选出的讨论提炼成任务目标（只读，不开会话，你看过、改过再用）。 */
  async distill(ids, memberId) {
    if (this.isTask) throw new Error(tr('只能从聊天空间转到任务空间'));
    const list = this.pickMessages(ids);
    const member = this.data.members.find((m) => m.id === memberId) || this.data.members[0];
    const controller = new AbortController();
    this.distillController = controller;
    try {
      const { access } = resolveTurnAccess({ spaceKind: this.data.kind, spaceAccess: this.data.access, role: 'distill' });
      const r = await this.track(runAgentTurn(this.registry, member, {
        system: distillSystem(member), prompt: distillPrompt(list), cwd: this.workspacePath, access, signal: controller.signal, sink: { text: '', activities: [] },
      }));
      return { text: r.text.trim(), by: member.name };
    } finally {
      if (this.distillController === controller) this.distillController = null;
    }
  }

  // ---------- 文件 ----------
  assertWritable() {
    const lock = this.readOnly;
    if (lock) throw new Error(tr('任务空间「{0}」正在依次修改这个文件夹，文件暂时只读', [lock.title]));
    this.assertUnarchived();
  }

  writeFile(rel, content, { createOnly = false } = {}) {
    this.assertWritable();
    const changes = this.ws.write(rel, String(content ?? ''), '我', { createOnly });
    if (changes.length) this.emitEvent({ type: 'files_changed', changes });
    return changes;
  }

  undo(changeId, opts) {
    this.assertWritable();
    if (this.running) throw new Error(tr('讨论进行中，先停止再撤销'));
    const changes = this.ws.undo(changeId, opts);
    if (changes.length) this.emitEvent({ type: 'files_changed', changes });
    return changes;
  }

  // ---------- 任务 ----------
  async taskPreflight() {
    return preflight(this.runHost);
  }

  async runAction(action, body = {}) {
    if (!this.isTask) throw new Error(tr('没有进行中的任务'));
    if (action === 'round-restore') return this.rounds.restore();
    this.assertUnarchived();
    this.rounds.assertReady();
    const run = this.run;
    if (!run) throw new Error(tr('没有进行中的任务'));
    if (action === 'round-post-back') return this.rounds.replyToSource(body.roundId, body.send);
    if (body.roundId && body.roundId !== run.id) throw new Error(tr('当前轮次已改变'));
    if (action === 'round-start') return this.track(this.rounds.start(body.objective, body));
    if (action === 'round-archive') return this.track(this.rounds.archive());
    if (action === 'round-settle' || action === 'finish') return this.track(this.rounds.settle(body));
    if (action === 'idea-add') return this.backlog.add({ text: body.text, source: 'user', ref: { roundId: run.id } });
    if (action === 'idea-next' || action === 'idea-now') return this.backlog.accept(body.ids ?? [body.id], action === 'idea-next' ? 'next' : 'now');
    if (action === 'idea-drop') return this.backlog.drop(body.id);
    if (action === 'decision-redo') return run.redoDecision(body.messageId, body.type, body.revision);
    if (action === 'thread-open') return this.openThread(body);
    if (action === 'thread-message') return this.threads.message(body.id, body.text, body.only);
    if (action === 'thread-stop') return this.threads.stop(body.id);
    if (action === 'thread-close') return this.threads.close(body.id);
    if (action === 'thread-conclude') return this.concludeThread(body.id, body.memberId);
    if (action === 'thread-confirm') return this.track(this.threads.confirm(body.id, body));
    if (run.data.closed) throw new Error(tr('这一轮已经结束'));
    if (action === 'merge' && run.data.autonomy === 'auto') {
      await this.track(this.rounds.settle({ settle: 'merged', message: body.message }));
      return run.data.merged;
    }
    const actions = {
      'clarify-answer': () => run.answerClarify(body.answers),
      'clarify-defaults': () => run.useDefaults(),
      'dispute-resolve': () => run.resolveDispute(body.choices),
      'approve-plan': () => run.approvePlan(body),
      'confirm-plan': () => run.confirmPlan(body),
      'checks-confirm': () => run.confirmChecks(body.checks),
      'check-def-diff': () => run.checkDefinitionDiff(body.taskId, body.file),
      replan: () => run.replan(body.feedback),
      resume: () => run.resume(body),
      'approve-task': () => run.approveTask(body.taskId),
      'reject-task': () => run.rejectTask(body.taskId, body.feedback),
      'retry-task': () => run.retryTask(body.taskId),
      'stop-task': () => run.stopTask(body.taskId),
      'skip-task': () => run.skipTask(body.taskId),
      'undo-task': () => run.undoTask(body.taskId),
      reassign: () => run.reassign(body.taskId, body.memberId),
      answer: () => run.answer(body.taskId, body.answer),
      'draft-commit': () => run.draftCommitMessage(),
      merge: () => run.mergeIntoProject(body.message),
    };
    if (!Object.hasOwn(actions, action)) throw new Error(tr('未知操作：{0}', [action]));
    const r = await this.rounds.track(actions[action]());
    return r ?? { ok: true };
  }

  /** 任务结束：把协调者最后的总结发回原来的聊天空间。 */
  postBack(run) {
    const summary = this.data.messages.findLast(m => m.roundId === run.id && m.kind === 'summary' && m.text);
    const coord = this.data.members.find(m => m.id === run.coordinatorId) || this.data.members[0];
    const msg = {
      id: randomUUID(), kind: 'task', ts: Date.now(), name: summary?.name || coord.name, engine: summary?.engine || coord.engine,
      taskSpaceId: this.id, taskRoundId: run.id, title: this.data.title, objective: run.objective.split('\n')[0].slice(0, 120),
      approved: run.tasks.filter((t) => t.status === 'approved').length, total: run.tasks.filter((t) => !t.removed).length,
      merged: run.merged?.branch || null,
      text: summary?.text || tr('（协调者没有写总结）'),
    };
    return !!this.hooks.postToSpace?.(run.source.spaceId, msg);
  }

  /** 别的空间发来的消息（任务空间结束时发回的总结）。 */
  receive(msg) {
    if (this.deleting || this.deleted || this.isTask) return false;
    if (msg.taskRoundId && this.data.messages.some(m => m.taskSpaceId === msg.taskSpaceId && m.taskRoundId === msg.taskRoundId)) return true;
    this.data.messages.push(msg);
    this.emitEvent({ type: 'message', message: msg });
    this.save();
    return true;
  }

  // ---------- 记忆库 ----------
  get memory() { return this.memoryService.memory; }
  get memoryStore() { return this.memoryService.memory; }
  get memoryDir() { return this.memory.dir; }
  get memoryAskCount() { return this.memoryService.askCount; }
  get memoryAutoEnabled() { return this.memoryService.autoEnabled; }
  get memoryWriter() { return this.memoryService.resolveWriter().writer; }
  get memoryRun() { return this.memoryService.run; }
  get memoryTimer() { return this.memoryService.timer; }
  get memoryFirstPendingAt() { return this.memoryService.firstPendingAt; }
  get memoryController() { return this.memoryService.controller; }
  get memoryAgain() { return this.memoryService.again; }
  set memoryAgain(value) { this.memoryService.again = value; }
  archiveMessage(msg, options) { return this.memoryService.archiveMessage(msg, options); }
  archiveSnapshot() { return this.memoryService.archiveSnapshot(); }
  rollover(seq) { return this.memoryService.rollover(seq); }
  resolveMemoryWriter() { return this.memoryService.resolveWriter(); }
  approvedKey() { return this.memoryService.approvedKey(); }
  memoryBacklog() { return this.memoryService.backlog(); }
  clearMemoryTimer(options) { return this.memoryService.clearTimer(options); }
  scheduleMemoryOrganize(options) { return this.memoryService.schedule(options); }
  organizeMemory(options) { return this.memoryService.organize(options); }
  recordOrganizerRun(record, uptoSeq) { return this.memoryService.recordOrganizerRun(record, uptoSeq); }
  applyMemoryAction(entryId, body) { return this.memoryService.applyAction(entryId, body); }
  memoryView() { return this.memoryService.view(); }
  memoryTrigger(ev) { return this.memoryService.trigger(ev); }

  recapView() { return { ...this.data.recap }; }

  updateRecap(text, version) {
    this.assertUnarchived();
    if (typeof text !== 'string') throw Object.assign(new Error(tr('前情提要必须是文本')), { status: 400 });
    if (version !== this.data.recap.version) throw Object.assign(new Error(tr('前情提要已经更新')), { status: 409, recap: this.recapView() });
    Object.assign(this.data.recap, { text: text.trim().slice(0, 50000), version: version + 1, updatedAt: Date.now(), editedByUser: true });
    this.save();
    this.emitEvent({ type: 'recap', recap: this.recapView() });
    return this.recapView();
  }

  memberBusy(id) {
    return this.chat.current?.member.id === id || this.threads.memberBusy(id) || !!this.run?.data.tasks.some((t) => t.status === 'running' && t.assigneeId === id)
      || [...(this.run?.controllers.values() || [])].some((c) => c.memberId === id);
  }

  sessionMode(m) { return !this.isTask && (this.chat.longSession(m) || !!this.data.memberState[m.id]?.importId); }

  contextView() {
    const global = this.getAutoHandoffPct();
    const members = Object.fromEntries(this.data.members.map((m) => {
      const session = this.sessionMode(m);
      const running = this.memberBusy(m.id) || this.handoffing.has(m.id);
      const saved = this.data.memberContext[m.id];
      const tokenBudget = budgetFor(contextWindowFor(m, this.contextOptions(m)));
      const breakdown = saved?.breakdown ?? (this.run ? this.run.previewContext(m, tokenBudget) : this.chat.buildContext(m, { tokenBudget })).breakdown;
      const view = { mode: session ? 'session' : 'stateless', lastTurnAt: saved?.lastTurnAt || 0,
        canHandoff: session && !running, running, breakdown, handoffs: this.data.handoffs[m.id] || [] };
      if (session) {
        const fill = this.memberFill(m), pct = effectiveHandoffPct(m, global);
        const target = this.memberHandoffTarget(m, fill, pct);
        Object.assign(view, { fill, handoffPct: pct, handoffAt: target.tokens, capped: target.capped });
        if (target.compactAt) view.compactAt = target.compactAt;
      }
      return [m.id, view];
    }));
    return { recap: this.recapView(), members, autoHandoffPct: global };
  }

  getAutoHandoffPct() { return this.registry.settings.get().autoHandoffPct; }

  /** 这个成员当前长会话占了多少上下文（没有会话时为 null）。 */
  memberFill(member) {
    const state = this.data.memberState[member.id];
    if (!state?.sessionId) return null;
    const usage = this.data.messages.findLast((m) => m.kind === 'ai' && m.memberId === member.id)?.usage;
    return sessionFill(member, { usage, estimate: state.est, options: this.contextOptions(member) });
  }

  memberCompactAt(member, window) {
    const { learnedCompactLimits, provider } = this.contextOptions(member);
    return effectiveCompactAt(window, { learnedCompactAt: learnedCompactLimits?.[limitKeyFor(member, provider)],
      presetCompactAt: this.registry.autoCompactAt?.(member.engine) });
  }

  memberHandoffTarget(member, fill = this.memberFill(member), pct = effectiveHandoffPct(member, this.getAutoHandoffPct())) {
    const window = fill?.window || contextWindowFor(member, this.contextOptions(member));
    return handoffAt(window, pct, this.memberCompactAt(member, window));
  }

  autoHandoff() {
    const global = this.getAutoHandoffPct();
    if (this.running || this.isTask || this.deleting || this.closing) return;
    for (const member of this.data.members) {
      // 刚压缩的会话先补回上下文，引擎的最后一次用量可能仍是压缩前的值。
      if (!this.sessionMode(member) || this.data.memberState[member.id]?.reanchor) continue;
      const fill = this.memberFill(member);
      if (fill && reachedHandoff(fill, effectiveHandoffPct(member, global), this.memberCompactAt(member, fill.window))) this.handoffMember(member.id, 'auto');
    }
  }

  appendHandoff(id, handoff) {
    const history = this.data.handoffs[id] ||= [];
    history.push(handoff);
    if (history.length > 30) history.shift();
  }

  recordCompactions(member, compactions) {
    for (const c of compactions) {
      const handoff = { at: Date.now(), reason: 'engine_compacted', summary: '',
        ...(c.preTokens > 0 ? { preTokens: c.preTokens } : {}), ...(c.postTokens > 0 ? { postTokens: c.postTokens } : {}) };
      this.appendHandoff(member.id, handoff);
      if (c.trigger === 'auto' && Number.isSafeInteger(c.preTokens) && c.preTokens > 0) {
        const key = limitKeyFor(member, this.contextOptions(member).provider);
        try { this.registry.settings.rememberCompactLimit(key, c.preTokens); }
        catch (err) { this.reportStorageError('settings', err); }
      }
      this.emitEvent({ type: 'handoff', memberId: member.id, handoff });
    }
  }

  async handoffMember(id, reason = 'manual', { oldMember, oldState } = {}) {
    this.assertUnarchived();
    const member = oldMember || this.data.members.find((m) => m.id === id);
    if (!member) throw Object.assign(new Error(tr('没有这个成员')), { status: 404 });
    if (this.memberBusy(id) || this.handoffing.has(id)) {
      if (reason !== 'manual') return null;
      throw Object.assign(new Error(tr('这个成员正在发言，稍后再重开会话')), { status: 409 });
    }
    this.handoffing.add(id);
    const controller = new AbortController();
    this.handoffControllers.add(controller);
    const state = oldState || this.data.memberState[id];
    if (oldState && reason === 'config_changed') this.data.pendingConfigHandoffs[id] = { oldMember, oldState };
    const work = async () => {
      let summary = '';
      const anchorSeq = this.data.messages.at(-1)?.seq || 0;
      if (state?.sessionId) {
        const { access } = resolveTurnAccess({ spaceKind: this.data.kind, spaceAccess: this.data.access, role: 'handoff' });
        const recent = this.data.messages.filter(visible).slice(-6).map((m) => tr('消息 {0}', [m.seq]) + ' · ' + attachmentText(m).slice(0, 500)).join('\n');
        const r = await runAgentTurn(this.registry, member, { system: handoffSystem(), prompt: handoffPrompt(recent), cwd: this.workspacePath,
          access, sessionId: state.sessionId, fork: !!state.fork, resumeAt: state.resumeAt, imported: !!state.importId, keepSession: !state.importId,
          readOnlyDirs: [this.memoryDir], signal: controller.signal, sink: { text: '', activities: [] } });
        controller.signal.throwIfAborted();
        summary = r.text.trim().replace(/^\[(?:无|none)\]$/i, '').slice(0, 3000);
        if (r.usage) {
          this.data.handoffLogs.push({ at: Date.now(), memberId: id, reason, usage: r.usage });
          this.data.handoffLogs.splice(0, Math.max(0, this.data.handoffLogs.length - 100));
        }
      }
      const handoff = { at: Date.now(), reason, summary };
      this.appendHandoff(id, handoff);
      const active = this.data.memberState[id];
      const replacing = !active?.sessionId || active.sessionId === state?.sessionId;
      if (replacing) delete this.data.memberState[id];
      delete this.data.pendingConfigHandoffs[id];
      const current = this.data.members.find((m) => m.id === id);
      if (replacing && current && this.sessionMode(current) && summary) this.data.memberState[id] = { pendingHandoff: summary };
      if (summary) {
        this.memoryService.addHandoff({ memberId: id, memberName: member.name, engine: member.engine || '', model: member.model || '', summary, at: handoff.at, anchorSeq });
      }
      this.save();
      this.emitEvent({ type: 'handoff', memberId: id, handoff });
      return handoff;
    };
    const job = this.track(work().catch((err) => {
      if (oldState && this.data.members.some((m) => m.id === id)) {
        this.data.pendingConfigHandoffs[id] = { oldMember, oldState };
        this.data.memberState[id] ??= oldState;
      }
      this.save();
      if (reason === 'manual') throw err;
      if (!controller.signal.aborted) console.warn(tr('会话交接失败：{0}', [err.message]));
      return null;
    }).finally(() => {
      this.handoffControllers.delete(controller);
      this.handoffing.delete(id);
      this.handoffJobs.delete(id);
    }));
    this.handoffJobs.set(id, job);
    return job;
  }

  // ---------- 其他 ----------
  /**
   * 软件退出：先把眼下的状态存好，再结束这个空间里所有正在运行的 AI（聊天、任务、整理导入）。
   * 之后不再保存：被结束的发言和子任务别记成“被你中止了”，下次打开时按“软件关闭，中断了”恢复。
   */
  shutdown() {
    if (this.closing) return;
    this.flushSync();
    this.closing = true;
    this.clearSaveRetry();
    this.chat.shutdown();
    this.threads.shutdown();
    this.stopProposals();
    this.run?.stopForRemoval();
    this.importController?.abort();
    this.memoryService.abort();
    for (const c of this.handoffControllers) c.abort();
  }

  reconcileCursors() {
    const d = this.data;
    const maxMsgSeq = d.messages.reduce((max, m) => Math.max(max, seqOf(m.seq)), 0);
    const upto = seqOf(d.recap.uptoSeq), target = seqOf(d.recapTargetSeq), compacted = seqOf(d.lastCompactedSeq);
    // 先保留所有已经用过的编号，再把读取位置收回到实际恢复的消息。
    d.nextSeq = Math.max(seqOf(d.nextSeq), 1 + Math.max(maxMsgSeq, this.memory.messageHighWater(), upto, target, compacted));
    d.recap.uptoSeq = Math.min(upto, maxMsgSeq);
    d.recapTargetSeq = Math.min(target, maxMsgSeq);
    d.lastCompactedSeq = Math.min(compacted, maxMsgSeq);
    const seenStates = [...Object.values(d.memberState), ...Object.values(d.pendingConfigHandoffs).map(snapshot => snapshot.oldState)];
    for (const state of seenStates) {
      if (state?.seen > d.messages.length) state.seen = d.messages.length;
    }
  }

  /**
   * 消息编号 seq：空间内递增、不复用（删掉的消息的编号也不再用）。在这里统一补，聊天、任务、导入都不用管。
   * 只有一条消息时只补这一条；不给时把所有还没编号的按顺序补上（打开旧空间、导入直接改了消息列表时）。
   */
  numberMessages(msg) {
    const d = this.data;
    for (const m of msg ? [msg] : d.messages) {
      m.id ??= randomUUID();
      if (!seqOf(m.seq)) m.seq = d.nextSeq++;
      else if (m.seq >= d.nextSeq) d.nextSeq = m.seq + 1;
      if (this.isTask && !m.roundId && d.runs.length) m.roundId = d.runs.at(-1).id;
    }
  }

  syncRoleLanguage(roleLibrary, lang) {
    const members = this.data.members.filter(m => m.roleId && !m.roleCustomized);
    if (!members.length || this.archived) return { updated: 0, deferred: false };
    if (this.running || this.run?.active) {
      this.pendingRoleSync = { roleLibrary, lang };
      return { updated: 0, deferred: true };
    }
    let updated = 0;
    for (const m of members) {
      const persona = roleLibrary.getRoleInstructions(m.roleId, lang);
      if (persona == null || persona === m.persona) continue;
      m.persona = persona;
      delete this.data.memberState[m.id];
      updated++;
    }
    if (updated) { this.save(); this.emitEvent({ type: 'members', members: this.data.members }); }
    return { updated, deferred: false };
  }

  emitEvent(ev) {
    if (this.deleted || this.closing) return;
    if ((ev.type === 'message' || ev.type === 'message_done') && ev.message) this.numberMessages(ev.message);
    else if (ev.type === 'snapshot') this.numberMessages();
    this.memoryService.archiveEvent(ev); // 同步订阅者收到事件时已经可以读取原话
    if (ev.type === 'snapshot' && ev.space) ev.space.saveError = this.saveError;
    this.emit('event', ev);
    if (this.pendingRoleSync && (ev.type === 'round_end' || (ev.type === 'thread' && ev.event.type === 'state' && !this.running) || (ev.type === 'run' && this.isTask && !this.run?.active))) {
      const { roleLibrary, lang } = this.pendingRoleSync;
      this.pendingRoleSync = null;
      this.syncRoleLanguage(roleLibrary, lang);
    }
    if (ev.type === 'files_changed' && ev.changes.length) syncBriefs(this.importHost, ev.changes); // 主题简报被改了
    if (ev.type === 'round_end' && !ev.failed && !ev.stopped) this.autoHandoff();
    this.memoryService.onEvent(ev);
  }

  clearSaveRetry() {
    if (this.saveRetry) this.saveRetry.clock.clearTimeout(this.saveRetry.timer);
    this.saveRetry = null;
    this.retryStep = 0;
  }

  retrySaveLater() {
    if (this.saveRetry || this.deleted || this.deleting || this.closing) return;
    const clock = Space.clock, delay = SAVE_RETRY_MS[this.retryStep];
    const timer = clock.setTimeout(() => {
      if (timer !== this.saveRetry?.timer) return;
      this.saveRetry = null;
      this.save();
    }, delay);
    timer?.unref?.();
    this.saveRetry = { clock, timer };
    this.retryStep = Math.min(this.retryStep + 1, SAVE_RETRY_MS.length - 1);
  }

  reportStorageError(source, err) {
    if (this.deleted || this.deleting || this.closing) return;
    this.saveGen++;
    this.saveError = { source, message: err?.message || String(err), at: Space.clock.now() };
    console.error(tr('保存失败：'), this.saveError.message);
    this.retrySaveLater();
    this.emitEvent({ type: 'storage_error', error: this.saveError });
  }

  saved(gen) {
    if (gen !== this.saveGen || this.deleted || this.deleting || this.closing) return;
    this.clearSaveRetry();
    if (this.saveError) {
      this.saveError = null;
      this.emitEvent({ type: 'storage_error', error: null });
    }
  }

  save({ async = false } = {}) {
    if (this.deleted || this.deleting || this.closing) return;
    try {
      this.numberMessages();
      // 回填历史的消息引用要进入本次快照。即使其中一份文件仍然写不了，也要尽力保存其余数据。
      let complete = true;
      try { this.ws.flushHistory(); }
      catch (err) { this.reportStorageError('history', err); complete = false; }
      if (!this.memoryService.retryWrites(this.data.runs)) complete = false;
      const gen = ++this.saveGen;
      this.data.updatedAt = Date.now();
      if (async) return this.store.saveAsync(this.data).then(() => { if (complete) this.saved(gen); })
        .catch(err => { if (gen === this.saveGen) this.reportStorageError('space', err); });
      this.store.save(this.data);
      if (complete) this.saved(gen);
    } catch (err) { this.reportStorageError('space', err); }
  }

  saveAsync() { return this.save({ async: true }); }

  flushSync() {
    this.save();
    try { this.store.flushSync(this.id); }
    catch (err) { this.reportStorageError('space', err); }
  }

  track(operation) {
    const promise = Promise.resolve(operation);
    this.pendingOperations.add(promise);
    const done = () => this.pendingOperations.delete(promise);
    promise.then(done, done);
    return promise;
  }

  remove() {
    if (!this.removal) this.removal = this.removeData().finally(() => { this.removal = null; });
    return this.removal;
  }

  async removeData() {
    this.deleting = true;
    this.clearSaveRetry();
    try {
      this.stop();
      this.threads.shutdown();
      this.stopProposals();
      this.importController?.abort();
      this.distillController?.abort();
      this.memoryService.abort();
      for (const c of this.handoffControllers) c.abort();
      this.run?.stopForRemoval();
      // 等发言、任务和导入的收尾写入结束，再删文件，避免后台把空间重新保存出来。
      while (this.pendingOperations.size) await Promise.allSettled([...this.pendingOperations]);
      await this.store.flush(this.id);
      const inUse = p => this.hooks.folderInUse?.(p, this.id);
      await removeSpaceFiles(this.data, this.dir, { inUse });
      this.store.remove(this.id, { inUse });
      this.deleted = true;
      this.run?.removeAllListeners();
      this.removeAllListeners();
    } finally {
      this.deleting = false;
      if (!this.deleted && this.saveError) this.retrySaveLater();
    }
  }

  toMarkdown() {
    const d = this.data;
    const lines = [`# ${d.title}`, '', tr('- 成员：{0}', [d.members.map((m) => `${m.name}（${m.engineLabel}）`).join('、')]), tr('- 共享文件夹：{0}', [this.workspacePath])];
    lines.push('', '---', '');
    const append = (m, heading = '###') => {
      if (m.kind === 'thread') {
        const thread = d.threads?.find(t => t.id === m.threadId);
        if (thread) lines.push(tr('讨论串 · {0}', [thread.title]), '');
        return;
      }
      const proposal = m.decision?.type === 'propose' && m.decision.objective;
      if (m.passed || (!m.text && !proposal && !m.changes?.length && !m.attachments?.length && !m.actions?.length)) return;
      const time = new Date(m.ts).toLocaleString(getLanguage(), { hour12: false });
      const who = m.kind === 'user' ? tr('我') : m.kind === 'summary' ? tr('{0}（总结）', [m.name]) : m.kind === 'task' ? tr('{0}（任务「{1}」的总结）', [m.name, m.title]) : m.name;
      lines.push(`${heading} ${who}　<small>${time}</small>`, '');
      if (m.text || m.attachments?.length) lines.push(attachmentText(m), '');
      if (proposal) lines.push(tr('- 目标：{0}', [proposal]), '');
      if (m.actions?.length) lines.push(tr('> 运行了：{0}', [m.actions.join(tr('、'))]), '');
      if (m.changes?.length) lines.push(tr('> 修改了：{0}', [m.changes.map((c) => c.path).join('、')]), '');
    };
    if (this.isTask && d.runs.length) {
      const groups = Map.groupBy(d.messages, m => m.roundId || d.runs[0].id);
      d.runs.forEach((r, i) => {
        const [title, ...rest] = r.objective.split('\n');
        lines.push('## ' + tr('第 {0} 轮 · {1}', [i + 1, title]), '', ...rest, '');
        for (const m of groups.get(r.id) || []) append(m);
      });
    } else {
      for (const m of d.messages) append(m);
    }
    if (this.isTask && d.threads.length) {
      lines.push('## ' + tr('附录 · 讨论串'), '');
      for (const thread of d.threads) {
        lines.push('### ' + thread.title, '');
        for (const m of thread.messages) append(m, '####');
      }
    }
    return lines.join('\n');
  }
}

/**
 * 删掉一个空间的数据：任务的副本和临时分支、空间目录（含软件建的共享文件夹）。
 * 只清理没有被其他空间用作工作区的目录。
 */
export async function removeSpaceFiles(data, dir, { keepFiles = false, inUse = () => false } = {}) {
  if (path.relative(spaceDirectory(path.dirname(dir), data.id), dir) !== '') throw new Error(tr('目录超出了空间的数据范围'));
  const runs = directChild(dir, SPACE_LAYOUT.runs);
  // Validate the entire record before the first removal or git cleanup.
  const runDirs = (data.runs ?? []).map(r => {
    assertSpaceId(r?.id);
    const run = directChild(runs, r.id);
    if (r.mode === 'git') {
      const worktrees = [r.git?.intPath, ...r.tasks.map(task => task.git?.path)].filter(Boolean);
      for (const worktree of worktrees) {
        const expected = directChild(run, path.basename(worktree));
        if (!path.isAbsolute(worktree) || path.relative(expected, worktree) !== '') throw new Error(tr('目录超出了空间的数据范围'));
      }
    }
    return run;
  });
  for (const [i, run] of runDirs.entries()) {
    if (!inUse(run)) await cleanupRunFiles(data.runs[i], run, { keepIntegration: false });
  }
  if (!keepFiles && !inUse(dir)) {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    return;
  }
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!isSpaceInternal(name) || (keepFiles && name === SPACE_LAYOUT.files)) continue;
    const child = path.join(dir, name);
    if (!inUse(child)) await fs.promises.rm(child, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export { runDir };
