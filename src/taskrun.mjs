// 任务协作（参考 orca 的 Run → Task DAG → Dispatch 模型）：
//   澄清：首次规划可先问你几个问题；自动开始的等十分钟按默认继续，手动确认的一直等
//   规划：指定成员起草与澄清，最多两轮互审；仍有分歧时按用户的逐项裁决定稿
//   执行：依赖都通过的子任务派给负责人；git 项目里每个子任务在独立副本里并行，否则依次直接改
//   验证：在工作目录跑已确认命令，另一成员逐条检查验收标准；根据结论退回修复、人工审查或通过
//   收尾：协调者写总结，全自动档尝试合并，其余档位等用户处理 Git 分支
//   中途：协调者回答、补充、改计划或交由宿主记待议项；用户可以纠正判断
//
// 依赖的是一个很窄的“宿主”接口（见 space.mjs 的 runHost），不直接碰 Space：
//   host.members / access / workspacePath / workspaceType / dir
//   host.registry / ws / memory / deleting / messages / track(promise) / emit(ev) / save()
//   host.addMessage(msg) / messageDone(msg)：往任务空间的对话里加一条、一条写完了
//   澄清结束后用 host.track 接着规划；等回答期间，输入框发来的消息先排队
import { t as tr } from './i18n.mjs';
import { resolveTurnAccess } from './access.mjs';
import { SPACE_LAYOUT } from './space-layout.mjs';
import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as G from './git.mjs';
import { Workspace, isSensitiveFile } from './workspace.mjs';
import { readCheckDefinitions, confirmCommandPaths, definitionPreview, confirmedText } from './check-definitions.mjs';
import { runChecks, sameFailure } from './verify.mjs';
import { quotaNearLimit } from './usage.mjs';
import { directChild, insideDir } from './paths.mjs';
import { withOverflowRetry, assembleContext, memoryForTurn } from './context.mjs';
import { importBlocks } from './imports.mjs';
import { clarificationDecision } from './memory/organize.mjs';
import { runAgentTurn } from './turn-runner.mjs';
import { AbortedError } from './engines/proc.mjs';
import { newKey, attachmentText } from './prompts.mjs';
import { roundRoles, patchRoles } from './task-roles.mjs';
import { beforeDecision, capturePlan, planUndo, undoDecision } from './decision-undo.mjs';
import {
  plannerSystem, plannerPrompt, reviewerSystem, reviewerPrompt, workerSystem, workerPrompt,
  summarySystem, summaryPrompt, commitSystem, commitPrompt, parsePlan, parseClarify, normalizePlan, parseReport,
  triageSystem, triagePrompt, parseTriage, idleSystem, idlePrompt, parseIdleDecision, backlogGoalPrompt,
  planLines, taskCriteria, verifierSystem, verifierPrompt, parseVerdicts,
  parseReview, disputeSystem, disputePrompt, parseDispute,
} from './task-prompts.mjs';

const ACTIVE = new Set(['planning', 'clarifying', 'dispute', 'plan_review', 'executing', 'summarizing']);
export const CLARIFY_WAIT = 10 * 60 * 1000;
export const clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t),
};
const AUTONOMY = ['auto', 'key', 'step'];
const SATISFIED = new Set(['approved', 'skipped']);
const SETTLED = new Set(['approved', 'skipped', 'cancelled']);
const MAX_LOG = 600;
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const realPath = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };

// 即使起草人只返回 JSON，规划记录也能指出这版实际改了什么。
function planEdits(before, after) {
  const edits = [];
  function compare(a, b, fields, taskId) {
    for (const field of fields) {
      if (JSON.stringify(a[field]) !== JSON.stringify(b[field])) edits.push({ taskId, field, value: b[field] });
    }
  }
  compare(before, after, ['assumptions', 'acceptance', 'checks']);
  for (const task of after.tasks) {
    const old = before.tasks.find(t => t.id === task.id);
    if (old) compare(old, task, ['title', 'spec', 'assignee', 'deps', 'acceptance'], task.id);
    else edits.push({ taskId: task.id, field: 'added', value: task.title });
  }
  for (const old of before.tasks) if (!after.tasks.some(t => t.id === old.id)) edits.push({ taskId: old.id, field: 'removed', value: old.title });
  return edits;
}

export function extractTaskPaths(text) {
  const out = new Set();
  const cleaned = String(text || '').replace(/[a-z]+:\/\/\S+/gi, ' ');
  for (const m of cleaned.matchAll(/(?:^|[\s`'"（(【\[,，;；:：])(\.?\/?(?:[\w.\-\u4e00-\u9fff]+[/\\])+[\w.\-\u4e00-\u9fff]+\.[A-Za-z0-9]{1,10}|[\w.\-\u4e00-\u9fff]+\.(?:mjs|cjs|js|ts|tsx|jsx|json|md|css|html|py|go|rs|java|yml|yaml|toml|sh|cmd|ps1))(?=$|[\s`'"）)】\],，;；:：。])/g)) {
    const p = m[1].replace(/\\/g, '/').replace(/^\.\//, '');
    if (p && !p.startsWith('../')) out.add(p);
  }
  return [...out];
}

/** 开始前检查：是不是 git 项目、有没有未提交的改动。 */
export async function preflight(host) {
  if (host.workspaceType === 'managed') return { mode: 'direct' };
  const info = await G.repoInfo(host.workspacePath).catch(() => null);
  // 只是碰巧位于用户主目录这种“大仓库”里的子文件夹：不要拿整个主目录建副本
  if (info && path.resolve(info.root).toLowerCase() === path.resolve(os.homedir()).toLowerCase() && path.resolve(host.workspacePath).toLowerCase() !== path.resolve(info.root).toLowerCase()) {
    return { mode: 'direct', note: tr('这个文件夹位于你用户目录的 git 仓库里，但它本身不是项目根目录，所以按“依次直接改”的方式进行。') };
  }
  if (!info) return { mode: 'direct', gitAvailable: await G.gitAvailable() };
  if (info.noCommits) return { mode: 'direct', note: tr('这是 git 仓库，但还没有任何提交，所以按“依次直接改”的方式进行。') };
  return { mode: 'git', repo: info.root, branch: info.branch, head: info.head, dirty: info.dirty, dirtyFiles: info.dirtyFiles };
}

/** 任务的临时副本目录。 */
export const runDir = (host, runId) => directChild(directChild(host.dir, SPACE_LAYOUT.runs), runId);

/** 删除一次任务的副本和临时分支（不需要 TaskRun 实例，删除空间时也用它）。 */
export async function cleanupRunFiles(data, dir, { keepIntegration = true } = {}) {
  if (data.mode !== 'git') return;
  const g = data.git;
  const worktrees = data.tasks.filter(t => t.git?.path).map(t => ({
    path: directChild(dir, t.id), branch: `${g.intBranch}-${t.id.toLowerCase()}`, saved: t.git,
  }));
  if (g.intPath) worktrees.push({ path: directChild(dir, 'integration'), branch: g.intBranch, saved: g });
  // 记录的副本或分支和按规则算出来的对不上（数据目录挪过、数据被改过）：不碰它们，也不挡住结束这一轮或删除空间
  const trusted = g.intBranch === `sepio-${data.id}`;
  for (const w of worktrees) {
    if (!trusted || path.relative(w.path, w.saved.path || w.saved.intPath) !== '' || w.branch !== (w.saved.branch || w.saved.intBranch)) {
      console.warn(tr('跳过对不上的 Git 副本：{0}', [w.saved.path || w.saved.intPath || w.path]));
      continue;
    }
    const keptBranch = w.saved === g && data.settle === 'kept' && !keepIntegration;
    if (w.saved.removed && !keptBranch) continue;
    await G.removeWorktree(g.repo, w.path, keepIntegration && w.saved === g ? null : w.branch, { keepCheckedOut: keptBranch });
    w.saved.removed = true;
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export function roundSettings(opts, members) {
  const maxFixes = Number(opts.maxFixes ?? 3);
  const roles = roundRoles(opts, members);
  return {
    coordinatorId: (members.find(m => m.id === opts.coordinatorId) || members[0]).id,
    roles,
    discuss: members.length > 1 && roles.review?.length !== 0, // 兼容旧的定时任务模板
    maxParallel: Math.min(6, Math.max(1, parseInt(opts.maxParallel, 10) || 3)),
    autonomy: AUTONOMY.includes(opts.autonomy) ? opts.autonomy : opts.autoApprove === false ? 'step' : 'key',
    checks: planLines(opts.checks),
    maxFixes: Number.isSafeInteger(maxFixes) && maxFixes >= 0 ? maxFixes : 3,
  };
}

export function stopText(s) {
  switch (s.type) {
    case 'fix-limit': return tr('{0} 已修复 {1} 次，验证仍未通过', [s.taskId, s.limit]);
    case 'same-failure': return tr('{0} 连续两次验证遇到同一错误：{1}', [s.taskId, s.detail]);
    case 'blocked': return tr('{0} 需要你帮助：{1}', [s.taskId, s.detail]);
    case 'quota': return tr('{0} 的额度已用到 {1}%', [s.name, s.usedPct]);
    case 'member-unavailable': return tr('{0} 暂时不能承担{1}：{2}', [s.name, tr(({ plan: '出方案', review: '互审', execute: '执行', verify: '验证' })[s.stage]), s.detail]);
    case 'merge': return tr('自动合并暂停：{0}', [s.detail]);
    case 'check-defs': return tr('{0} 的检查命令定义文件有改动，等你确认', [s.taskId]);
  }
}

export class TaskRun extends EventEmitter {
  constructor(host, data, { restore = true } = {}) {
    super();
    this.host = host;
    this.data = data;
    this.controllers = new Map(); // taskId / 'plan' -> AbortController
    this.timer = null;
    this.clarifyTimer = null;
    // 往集成分支的合并必须一个接一个：同一个副本里同时跑两个 git merge 会撞上 index.lock
    this.integrationQueue = Promise.resolve();
    this.merging = new Set(); // 正在排队/合并的子任务，防止重复点“通过”
    this.inbox = [];          // 你发来、协调者还没处理的消息
    this.thinking = false;    // 协调者正在判断
    this.dispatching = new Map(); // taskId -> 正在进行的这一次（停掉后要等它收尾）
    data.acceptance ??= [];
    data.stops ??= [];
    data.quotaWarned ??= [];
    for (const t of data.tasks) { t.verify ??= []; t.fixes ??= 0; }
    if (!restore) return;
    // 软件重启后恢复：进行中的步骤都算中断
    for (const t of data.tasks) {
      if (t.status === 'running') {
        t.status = 'ready';
        const a = t.attempts.at(-1);
        if (a && !a.endedAt) { a.endedAt = Date.now(); a.error = tr('软件关闭，这一次中断了'); }
      }
    }
    for (const m of data.planning.messages) if (m.streaming) { m.streaming = false; m.interrupted = true; }
    if (data.status === 'planning' && !data.stops.some(s => s.type === 'member-unavailable')) {
      data.status = data.tasks.length && !data.planning.request ? 'plan_review' : 'failed';
      if (data.status === 'failed') data.error = tr('软件关闭，规划中断了。请重新开始。');
    }
    if (data.status === 'summarizing') data.status = 'executing';
    if (data.status === 'executing') data.paused = true;
    const settings = roundSettings(data, host.members);
    if (data.closed) {
      // 最后一轮也可能只是历史。设置页通过 rounds.settings 单独校验下一轮的成员。
      settings.roles = data.roles ?? settings.roles;
      settings.coordinatorId = data.coordinatorId ?? settings.coordinatorId;
      settings.discuss = data.discuss ?? settings.discuss;
    }
    Object.assign(data, settings);
    if (data.status === 'clarifying' && data.autonomy !== 'auto') delete data.clarify.deadline;
    // 软件关闭时协调者还没回的消息：不自动重发，标记一下
    for (const m of host.messages || []) {
      if (m.queued) { m.queued = false; m.unanswered = true; }
      if (m.streaming) { m.streaming = false; m.interrupted = true; }
    }
    if (data.status === 'clarifying' && !host.deleting) this.scheduleClarify();
  }

  static create(host, opts, pre) {
    const id = randomUUID().slice(0, 8);
    const data = {
      id,
      objective: str(opts.objective, 8000),
      ...roundSettings(opts, host.members),
      clarifyFirst: opts.clarify !== false,
      mode: pre.mode,
      git: pre.mode === 'git' ? {
        repo: pre.repo,
        // git 给的仓库路径是真实路径；共享文件夹可能经过链接（macOS 的 /var → /private/var、
        // Windows 的短文件名或目录联接），两边都换成真实路径再算相对位置
        sub: path.relative(realPath(pre.repo), realPath(host.workspacePath)),
        baseBranch: pre.branch,
        intBranch: `sepio-${id}`,
      } : null,
      status: 'planning',
      planning: { messages: [] },
      tasks: [],
      summary: null,
      merged: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    if (!data.objective) throw new Error(tr('请写下这次要完成的目标'));
    return new TaskRun(host, data, { restore: false });
  }

  get id() { return this.data.id; }
  get active() { return !this.data.closed && ACTIVE.has(this.data.status); }
  get dir() { return runDir(this.host, this.id); }
  member(id) { return this.host.members.find((m) => m.id === id); }
  get coordinator() { return this.member(this.data.coordinatorId) || this.host.members[0]; }
  get planner() { return this.member(this.data.roles.plan) || this.coordinator; }
  reviewers(authorId) {
    const selected = this.data.roles.review;
    return (selected ? selected.map(id => this.member(id)) : this.host.members).filter(m => m && m.id !== authorId);
  }

  normalizeTasks(raw, max) {
    return normalizePlan(raw, this.host.members, this.coordinator.id, { max, execute: this.data.roles.execute });
  }

  pinned(stage) {
    const role = this.data.roles[stage];
    return Array.isArray(role) ? role.length === 1 : !!role;
  }
  /** “依次直接改”正在改共享文件夹：同一个文件夹的聊天空间这时只能读。 */
  get locksFolder() {
    return !this.data.closed && this.data.mode === 'direct' && this.data.status === 'executing';
  }

  // ---------- 对外视图 ----------
  publicView() {
    return { ...TaskRun.view(this.data), thinking: this.thinking, inbox: this.inbox.length };
  }

  static view(d) {
    const { checkDefinitions, ...round } = d;
    return {
      ...round,
      planning: { messages: d.planning.messages },
      stops: (d.stops || []).map(({ hashes, ...s }) => ({ ...s, message: stopText(s) })),
      tasks: d.tasks.map((t) => ({
        ...t,
        verify: (t.verify || []).map(v => ({ ...v, checks: v.checks.map(({ out, ...c }) => c) })),
        attempts: t.attempts.map(({ log, ...a }) => ({ ...a, logLines: log?.length || 0 })),
      })),
    };
  }

  taskDetail(taskId) {
    const t = this.task(taskId);
    return { ...t, attempts: t.attempts };
  }

  task(id) {
    const t = this.data.tasks.find((x) => x.id === id);
    if (!t) throw new Error(tr('没有这个子任务'));
    return t;
  }

  taskForChange(id) {
    if (this.merging.has(id)) throw new Error(tr('这个子任务正在合并，请稍等'));
    return this.task(id);
  }

  changed() {
    if (this.host.deleting) return;
    this.data.updatedAt = Date.now();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.host.saveAsync) this.host.saveAsync();
      else this.host.save();
      this.host.emit({ type: 'run', run: this.publicView() });
    }, 200);
  }

  // ---------- 调用 AI（统一处理流式、日志、文件块） ----------
  buildContext(member, { system, prompt, task, files, tokenBudget }) {
    const h = this.host, api = h.registry.isApi(member.engine);
    const taskText = task ? task.title + '\n' + task.spec : '';
    const taskFiles = task ? [...new Set([...(task.files || []), ...extractTaskPaths(taskText), ...(task.changes || []).map((c) => c.path)])] : [];
    const ref = id => h.memoryTaskId?.(id) ?? id;
    const focus = task ? { id: ref(task.id), deps: task.deps.map(ref), files: taskFiles, text: taskText } : { coordinator: true };
    const base = typeof prompt === 'function' ? prompt('') : prompt;
    return assembleContext({ system, tokenBudget, imports: importBlocks(h.messages || []), files,
      lines: [{ text: base }], memory: (limits) => memoryForTurn({ memory: h.memory, memoryDir: h.memoryDir, api,
        canReadMemoryDir: h.registry.supportsReadOnlyDirs?.(member.engine) ?? (member.engine === 'pi'),
        task: focus, query: focus.text || this.data.objective, references: base, messages: h.messages }, limits),
      compose: (s) => [s.imports, s.memory.prefix, s.memory.extras, typeof prompt === 'function' ? prompt(s.files) : base].filter(Boolean).join('\n\n'),
    });
  }

  previewContext(member, tokenBudget) {
    const d = this.data, h = this.host;
    const task = d.tasks.find((t) => t.assigneeId === member.id && !SETTLED.has(t.status));
    const api = h.registry.isApi(member.engine), cwd = task?.git?.path || h.workspacePath;
    if (task) return this.buildContext(member, { system: workerSystem(h, d, task, member, { api, cwd }), task,
      files: api ? h.ws.readOnlySnapshot() : null, prompt: (fileText) => workerPrompt(h, d, task, { key: 'preview0', fileText }), tokenBudget });
    return this.buildContext(member, { system: plannerSystem(h, d, member), prompt: plannerPrompt(d, { clarify: d.clarify }), tokenBudget });
  }

  async call(member, { system, prompt, cwd, role = 'coordinator', stage, key, sink, wsForApi, writeTrace, onDelta, images, onNoImages, task, files, controller = new AbortController() }) {
    if (this.host.deleting) throw new AbortedError();
    const pinned = this.pinned(stage);
    this.controllers.set(key, controller);
    try {
      controller.memberId = member.id;
      const { access } = resolveTurnAccess({
        spaceKind: 'task', spaceAccess: this.host.access, role, isApi: this.host.registry.isApi(member.engine),
      });
      if (key === 'plan') this.warnQuota(member, undefined, undefined, stage);
      if (key === 'plan' || task || key === 'summary') {
        while (this.data.stops.length) {
          try { await once(this, 'continued', { signal: controller.signal }); }
          catch { throw new AbortedError(); }
        }
      }
      if (pinned) {
        const usage = this.host.latestUsage?.(member.id);
        if (quotaNearLimit(usage, clock.now()) && usage.quota.usedPct >= 100) throw new Error(tr('额度已用完'));
        const status = await this.host.registry.detect(member.engine);
        if (!status.available || (!member.source && !status.ready)) throw new Error(status.note || tr('引擎未就绪'));
        if (controller.signal.aborted || this.host.deleting) throw new AbortedError();
      }
      const build = (tokenBudget) => this.buildContext(member, { system, prompt, task, files, tokenBudget });
      const { result } = await withOverflowRetry(this.host, member, sink, build, (ctx) => runAgentTurn(this.host.registry, member, {
        system: ctx.system, prompt: ctx.prompt, readOnlyDirs: this.host.memoryDir ? [this.host.memoryDir] : [],
        cwd,
        access,
        signal: controller.signal,
        sink,
        ws: wsForApi, writeTrace, images, onNoImages,
        maxActivities: 80,
        maxLog: MAX_LOG,
        onDelta: (t) => { onDelta?.(t); this.changed(); },
        onActivity: () => this.changed(),
      }), controller.signal);
      if (result.usage && !this.host.deleting && !this.data.closed && typeof key === 'string') this.warnQuota(member, task?.id, result.usage, stage);
      return result.text;
    } catch (e) {
      if (pinned && !e.aborted && !controller.signal.aborted && !this.host.deleting) {
        e.stopReason = { type: 'member-unavailable', stage, memberId: member.id, name: member.name, taskId: task?.id, detail: e.message };
      }
      throw e;
    } finally {
      this.controllers.delete(key);
    }
  }

  // ---------- 规划 ----------
  async planningTurn(member, system, prompt, stage, tag, images) {
    const msg = { id: randomUUID().slice(0, 10), memberId: member.id, name: member.name, text: '', streaming: true,
      ts: clock.now(), activities: [], ...tag };
    this.data.planning.messages.push(msg);
    this.changed();
    try {
      msg.text = (await this.call(member, { system, prompt, images, cwd: this.host.workspacePath, key: 'plan', stage, sink: msg })).trim();
      if (this.host.deleting || this.data.closed) throw new AbortedError();
      return msg;
    } catch (e) {
      if (e.aborted) msg.interrupted = true; else msg.error = e.message;
      throw e;
    } finally {
      msg.streaming = false;
      this.changed();
    }
  }

  // 只把方案字段交给下一位成员。负责人使用名单校验后的名字。
  draftPlan(plan) {
    return { acceptance: plan.acceptance, assumptions: plan.assumptions, checks: plan.checks,
      tasks: this.normalizeTasks(plan.tasks).map(t => ({ ...t, assignee: this.member(t.assigneeId).name })) };
  }

  async writePlan(previous, feedback, tag, { canAsk = false, images } = {}) {
    const d = this.data, author = this.planner;
    const msg = await this.planningTurn(author, plannerSystem(this.host, d, author, { clarify: canAsk }),
      () => plannerPrompt(d, { previous, feedback, clarify: d.clarify, revision: !!tag.reviewRound }), 'plan', tag, images);
    const plan = parsePlan(msg.text);
    if (plan) {
      if (!plan.assumptions.length && previous?.assumptions) plan.assumptions = previous.assumptions;
      const draft = this.draftPlan(plan);
      if (tag.phase === 'revision' || tag.phase === 'final') msg.planEdits = planEdits(previous, draft);
      return { draft, messageId: msg.id, authorId: author.id };
    }
    const clarification = canAsk && parseClarify(msg.text);
    if (!clarification) throw new Error(tr('{0} 没有给出可识别的计划，请重试规划。', [author.name]));
    const askedAt = clock.now();
    msg.phase = 'clarify';
    d.clarify = { questions: clarification.questions, answers: {}, askedAt };
    if (d.autonomy === 'auto') d.clarify.deadline = askedAt + CLARIFY_WAIT;
    d.status = 'clarifying';
    this.scheduleClarify();
    return null;
  }

  async plan(options) {
    const d = this.data;
    const request = d.planning.request = options || d.planning.request || {};
    const { feedback = [], images = [] } = request;
    const opinions = options?.feedback?.filter(f => f.user);
    if (d.review?.draft && opinions?.length) {
      if (['reviewing', 'revising', 'compiling'].includes(d.review.status)) request.redraft = true;
      else (d.notes ??= []).push(...opinions.map(f => f.text));
    }
    d.status = 'planning';
    d.error = null;
    this.changed();
    try {
      let draft = d.review?.draft;
      if (!draft || request.redraft) {
        const previous = draft || (d.tasks.length ? { acceptance: d.acceptance, checks: d.proposedChecks, tasks: d.tasks.map(t => ({
          id: t.id, title: t.title, assignee: this.member(t.assigneeId)?.name, deps: t.deps, spec: t.spec, acceptance: t.acceptance,
        })) } : null);
        const canAsk = d.clarifyFirst && !d.clarify && !previous && !feedback.length;
        const result = await this.writePlan(previous, feedback, { phase: 'draft' }, { canAsk, images });
        if (!result) { delete d.planning.request; this.changed(); return; }
        draft = result.draft;
        if (!previous || request.redraft) {
          const review = d.review = { rounds: [], status: 'skipped', draftMessageId: result.messageId };
          if (this.reviewers(result.authorId).length) {
            review.status = 'reviewing';
            review.draft = draft;
            review.rounds.push({ opinions: [] });
          }
          delete request.redraft;
        }
      }
      if (d.review?.draft) draft = await this.reviewPlan(d.review);
      if (!draft) return; // 分歧卡片等待用户逐项决定。
      d.tasks = this.normalizeTasks(draft.tasks).map(t => this.blankTask(t));
      d.acceptance = draft.acceptance;
      d.proposedChecks = draft.checks.filter(cmd => !d.checks.includes(cmd));
      d.planVersion = (d.planVersion || 0) + 1;
      const defaults = (d.clarify?.resolvedAt != null ? d.clarify.questions : [])
        .filter(q => !Object.hasOwn(d.clarify.answers, q.id)).map(q => clarificationDecision(q, d.clarify.answers));
      const assumptions = draft.assumptions.length ? draft.assumptions : (d.assumptions || []).slice(defaults.length);
      d.assumptions = [...defaults, ...assumptions];
      this.host.recordPlanDecisions?.(d);
      if (d.review) delete d.review.draft;
      delete d.planning.request;
      d.status = 'plan_review';
    } catch (e) {
      if (e.stopReason) { this.pause(e.stopReason); return; }
      d.status = d.tasks.length && !d.review?.draft ? 'plan_review' : 'failed';
      d.error = e.aborted ? tr('规划被取消了') : e.message;
    }
    this.changed();
    if (d.status === 'plan_review' && d.autonomy === 'auto' && !d.error && !d.paused && !this.host.deleting) {
      try { await this.approvePlan({}, true); } catch (e) { d.error = e.message; this.changed(); }
    }
    this.drainInbox();
  }

  async reviewPlan(review) {
    const d = this.data;
    const message = id => d.planning.messages.find(m => m.id === id);
    while (review.status === 'reviewing' || review.status === 'revising') {
      const number = review.rounds.length, round = review.rounds.at(-1);
      if (review.status === 'revising') {
        const feedback = round.opinions.filter(o => !o.ok);
        const result = await this.writePlan(review.draft, feedback, { phase: 'revision', reviewRound: number });
        round.revisionMessageId = review.draftMessageId = result.messageId;
        review.draft = result.draft;
        review.rounds.push({ opinions: [] });
        review.status = 'reviewing';
        continue;
      }
      const previous = number === 1 ? [] : [...review.rounds[0].opinions, message(review.draftMessageId)];
      // 每次从已保存的意见接着走。单人不可用后继续时，不重复请其他成员审阅。
      const author = message(review.draftMessageId);
      const reviewer = this.reviewers(author.memberId).find(m => !round.opinions.some(o => o.memberId === m.id));
      if (reviewer) {
        const draft = this.draftPlan(review.draft);
        const msg = await this.planningTurn(reviewer, reviewerSystem(this.host, d, reviewer, author),
          reviewerPrompt(d, draft.tasks, { ...draft, clarify: d.clarify, previous }), 'review', { phase: 'opinion', reviewRound: number });
        round.opinions.push({ memberId: reviewer.id, name: reviewer.name, messageId: msg.id, ...parseReview(msg.text) });
        this.changed();
        continue;
      }
      if (round.opinions.every(o => o.ok)) review.status = 'agreed';
      else review.status = number === 1 ? 'revising' : 'compiling';
    }
    if (review.status === 'compiling') {
      const draft = message(review.draftMessageId);
      const opinions = review.rounds.at(-1).opinions.filter(o => !o.ok).map(o => message(o.messageId));
      let text = '';
      try {
        const previous = review.rounds[0].opinions.map(o => message(o.messageId));
        const msg = await this.planningTurn(this.coordinator, disputeSystem(this.coordinator), disputePrompt(d, draft, opinions, previous),
          undefined, { phase: 'dispute' });
        text = msg.text;
      } catch (e) { if (e.aborted || this.host.deleting) throw e; }
      d.dispute = { items: parseDispute(text, draft, opinions) };
      review.status = 'disputed';
      d.status = 'dispute';
      this.host.save();
      this.changed();
      return null;
    }
    if (review.status === 'finalizing') {
      this.host.recordPlanDecisions?.(d);
      const result = await this.writePlan(review.draft, [], { phase: 'final' });
      review.finalMessageId = result.messageId;
      review.draft = result.draft;
      review.status = 'resolved';
    }
    return review.draft;
  }

  resolveDispute(choices) {
    const d = this.data;
    if (d.status !== 'dispute' || !d.dispute || d.dispute.resolvedAt != null) throw new Error(tr('当前没有待裁决的分歧'));
    const invalid = () => new Error(tr('请对每处分歧选一方或写下自己的决定'));
    if (!choices || typeof choices !== 'object' || Array.isArray(choices) || Object.keys(choices).length !== d.dispute.items.length) throw invalid();
    const items = d.dispute.items.map(item => {
      const answer = Object.hasOwn(choices, item.id) && choices[item.id];
      const custom = typeof answer?.custom === 'string' && answer.custom.trim();
      if (custom && custom.length <= 4000 && answer.side == null) return { ...item, custom };
      if (!custom && item.sides.some(s => s.memberId === answer?.side)) return { ...item, choice: answer.side };
      throw invalid();
    });
    d.dispute = { items, resolvedAt: clock.now() };
    d.review.status = 'finalizing';
    d.status = 'planning';
    this.host.save();
    this.host.track(this.plan());
  }

  blankTask(t) {
    return { ...t, status: 'pending', attempts: [], feedbacks: [], notes: [], verify: [], fixes: 0, question: null, answer: null, changes: [], git: null };
  }

  clearClarifyTimer() {
    if (this.clarifyTimer != null) clock.clearTimeout(this.clarifyTimer);
    this.clarifyTimer = null;
  }

  scheduleClarify() {
    this.clearClarifyTimer();
    const d = this.data;
    if (d.closed || d.paused || d.status !== 'clarifying' || d.clarify?.deadline == null) return;
    const timer = clock.setTimeout(() => {
      if (this.clarifyTimer === timer && d.status === 'clarifying' && !this.host.deleting) this.resolveClarify({}, true);
    }, Math.max(0, d.clarify.deadline - clock.now()));
    this.clarifyTimer = timer;
  }

  answerClarify(answers) {
    this.resolveClarify(answers);
  }

  useDefaults() {
    this.resolveClarify({});
  }

  resolveClarify(answers, timedOut = false) {
    if (this.data.status !== 'clarifying') throw new Error(tr('现在没有在等你回答问题'));
    this.clearClarifyTimer();
    const c = this.data.clarify;
    const entries = Array.isArray(answers) ? answers.map((a) => [a?.id, a?.text]) : Object.entries(answers || {});
    const ids = new Set(c.questions.map((q) => q.id));
    c.answers = Object.fromEntries(entries.filter(([id, text]) => ids.has(id) && typeof text === 'string' && text.trim())
      .map(([id, text]) => [id, str(text, 2000)]));
    c.resolvedAt = clock.now();
    c.defaulted = c.questions.filter((q) => !Object.hasOwn(c.answers, q.id)).map((q) => q.id);
    if (timedOut) c.timedOut = true;
    this.host.recordPlanDecisions?.(this.data);
    this.changed();
    this.host.track(this.plan());
  }

  replan(feedbackText) {
    if (this.data.status !== 'plan_review' && this.data.status !== 'failed') throw new Error(tr('现在不能重新规划'));
    const fb = str(feedbackText, 4000);
    if (!fb && this.data.review?.draft) {
      this.host.track(this.plan());
      return;
    }
    const feedback = fb ? { user: true, text: fb } : { name: 'Sepio', text: tr('请重新考虑分工和拆分方式。') };
    this.host.track(this.plan({ feedback: [feedback] }));
  }

  /** 你确认（可能改过的）计划后开始执行。 */
  async approvePlan({ tasks, acceptance, checks } = {}, automatic = false) {
    const d = this.data;
    if (d.status !== 'plan_review') throw new Error(tr('现在不是确认计划的时候'));
    if (Array.isArray(tasks) && !tasks.length) throw new Error(tr('计划里至少要有一个子任务'));
    await this.ensureIntegration();
    if (this.host.deleting || d.status !== 'plan_review') return;
    const approvedTasks = Array.isArray(tasks) ? this.normalizeTasks(tasks).map(t => this.blankTask(t)) : d.tasks;
    this.adoptProposals(checks, automatic);
    d.tasks = approvedTasks;
    if (acceptance !== undefined) d.acceptance = planLines(acceptance);
    d.status = 'executing';
    this.host.save();
    this.changed();
    this.tick();
  }

  adoptProposals(selected, automatic) {
    const d = this.data;
    const fresh = d.proposedChecks || [];
    const accepted = automatic ? [] : fresh.filter(cmd => selected === undefined || planLines(selected).includes(cmd));
    this.rememberCheckCommands([...d.checks, ...accepted]);
    if (automatic) d.pendingChecks = planLines([...(d.pendingChecks || []), ...fresh]);
    else {
      d.checks = planLines([...d.checks, ...accepted]);
      this.host.confirmedChecks = planLines([...(this.host.confirmedChecks || []), ...accepted]);
    }
    d.proposedChecks = [];
  }

  confirmChecks(selected) {
    const d = this.data;
    if (!d.pendingChecks?.length) throw new Error(tr('没有待确认的检查命令'));
    const accepted = d.pendingChecks.filter(cmd => selected === undefined || planLines(selected).includes(cmd));
    if (accepted.length) this.rememberCheckCommands([...d.checks, ...accepted]);
    this.host.confirmedChecks = planLines([...this.host.confirmedChecks, ...accepted]);
    d.pendingChecks = [];
    this.host.save();
    this.changed();
    return this.maybeAutoMerge();
  }

  /** git 项目：建好集成分支的副本（合并进你的项目之后又追加子任务时，重新从你的分支开一个）。 */
  async ensureIntegration(baseCommit) {
    const d = this.data;
    if (d.mode !== 'git') return;
    fs.mkdirSync(this.dir, { recursive: true });
    const g = d.git;
    g.intPath = path.join(this.dir, 'integration');
    if (fs.existsSync(g.intPath) && !g.removed) return;
    g.baseCommit = baseCommit || await G.headOf(g.repo);
    await G.addWorktree(g.repo, g.intPath, g.intBranch, g.baseCommit);
    g.removed = false;
    d.merged = null;
  }

  // ---------- 调度 ----------
  pause(reason) {
    const d = this.data;
    d.stops.push({ ...reason, at: clock.now() });
    d.paused = true;
    this.clearClarifyTimer();
    this.host.save();
    this.changed();
  }

  warnQuota(member, taskId, usage, stage) {
    if (!member || this.data.quotaWarned.includes(member.id)) return false;
    usage ??= this.host.latestUsage?.(member.id);
    if (!quotaNearLimit(usage, clock.now())) return false;
    if (this.pinned(stage) && usage.quota.usedPct >= 100) return false; // 单一指定成员在调用前按不可用处理
    this.data.quotaWarned.push(member.id);
    this.pause({ type: 'quota', memberId: member.id, name: member.name, usedPct: usage.quota.usedPct, taskId });
    return true;
  }

  verifier(t) {
    const worker = t.attempts.at(-1)?.memberId || t.assigneeId;
    const selected = this.member(this.data.roles.verify);
    if (selected) return selected.id !== worker ? selected : this.coordinator.id !== worker ? this.coordinator : null;
    return this.coordinator.id !== worker ? this.coordinator : this.host.members.find(m => m.id !== worker);
  }

  tick() {
    const d = this.data;
    if (this.host.deleting || this.applyingPlan || d.closed || d.status !== 'executing' || d.paused || d.hold) return;
    for (const t of d.tasks) {
      if (t.status === 'pending' && t.deps.every((id) => SATISFIED.has(d.tasks.find((x) => x.id === id)?.status))) t.status = 'ready';
    }
    const capacity = d.mode === 'git' ? d.maxParallel : 1;
    const busy = new Set([...this.dispatching.values()].map(job => job.memberId));
    for (const t of d.tasks) {
      if (this.dispatching.size >= capacity || d.paused) break;
      if (t.stopping || this.dispatching.has(t.id) || this.merging.has(t.id)) continue;
      let work, member;
      if (t.status === 'ready') {
        const allowed = d.roles.execute;
        if (allowed && !allowed.includes(t.assigneeId)) t.assigneeId = allowed[0];
        member = this.member(t.assigneeId);
        work = () => this.runTask(t);
      } else if (t.status === 'verifying') {
        if (taskCriteria(d, t).length) member = this.verifier(t);
        work = () => this.verifyTask(t);
      } else if (t.status === 'review' && d.autonomy !== 'step' && !t.manualReview) {
        work = () => this.approveTask(t.id, true);
      } else continue;
      if (member && busy.has(member.id)) continue;
      if (this.warnQuota(member, t.id, undefined, t.status === 'ready' ? 'execute' : 'verify')) break;
      if (member) busy.add(member.id);
      const status = t.status;
      const job = Promise.resolve().then(() => {
        if (!this.host.deleting && !this.applyingPlan && !d.paused && !d.hold && !t.stopping && t.status === status) return work();
      }).catch(e => {
        if (this.host.deleting || SETTLED.has(t.status)) return;
        const a = t.attempts.at(-1);
        if (a) a.error = e.message;
        if (t.status === 'review') t.manualReview = true;
        else t.status = 'failed';
      }).finally(() => { this.dispatching.delete(t.id); this.tick(); });
      this.dispatching.set(t.id, { memberId: member?.id, job });
      this.host.track(job);
    }
    if (!this.dispatching.size && d.tasks.every(t => SETTLED.has(t.status)) && !this.thinking && !this.inbox.length
        && !this.warnQuota(this.coordinator)) this.host.track(this.summarize());
    this.changed();
  }

  resetFixes(t) {
    t.fixes = 0;
    t.verifySince = t.verify.length;
  }

  clearStops(matches) {
    const d = this.data;
    d.stops = d.stops.filter(s => !matches(s));
    d.paused = !!d.stops.length;
    if (!d.paused) this.emit('continued');
    this.changed();
  }

  resume({ taskId, memberId, type, feedback, at } = {}) {
    const d = this.data;
    const stop = d.stops.find(s => (!taskId || s.taskId === taskId) && (!memberId || s.memberId === memberId) && (!type || s.type === type));
    if (stop?.type === 'check-defs' || type === 'check-defs') {
      if (!stop || type !== stop.type || taskId !== stop.taskId || (at !== undefined && at !== stop.at)) {
        throw new Error(tr('请在当前的检查命令定义文件卡片上确认'));
      }
      // 只批准卡片对应的内容。等待期间再被改动，下一次核对仍会停。
      d.checkDefinitions = { ...d.checkDefinitions, ...stop.hashes };
    }
    if (!stop && d.status !== 'executing') throw new Error(tr('现在不需要继续'));
    const t = (stop?.taskId || taskId) && this.task(stop?.taskId || taskId);
    const note = str(feedback, 4000);
    if (t) {
      if (stop?.type === 'blocked') return this.answer(t.id, note);
      if (note) t.notes.push({ ts: clock.now(), text: note });
      if (stop?.type !== 'check-defs') this.resetFixes(t);
    } else if (note) {
      (d.notes ??= []).push(note);
      for (const task of d.tasks) if (!SETTLED.has(task.status)) this.resetFixes(task);
    }
    this.clearStops(s => s === stop);
    if (stop?.type === 'check-defs') this.host.save();
    if (d.paused) return;
    if (stop?.type === 'member-unavailable') {
      this.host.registry.invalidate?.(); // 用户可能刚刚登录或修复了连接
    }
    if (d.status === 'planning' && !this.controllers.has('plan')) { this.host.track(this.plan()); return; }
    if (d.status === 'clarifying') this.scheduleClarify();
    if (d.status === 'plan_review' && d.autonomy === 'auto') return this.approvePlan({}, true);
    if (d.status === 'done') return this.maybeAutoMerge();
    if (d.status === 'failed' && stop?.type === 'quota') return this.replan();
    this.tick();
  }

  async runTask(task) {
    const d = this.data;
    const conflict = task.conflict;
    delete task.conflict;
    task.manualReview = false;
    const member = this.member(task.assigneeId);
    task.status = 'running';
    const attempt = { id: randomUUID().slice(0, 10), memberId: member?.id || task.assigneeId, engine: member?.engine || '',
      model: member?.model || '', startedAt: Date.now(), text: '', activities: [], log: [], conflict: conflict || undefined, notes: task.notes?.length || 0 };
    task.attempts.push(attempt);
    this.changed();
    if (!member) {
      attempt.error = tr('负责这个子任务的成员已经不在空间里了，请改派或跳过。');
      attempt.endedAt = Date.now();
      task.status = 'failed';
      return this.tick();
    }

    let cwd, stopReason;
    const writeTrace = {};
    const workerAccess = this.host.access;
    let ws = null;
    try {
      const api = this.host.registry.isApi(member.engine);
      if (d.mode === 'git') {
        const g = d.git;
        if (!task.git) {
          const base = await G.headOf(g.intPath); // 含已通过的前置任务
          const wt = path.join(this.dir, task.id);
          const branch = `${g.intBranch}-${task.id.toLowerCase()}`;
          await G.addWorktree(g.repo, wt, branch, base);
          task.git = { path: wt, branch, base, head: base };
        }
        attempt.startHead = task.git.head;
        cwd = path.join(task.git.path, g.sub);
        if (api) ws = new Workspace(cwd, path.join(this.dir, `${task.id}-scratch-${SPACE_LAYOUT.history}`));
      } else {
        cwd = this.host.workspacePath;
        try {
          const outside = this.host.ws.begin();
          if (outside.length) this.host.emit({ type: 'files_changed', changes: outside });
        } catch (err) { this.host.reportStorageError?.('history', err); }
        if (api) ws = this.host.ws;
      }

      const key = newKey();
      const text = await this.call(member, {
        system: workerSystem(this.host, d, task, member, { api, cwd }),
        task, files: ws?.snapshot(), prompt: (fileText) => workerPrompt(this.host, d, task, { key, fileText, conflict }),
        cwd,
        role: 'task-worker',
        stage: 'execute',
        key: task.id,
        sink: attempt,
        wsForApi: ws,
        writeTrace,
      });
      const rep = parseReport(text);
      attempt.text = text.trim();
      attempt.report = rep.report;
      attempt.outcome = rep.outcome;
      if (rep.outcome === 'question') { task.question = rep.detail || rep.report.split('\n').at(-1); task.answer = null; }
      if (rep.outcome === 'failed') attempt.error = rep.detail || tr('它报告没有完成');
      if (!this.host.deleting && !task.stopping && task.status === 'running') {
        const ref = { roundId: this.id, taskId: task.id, memberId: member.id, memberName: member.name, attempt: task.attempts.length };
        for (const finding of rep.findings || []) this.host.addIdea({ text: finding, source: 'member', ref });
      }
    } catch (e) {
      stopReason = e.stopReason;
      attempt.error = e.aborted ? tr('被你中止了') : e.message;
      attempt.outcome = e.aborted ? 'cancelled' : 'failed';
    }

    // 记录改动
    try {
      if (d.mode === 'git' && task.git) {
        const head = await G.commitAll(task.git.path, `${task.id} ${task.title}（${member.name}）`, member.name);
        if (head) task.git.head = head;
        // 只看这个子任务自己的改动：从它和集成分支的分叉点算起（解决冲突时合进来的别人的改动不算）
        task.git.reviewBase = await G.mergeBase(task.git.path, d.git.intBranch, task.git.head);
        task.changes = await G.changedFiles(task.git.path, task.git.reviewBase, task.git.head);
      } else if (d.mode === 'direct') {
        const recordChanges = ch => {
          attempt.changeIds = ch.map((c) => c.id);
          if (!ch.length) return;
          this.host.emit({ type: 'files_changed', changes: ch });
          const known = new Map((task.changes || []).map((c) => [c.path, c]));
          for (const c of ch) {
            const previous = known.get(c.path);
            known.set(c.path, { ...c, ids: [...(previous ? previous.ids || [previous.id] : []), c.id] });
          }
          task.changes = [...known.values()];
          task.undone = false;
        };
        recordChanges(this.host.ws.commit(member.name, attempt.id, { access: workerAccess, writeTrace, onRecovered: recordChanges,
          onExternal: changes => this.host.emit({ type: 'files_changed', changes }) }));
      }
    } catch (e) {
      if (d.mode === 'direct') this.host.reportStorageError?.('history', e);
      attempt.error = tr('{0}记录改动失败：{1}', [attempt.error ? `${attempt.error}；` : '', e.message]);
    }

    attempt.endedAt = Date.now();
    // 协调者按你的新要求停下了它：状态由协调者那边接着处理
    if (task.stopping) { attempt.error = null; attempt.outcome = 'stopped'; return this.changed(); }
    if (task.status !== 'running') return this.changed(); // 期间被取消/跳过
    if (stopReason) {
      task.status = 'ready';
      this.pause(stopReason);
    } else if (attempt.outcome === 'question' || (attempt.outcome === 'failed' && attempt.report !== undefined)) {
      task.status = 'blocked';
      if (attempt.outcome === 'failed') { task.question = attempt.error; task.answer = null; }
      this.pause({ type: 'blocked', taskId: task.id, detail: task.question });
    }
    else if (attempt.error) task.status = 'failed';
    else task.status = d.checks.length || taskCriteria(d, task).length ? 'verifying' : 'review';
    this.changed();
  }

  checkCwd(t) {
    const d = this.data;
    if (d.mode !== 'git' || (!t && (!d.git.intPath || d.git.removed))) return this.host.workspacePath;
    const root = directChild(this.dir, t ? t.id : 'integration');
    if (path.relative(root, t ? t.git.path : d.git.intPath) !== '' || !insideDir(d.git.sub || '.', root)) {
      throw new Error(tr('目录超出了空间的数据范围'));
    }
    return path.join(root, d.git.sub || '');
  }

  rememberCheckCommands(commands) {
    if (commands.length) {
      this.data.checkDefinitions = confirmCommandPaths(this.checkCwd(), commands, this.data.checkDefinitions);
    }
  }

  checkDefinitionsReady(t, cwd, commands) {
    if (!commands.length) return true;
    const d = this.data;
    const current = readCheckDefinitions(cwd, commands, d.checkDefinitions ?? {});
    if (!d.checkDefinitions) {
      d.checkDefinitions = current; // 旧轮次首次执行检查时建立基线。
      this.host.save();
      return true;
    }
    const files = Object.keys(current).filter(file => current[file] !== (d.checkDefinitions[file] ?? null)).sort();
    if (!files.length) return true;
    const hashes = Object.fromEntries(files.map(file => [file, current[file]]));
    const diffFiles = files.filter(file => !isSensitiveFile(file) && (d.mode === 'git' ? !!d.git.baseCommit
      : d.checkDefinitions[file] == null || this.host.ws.history.some(entry => entry.path === file && !entry.sensitive)));
    this.pause({ type: 'check-defs', taskId: t.id, files, hashes, diffFiles });
    return false;
  }

  async checkDefinitionDiff(taskId, file) {
    const d = this.data;
    const stop = d.stops.find(s => s.type === 'check-defs' && s.taskId === taskId && s.files.includes(file));
    if (!stop) throw new Error(tr('找不到待确认的命令定义文件'));
    if (!stop.diffFiles.includes(file)) return { path: file };
    const cwd = this.checkCwd(this.task(taskId));
    const after = definitionPreview(cwd, file, stop.hashes[file]);
    if (after === undefined) return { path: file };
    const before = d.mode === 'git'
      ? await G.showFile(d.git.repo, d.git.baseCommit, path.join(d.git.sub, file).split(path.sep).join('/'))
      : confirmedText(this.host.ws.history, file, d.checkDefinitions[file], e => this.host.ws.readChangeContent(e));
    return before === undefined ? { path: file } : { path: file, before, after };
  }

  async verifyTask(t) {
    const d = this.data;
    const cwd = this.checkCwd(t);
    const controller = new AbortController();
    this.controllers.set(t.id, controller);
    const interrupted = () => controller.signal.aborted || this.host.deleting || t.status !== 'verifying' || t.stopping;
    try {
      const commands = d.checks;
      if (!this.checkDefinitionsReady(t, cwd, commands)) return;
      const checks = await runChecks({ cwd, commands, signal: controller.signal });
      if (interrupted()) return;
      const items = taskCriteria(d, t), member = this.verifier(t), sink = {};
      let verdicts = [];
      if (member && items.length) {
        try {
          let changes = '';
          for (const { path: file } of t.changes) {
            if (interrupted()) return;
            if (changes.length >= 12000) break;
            if (isSensitiveFile(file)) continue;
            const diff = await this.fileDiff(t.id, file);
            changes += JSON.stringify({ file, before: diff.before?.slice(0, 2000), after: diff.after?.slice(0, 2000) }) + '\n';
          }
          if (interrupted()) return;
          const text = await this.call(member, { system: verifierSystem(member), prompt: verifierPrompt(d, t, checks, changes),
            cwd, task: t, key: t.id, sink, controller, stage: 'verify' });
          verdicts = parseVerdicts(text, items);
        } catch (e) {
          if (e.stopReason && !interrupted()) { this.pause(e.stopReason); return; }
          verdicts = items.map(item => ({ item, result: 'unsure', why: e.message }));
        }
      } else if (items.length) {
        verdicts = items.map(item => ({ item, result: 'unsure', why: tr('没有可以验证的成员') }));
      }
      if (interrupted()) return;
      if (member?.id !== this.verifier(t)?.id || commands !== d.checks || JSON.stringify(items) !== JSON.stringify(taskCriteria(d, t))) return;
      const passed = checks.every(c => c.code === 0) && verdicts.length === items.length && verdicts.every(v => v.result === 'pass');
      const record = { at: clock.now(), checks, verdicts, passed };
      if (member && items.length) record.memberId = member.id;
      if (sink.usage) record.usage = sink.usage;
      const prev = t.verify.length > (t.verifySince || 0) ? t.verify.at(-1) : null;
      t.verify.push(record);
      const failed = verdicts.filter(v => v.result === 'fail');
      if (checks.some(c => c.code !== 0) || failed.length) {
        const repeat = checks.find(c => prev?.checks.some(p => sameFailure(p, c)))?.cmd
          || failed.find(v => prev?.verdicts.some(p => p.item === v.item && p.result === 'fail'))?.item;
        t.status = 'ready';
        if (repeat) this.pause({ type: 'same-failure', taskId: t.id, detail: repeat });
        else if (t.fixes >= d.maxFixes) this.pause({ type: 'fix-limit', taskId: t.id, limit: d.maxFixes });
        else t.fixes++;
      } else {
        t.status = 'review';
        t.manualReview = !record.passed;
      }
      this.host.save();
    } catch (e) {
      if (!interrupted()) throw e;
    } finally {
      this.controllers.delete(t.id);
      this.changed();
    }
  }

  // ---------- 审查 ----------
  async approveTask(taskId, automatic = false) {
    const d = this.data;
    const t = this.task(taskId);
    if (t.status !== 'review') throw new Error(tr('这个子任务现在不能通过'));
    if (this.merging.has(t.id)) throw new Error(tr('这个子任务正在合并，请稍等'));
    if (!automatic) this.clearStops(s => s.taskId === taskId && s.type !== 'quota');
    if (d.mode === 'git' && t.git && t.changes?.length) {
      this.merging.add(t.id);
      let r;
      try {
        r = await this.withIntegrationLock(() => this.mergeIntoIntegration(t));
      } finally {
        this.merging.delete(t.id);
      }
      if (r.conflict) {
        t.conflict = r.files;
        t.status = 'ready';
        this.tick();
        return { conflict: true, files: r.files };
      }
      if (r.skipped) return { ok: false }; // 排队期间被跳过/取消了
    }
    t.status = 'approved';
    t.approvedAt = Date.now();
    this.host.save();
    try { this.host.recordApprovedTask?.(t); } catch (e) { console.warn(tr('写入任务结果到记忆库失败：'), e.message); }
    this.changed();
    this.tick();
    return { ok: true };
  }

  /** 排队执行一次对集成分支的操作；前一个失败不影响后一个。 */
  withIntegrationLock(fn) {
    const next = this.integrationQueue.then(fn, fn);
    this.integrationQueue = next.catch(() => {});
    return next;
  }

  /**
   * 把子任务分支合进集成分支（调用方须持有 withIntegrationLock）。
   * 真正的内容冲突 → { conflict, files }，交给负责人解决；
   * git 自身出错（锁文件、权限等）→ 抛错，子任务停在“待审查”，可以再点通过重试。
   */
  async mergeIntoIntegration(t) {
    if (t.status !== 'review') return { skipped: true };
    const g = this.data.git;
    const r = await G.merge(g.intPath, t.git.branch, tr('合并 {0} {1}', [t.id, t.title]));
    if (r.ok) return { ok: true };
    if (!r.conflicts.length) throw new Error(tr('合并进集成分支失败（不是内容冲突）：{0}', [r.error || tr('未知错误')]));
    // 冲突：把集成分支合进它自己的副本（留下冲突标记），让负责人解决
    const back = await G.merge(t.git.path, g.intBranch, tr('同步集成分支到 {0}', [t.id]), { abortOnConflict: false });
    if (!back.ok && !back.conflicts.length) throw new Error(tr('把集成分支同步到 {0} 的副本失败：{1}', [t.id, back.error || tr('未知错误')]));
    const files = back.ok ? [] : back.conflicts;
    t.feedbacks.push({ ts: Date.now(), text: tr('合并时和其他已通过的子任务冲突（{0}），请解决冲突。', [(files.length ? files : r.conflicts).join('、')]) });
    return { conflict: true, files: files.length ? files : r.conflicts };
  }

  rejectTask(taskId, feedback) {
    const t = this.taskForChange(taskId);
    if (!['review', 'failed'].includes(t.status)) throw new Error(tr('这个子任务现在不能退回'));
    const text = str(feedback, 20000);
    if (!text) throw new Error(tr('请写下要怎么改'));
    t.feedbacks.push({ ts: Date.now(), text });
    this.retryTask(t.id);
  }

  retryTask(taskId) {
    const t = this.taskForChange(taskId);
    if (!['failed', 'ready', 'review'].includes(t.status)) throw new Error(tr('这个子任务现在不能重试'));
    if (this.data.status !== 'executing') throw new Error(tr('任务不在执行中'));
    this.resetFixes(t);
    this.clearStops(s => s.taskId === taskId);
    t.status = 'ready';
    this.tick();
  }

  answer(taskId, text) {
    const t = this.task(taskId);
    if (t.status !== 'blocked') throw new Error(tr('这个子任务没有在等你回答'));
    t.answer = str(text, 4000);
    if (!t.answer) throw new Error(tr('请写下回答'));
    this.resetFixes(t);
    this.clearStops(s => s.taskId === taskId);
    t.status = 'ready';
    this.tick();
  }

  reassign(taskId, memberId) {
    const t = this.taskForChange(taskId);
    if (['running', 'verifying'].includes(t.status) && this.dispatching.has(taskId)) throw new Error(tr('先停止这个子任务再改派'));
    if (!this.member(memberId)) throw new Error(tr('没有这个成员'));
    if (this.data.roles.execute && !this.data.roles.execute.includes(memberId)) throw new Error(tr('请选择执行名单中的成员'));
    t.assigneeId = memberId;
    this.resetFixes(t);
    const stopped = this.data.stops.some(s => s.taskId === taskId);
    if (stopped || ['failed', 'blocked', 'review'].includes(t.status)) {
      t.question = t.answer = null;
      t.status = 'ready';
    }
    this.clearStops(s => s.taskId === taskId);
    this.changed();
    this.tick();
  }

  stopTask(taskId) {
    const t = this.task(taskId);
    if (t.status === 'verifying') t.status = 'failed';
    this.controllers.get(taskId)?.abort();
    return t;
  }

  skipTask(taskId) {
    const t = this.taskForChange(taskId);
    this.controllers.get(taskId)?.abort();
    t.status = 'skipped';
    this.clearStops(s => s.taskId === taskId);
    this.changed();
    this.tick();
  }

  /** 依次直接改模式：撤销这个子任务做过的全部改动。 */
  undoTask(taskId) {
    const t = this.task(taskId);
    if (this.data.mode !== 'direct') throw new Error(tr('git 模式下没通过的改动本来就不会进入你的项目'));
    if (['running', 'verifying'].includes(t.status)) throw new Error(tr('先停止这个子任务'));
    const keptFiles = this.undoDirectChanges(t);
    t.undone = !t.changes?.length;
    this.changed();
    return { ok: t.undone, keptFiles };
  }

  undoDirectChanges(t, ids, unavailableFiles) {
    const ws = this.host.ws;
    const outstanding = new Set((t.changes || []).flatMap(c => c.ids || [c.id]));
    const wanted = ids ? new Set(ids.filter(id => outstanding.has(id))) : outstanding;
    const undone = new Set(), kept = new Set();
    // 历史按写入顺序排列，先固定本次记录，撤销本身也会追加历史。
    const records = ws.history.filter(e => wanted.has(e.id)).reverse();
    try {
      for (const e of records) {
        if (kept.has(e.path)) continue;
        try { ws.undo(e.id); undone.add(e.id); }
        catch (err) {
          if (!err.conflict && !err.sensitive && !err.missingChange) throw err;
          kept.add(e.path);
          if (!err.conflict) unavailableFiles?.push(e.path);
        }
      }
    } finally {
      if (undone.size) {
        t.changes = (t.changes || []).flatMap(c => {
          const previous = c.ids || [c.id];
          const remaining = previous.filter(id => !undone.has(id));
          if (remaining.length === previous.length) return [c];
          if (!remaining.length) return [];
          const id = remaining.at(-1);
          const last = ws.history.find(e => e.id === id);
          return [{ ...(last ? ws.summary(last) : c), id, ids: remaining }];
        });
        this.host.emit({ type: 'files_changed', changes: [] });
        this.changed();
      }
    }
    // 超出历史保留上限的记录也保留在任务里，不能算作已撤销。
    for (const c of t.changes || []) {
      if (kept.has(c.path) || !(c.ids || [c.id]).some(id => wanted.has(id))) continue;
      kept.add(c.path);
      unavailableFiles?.push(c.path);
    }
    return [...kept];
  }

  // ---------- 收尾 ----------
  async summarize() {
    const d = this.data;
    if (d.status !== 'executing') return;
    d.status = 'summarizing';
    this.changed();
    const coord = this.coordinator;
    const sink = { text: '', activities: [], streaming: true };
    d.summary = sink;
    try {
      sink.text = (await this.call(coord, { system: summarySystem(this.host, coord), prompt: summaryPrompt(this.host, d), cwd: this.host.workspacePath, key: 'summary', sink })).trim();
    } catch (e) {
      sink.error = e.aborted ? tr('总结被取消了') : e.message;
    }
    sink.streaming = false;
    if (this.host.deleting) { d.status = 'executing'; d.paused = true; return; }
    d.status = 'done';
    d.finishedAt = Date.now();
    // 总结也放进任务空间的对话里（每写一次总结一张卡片）
    const done = d.tasks.filter((t) => t.status === 'approved').length;
    this.host.addMessage({
      id: randomUUID(), kind: 'summary', memberId: coord.id, name: coord.name, engine: coord.engine, ts: Date.now(),
      text: sink.text, error: sink.error, approved: done, total: d.tasks.length,
    });
    if (!sink.error && sink.text) {
      try { this.host.recordRoundSummary?.(d); } catch (e) { console.warn(tr('写入任务结果到记忆库失败：'), e.message); }
    }
    this.changed();
    this.host.save();
    this.drainInbox();
    await this.maybeAutoMerge();
  }

  async maybeAutoMerge() {
    const d = this.data;
    if (d.closed || this.host.deleting || d.status !== 'done' || d.mode !== 'git' || d.autonomy !== 'auto'
        || d.paused || d.pendingChecks?.length || this.thinking || this.inbox.length || d.summary?.error) return;
    try { await this.host.autoMerge(this); }
    catch (error) { this.pause({ type: 'merge', detail: error.message }); }
  }

  async assertMergeTarget() {
    const d = this.data;
    if (d.mode !== 'git' || d.status !== 'done') throw new Error(tr('现在不能合并'));
    if (d.pendingChecks?.length) throw new Error(tr('请先处理待确认的检查命令'));
    if (!d.tasks.some((t) => t.status === 'approved')) throw new Error(tr('没有通过审查的子任务，不需要合并'));
    const { repo, baseBranch, intBranch } = d.git;
    const info = await G.repoInfo(repo);
    if (baseBranch && baseBranch !== 'HEAD' && info?.branch === baseBranch) return info;
    const current = info?.branch === 'HEAD' ? tr('当前处于分离 HEAD 状态')
      : info?.branch ? tr('当前是 {0} 分支', [info.branch]) : tr('无法确定当前分支');
    if (!baseBranch || baseBranch === 'HEAD') {
      throw new Error(tr('{0}，这一轮没有有效的目标分支（{1}）。请手动合并分支 {2}。', [current, baseBranch || tr('未记录'), intBranch]));
    }
    throw new Error(tr('{0}，这一轮的目标是 {1}。切回 {1} 后再合并，或者手动合并分支 {2}。', [current, baseBranch, intBranch]));
  }

  defaultCommitMessage() {
    return tr('Sepio 任务：{0}', [this.data.objective.split('\n')[0].slice(0, 60)]);
  }

  async draftCommitMessage() {
    await this.assertMergeTarget();
    const d = this.data;
    const g = d.git;
    try {
      const base = await G.mergeBase(g.repo, 'HEAD', g.intBranch);
      const [commits, files] = await Promise.all([G.recentCommits(g.repo), G.changedFiles(g.repo, base, g.intBranch)]);
      const summary = d.summary?.text;
      const coord = this.coordinator;
      const reply = await this.call(coord, {
        system: commitSystem(this.host, coord), prompt: commitPrompt(d, { commits, files, summary }),
        cwd: this.host.workspacePath, key: Symbol('commit'), sink: { text: '', activities: [], streaming: true },
      });
      const message = str(reply.trim().replace(/^```[^\n]*\n(?:([\s\S]*?)\n)?```$/, '$1'), 4000);
      if (message) return { message, drafted: true };
    } catch { /* 起草失败或中止时，仍可用默认说明合并。 */ }
    return { message: this.defaultCommitMessage(), drafted: false };
  }

  /** git 模式：把集成分支合并到开轮时记录的目标分支。 */
  async mergeIntoProject(message) {
    const d = this.data;
    const info = await this.assertMergeTarget();
    const g = d.git;
    if ((await G.git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: g.repo, allowFail: true })).ok) throw new Error(tr('你的项目正在合并，请先处理当前合并'));
    if (info.dirtyTracked) throw new Error(tr('你的项目（{0} 分支）有 {1} 个文件改了还没提交。请先提交或暂存，再合并。', [info.branch, info.dirtyTracked]));
    const r = await G.merge(g.repo, g.intBranch, str(message, 5000) || this.defaultCommitMessage());
    if (!r.ok && r.conflicts.length) throw new Error(tr('合并冲突（{0}）。已放弃这次合并，你的项目没有变化。可以手动合并分支 {1}。', [r.conflicts.join('、'), g.intBranch]));
    if (!r.ok) throw new Error(tr('合并失败：{0}。你的项目没有变化，可以稍后再试，或手动合并分支 {1}。', [r.error || tr('未知错误'), g.intBranch]));
    d.merged = { at: Date.now(), branch: info.branch, head: r.head };
    this.host.save();
    await this.cleanup({ keepIntegration: false });
    this.changed();
    this.host.emit({ type: 'files_changed', changes: [] });
    return d.merged;
  }

  /** 删除副本和临时分支。 */
  cleanup(opts) {
    return cleanupRunFiles(this.data, this.dir, opts);
  }

  stopForRemoval() {
    this.clearClarifyTimer();
    for (const { msg, previous, reject } of this.inbox) {
      if (previous) reject(new AbortedError());
      else {
        msg.queued = false;
        msg.unanswered = true;
        if (msg.ideaIds) this.host.reopenIdeas(msg);
      }
    }
    this.inbox = [];
    if (this.data.status === 'executing') this.data.paused = true;
    for (const c of this.controllers.values()) c.abort();
    clearTimeout(this.timer);
  }

  /** 宿主已停下本轮的后台工作，再清理副本并保存结算结果。清理失败时可以重试。 */
  async finish(settle) {
    const d = this.data;
    if (d.closed) throw new Error(tr('这个任务已经结束了'));
    if (d.mode === 'git') {
      if (settle === 'kept' && !d.git.intPath) await this.ensureIntegration();
      await this.cleanup({ keepIntegration: settle === 'kept' });
    }
    for (const t of d.tasks) if (!SETTLED.has(t.status)) t.status = 'cancelled';
    if (ACTIVE.has(d.status)) d.status = ['planning', 'clarifying', 'plan_review'].includes(d.status) ? 'cancelled' : (d.summary?.text ? 'done' : 'cancelled');
    d.hold = null;
    d.stops = [];
    d.paused = false;
    d.closed = true;
    d.settle = settle;
    d.finishedAt = Date.now();
    this.changed();
  }

  /** 任务空间设置里改的选项。 */
  updateSettings(patch = {}) {
    const d = this.data;
    if (AUTONOMY.includes(patch.autonomy) && patch.autonomy !== d.autonomy) {
      d.autonomy = patch.autonomy;
      if (d.status === 'clarifying') {
        if (d.autonomy === 'auto') d.clarify.deadline = d.clarify.askedAt + CLARIFY_WAIT;
        else delete d.clarify.deadline;
        this.scheduleClarify();
      }
    }
    if ('checks' in patch) {
      const commands = planLines(patch.checks);
      const confirmed = this.host.confirmedChecks || d.checks;
      if (JSON.stringify(commands) !== JSON.stringify(confirmed)) {
        const deferred = new Set([...confirmed.filter(cmd => !d.checks.includes(cmd)), ...(d.pendingChecks || [])]);
        const active = commands.filter(cmd => !deferred.has(cmd));
        this.rememberCheckCommands(active);
        d.checks = active;
        this.host.confirmedChecks = commands;
        d.proposedChecks = (d.proposedChecks || []).filter(cmd => !commands.includes(cmd));
        d.pendingChecks = (d.pendingChecks || []).filter(cmd => !commands.includes(cmd));
      }
    }
    if ('maxFixes' in patch) d.maxFixes = roundSettings(patch, this.host.members).maxFixes;
    const roles = patchRoles(d, patch, this.host.members);
    d.roles = roles;
    d.discuss = this.host.members.length > 1 && roles.review?.length !== 0;
    if (roles.execute) {
      for (const t of d.tasks) {
        if (['pending', 'ready'].includes(t.status) && !roles.execute.includes(t.assigneeId)) {
          t.assigneeId = roles.execute[0];
          if (d.status === 'plan_review') d.planVersion = (d.planVersion || 0) + 1;
        }
      }
    }
    if ('maxParallel' in patch) d.maxParallel = Math.min(6, Math.max(1, parseInt(patch.maxParallel, 10) || d.maxParallel));
    if ('coordinatorId' in patch && this.member(patch.coordinatorId)) d.coordinatorId = patch.coordinatorId;
    if (!this.member(d.coordinatorId)) d.coordinatorId = this.coordinator.id;
    this.changed();
    // 改成自动开始：等你确认的计划直接放行
    if (d.autonomy === 'auto' && !d.paused) {
      if (d.status === 'plan_review' && d.tasks.length) this.host.track(this.approvePlan({}, true).catch(e => { d.error = e.message; this.changed(); }));
      if (d.hold) this.confirmPlan({}, true);
      if (d.status === 'done') this.host.track(this.maybeAutoMerge());
    }
    this.tick();
  }

  // ---------- 你在任务空间发的消息：都先交给协调者 ----------
  userMessage(text, attachments = [], { ideaIds } = {}) {
    if (ideaIds && text.trim().length > 20000) throw new Error(tr('这些待议项超过单条消息的长度限制'));
    text = str(text, 20000);
    if (!text && !attachments.length) throw new Error(tr('消息不能为空'));
    const msg = { id: randomUUID(), kind: 'user', name: tr('我'), text, ts: Date.now(), queued: true };
    if (ideaIds) msg.ideaIds = ideaIds;
    if (attachments.length) msg.attachments = attachments;
    this.host.addMessage(msg);
    if (ideaIds) this.host.markIdeasNow(msg);
    this.inbox.push({ msg, requested: ideaIds ? 'change' : null });
    this.host.save();
    this.drainInbox();
    return msg;
  }

  redoDecision(messageId, type, revision) {
    const previous = this.host.messages.find(m => m.id === messageId && m.roundId === this.id && m.decision && !m.streaming);
    const msg = previous && this.host.messages.find(m => m.id === previous.replyTo && m.roundId === this.id && m.kind === 'user');
    if (!msg || (revision != null && revision !== (previous.decisionRevision || 0))) throw new Error(tr('判断卡片已变更，请重新选择'));
    this.checkIdeaRedo(previous.decision);
    const types = this.data.closed ? ['idea', 'discuss', 'answer'] : ['idea', 'discuss', 'note', 'change', 'answer'];
    if (!types.includes(type) || previous.decision.type === type || (this.data.closed && ['note', 'change'].includes(previous.decision.type))) {
      throw new Error(tr('现在不能这样改判'));
    }
    const job = Promise.withResolvers();
    this.inbox.push({ msg, requested: type, previous, revision: previous.decisionRevision || 0, resolve: job.resolve, reject: job.reject });
    this.drainInbox();
    return job.promise;
  }

  checkIdeaRedo(decision) {
    if (decision?.type === 'idea' && (decision.memoryId || ['now', 'done', 'dropped'].includes(this.host.ideaStatus(decision.ideaId)))) {
      throw new Error(tr('这条待议项已经处理过，不能改判'));
    }
  }

  async draftBacklogGoal(items) {
    const coord = this.member(this.host.idleCoordinatorId) || this.coordinator;
    const text = await this.call(coord, { system: tr('tasks.backlogGoal', [coord.name]), prompt: backlogGoalPrompt(items),
      cwd: this.host.workspacePath, key: Symbol('backlog'), sink: {} });
    return parseIdleDecision(text).objective;
  }

  /** 协调者一条一条处理；澄清、规划、写总结时先等着，做完会回来取。 */
  drainInbox() {
    const d = this.data;
    if (this.thinking || !this.inbox.length || this.host.deleting) return;
    if (!d.closed && ['planning', 'clarifying', 'dispute', 'summarizing'].includes(d.status)) return;
    const job = this.inbox.shift();
    const { msg, previous } = job;
    this.thinking = true;
    this.changed();
    this.host.track(this.handleMessage(job).then(result => job.resolve?.(result), error => {
      if (job.reject) job.reject(error);
      else console.error(error);
    }).finally(() => {
      this.thinking = false;
      if (!previous) {
        msg.queued = false;
        this.host.messageDone(msg);
      }
      this.changed();
      if (this.inbox.length) this.drainInbox();
      else { this.tick(); if (d.status === 'done') return this.maybeAutoMerge(); }
    }));
  }

  async handleMessage({ msg, previous, requested, revision }) {
    const d = this.data;
    const userText = attachmentText(msg, this.host.workspacePath);
    const images = this.host.images(msg.attachments);
    // 还没有计划（规划失败）：把你的话当作意见，重新规划
    if (!d.closed && !d.tasks.length && !requested) {
      msg.queued = false;
      await this.plan({ feedback: [{ user: true, text: userText }], images });
      return;
    }
    const coord = (d.closed && this.member(this.host.idleCoordinatorId)) || this.coordinator;
    if (previous && revision !== (previous.decisionRevision || 0)) throw new Error(tr('判断卡片已变更，请重新选择'));
    this.checkIdeaRedo(previous?.decision);
    const context = previous ? beforeDecision(d, previous) : d;
    const reply = { id: previous?.id || randomUUID(), kind: 'ai', memberId: coord.id, name: coord.name, engine: coord.engine, text: '', ts: Date.now(), streaming: true, activities: [], replyTo: msg.id };
    if (coord.model) reply.model = coord.model;
    if (!previous) this.host.addMessage(reply);
    const history = this.host.messages
      .filter((m) => m.roundId === msg.roundId && m.id !== msg.id && m.id !== reply.id && !m.queued && (m.text || m.attachments?.length) && (m.kind === 'user' || (m.kind === 'ai' && m.replyTo)))
      .slice(-6);
    msg.queued = false;
    let changeUndone = false;
    try {
      let system = d.closed ? idleSystem(coord) : triageSystem(this.host, context, coord);
      if (msg.ideaIds && requested === 'change') system += '\n' + tr('用户已明确选择把待议项加进当前轮。');
      if (requested) system += '\n' + tr('用户指定按 {0} 重新处理这条原话，必须按该类型回复并给全所需字段。', [requested]);
      const text = await this.call(coord, {
        system,
        prompt: d.closed ? idlePrompt(this.host, context, userText, history) : triagePrompt(this.host, context, userText, { history }),
        images,
        onNoImages: () => this.host.emit({ type: 'no_images', id: reply.id }),
        cwd: this.host.workspacePath,
        key: 'coord',
        sink: reply,
        onDelta: previous ? undefined : (t) => this.host.emit({ type: 'delta', id: reply.id, text: t }),
      });
      if (this.host.deleting) throw new AbortedError();
      this.checkIdeaRedo(previous?.decision);
      const original = msg.text || userText;
      const r = d.closed ? parseIdleDecision(text, original) : parseTriage(text, original);
      const noteTargets = requested === 'note' ? (previous ? beforeDecision(d, previous) : d).tasks : null;
      if (requested && (r.type !== requested || (noteTargets &&
          !r.notes.some(n => noteTargets.some(t => t.id === n.task && !SETTLED.has(t.status)))))) {
        throw new Error(tr('协调者没有给出指定处理方式所需的内容'));
      }
      reply.text = r.reply;
      this.applyingPlan = r.type === 'change' || previous?.decision.type === 'change';
      if (previous?.decision.type === 'change') {
        await undoDecision(this, previous);
        changeUndone = true;
      }
      const before = r.type === 'change' ? capturePlan(previous?.decision.type === 'note' ? beforeDecision(d, previous) : d) : null;
      if (r.type === 'propose') reply.decision = { type: 'propose', objective: r.objective };
      else if (d.closed && r.type === 'answer') reply.decision = { type: 'answer' };
      else reply.decision = await this.applyDecision(r, msg, reply.id);
      if (before) reply.decisionUndo = planUndo(before, d, reply.decision);
      if (previous) {
        if (previous.decision.type === 'idea') this.host.withdrawIdea(previous.decision.ideaId, msg.id);
        if (previous.decision.type === 'discuss') this.host.closeThread(previous.decision.threadId);
        if (previous.decision.type === 'note') await undoDecision(this, previous, reply.decision);
        if (previous.decision.type === 'change' && msg.ideaIds) this.host.reopenIdeas(msg);
        if (r.type === 'change' && msg.ideaIds) this.host.markIdeasNow(msg);
        delete previous.decisionUndo;
        delete previous.error;
        Object.assign(previous, reply, { ts: previous.ts, decisionRevision: revision + 1 });
      }
    } catch (e) {
      if (previous) {
        if (changeUndone) {
          previous.decision = { type: 'answer' };
          previous.error = e.message;
          delete previous.decisionUndo;
          previous.decisionRevision = revision + 1;
          if (msg.ideaIds) this.host.reopenIdeas(msg);
          this.changed();
          this.host.messageDone(previous);
        }
        throw e;
      }
      if (msg.ideaIds) this.host.reopenIdeas(msg);
      if (e.aborted) reply.interrupted = true; else reply.error = e.message;
    } finally { this.applyingPlan = false; }
    const card = previous || reply;
    card.streaming = false;
    this.host.messageDone(card);
    return card.decision;
  }

  /** 按协调者的判断改：补充说明分给子任务；有冲突就停掉受影响的子任务、改计划。返回给卡片显示的摘要。 */
  async applyDecision(r, msg, decisionId) {
    const d = this.data;
    if (r.type === 'discuss') {
      const thread = this.host.openThread({ title: r.title, ref: { messageId: msg.id } });
      return { type: 'discuss', threadId: thread.id };
    }
    if (r.type === 'idea') {
      const item = this.host.addIdea({ text: r.text, source: 'user', ref: { roundId: this.id, messageId: msg.id, seq: msg.seq } });
      if (item.type === 'rejected') return { type: 'idea', why: r.why, memoryId: item.id };
      return { type: 'idea', why: r.why, ideaId: item.id };
    }
    if (r.type === 'change' && this.merging.size) await this.integrationQueue;
    const byId = new Map(d.tasks.map((t) => [t.id, t]));
    if (r.type === 'note') {
      const notes = r.notes.filter((n) => byId.has(n.task) && !SETTLED.has(byId.get(n.task).status));
      for (const n of notes) {
        const t = byId.get(n.task);
        const note = { ts: Date.now(), text: n.text, decisionId };
        if (t.fixes || t.verifySince !== t.verify.length) note.priorFixes = {
          fixes: t.fixes, verifySince: t.verifySince, attempts: t.attempts.length, verifications: t.verify.length,
        };
        t.notes.push(note);
        this.resetFixes(t);
      }
      this.changed();
      return { type: 'note', why: r.why, notes: notes.map((n) => ({ task: n.task, title: byId.get(n.task).title, text: n.text, running: byId.get(n.task).status === 'running' })) };
    }
    if (r.type !== 'change') return { type: r.type, why: r.why };
    if (d.closed) throw new Error(tr('这个任务已经结束了'));

    // 已通过 / 已跳过的子任务不能改：协调者没写进新计划的也照样留着
    const raw = [...r.tasks];
    for (const t of d.tasks) if (SATISFIED.has(t.status) && !raw.some((x) => String(x.id) === t.id)) raw.unshift({ id: t.id, title: t.title, assigneeId: t.assigneeId, deps: t.deps, spec: t.spec });
    const plan = this.normalizeTasks(raw.map(p => ({ ...p, acceptance: p.acceptance ?? byId.get(p.id)?.acceptance })), 30);
    const planned = new Map(plan.map((p) => [p.id, p]));
    const newCriteria = r.acceptance && JSON.stringify(d.acceptance) !== JSON.stringify(r.acceptance);
    if (['done', 'failed'].includes(d.status) && plan.some(p => !SATISFIED.has(byId.get(p.id)?.status))) {
      await this.ensureIntegration();
    }
    if (this.host.deleting) throw new AbortedError();

    // 要停下的：协调者点名的，加上正在做、但被删掉或改了说明 / 负责人的（这种默认留着改动）
    const stop = new Map(r.stop.map((x) => [x.task, x.keep]));
    for (const t of d.tasks) {
      if (!['running', 'verifying'].includes(t.status)) continue;
      const p = planned.get(t.id);
      if ((newCriteria || !p || p.spec !== t.spec || p.assigneeId !== t.assigneeId || JSON.stringify(p.acceptance) !== JSON.stringify(t.acceptance || [])) && !stop.has(t.id)) stop.set(t.id, true);
    }
    const stopped = [];
    for (const [id, keep] of stop) {
      const t = byId.get(id);
      if (['running', 'verifying'].includes(t?.status)) stopped.push(await this.stopForChange(t, keep));
    }

    const added = [];
    const changed = [];
    const removed = [];
    const next = [];
    for (const p of plan) {
      const o = byId.get(p.id);
      if (!o) { next.push(this.blankTask(p)); added.push({ task: p.id, title: p.title, assigneeId: p.assigneeId }); continue; }
      next.push(o);
      if (SATISFIED.has(o.status)) continue;
      const what = [];
      if (o.title !== p.title) what.push('title');
      if (o.spec !== p.spec) what.push('spec');
      if (newCriteria || JSON.stringify(o.acceptance || []) !== JSON.stringify(p.acceptance)) what.push('acceptance');
      if (o.assigneeId !== p.assigneeId) what.push('assignee');
      if (o.deps.join() !== p.deps.join()) what.push('deps');
      const revived = o.status === 'cancelled';
      if (!what.length && !revived) continue;
      Object.assign(o, { ...p, removed: false });
      this.resetFixes(o);
      this.clearStops(s => s.taskId === o.id);
      // 说明或负责人变了：做过的结果不再算数，按新说明重做（之前的改动还在，在此基础上接着改）
      if (revived || (what.some(k => ['spec', 'assignee', 'acceptance'].includes(k)) && ['review', 'failed', 'blocked'].includes(o.status))) {
        o.status = 'pending';
        o.question = null;
      }
      changed.push({ task: o.id, title: o.title, what, assigneeId: o.assigneeId });
    }
    for (const o of d.tasks) {
      if (planned.has(o.id)) continue;
      if (o.status !== 'cancelled') removed.push({ task: o.id, title: o.title });
      o.status = 'cancelled';
      this.clearStops(s => s.taskId === o.id);
      o.removed = true;
      next.push(o);
    }
    d.tasks = next;
    if (r.acceptance) d.acceptance = r.acceptance;
    if (r.checks) d.proposedChecks = r.checks.filter(cmd => !this.host.confirmedChecks.includes(cmd));
    d.planVersion = (d.planVersion || 0) + 1;
    d.error = null;

    let hold = false;
    if (d.status === 'plan_review') {
      // 还没开始执行：照常在计划卡片上等你确认（选了自动开始就直接放行）
      if (d.autonomy === 'auto' && !d.paused) await this.approvePlan({}, true);
    } else if (d.tasks.some((t) => !SETTLED.has(t.status))) {
      if (d.status === 'done' || d.status === 'failed') {
        d.status = 'executing';
        d.finishedAt = null;
      }
      d.paused = !!d.stops.length;
      if (d.autonomy !== 'auto') { d.hold = { at: Date.now() }; hold = true; }
      else this.adoptProposals(undefined, true);
    }
    this.changed();
    return { type: 'change', why: r.why, stopped, added, changed, removed, hold };
  }

  /** 协调者要改计划，先停下这个子任务；keep=false 时丢掉它这一次做了一半的改动。 */
  async stopForChange(t, keep) {
    t.stopping = true;
    this.controllers.get(t.id)?.abort();
    await this.dispatching.get(t.id)?.job.catch(() => {});
    t.stopping = false;
    const a = t.attempts.at(-1);
    const stopped = { task: t.id, title: t.title, keep };
    if (!keep && a) {
      try {
        const unavailable = [];
        const kept = await this.discardAttempt(t, a, unavailable);
        if (kept.length) {
          stopped.keptFiles = kept;
          if (unavailable.length) stopped.unavailableFiles = unavailable;
          a.note = tr(unavailable.length ? '这些文件未撤销，保留了当前版本：{0}' : '这些文件你之后改过，保留了你的版本：{0}', [kept.join(tr('、'))]);
        }
      } catch (e) { stopped.error = a.note = tr('丢掉改动时出错：{0}', [e.message]); }
    }
    if (a && !a.note) a.note = keep ? tr('协调者按你的新要求停下了这一次，改动留着') : tr('协调者按你的新要求停下了这一次，改动已丢掉');
    t.status = 'pending';
    this.changed();
    return stopped;
  }

  async discardAttempt(t, a, unavailableFiles) {
    if (this.data.mode === 'git') {
      if (!t.git || !a.startHead) return [];
      await G.resetHard(t.git.path, a.startHead);
      t.git.head = a.startHead;
      t.git.reviewBase = await G.mergeBase(t.git.path, this.data.git.intBranch, t.git.head);
      t.changes = await G.changedFiles(t.git.path, t.git.reviewBase, t.git.head);
      return [];
    }
    return this.undoDirectChanges(t, a.changeIds || [], unavailableFiles);
  }

  /** 改过的计划等你确认（选了「等我确认」时）。 */
  confirmPlan({ checks, acceptance, taskAcceptance } = {}, automatic = false) {
    const d = this.data;
    if (!d.hold) throw new Error(tr('没有等你确认的计划'));
    const previous = JSON.stringify([d.acceptance, d.checks]);
    this.adoptProposals(checks, automatic);
    d.hold = null;
    if (acceptance !== undefined) d.acceptance = planLines(acceptance);
    const changed = JSON.stringify([d.acceptance, d.checks]) !== previous;
    for (const t of d.tasks) {
      if (SETTLED.has(t.status)) continue;
      const items = taskAcceptance && Object.hasOwn(taskAcceptance, t.id) ? planLines(taskAcceptance[t.id]) : t.acceptance || [];
      if (!changed && JSON.stringify(items) === JSON.stringify(t.acceptance || [])) continue;
      t.acceptance = items;
      this.resetFixes(t);
      if (t.status === 'review') {
        t.manualReview = false;
        if (d.checks.length || taskCriteria(d, t).length) t.status = 'verifying';
      }
    }
    d.paused = !!d.stops.length;
    this.changed();
    this.tick();
  }


  /** 子任务某个文件改动前后的内容。 */
  async fileDiff(taskId, file) {
    return taskFileDiff(this.host, this.data, this.task(taskId), file);
  }
}

export async function taskFileDiff(host, round, t, file) {
  const c = (t.changes || []).find((x) => x.path === file);
  if (!c) throw new Error(tr('这个子任务没有改这个文件'));
  if (c.sensitive || isSensitiveFile(file)) return { path: file, sensitive: true, before: null, after: null };
  if (round.mode === 'git') {
    const cwd = t.git.removed ? round.git.repo : t.git.path;
    const base = t.git.reviewBase || t.git.base;
    return { path: file, before: c.status === 'A' ? null : await G.showFile(cwd, base, file), after: c.status === 'D' ? null : await G.showFile(cwd, t.git.head, file) };
  }
  // 直接改：第一次改动之前 → 最后一次改动之后
  const ids = c.ids || [c.id];
  const first = host.ws.change(ids[0]);
  const last = host.ws.change(ids.at(-1));
  return { path: file, before: first.before, after: last.after };
}
