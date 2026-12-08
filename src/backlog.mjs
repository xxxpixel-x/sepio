import { randomUUID } from 'node:crypto';
import { t as tr } from './i18n.mjs';

const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]/gu, '');
const chatOrigin = item => item.nextFrom || (item.source === 'chat' ? item.ref?.spaceId
  : item.alsoFrom?.source === 'chat' ? item.alsoFrom.ref?.spaceId : undefined);
function pairs(text) {
  const chars = [...text];
  return chars.slice(1).map((c, i) => chars[i] + c);
}

function similar(a, b) {
  if (a === b) return true;
  const left = pairs(a), right = pairs(b);
  const shortest = Math.min(left.length, right.length);
  const threshold = 0.84 * (left.length + right.length);
  if (shortest < 3 || 2 * shortest < threshold) return false;
  const counts = new Map();
  for (const pair of left) counts.set(pair, (counts.get(pair) || 0) + 1);
  let matches = 0;
  for (const pair of right) {
    const n = counts.get(pair);
    if (n) { matches++; counts.set(pair, n - 1); }
  }
  return 2 * matches >= threshold;
}

export function createBacklog(host) {
  const list = () => host.items;
  const find = id => list().find(item => item.id === id);
  let proposing;

  function add({ text, source, ref }) {
    text = typeof text === 'string' ? text.trim() : '';
    if (!text || !source) throw new Error(tr('请写下待议事项'));
    const key = normalize(text) || text;
    const matches = item => similar(key, normalize(item.text) || item.text);
    const existing = list().find(item => (source === 'schedule' || item.status === 'open' || item.status === 'next' ||
      (item.status === 'now' && !host.closed && item.roundId === host.roundId)) && matches(item));
    if (existing) {
      if (source === 'schedule') return existing;
      // 原始点子可能被改判；聊天转交还须保留选中的消息和总结去向。
      const keepChatRef = source === 'chat' && existing.source !== 'chat';
      if (!existing.alsoFrom && (keepChatRef || (existing.ref?.messageId && !ref?.messageId))) {
        existing.alsoFrom = { source, ref };
        host.changed();
      }
      return existing;
    }
    const rejected = host.rejected().find(matches);
    if (rejected) return find(rejected.source.ideaId) || rejected;
    const item = { id: randomUUID(), text, source, status: 'open', createdAt: Date.now(), ...(ref && { ref }) };
    list().push(item);
    host.changed();
    return item;
  }

  function pendingItems(ids) {
    if (!Array.isArray(ids) || !ids.length) throw new Error(tr('请选择待议项'));
    return [...new Set(ids)].map(id => {
      const item = find(id);
      if (!item || !['open', 'next'].includes(item.status)) throw new Error(tr('待议项已变更，请重新选择'));
      return item;
    });
  }

  // 已有卡片按轮次和条目占位。整理期间追加的选择在同一队列中继续处理。
  function proposeQueued() {
    if (!host.idle || proposing) return proposing;
    const pending = () => {
      const included = new Set(host.proposals().flatMap(p => p.decision.ideaIds || []));
      return list().filter(i => i.status === 'next' && !included.has(i.id));
    };
    const first = pending();
    if (!first.length) return;
    const roundId = host.roundId;
    proposing = host.track((async () => {
      for (let queued = first; queued.length && host.idle && host.roundId === roundId; queued = pending()) {
        // 各聊天空间单独出卡，确认时能确定总结应发回哪里。
        const sourceId = chatOrigin(queued[0]);
        const items = queued.filter(i => chatOrigin(i) === sourceId);
        let goal;
        if (!sourceId || items.length > 1) {
          try { goal = await host.draftGoal(items); }
          catch { /* 协调者暂时不可用时，卡片保留用户选择的原文。 */ }
        }
        if (!host.idle || host.roundId !== roundId) break;
        if (items.some(i => i.status !== 'next' || !list().includes(i) || chatOrigin(i) !== sourceId)) continue;
        host.propose(goal || items.map(i => i.text).join('\n'), items.map(i => i.id), sourceId);
      }
    })().finally(() => { proposing = null; }));
    return proposing;
  }

  async function accept(ids, when) {
    const items = pendingItems(ids);
    if (when === 'next') {
      for (const item of items) item.status = 'next';
      host.changed();
      await proposeQueued();
    } else if (when === 'now') {
      if (host.closed) throw new Error(tr('空闲时不能加进这一轮'));
      host.changeNow(items);
    } else throw new Error(tr('请选择待议项的处理方式'));
    return items;
  }

  async function transfer({ text, ref, when }) {
    if (!['backlog', 'next'].includes(when)) throw new Error(tr('请选择待议项的处理方式'));
    const item = add({ text, source: 'chat', ref });
    if (when === 'next' && ['open', 'next'].includes(item.status)) {
      const origin = chatOrigin(item);
      if (origin !== ref.spaceId && (item.status === 'open' || !origin)) item.nextFrom = ref.spaceId;
      for (const card of host.proposals()) {
        if (card.decision.ideaIds?.includes(item.id) && card.decision.source?.spaceId !== chatOrigin(item)) host.withdrawProposal(card);
      }
      await accept([item.id], 'next');
    }
    return item;
  }

  function markNow(msg) {
    const items = msg.ideaIds.map(find).filter(i => i && ['open', 'next'].includes(i.status));
    if (!items.length) return;
    msg.nextIdeaIds = items.filter(i => i.status === 'next').map(i => i.id);
    for (const item of items) Object.assign(item, { status: 'now', roundId: host.roundId, nowMessageId: msg.id });
    host.changed();
  }

  function reopenNow(msg) {
    const items = list().filter(i => i.status === 'now' && i.nowMessageId === msg.id);
    for (const item of items) {
      item.status = msg.nextIdeaIds?.includes(item.id) ? 'next' : 'open';
      delete item.roundId;
      delete item.nowMessageId;
    }
    if (items.length) host.changed();
  }

  function invalidateProposal(id) {
    for (const card of host.proposals()) {
      if (card.decision.ideaIds?.includes(id)) host.withdrawProposal(card);
    }
  }

  async function drop(id) {
    const [item] = pendingItems([id]);
    host.recordDropped(item);
    item.status = 'dropped';
    invalidateProposal(id);
    host.changed();
    await proposeQueued();
    return item;
  }

  // 去重命中的其他出处、已采纳及亲手否决的决定不属于这张卡。
  function withdraw(id, messageId) {
    const item = find(id);
    if (!item || !['open', 'next'].includes(item.status) || item.ref?.messageId !== messageId) return;
    const other = host.otherIdeaMessage(id, messageId);
    if (item.alsoFrom) {
      Object.assign(item, item.alsoFrom);
      delete item.alsoFrom;
    } else if (other) item.ref = { roundId: other.roundId, messageId: other.id, seq: other.seq };
    else {
      list().splice(list().indexOf(item), 1);
      invalidateProposal(id);
    }
    host.changed();
    proposeQueued();
  }

  function started(ids, roundId) {
    for (const id of ids || []) {
      const item = find(id);
      if (item?.status === 'next') Object.assign(item, { status: 'done', roundId });
    }
  }

  function idle() {
    if (!host.idle) return;
    const finished = list().filter(i => i.status === 'now' && i.roundId === host.roundId && host.completed);
    for (const item of finished) {
      item.status = 'done';
      delete item.nowMessageId;
    }
    if (finished.length) host.changed();
    return proposeQueued();
  }

  function restore() {
    if (!list().length) return;
    // 否决写入记忆与清单分属两个存储；按稳定的来源 ID 补完中断的写入。
    for (const entry of host.rejected()) {
      const item = find(entry.source.ideaId);
      if (item && item.status !== 'dropped') {
        item.status = 'dropped';
        invalidateProposal(item.id);
        host.changed();
      }
    }
    for (const item of list().filter(i => i.status === 'now' && i.roundId === host.roundId)) {
      const { request, applied } = host.nowDecision(item.nowMessageId);
      if (!applied) reopenNow(request || { id: item.nowMessageId });
    }
    return idle();
  }

  return { list, status: id => find(id)?.status, add, accept, transfer, drop, withdraw, started, idle, restore, markNow, reopenNow };
}
