import path from 'node:path';
import { t as tr } from '../i18n.mjs';
import { SPACE_LAYOUT } from '../space-layout.mjs';
import { visible } from '../prompts.mjs';
import { openMemory } from './store.mjs';
import { manualRecord } from './rules.mjs';
import { archivableView, organize, pendingMessageViews, recordApprovedResults, recordPlanDecisions } from './organize.mjs';

// 取连续的已完成消息，不让游标越过仍在流式写入的消息。
export function messagesSince(messages, since = 0) {
  const out = [];
  for (const m of [...messages].sort((a, b) => a.seq - b.seq)) {
    if (!(m.seq > since)) continue;
    if (m.streaming) break;
    out.push(m);
  }
  return out;
}

export function createMemoryService(host) {
  const memory = openMemory(path.join(host.dir, SPACE_LAYOUT.memory), { deferRestore: true });
  let archiveDirty = false, recordsDirty = false;
  let approvedSeen = '';
  let run = null, controller = null, again = false, manualAgain = false;
  let timer = null, timerClock, firstPendingAt = null, backingOff = false;
  let failStreak = 0;

  const autoEnabled = () => host.memoryAuto && host.auto !== false;
  const stopped = () => host.deleting || host.deleted || host.closing || host.archived;
  const changed = () => host.emit({ type: 'memory_changed' });
  const mutableArchive = m => m.kind === 'import' || m.decisionRevision || m.changes?.length;

  function archiveBatch(batch, options) {
    try { memory.archive(batch, options); }
    catch (err) {
      archiveDirty = true;
      host.reportStorageError('archive', err);
      throw err;
    }
  }

  function archiveMessage(msg, { overwrite = false } = {}) {
    if (!Number.isInteger(msg?.seq)) return;
    const view = archivableView(msg);
    if (!view) return;
    try { archiveBatch([view], { overwrite }); } catch { /* 下次保存时补齐整份归档 */ }
  }

  function archiveSnapshot() {
    const toWrite = [], toOverwrite = [];
    for (const m of host.allMessages) {
      if (!Number.isInteger(m.seq)) continue;
      const view = archivableView(m);
      if (!view) continue;
      if (mutableArchive(m)) toOverwrite.push(view);
      else toWrite.push(view);
    }
    try {
      if (toWrite.length) archiveBatch(toWrite);
      if (toOverwrite.length) archiveBatch(toOverwrite, { overwrite: true });
      archiveDirty = false;
    } catch { /* 保留 archiveDirty，继续退避重试 */ }
  }

  function rollover(seq) {
    if (seq <= host.recapTargetSeq) return;
    if (seq > host.lastCompactedSeq && memory.compactableCount() >= host.memoryCompactThreshold) {
      memory.compact();
      host.lastCompactedSeq = seq;
    }
    host.recapTargetSeq = seq;
    host.save();
    schedule({ immediate: true });
  }

  function resolveWriter() {
    if (host.writerId) {
      const explicit = host.members.find((m) => m.id === host.writerId);
      if (explicit) return { writer: explicit, source: 'space', error: null };
    }
    const settings = host.registry.settings?.get?.();
    const org = settings?.memoryOrganizer;
    if (org?.engine) {
      const isMock = host.registry.list().some((e) => e.label?.startsWith('演示') || e.label?.startsWith('Demo'));
      if (org.engine === 'gemini') {
        if (!isMock && !settings.gemini?.apiKey) {
          return { writer: null, source: 'global', error: tr('全局记忆整理模型（Gemini API）未配置 API key，请在设置中检查') };
        }
        return { writer: { id: 'global:gemini', name: 'Gemini', engine: 'gemini', model: org.model || '' }, source: 'global', error: null };
      }
      if (org.engine.startsWith('openai:')) {
        const pid = org.engine.slice('openai:'.length);
        const provider = (settings.providers || []).find((p) => p.id === pid);
        if (!provider || (!isMock && !provider.baseUrl?.trim())) {
          return { writer: null, source: 'global', error: tr('全局记忆整理模型指定的接口已失效，请在设置中重新选择') };
        }
        return { writer: { id: `global:${org.engine}`, name: provider.name || 'AI', engine: org.engine, model: org.model || provider.model || '' }, source: 'global', error: null };
      }
      return { writer: null, source: 'global', error: tr('全局记忆整理模型配置无效，请在设置中重新选择') };
    }
    const first = host.members[0] || null;
    return { writer: first, source: 'first', error: null };
  }

  function recordApproved(tasks) {
    const record = recordApprovedResults(memory, tasks);
    if (record.added.length) changed();
    return record;
  }

  function recordPlan(plan) {
    const before = memory.latestId;
    recordPlanDecisions(memory, plan);
    if (memory.latestId > before) changed();
  }

  function recordRoundSummary(round) {
    const messages = host.allMessages.filter(m => m.kind === 'summary' && m.roundId === round.id && !m.error && m.text?.trim());
    // 老数据可能只存有 run.summary。优先引用对话中的原文编号，重启时按出处去重。
    if (!messages.length && round.summary?.text?.trim() && !round.summary.error && !round.summary.streaming) {
      messages.push({ text: round.summary.text, ts: round.finishedAt || round.updatedAt });
    }
    if (!messages.length) return;
    const records = memory.entries().filter(e => e.type === 'result' && e.task === round.id);
    const fresh = messages.filter(m => !records.some(e => m.seq ? e.source.messages?.includes(m.seq) : e.text === m.text));
    if (fresh.length) {
      memory.append(fresh.map(m => ({ type: 'result', task: round.id, text: m.text, at: m.ts,
        source: { tasks: [round.id], ...(m.seq && { messages: [m.seq] }) } })));
      changed();
    }
  }

  function recordDropped(item) {
    const existing = memory.active().find(e => e.type === 'rejected' && e.source.ideaId === item.id);
    if (existing) return existing;
    const ref = item.ref || {};
    const source = { ideaId: item.id };
    if (ref.seq) source.messages = [ref.seq];
    if (ref.taskId) {
      const task = host.taskRef(ref.roundId, ref.taskId);
      source.tasks = [ref.attempt ? task + '/' + ref.attempt : task];
    } else if (!ref.seq && ref.roundId) source.tasks = [ref.roundId];
    const [entry] = memory.append([{ type: 'rejected', text: item.text, origin: 'user', confirmedBy: 'user',
      reason: tr('你在待议清单中选择了不做'), at: host.clock.now(), source }]);
    changed();
    return entry;
  }

  function approvedKey() {
    return host.tasks().filter((t) => t.status === 'approved').map((t) => t.id + '@' + t.approvedAt).join(',');
  }

  function backlog() {
    let count = 0, userCount = 0, chars = 0;
    const { lastSeq, retrySeqs } = memory.state();
    for (const view of pendingMessageViews(host.messages(lastSeq))) {
      count++;
      if (view.kind === 'user') userCount++;
      chars += view.text.length + view.changes.join(' ').length;
    }
    const upto = host.recap?.uptoSeq || 0;
    const needsRecap = host.recapTargetSeq > upto && host.messages(upto).some(m => m.seq <= host.recapTargetSeq && visible(m));
    const hasHandoffs = host.pendingHandoffNotes.length > 0;
    const meetsThreshold = userCount >= host.memoryMinUserMessages || chars >= host.memoryMinChars || count >= 40 || retrySeqs.length > 0;
    const hitsBatchCap = count >= 40 || chars >= 30000;
    return { count, userCount, chars, needsRecap, hasHandoffs, meetsThreshold, hitsBatchCap };
  }

  function clearTimer({ resetPendingAt = true } = {}) {
    if (timer != null) timerClock.clearTimeout(timer);
    timer = null;
    backingOff = false;
    if (resetPendingAt) firstPendingAt = null;
  }

  function armTimer(delay, backoff = false) {
    clearTimer({ resetPendingAt: false });
    timerClock = host.clock;
    const id = timerClock.setTimeout(() => {
      if (timer !== id) return;
      clearTimer();
      if (!stopped() && autoEnabled()) startRun(false);
    }, delay);
    timer = id;
    backingOff = backoff;
    id?.unref?.();
  }

  // 失败后多个事件共用一个到期时间，积压触顶、交接和提要都不能提前唤醒它。
  function waitAfterFailure() {
    if (!failStreak || host.memoryDebounceMs <= 0) return false;
    if (run) again = true;
    else if (!backingOff) armTimer(Math.min(host.memoryDebounceMs * (2 ** failStreak), 30 * 60_000), true);
    return true;
  }

  function schedule({ immediate = false } = {}) {
    if (stopped() || !autoEnabled()) { clearTimer(); return; }
    if (waitAfterFailure()) return;
    if (!immediate) {
      const b = backlog();
      immediate = b.needsRecap || b.hasHandoffs || b.hitsBatchCap;
      if (!immediate && !b.meetsThreshold) return;
    }
    if (immediate || host.memoryDebounceMs <= 0) { startRun(false); return; }
    const now = host.clock.now();
    firstPendingAt ??= now;
    armTimer(Math.min(host.memoryDebounceMs, Math.max(0, host.memoryMaxWaitMs - (now - firstPendingAt))));
  }

  function organizeMemory({ manual = false } = {}) {
    if (stopped() || !host.members.length) return null;
    if (!manual && !run && waitAfterFailure()) return null;
    return startRun(manual);
  }

  function recordFailure(reason) {
    failStreak++;
    if (failStreak === 3) host.emit({ type: 'notice', level: 'error', text: tr('整理连续失败：{0}', [reason]) });
  }

  function startRun(manual) {
    if (stopped() || !host.members.length) return null;
    clearTimer();
    if (run) {
      again = true;
      manualAgain ||= manual;
      return run;
    }
    const { writer, error } = resolveWriter();
    if (!writer) {
      const msg = error || tr('没有可用的记忆整理成员');
      memory.log({ at: Date.now(), writerId: null, fromSeq: memory.lastSeq, toSeq: memory.lastSeq, added: [], rejected: [], notes: [], error: msg });
      host.emit({ type: 'notice', level: 'error', text: msg });
      return null;
    }
    again = manualAgain = false;
    controller = new AbortController();
    const { signal } = controller;
    const work = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      let more = false;
      try {
        if (signal.aborted) return;
        const recap = { ...host.recap, targetSeq: host.recapTargetSeq };
        const handoffs = host.pendingHandoffNotes.slice();
        const r = await organize(host, memory, { writer, signal, recap, handoffs, archive: archiveBatch });
        if (signal.aborted) return;
        if (r.error) recordFailure(r.error);
        else {
          failStreak = 0;
          more = !!r.more;
          host.pendingHandoffNotes.splice(0, handoffs.length);
        }
        if (!r.skipped) {
          const log = recordOrganizerRun(r, recap.uptoSeq);
          if (r.recapText && host.recap.version === recap.version) {
            Object.assign(host.recap, { text: [recap.text, r.recapText].filter(Boolean).join('\n\n'),
              uptoSeq: r.recapUptoSeq, version: recap.version + 1, updatedAt: Date.now() });
            host.emit({ type: 'recap', recap: { ...host.recap } });
          } else if (r.recapText) log.note = tr('前情提要已经更新');
          host.save();
        }
        if (r.added.length || (manual && !r.skipped)) changed();
      } catch (e) {
        if (signal.aborted) return;
        if (e.organizeRecord) {
          recordOrganizerRun(e.organizeRecord, host.recap.uptoSeq);
          host.save();
        }
        if (e.aborted) return;
        recordFailure(e.message);
        console.warn(tr('整理记忆库失败：'), e.message);
      } finally {
        run = null;
        controller = null;
      }
      if (signal.aborted || stopped()) return;
      if (manualAgain) organizeMemory({ manual: true });
      else if (failStreak && autoEnabled() && host.memoryDebounceMs > 0) waitAfterFailure();
      else if (more || again) organizeMemory();
    };
    run = host.track(work());
    return run;
  }

  function recordOrganizerRun(record, uptoSeq) {
    const log = { at: record.at, memberId: record.writerId, fromSeq: record.fromSeq, toSeq: record.toSeq,
      recapUptoSeq: record.recapUptoSeq ?? uptoSeq, usage: record.usage ?? null,
      ...(record.durationMs != null ? { durationMs: record.durationMs } : {}),
      ...(record.toolCalls != null ? { toolCalls: record.toolCalls } : {}) };
    if (record.error) log.error = record.error;
    host.organizeLogs.push(log);
    host.organizeLogs.splice(0, Math.max(0, host.organizeLogs.length - 100));
    return log;
  }

  function applyAction(entryId, body = {}) {
    if (host.deleting || host.deleted) throw Object.assign(new Error(tr('这个空间正在删除，请稍等')), { status: 409 });
    if (host.archived) throw Object.assign(new Error(tr('空间已归档')), { status: 409 });
    if (!Number.isSafeInteger(entryId) || entryId < 1) throw Object.assign(new Error(tr('条目编号不合法')), { status: 400 });
    const action = typeof body?.action === 'string' ? body.action.trim() : '';
    const result = manualRecord(action, entryId, memory.entries(), body);
    if (!result.ok) throw Object.assign(new Error(result.reason), { status: result.status });
    if (action === 'retract') {
      const seqAt = host.allMessages.reduce((n, m) => Math.max(n, Number.isInteger(m.seq) ? m.seq : 0), 0);
      const { control, entry } = memory.retract(entryId, { seqAt });
      changed();
      return { ok: true, action, control, entry, hadSupersedes: !!entry.supersedes?.length, memory: view() };
    }
    const [entry] = memory.append([result.record]);
    changed();
    return { ok: true, action, entry, memory: view() };
  }

  function view() {
    if (host.deleting || host.deleted) throw Object.assign(new Error(tr('这个空间正在删除，请稍等')), { status: 409 });
    const resolved = resolveWriter();
    const entries = memory.entries();
    return {
      writerId: resolved.writer?.id || null,
      writerSource: resolved.source,
      organizerError: resolved.error || null,
      memoryAuto: host.auto !== false,
      organizing: !!run,
      lastSeq: memory.lastSeq,
      latestId: memory.latestId,
      compactedAt: memory.compactedAt,
      askCount: entries.filter((e) => e.status === 'active' && e.ask === true).length,
      entries,
      text: memory.render({}),
      logs: memory.logs(20),
    };
  }

  function trigger(ev) {
    if ((ev.type === 'message' || ev.type === 'message_done') && ev.message?.kind === 'import') {
      return ev.message.status === 'writing' ? null : 'debounced';
    }
    if (ev.type === 'round_end' || (ev.type === 'message_done' && host.isTask && !ev.message?.streaming)
      || (ev.type === 'message' && ev.message?.kind === 'task')) return 'debounced';
    if (ev.type !== 'run') return null;
    const key = approvedKey();
    const fresh = key !== approvedSeen && key.split(',').some((k) => k && !approvedSeen.split(',').includes(k));
    approvedSeen = key;
    return fresh ? 'approved' : null;
  }

  function archiveEvent(ev) {
    if (ev.type === 'snapshot') archiveSnapshot();
    else if ((ev.type === 'message' || ev.type === 'message_done') && ev.message) {
      archiveMessage(ev.message, { overwrite: ev.type === 'message_done' && !!mutableArchive(ev.message) });
    }
  }

  function onEvent(ev) {
    if (ev.type === 'state' && ev.running) clearTimer({ resetPendingAt: false });
    const action = trigger(ev);
    if (action === 'approved') writeRecords(() => recordApproved(host.tasks()));
    else if (action === 'debounced') schedule();
  }

  function writeRecords(write) {
    try { return write(); }
    catch (err) {
      recordsDirty = true;
      host.reportStorageError('memory', err);
    }
  }

  function restoreRecords(runs) {
    writeRecords(() => {
      for (const round of runs) {
        recordPlanDecisions(memory, round);
        recordApproved(host.memoryTasks?.(round) || round.tasks || []);
        recordRoundSummary(round);
      }
      memory.restoreMarkdown();
      recordsDirty = false;
    });
  }

  function retryWrites(runs) {
    if (archiveDirty) archiveSnapshot();
    if (recordsDirty) restoreRecords(runs);
    return !archiveDirty && !recordsDirty;
  }

  function restore(runs) {
    archiveSnapshot();
    restoreRecords(runs);
    approvedSeen = approvedKey();
    if (autoEnabled() && (host.allMessages.length || host.recapTargetSeq > host.recap.uptoSeq || host.pendingHandoffNotes.length || memory.state().retrySeqs.length)) {
      schedule();
    }
  }

  function updateSettings(patch) {
    if ('memoryWriterId' in patch) host.writerId = host.members.some((m) => m.id === patch.memoryWriterId) ? patch.memoryWriterId : undefined;
    if (typeof patch.memoryAuto === 'boolean') {
      host.auto = patch.memoryAuto;
      if (!patch.memoryAuto) clearTimer();
    }
  }

  function addHandoff(note) {
    host.pendingHandoffNotes.push(note);
    schedule({ immediate: true });
  }

  function abort() {
    clearTimer();
    again = manualAgain = false;
    controller?.abort();
  }

  return {
    memory, archiveMessage, archiveSnapshot, archiveEvent, retryWrites, rollover, resolveWriter, recordDropped, approvedKey,
    get archiveDirty() { return archiveDirty; },
    recordApproved: tasks => writeRecords(() => recordApproved(tasks)),
    recordPlan: round => writeRecords(() => recordPlan(round)),
    recordRoundSummary: round => writeRecords(() => recordRoundSummary(round)),
    backlog, clearTimer, schedule, organize: organizeMemory, recordOrganizerRun, applyAction, view, trigger, onEvent, restore,
    updateSettings, addHandoff, abort,
    get autoEnabled() { return autoEnabled(); },
    get askCount() { return memory.active().filter((e) => e.ask === true).length; },
    get run() { return run; },
    get timer() { return timer; },
    get firstPendingAt() { return firstPendingAt ?? 0; },
    get controller() { return controller; },
    get again() { return again; },
    set again(value) { again = value; if (!value) manualAgain = false; },
  };
}
