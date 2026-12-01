import { t as tr } from '../i18n.mjs';
import { escapeTags, visible, attachmentText } from '../prompts.mjs';
import { contextWindowFor } from '../context.mjs';
import { runAgentTurn } from '../turn-runner.mjs';
import { resolveTurnAccess } from '../access.mjs';
import { check, normalizeOrganizerResult, normPath } from './rules.mjs';
import { tokenize, unroundedTokens } from './tokens.mjs';

const escapeRecord = (s) => escapeTags(s).replace(/<(\s*\/?\s*)(交接说明|handoff)(?=[\s>/]|$)/gi, '＜$1$2');
const kinds = ['user', 'ai', 'summary', 'task', 'import'];
const firstLine = (text) => (text || '').trim().split(/\r?\n/, 1)[0].slice(0, 120);
const clipBlock = (text, max = 450) => {
  const s = String(text || '').trim().replace(/\r\n/g, '\n');
  if (s.length <= max) return s;
  return s.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…';
};
const paths = (changes) => [...new Set((changes || []).map((c) => normPath(typeof c === 'string' ? c : c?.path)).filter(Boolean))];

function importText(m) {
  const entries = m.entries || [];
  const topic = m.mode === 'topic';
  let background = '';
  if (topic && m.briefText?.trim()) background = tr('主题简报（仅供背景参考）\n{0}', [clipBlock(m.briefText, 1500)]);
  if (m.mode === 'summary' && m.summary?.trim()) background = tr('前段摘要（仅供背景参考）\n{0}', [clipBlock(m.summary, 1500)]);
  if (!entries.length) return background;
  const prefix = background ? background + '\n' + tr('带序号的导入原话') + '\n' : '';
  const budget = 4000 - prefix.length;
  const omitted = (n) => topic ? tr('（省略了 {0} 句原话）', [n]) : tr('（前面省略了 {0} 句）', [n]);
  const selected = new Map();
  let used = 0;
  function takeRecent(limit, usersOnly = false) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (usersOnly && e.role !== 'user') continue;
      const speaker = e.role === 'user' ? tr('我') : e.name || m.name || e.role;
      const date = Number.isFinite(e.ts) && e.ts > 0 && time(e.ts);
      const name = date ? tr('{0}，{1}', [speaker, date]) : speaker;
      const label = tr('【{0}·{1}】', [i + 1, name]);
      const text = e.text || '';
      const priorLength = selected.get(i)?.length || 0;
      const newline = selected.size && !priorLength ? 1 : 0;
      const missing = entries.length - selected.size - (priorLength ? 0 : 1);
      const notice = missing ? omitted(missing).length + 1 : 0;
      const room = limit - used + priorLength - newline - notice - label.length;
      const truncated = text.length > room;
      const body = truncated ? text.slice(text.length - room + 1).replace(/^[\uDC00-\uDFFF]/u, '') : text;
      if (truncated && !body) break;
      const line = label + (truncated ? '…' : '') + body;
      selected.set(i, line);
      used += newline + line.length - priorLength;
      if (truncated) break;
    }
  }
  // 主题简报先给最近的用户原话留出一半，余量补最近的对话，最终仍按原顺序展示。
  if (topic) takeRecent(Math.floor(budget / 2), true);
  takeRecent(budget);
  const lines = [...selected].sort(([a], [b]) => a - b).map(([, line]) => line);
  if (lines.length < entries.length) lines.unshift(omitted(entries.length - lines.length));
  return prefix + lines.join('\n');
}

export function messageView(m) {
  const view = { seq: m.seq, kind: m.kind, name: m.kind === 'user' ? tr('我') : m.name || m.kind,
    ts: m.ts, text: m.text || '', changes: paths(m.changes), activities: !!m.activities?.length };
  if (m.kind === 'import') {
    view.text = importText(m);
    view.originalTs = m.lastTs;
  }
  return view;
}

const writingImport = (m) => m.kind === 'import' && m.status === 'writing';

export function archivableView(m) {
  if (!m || !kinds.includes(m.kind) || m.passed || m.streaming || writingImport(m)) return null;
  const view = messageView(m);
  return view.text.trim() || view.changes.length ? view : null;
}

export const isArchivableMessage = (m) => !!archivableView(m);

export function* pendingMessageViews(messages) {
  for (const m of messages) {
    if (writingImport(m)) break;
    const view = archivableView(m);
    if (view) yield view;
  }
}

function batchOf(messages, limit, retries) {
  const sizeOf = (view) => view.text.length + view.changes.join(' ').length;
  const views = new Map(retries.map((view) => [view.seq, view]));
  let size = [...views.values()].reduce((n, view) => n + sizeOf(view), 0);
  let more = false;
  for (const view of pendingMessageViews(messages)) {
    if (views.has(view.seq)) continue;
    const chars = sizeOf(view);
    if (views.size && (views.size >= (limit.messages ?? 40) || size + chars > (limit.chars ?? 30000))) {
      more = true;
      break;
    }
    size += chars;
    views.set(view.seq, view);
  }
  return { batch: [...views.values()].sort((a, b) => a.seq - b.seq), more };
}

function freezeTasks(tasks) {
  return (tasks || []).map((t) => ({
    id: t.id, title: t.title, status: t.status, approvedAt: t.approvedAt,
    changes: (t.changes || []).map((c) => typeof c === 'string' ? c : { ...c }),
    attempts: (t.attempts || []).map((a) => ({ ...a })),
    feedbacks: (t.feedbacks || []).map((f) => ({ ...f })),
  }));
}

function context(messages, tasks, { batchSeqs = null, handoffs = [] } = {}) {
  const knownFiles = new Set();
  for (const m of messages) {
    if (batchSeqs && !batchSeqs.has(m.seq)) continue;
    for (const p of paths(m.changes)) knownFiles.add(p);
    for (const a of m.activities || []) {
      const match = String(a?.label || '').match(/[\w.\-\u4e00-\u9fff/\\]+\.[A-Za-z0-9]{1,10}/g);
      if (match) for (const f of match) knownFiles.add(normPath(f));
    }
  }
  for (const t of tasks) for (const p of paths(t.changes)) knownFiles.add(p);
  return {
    messages: new Map(messages.map((m) => [m.seq, {
      seq: m.seq, kind: m.kind, ts: m.ts, originalTs: m.lastTs,
      ...(m.kind === 'import' && { entries: (m.entries || []).map(({ role, ts }) => ({ role, ts })) }),
      changes: !!m.changes?.length, activities: !!m.activities?.length,
      inBatch: batchSeqs ? batchSeqs.has(m.seq) : true,
    }])),
    tasks: new Map(tasks.map((t) => [t.id, t])),
    handoffSeqs: new Set(handoffs.map((h) => h.anchorSeq).filter(Boolean)),
    handoffs: new Map(handoffs.filter((h) => h.anchorSeq).map((h) => [h.anchorSeq, h])),
    knownFiles,
  };
}

function resultOp(task) {
  if (task.status !== 'approved') return null;
  const attempts = task.attempts || [];
  const i = attempts.findLastIndex((a) => !a.error && !['failed', 'question', 'cancelled', 'stopped'].includes(a.outcome));
  if (i < 0) return null;
  const files = paths(task.changes).slice(0, 10);
  const report = firstLine(attempts[i].report || attempts[i].text);
  const text = tr('{0} {1}：{2}', [task.id, task.title, report]) + (files.length ? tr('，改了 {0}', [files.join(tr('、'))]) : '');
  return { type: 'result', task: task.id, text, source: { tasks: [task.id + '/' + (i + 1)], files }, topics: [], files };
}

function taskSummary(tasks, from, to, maxChars = 8000) {
  const parts = [];
  let total = 0;
  for (const t of tasks) {
    const attempts = t.attempts || [], feedbacks = t.feedbacks || [];
    const times = [t.approvedAt, ...attempts.flatMap((a) => [a.startedAt, a.endedAt]), ...feedbacks.map((f) => f.ts)];
    if (['approved', 'skipped', 'cancelled'].includes(t.status) && !times.some((ts) => ts >= from && ts <= to)) continue;
    const block = [tr('{0} {1}（{2}）', [t.id, t.title, t.status])];
    attempts.forEach((a, i) => {
      const who = [a.engine, a.model].filter(Boolean).join('/');
      const body = clipBlock(a.report || a.error || a.text, 450);
      block.push(who
        ? tr('执行 {0}（{1}）：{2} {3}', [i + 1, who, a.outcome || '', body])
        : tr('执行 {0}：{1} {2}', [i + 1, a.outcome || '', body]));
    });
    for (const f of feedbacks) block.push(tr('打回意见：{0}', [clipBlock(f.text, 450)]));
    const text = block.join('\n');
    if (parts.length && total + text.length > maxChars) break;
    parts.push(text);
    total += text.length + 1;
  }
  return parts.join('\n');
}

function time(ts) {
  const date = new Date(ts);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function messageBlock(m) {
  const name = m.name.replace(/[&<>"\r\n]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] || ' '));
  const imported = m.kind === 'import' ? tr(' 原对话时间="{0}"', [time(m.originalTs)]) : '';
  const body = [m.text];
  if (m.changes.length) body.push(tr('改动文件：{0}', [m.changes.join(tr('、'))]));
  if (m.activities) body.push(tr('有工具操作记录'));
  return tr('<消息 {0} 来自="{1}" 类型="{2}" 时间="{3}"{4}>\n{5}\n</消息>',
    [m.seq, name, m.kind, time(m.ts), imported, escapeRecord(body.join('\n'))]);
}

export function organizeSystem(writer, includeRecap = false) {
  const base = tr('memory.organizer', [tr('你是这个空间记忆库的整理者'), writer.name]);
  return includeRecap ? base + '\n' + tr('在同一 JSON 对象中另加 recap 字段，总结本次移出的消息。') : base;
}

export function organizePrompt({ existing, tasks, messages, recap, recapMessages = [], handoffs = [], lastRejected = [] }) {
  const parts = [tr('memory.organizePrompt', [escapeRecord(existing), escapeRecord(tasks), messages.map(messageBlock).join('\n\n')])];
  if (lastRejected.length) parts.push(tr('## 上次被拒的操作'), escapeRecord(lastRejected.join('\n')));
  if (handoffs.length) {
    parts.push(tr('## 交接说明'), tr('将交接中试过但走不通的做法记为 rejected，引用该说明的消息编号并写明原因。'));
    for (const h of handoffs) {
      const name = String(h.memberName).replace(/[&<>"]/g, ' ');
      parts.push(tr('<交接说明 来自="{0}" 截至消息="{1}">\n{2}\n</交接说明>', [name, h.anchorSeq, escapeTags(h.summary).replace(/[<>]/g, (c) => c === '<' ? '＜' : '＞')]));
    }
  }
  if (recapMessages.length) {
    parts.push(tr('已有前情提要：{0}', [escapeRecord(recap.text)]), tr('## 移出聊天记录的消息'),
      ...recapMessages.map((m) => tr('消息 {0}', [m.seq]) + ' · ' + escapeRecord(attachmentText(m)).slice(0, 1500)),
      tr('返回 {"ops":[...],"recap":"..."}。recap 只概括本批移出的消息，引用消息编号，勿复述已有提要。'));
  }
  return parts.join('\n\n');
}

export function mockRecap(prompt) {
  const section = prompt.split(tr('## 移出聊天记录的消息') + '\n\n')[1];
  if (!section) return undefined;
  return [...section.matchAll(/^((?:消息|Message) \d+ · .*)/gim)].map((m) => m[1].slice(0, 100)).join('\n');
}

export function existingMemory(memory, { maxTokens = 12000, query = '' } = {}) {
  const sections = [];
  let used = 0;
  const addSection = (text) => {
    if (!text) return false;
    const cost = unroundedTokens((sections.length ? '\n' : '') + text);
    if (Math.ceil(used + cost) > maxTokens) return false;
    sections.push(text);
    used += cost;
    return true;
  };
  addSection(memory.render({ layer: 1, budget: maxTokens, query }));

  const active = memory.active();
  const openIds = active.filter((e) => ['disagreement', 'question', 'proposal'].includes(e.type)).map((e) => e.id);
  const factCandidates = active.filter((e) => e.type === 'fact');
  let orderedFactIds;
  if (query && factCandidates.length) {
    const scored = new Map(memory.search(query, { limit: factCandidates.length }).map((r) => [r.entry.id, r.score]));
    orderedFactIds = [...factCandidates].sort((a, b) => (scored.get(b.id) || 0) - (scored.get(a.id) || 0) || b.id - a.id).map((e) => e.id);
  } else {
    orderedFactIds = [...factCandidates].sort((a, b) => b.id - a.id).map((e) => e.id);
  }
  addSection(memory.render({ layer: 2 }));
  for (const line of memory.lines([...openIds, ...orderedFactIds])) {
    if (!addSection(line)) break;
  }
  return sections.join('\n');
}

export function recordApprovedResults(memory, tasks, ctx = context([], freezeTasks(tasks)), record = { added: [], rejected: [], notes: [] }) {
  const working = memory.entries().map((e) => ({ ...e }));
  const recorded = new Set(working.filter((e) => e.type === 'result')
    .flatMap((e) => (e.source.tasks || []).filter((ref) => ref.startsWith(e.task + '/'))));
  const accepted = [];
  let nextId = memory.latestId;
  for (const task of tasks) {
    const op = resultOp(task);
    if (!op || recorded.has(op.source.tasks[0])) continue;
    const r = check(op, working, ctx);
    if (!r.ok) { record.rejected.push({ op, reason: r.reason }); continue; }
    const saved = { ...r.entry, id: ++nextId, status: 'active' };
    for (const id of saved.supersedes || []) {
      const old = working.find((e) => e.id === id);
      if (old) { old.status = 'superseded'; old.by = saved.id; }
    }
    working.push(saved);
    accepted.push(r.entry);
    if (r.note) record.notes.push(r.note);
  }
  if (accepted.length) {
    const saved = memory.append(accepted);
    for (const s of saved) record.added.push(s.id);
  }
  return record;
}

export async function organize(host, memory, { writer, since = memory.lastSeq, signal, limit = {}, recap, handoffs = [], archive = memory.archive } = {}) {
  const started = Date.now();
  const { lastSeq, retrySeqs, lastRejected } = memory.state();
  const retrying = new Set(retrySeqs);
  const allMessages = host.messages(0);
  const retries = retrying.size ? allMessages.filter((m) => m.seq <= lastSeq && retrying.has(m.seq)).map(archivableView).filter(Boolean) : [];
  const { batch, more } = batchOf(host.messages(since), limit, retries);
  const frozenTasks = freezeTasks(host.tasks());
  const batchSeqs = new Set(batch.map((m) => m.seq));
  const ctx = context(allMessages, frozenTasks, { batchSeqs, handoffs });
  const rolled = recap && recap.targetSeq > recap.uptoSeq
    ? allMessages.filter((m) => visible(m) && !m.streaming && m.seq > recap.uptoSeq && m.seq <= recap.targetSeq) : [];
  const recapMessages = rolled.slice(0, limit.messages || 40);
  const record = { at: started, writerId: writer.id, fromSeq: since, toSeq: Math.max(since, batch.at(-1)?.seq ?? 0),
    added: [], rejected: [], notes: [] };
  if (more) record.more = true;
  archive(batch.filter((m) => m.kind !== 'import'));
  archive(batch.filter((m) => m.kind === 'import'), { overwrite: true });
  // 任务验收独立于整理成员；即使这次调用失败，结果也已经落盘。
  recordApprovedResults(memory, frozenTasks, ctx, record);
  if (!batch.length && !recapMessages.length && !handoffs.length) {
    record.skipped = true;
    record.durationMs = Date.now() - started;
    if (!signal?.aborted && (retrySeqs.length || lastRejected.length)) memory.setLastSeq(since, { retrySeqs: [], lastRejected: [] });
  } else {
    const from = allMessages.findLast((m) => m.seq <= since)?.ts ?? 0;
    const contextOpts = host.contextOptions?.(writer) || {};
    const windowTokens = contextWindowFor(writer, contextOpts);
    const maxExistingTokens = Math.min(12000, Math.max(1000, Math.floor(windowTokens * 0.25)));
    const batchQuery = [...batch.map((m) => [m.text, ...m.changes].join(' ')), ...handoffs.map((h) => h.summary)].join('\n').slice(0, 4000);
    const prompt = organizePrompt({
      existing: existingMemory(memory, { maxTokens: maxExistingTokens, query: batchQuery }),
      tasks: taskSummary(frozenTasks, from, more ? batch.at(-1).ts : record.at),
      messages: batch, recap, recapMessages, handoffs, lastRejected,
    });
    const sink = { text: '', activities: [] };
    try {
      const { access } = resolveTurnAccess({ spaceKind: host.kind, spaceAccess: host.access, role: 'organizer' });
      const cleanWriter = { ...writer, skills: [], mcp: [] };
      const reply = await runAgentTurn(host.registry, cleanWriter, {
        system: organizeSystem(writer, recapMessages.length > 0), prompt, cwd: host.workspacePath, access,
        noTools: true, readOnlyDirs: [], signal, sink,
      });
      if (signal?.aborted) throw Object.assign(new Error(tr('整理已取消')), { aborted: true });
      record.durationMs = Date.now() - started;
      record.toolCalls = sink.activities.length;
      if (sink.usage) record.usage = sink.usage;
      const result = normalizeOrganizerResult(reply.text ?? sink.text);
      if (!result) record.error = tr('整理结果不是有效的 JSON');
      else {
        // 批内使用同一内存快照顺序校验并一次性同步追加，整批只重写一次 memory.md。
        const working = memory.entries().map((e) => ({ ...e }));
        let nextId = memory.latestId;
        const accepted = [];
        const nextRetry = new Set(), feedback = [];
        for (const op of result.ops) {
          if (op?.type === 'result') {
            record.rejected.push({ op, reason: tr('任务结果由程序按验收记录写入') });
            continue;
          }
          const r = check(op, working, ctx);
          if (!r.ok) {
            record.rejected.push({ op, reason: r.reason });
            const seqs = op?.source?.messages;
            if (r.recoverable && Array.isArray(seqs) && seqs.length && seqs.every((seq) => batchSeqs.has(seq))) {
              const fresh = seqs.filter((seq) => !retrying.has(seq));
              for (const seq of fresh) nextRetry.add(seq);
              if (fresh.length) feedback.push(tr('消息 {0}', [fresh[0]]) + ' · ' + r.reason + ' · ' + clipBlock(op.text, 24));
            }
            continue;
          }
          const projected = { ...r.entry, id: ++nextId, status: r.entry.supersededBy ? 'superseded' : 'active', ...(r.entry.supersededBy ? { by: r.entry.supersededBy } : {}) };
          for (const id of projected.supersedes || []) {
            const old = working.find((e) => e.id === id);
            if (old) { old.status = 'superseded'; old.by = projected.id; }
          }
          for (const id of projected.resolves || []) {
            const old = working.find((e) => e.id === id);
            if (old) { old.status = 'resolved'; old.by = projected.id; }
          }
          working.push(projected);
          accepted.push(r.entry);
          if (r.note) record.notes.push(r.note);
        }
        if (signal?.aborted) throw Object.assign(new Error(tr('整理已取消')), { aborted: true });
        if (accepted.length) {
          const saved = memory.append(accepted);
          for (const s of saved) record.added.push(s.id);
        }
        if (recapMessages.length && result.recap) {
          record.recapText = result.recap;
          record.recapUptoSeq = recapMessages.at(-1).seq;
          if (rolled.length > recapMessages.length) record.more = true;
        }
        memory.setLastSeq(record.toSeq, { retrySeqs: [...nextRetry], lastRejected: feedback });
      }
    } catch (e) {
      record.durationMs = Date.now() - started;
      record.toolCalls = sink.activities.length;
      record.error = e.message;
      memory.log(record);
      e.organizeRecord = record;
      throw e;
    }
  }
  memory.log(record);
  return record;
}

// 演示整理也读取与真实成员相同的消息框，只根据用户原话改决定。
export function mockOps(prompt) {
  const ops = [];
  const tag = /^<(?:消息|message) (\d+) (?:来自|from)="[^"]*" (?:类型|type)="(\w+)" [^>]*>\n([\s\S]*?)\n<\/(?:消息|message)>/gm;
  const existing = prompt.split(/^<(?:消息|message) \d+ /m, 1)[0];
  const replaced = new Set([...existing.matchAll(/^#\d+ (?:取代|replaces) #(\d+)/gm)].map((m) => Number(m[1])));
  const previous = [...existing.matchAll(/^#(\d+) \[(?:决定|Decision)·/gm)].map((m) => Number(m[1])).filter((id) => !replaced.has(id)).at(-1);
  for (const [, seq, kind, body] of prompt.matchAll(tag)) {
    const text = body.trim().split(/[。\n]/, 1)[0].slice(0, 60);
    const reason = body.match(/因为([^。\n]+)/)?.[1]?.trim() || tr('你定的');
    const topic = tokenize(text)[0];
    const op = { text, source: { messages: [Number(seq)] }, topics: topic ? [topic] : [] };
    if (kind === 'ai' && /建议|提议/.test(body)) op.type = 'proposal';
    else if (kind !== 'user') continue;
    else if (/改成/.test(body) && previous) {
      Object.assign(op, { op: 'supersede', target: previous, type: 'decision', origin: 'user', reason, answers: reason });
      const catalog = [...existing.matchAll(/^- (.+?)[：:]\s*(#\d+.*)$/gm)];
      const old = catalog.find(([, , ids]) => ids.match(/\d+/g)?.includes(String(previous)));
      if (old) op.topics = [old[1]];
    } else if (/不要|不用|否决/.test(body)) Object.assign(op, { type: 'rejected', reason });
    else if (/偏好|以后都/.test(body)) op.type = 'preference';
    else if (/定了|决定|就用/.test(body)) Object.assign(op, { type: 'decision', origin: 'user', reason });
    else continue;
    ops.push(op);
  }
  const notes = /^<(?:交接说明 来自|handoff from)="[^"]*" (?:截至消息|upto)="(\d+)">\n([\s\S]*?)\n<\/(?:交接说明|handoff)>/gm;
  for (const [, seq, body] of prompt.matchAll(notes)) {
    const failed = body.split(/[\n。]/).find((s) => /走不通|失败|不行|failed|didn.t work|unworkable/i.test(s));
    if (failed && Number(seq)) ops.push({ type: 'rejected', text: failed, reason: failed, source: { messages: [Number(seq)] } });
  }
  return ops;
}

export function clarificationDecision(q, answers) {
  const question = q.text.trim().replace(/[?？:：\s]+$/, '');
  if (Object.hasOwn(answers, q.id)) return tr('{0}：{1}', [question, answers[q.id]]);
  return q.default ? tr('{0}：按默认处理（{1}）', [question, q.default]) : tr('{0}：按默认处理', [question]);
}

export function recordPlanDecisions(memory, run) {
  const seen = new Set(memory.entries().filter((e) => e.type === 'decision' && e.source.tasks?.includes('plan')).map((e) => e.origin + '\n' + e.text));
  const batch = [];
  function add(origin, text, reason, at, confirmed = false) {
    text = text.trim().slice(0, 300);
    const key = origin + '\n' + text;
    if (!text || seen.has(key)) return;
    seen.add(key);
    batch.push({ type: 'decision', origin, ...(confirmed ? { confirmedBy: 'user' } : {}), text, reason, at, source: { tasks: ['plan'] } });
  }
  const c = run.clarify;
  if (c?.resolvedAt != null) for (const q of c.questions) {
    const user = Object.hasOwn(c.answers, q.id);
    add(user ? 'user' : 'default', clarificationDecision(q, c.answers), user ? tr('规划前澄清中你的回答') : tr('规划前澄清按默认通过'), c.resolvedAt, user);
  }
  for (const assumption of run.assumptions || []) add('default', assumption, tr('规划时的默认假设'), Date.now(), false);
  if (run.dispute?.resolvedAt != null) {
    const sources = new Set(memory.entries().filter(e => e.type === 'decision').flatMap(e => e.source.tasks || []));
    for (const item of run.dispute.items) {
      const ref = run.id + '/dispute/' + item.id;
      if (sources.has(ref)) continue;
      const side = item.sides.find(s => s.memberId === item.choice);
      batch.push({ type: 'decision', origin: 'user', confirmedBy: 'user', text: tr('{0}：{1}', [item.topic, item.custom ?? side.view]),
        reason: side?.why || tr('互审分歧中你的裁决'), at: run.dispute.resolvedAt, source: { tasks: ['plan', ref] } });
    }
  }
  if (batch.length) memory.append(batch);
}

export { normalizeOrganizerResult };
