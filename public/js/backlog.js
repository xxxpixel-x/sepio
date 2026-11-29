import { enterPanel } from './files.js';
import { focusMemoryEntry } from './memory-view.js';
import { currentPanel, renderPanelBody, setPanelBadge, showPanel } from './rightbar.js';
import { register } from './slots.js';
import { runAction } from './tasks.js';
import { discussButton } from './threads.js';
import { $, $$, ICON, esc, load, state, store, toast, tr } from './util.js';

const seenKey = sp => 'rt:backlog-seen:' + sp.id;
let pendingFocus;
const label = {
  next: tr('已排进下一轮'), now: tr('已加进这一轮'), dropped: tr('不做'), done: tr('已做进轮次'),
};

function sourceText(item) {
  if (item.source === 'user') return tr('你说的');
  if (item.source === 'discussion') return tr('讨论结论');
  if (item.source === 'schedule') return tr('定时优化');
  if (item.source === 'chat') return tr('聊天空间转入');
  if (item.source === 'member') return [tr('成员发现'), item.ref?.taskId, item.ref?.memberName].filter(Boolean).join(' · ');
  return item.source;
}

function row(item, sp, checked) {
  const id = esc(item.id), open = item.status === 'open', edit = (open || item.status === 'next') && !sp.archived;
  const round = item.roundId && sp.runs?.findIndex(r => r.id === item.roundId);
  const info = [sourceText(item), label[item.status], round >= 0 && tr('第 {0} 轮', [round + 1])].filter(Boolean).join(' · ');
  const discuss = discussButton('ideaId', item.id);
  const actions = (edit ? `<button type="button" class="btn sm" data-idea="next" ${open ? '' : 'disabled'}>${tr('下一轮做')}</button>
      <button type="button" class="btn sm" data-idea="now" ${sp.run?.closed ? 'disabled' : ''}>${tr('加进这一轮')}</button>
      <button type="button" class="btn sm ghost" data-idea="drop">${tr('不做')}</button>` : '') + discuss;
  return `<article class="idea-row" data-idea-id="${id}" tabindex="-1">
    <label>${edit && open ? `<input type="checkbox" data-idea-check value="${id}" ${checked.has(item.id) ? 'checked' : ''}>` : ''}<span>${esc(item.text)}</span></label>
    <small class="hint">${esc(info)}</small>
    ${actions ? `<div class="idea-actions">${actions}</div>` : ''}</article>`;
}

const selected = root => $$('[data-idea-check]:checked', root).map(el => el.value);
function updateSelection(root) {
  const btn = $('[data-idea="batch"]', root);
  if (!btn) return;
  const count = selected(root).length;
  btn.hidden = !count;
  btn.textContent = tr('下一轮做（{0}）', [count]);
}

function render(body, { space: sp }) {
  enterPanel('backlog');
  const items = sp.backlog || [];
  const key = [sp.id, sp.run?.id, sp.archived].join('/');
  let root = $('[data-backlog]', body);
  if (root?.dataset.backlog !== key) {
    body.innerHTML = `<div class="idea-panel" data-backlog="${esc(key)}" data-round="${esc(sp.run?.id)}">
      ${sp.archived ? '' : `<form class="idea-add"><input aria-label="${tr('待议事项')}" placeholder="${tr('写一条待议事项')}" required>
        <button class="icon-btn" type="submit" aria-label="${tr('添加待议项')}" title="${tr('添加待议项')}">${ICON.plus}</button></form>
        <button type="button" class="btn sm" data-idea="batch" hidden></button>`}
      <div data-idea-list></div><details data-handled><summary></summary><div></div></details></div>`;
    root = $('[data-backlog]', body);
  }
  const checked = new Set(selected(root));
  const open = items.filter(i => i.status === 'open'), handled = items.filter(i => i.status !== 'open');
  $('[data-idea-list]', root).innerHTML = open.length ? open.map(i => row(i, sp, checked)).join('') : `<p class="hint">${tr('暂无待议事项')}</p>`;
  const details = $('[data-handled]', root);
  details.hidden = !handled.length;
  $('summary', details).textContent = tr('已处理（{0}）', [handled.length]);
  $('div', details).innerHTML = handled.map(i => row(i, sp, checked)).join('');
  updateSelection(root);
  store(seenKey(sp), items.map(i => i.id));
  setPanelBadge('backlog', null);
  if (pendingFocus?.spaceId === sp.id) {
    const card = $(`[data-idea-id="${CSS.escape(pendingFocus.id)}"]`, root);
    if (card) {
      const group = card.closest('details');
      if (group) group.open = true;
      card.focus({ preventScroll: true });
      card.scrollIntoView({ block: 'nearest' });
      pendingFocus = null;
    }
  }
}
register('panels', { id: 'backlog', label: tr('待议'), icon: ICON.task, order: 31, when: ctx => ctx.space?.kind === 'task', render,
  dispose() { pendingFocus = null; } });

export function refreshBacklog(sp, changed = false) {
  if (sp?.kind !== 'task') return;
  if (currentPanel() === 'backlog') {
    if (changed) renderPanelBody();
  } else {
    const seen = new Set(load(seenKey(sp)) || []);
    setPanelBadge('backlog', (sp.backlog || []).some(i => !seen.has(i.id)) ? 'dot' : null);
  }
}

function focusIdea(id) {
  pendingFocus = { spaceId: state.space.id, id };
  if (!showPanel('backlog')) pendingFocus = null;
}

$('#messages').addEventListener('click', event => {
  const idea = event.target.closest('[data-open-idea]');
  if (idea) focusIdea(idea.dataset.openIdea);
  const memory = event.target.closest('[data-open-rejected]');
  if (memory) focusMemoryEntry(memory.dataset.openRejected);
});
$('#filesBody').addEventListener('change', event => {
  if (currentPanel() !== 'backlog') return;
  if (event.target.matches('[data-idea-check]')) updateSelection(event.target.closest('[data-backlog]'));
});
$('#filesBody').addEventListener('submit', async event => {
  if (currentPanel() !== 'backlog') return;
  const form = event.target.closest('.idea-add');
  if (!form) return;
  event.preventDefault();
  const input = $('input', form), text = input.value.trim();
  if (!text) return;
  const sp = state.space, roundId = form.closest('[data-backlog]').dataset.round;
  try {
    const item = await runAction('idea-add', { roundId, text }, sp);
    if (state.space?.id !== sp.id || state.space.run?.id !== roundId || currentPanel() !== 'backlog') return;
    if (input.value.trim() === text) input.value = '';
    if (item.type === 'rejected') focusMemoryEntry(item.id);
    else focusIdea(item.id);
  } catch (e) { toast(e.message, 'error'); }
});
$('#filesBody').addEventListener('click', async event => {
  if (currentPanel() !== 'backlog') return;
  const btn = event.target.closest('[data-idea]');
  if (!btn) return;
  const root = btn.closest('[data-backlog]'), roundId = root.dataset.round;
  const act = btn.dataset.idea, id = btn.closest('[data-idea-id]')?.dataset.ideaId;
  btn.disabled = true;
  try {
    if (act === 'drop') await runAction('idea-drop', { roundId, id });
    else await runAction(act === 'now' ? 'idea-now' : 'idea-next', { roundId, ids: act === 'batch' ? selected(root) : [id] });
  } catch (e) { toast(e.message, 'error'); }
  finally { btn.disabled = false; }
});
