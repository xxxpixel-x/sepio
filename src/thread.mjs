// 每个串有独立的 Chat、发言队列和会话。只有开串的引用卡和用户采纳的结论进入主线。
import { randomUUID } from 'node:crypto';
import { Chat } from './chat.mjs';
import { t as tr } from './i18n.mjs';
import { buildTurnContext, visible } from './prompts.mjs';
import { planText, planLines } from './task-prompts.mjs';
import { withOverflowRetry } from './context.mjs';
import { runAgentTurn } from './turn-runner.mjs';

export function createThreads(host) {
  const runtimes = new Map();
  for (const thread of host.items) {
    thread.memberState = Object.assign(Object.create(null), thread.memberState);
    for (const m of thread.messages) if (m.streaming) { m.streaming = false; m.interrupted = true; }
  }

  function find(id) {
    const thread = host.items.find(t => t.id === id);
    if (!thread) throw new Error(tr('找不到讨论串'));
    return thread;
  }

  function runtime(id) {
    if (!runtimes.has(id)) runtimes.set(id, { chat: new Chat(host.chatHost(id)) });
    return runtimes.get(id);
  }

  function assertOpen(id) {
    host.assertWritable();
    const thread = find(id);
    if (thread.status === 'closed') throw new Error(tr('讨论串已关闭'));
    return thread;
  }

  function defaults() {
    const { coordinatorId, roles } = host.settings;
    if (host.members.length === 1) return [host.members[0].id];
    if (roles.review?.length) return roles.review;
    const exclude = roles.review ? coordinatorId : roles.plan || coordinatorId;
    return host.members.map(m => m.id).filter(id => id !== exclude);
  }

  function reference(ref) {
    if (!ref) return null;
    if (ref.ideaId) {
      const idea = host.idea(ref.ideaId);
      if (idea) return { ideaId: idea.id, text: idea.text };
    } else if (ref.taskId) {
      const round = host.round(ref.roundId || host.roundId);
      const task = round?.tasks.find(t => t.id === ref.taskId);
      if (task) return { roundId: round.id, taskId: task.id, text: [task.id + ' ' + task.title, task.spec, ...(task.acceptance || [])].join('\n') };
    } else if (ref.summaryId || ref.messageId) {
      const summary = !!ref.summaryId;
      const m = host.message(ref.summaryId || ref.messageId);
      if (m?.kind === (summary ? 'summary' : 'user') && (!ref.roundId || ref.roundId === m.roundId)) {
        return { roundId: m.roundId, [summary ? 'summaryId' : 'messageId']: m.id, text: m.text };
      }
    }
    throw new Error(tr('找不到讨论引用的内容'));
  }

  function background(thread) {
    const round = host.round(thread.roundId);
    const tasks = round?.tasks.length ? round.tasks : round?.review?.draft?.tasks || [];
    return [tr('讨论主题：{0}', [thread.title]), round && tr('# 总目标\n{0}', [round.objective]),
      tasks.length && tr('# 计划\n{0}', [planText(tasks.filter(t => !t.removed), host.members)]),
      thread.ref?.text && tr('讨论引用\n{0}', [thread.ref.text])].filter(Boolean).join('\n\n');
  }

  function status(id) {
    const rt = runtimes.get(id);
    const chat = rt?.chat.status || { running: false, queue: [], speaking: null };
    return { ...chat, running: chat.running || !!rt?.writer, concluding: rt?.writer?.id || null };
  }

  function view(thread) {
    const { memberState, ...data } = thread;
    return { ...data, ...status(thread.id) };
  }

  function changed(thread) {
    host.save();
    host.emit(thread.id, { type: 'update', thread: view(thread) });
  }

  function openThread({ title, memberIds, ref } = {}) {
    host.assertWritable();
    ref = reference(ref);
    title = (typeof title === 'string' && title.trim() || ref?.text || '').split('\n')[0].slice(0, 100);
    if (!title) throw new Error(tr('请填写讨论标题'));
    memberIds ??= defaults();
    if (!Array.isArray(memberIds) || !memberIds.length || !memberIds.every(id => host.members.some(m => m.id === id))) {
      throw new Error(tr('请选择参与讨论的成员'));
    }
    const thread = { id: randomUUID(), title, memberIds: [...new Set(memberIds)], ref, roundId: host.roundId,
      messages: [], memberState: Object.create(null), status: 'open', createdAt: Date.now() };
    host.items.push(thread);
    host.addCard({ id: randomUUID(), kind: 'thread', threadId: thread.id, roundId: thread.roundId, ts: thread.createdAt });
    changed(thread);
    return view(thread);
  }

  function message(id, text, only) {
    const thread = assertOpen(id);
    if (!thread.memberIds.some(id => host.members.some(m => m.id === id))) throw new Error(tr('讨论成员已移除，请另开讨论串'));
    const rt = runtime(id);
    if (rt.writer || rt.confirming) throw new Error(tr('正在整理结论'));
    return rt.chat.userMessage(text, [], { only });
  }

  function onChatEvent(id, event) {
    if (event.type === 'message' && event.message.kind === 'user') delete find(id).draft;
    if (event.type === 'message' && event.message.streaming) host.save();
    host.emit(id, event.type === 'state' ? { type: 'state', ...status(id) } : event);
  }

  function stop(id) {
    assertOpen(id);
    const rt = runtimes.get(id);
    rt?.chat.stop();
    rt?.writer?.controller.abort();
    return { ok: true };
  }

  function close(id) {
    host.assertWritable();
    const thread = find(id);
    if (thread.status !== 'closed') {
      stop(id);
      thread.status = 'closed';
      thread.closedAt = Date.now();
      delete thread.draft;
      changed(thread);
    }
    return { ok: true };
  }

  async function concludeThread(id, memberId) {
    const thread = assertOpen(id), rt = runtime(id);
    if (rt.chat.running || rt.writer || rt.confirming) throw new Error(tr('请等当前发言结束'));
    if (!thread.messages.some(visible)) throw new Error(tr('讨论串还没有发言'));
    const member = host.members.find(m => m.id === (memberId ?? host.settings.coordinatorId));
    if (!member) throw new Error(tr('没有这个成员'));
    const h = rt.chat.host, controller = new AbortController(), sink = {};
    rt.writer = { id: member.id, controller };
    host.emit(id, { type: 'state', ...status(id) });
    try {
      const space = h.promptView();
      const system = tr('thread.conclude', [member.name]);
      const build = tokenBudget => buildTurnContext(space, member, { system, tokenBudget, memory: h.memory,
        canReadMemoryDir: false, instruction: tr('请整理结论。') });
      const { access } = rt.chat.turnAccess(member, h.registry.isApi(member.engine));
      const { result } = await withOverflowRetry(h, member, sink, build, ctx => runAgentTurn(h.registry, member, {
        system, prompt: ctx.prompt, cwd: h.workspacePath, access, signal: controller.signal, sink,
      }), controller.signal);
      controller.signal.throwIfAborted();
      assertOpen(id);
      const ideas = parseIdeas(result.text);
      thread.draft = { id: randomUUID(), ideas, memberId: member.id };
      changed(thread);
      return ideas;
    } finally {
      delete rt.writer;
      host.emit(id, { type: 'state', ...status(id) });
    }
  }

  async function confirm(id, { ideas, draftId, when = 'backlog' }) {
    const thread = assertOpen(id), rt = runtime(id);
    if (rt.confirming || rt.writer || !thread.draft || (draftId != null && thread.draft.id !== draftId)) throw new Error(tr('结论已变更，请重新查看'));
    if (!Array.isArray(ideas) || !ideas.length || ideas.length > 2 || !ideas.every(s => typeof s === 'string' && s.trim() && s.length <= 4000)) {
      throw new Error(tr('请确认一至两条待议事项'));
    }
    if (!['backlog', 'now'].includes(when)) throw new Error(tr('请选择待议项的处理方式'));
    if (when === 'now' && host.round(host.roundId).closed) throw new Error(tr('空闲时不能加进这一轮'));
    rt.confirming = true;
    try {
      const items = ideas.map(text => host.addIdea({ text, source: 'discussion', ref: { threadId: id } }));
      const pending = items.filter(i => i.status === 'open' || i.status === 'next');
      if (when === 'now' && pending.length) await host.acceptNow([...new Set(pending.map(i => i.id))]);
      close(id);
      return items;
    } finally { rt.confirming = false; }
  }

  function shutdown() {
    for (const rt of runtimes.values()) {
      rt.chat.shutdown();
      rt.writer?.controller.abort();
    }
  }

  return { find, defaults, background, assertOpen, openThread, message, stop, close, confirm, concludeThread, view, onChatEvent, shutdown,
    get running() { return [...runtimes.values()].some(rt => rt.chat.running || rt.writer); },
    memberBusy: id => [...runtimes.values()].some(rt => rt.chat.current?.member.id === id || rt.writer?.id === id) };
}

function parseIdeas(text) {
  const json = String(text || '').trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
  let result;
  try { result = JSON.parse(json); } catch { /* 保留原讨论，允许重试 */ }
  const ideas = planLines(result?.ideas).slice(0, 2).map(s => s.slice(0, 4000));
  if (!ideas.length) throw new Error(tr('未能整理出待议事项，请重试'));
  return ideas;
}
