import { chatPlaceholder, messageHtml, sendOnEnter } from './chat.js';
import { showModal } from './engines.js';
import { enterPanel } from './files.js';
import { currentPanel, renderPanelBody, showPanel } from './rightbar.js';
import { register } from './slots.js';
import { runAction } from './tasks.js';
import { $, $$, ICON, api, esc, plainPreview, state, toast, tr } from './util.js';

const selected = new Map();
const drafts = new Map();
const lookup = (sp, id) => sp.threads?.find(t => t.id === id);
const membersOf = (sp, thread) => thread.memberIds.map(id => sp.members.find(m => m.id === id)).filter(Boolean);
const memberNames = (sp, thread) => thread.memberIds.map(id => sp.members.find(m => m.id === id)?.name
  || thread.messages.find(m => m.memberId === id)?.name || tr('（已移除）')).join(tr('、'));

export function discussButton(key, id, roundId) {
  if (state.space?.kind !== 'task' || state.space.archived) return '';
  return `<button type="button" class="btn sm ghost" data-discuss="${key}" data-ref-id="${esc(id)}" data-ref-round="${esc(roundId || '')}">${tr('聊一聊')}</button>`;
}

const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });
function preview(thread) {
  const m = thread.messages.findLast(m => m.text?.trim() && !m.passed);
  const line = plainPreview(m?.text || '');
  return line ? sentences.segment(line).containing(line.length - 1).segment.trim().slice(0, 160) : '';
}

function cardBody(sp, thread) {
  const last = preview(thread);
  const mark = thread.status === 'open' && !sp.archived ? `<i class="thread-dot" title="${tr('进行中')}" aria-label="${tr('进行中')}"></i>` : '';
  return `<button type="button" class="thread-card" data-open-thread="${esc(thread.id)}">
    <span class="thread-title">${ICON.chat}<b>${esc(thread.title)}</b>${mark}</span>
    <span class="thread-preview" ${last ? '' : 'hidden'}>${esc(last)}</span>
    <small class="hint">${esc(memberNames(sp, thread))}</small></button>`;
}

export function threadCardHtml(m) {
  const t = lookup(state.space, m.threadId);
  return `<div class="msg" id="m-${esc(m.id)}" data-thread-card="${esc(m.threadId)}" data-seq="${esc(m.seq)}">${t ? cardBody(state.space, t) : ''}</div>`;
}

function selectThread(id) {
  selected.set(state.space.id, id);
  showPanel('threads');
}

function openDialog(sp, ref) {
  const round = sp.runs?.find(r => r.id === ref.roundId);
  const title = ref.ideaId ? sp.backlog.find(i => i.id === ref.ideaId)?.text : ref.taskId
    ? round?.tasks.find(t => t.id === ref.taskId)?.title : tr('总结') + ' · ' + (round?.objective || '');
  const defaults = new Set(sp.defaultThreadMemberIds);
  const dlg = showModal(`<form class="modal-inner narrow"><div class="modal-head"><h3>${tr('开讨论串')}</h3></div>
    <div class="modal-body"><label class="field">${tr('标题')}<input name="title" maxlength="100" value="${esc((title || '').split('\n')[0].slice(0, 100))}" required></label>
    <fieldset class="thread-members"><legend>${tr('参与成员')}</legend>${sp.members.map(m => `<label class="check-row">
      <input type="checkbox" name="participant" value="${esc(m.id)}" ${defaults.has(m.id) ? 'checked' : ''}>${esc(m.name)}</label>`).join('')}</fieldset></div>
    <div class="modal-foot"><button type="button" class="btn" data-cancel>${tr('取消')}</button><button class="btn primary" type="submit">${tr('开讨论串')}</button></div></form>`);
  const form = $('form', dlg), submit = $('[type="submit"]', dlg);
  const ids = () => $$('[name="participant"]:checked', form).map(el => el.value);
  form.onchange = () => { submit.disabled = !ids().length; };
  form.onchange();
  $('[data-cancel]', dlg).onclick = () => dlg.close();
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      const thread = await runAction('thread-open', { title: form.elements.title.value, memberIds: ids(), ref }, sp);
      dlg.close();
      if (state.space?.id === sp.id) {
        if (!lookup(state.space, thread.id)) (state.space.threads ||= []).push(thread);
        selectThread(thread.id);
      }
    } catch (err) { toast(err.message, 'error'); submit.disabled = false; }
  };
}

function editConclusions(sp, thread) {
  const { ideas, id: draftId } = thread.draft;
  const dlg = showModal(`<form class="modal-inner narrow"><div class="modal-head"><h3>${tr('确认讨论结论')}</h3></div>
    <div class="modal-body">${ideas.map(s => `<div class="thread-idea"><textarea aria-label="${tr('待议事项')}" rows="2" maxlength="4000" required>${esc(s)}</textarea>
      <button class="icon-btn" type="button" data-remove title="${tr('删除')}" aria-label="${tr('删除')}">${ICON.close}</button></div>`).join('')}</div>
    <div class="modal-foot"><button class="btn" type="button" data-cancel>${tr('取消')}</button>
      ${sp.run?.closed ? '' : `<button class="btn" type="submit" value="now">${tr('加进这一轮')}</button>`}
      <button class="btn primary" type="submit" value="backlog">${tr('加入待议清单')}</button></div></form>`);
  const form = $('form', dlg);
  $('[data-cancel]', dlg).onclick = () => dlg.close();
  form.onclick = e => {
    const btn = e.target.closest('[data-remove]');
    if (btn) {
      btn.closest('.thread-idea').remove();
      if (!$('textarea', form)) for (const b of $$('[type="submit"]', form)) b.disabled = true;
    }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    const edited = $$('textarea', form).map(el => el.value.trim());
    if (!edited.length || edited.some(s => !s)) return;
    const buttons = $$('button', form);
    for (const b of buttons) b.disabled = true;
    try {
      await runAction('thread-confirm', { id: thread.id, draftId, ideas: edited, when: event.submitter?.value || 'backlog' }, sp);
      dlg.close();
    } catch (err) { toast(err.message, 'error'); for (const b of buttons) b.disabled = false; }
  };
}

function composer(thread, sp) {
  const members = membersOf(sp, thread), draft = drafts.get(thread.id) || {};
  return `<form class="thread-input"><textarea name="text" rows="2" maxlength="20000" placeholder="${esc(chatPlaceholder(members.length === 1))}" aria-label="${tr('讨论消息')}">${esc(draft.text || '')}</textarea>
    <div class="idea-actions">${members.length > 1 ? `<select name="only" aria-label="${tr('发言对象')}"><option value="">${tr('所有参与者')}</option>
      ${members.map(m => `<option value="${esc(m.id)}" ${draft.only === m.id ? 'selected' : ''}>${tr('只问 {0}', [esc(m.name)])}</option>`).join('')}</select>` : ''}
      <button type="submit" class="btn sm primary">${tr('发送')}</button><button type="button" class="btn sm" data-thread-stop>${tr('停止')}</button></div></form>
    <div class="thread-actions"><label class="field">${tr('整理人')}<select data-writer>${sp.members.map(m => `<option value="${esc(m.id)}" ${m.id === sp.taskSettings.coordinatorId ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select></label>
      <div class="idea-actions"><button type="button" class="btn sm" data-conclude></button>
      <button type="button" class="btn sm ghost" data-thread-close>${tr('关闭讨论')}</button></div></div>`;
}

function drawLog(log, thread, messageId) {
  const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 100;
  const m = messageId && thread.messages.find(m => m.id === messageId);
  const el = m && $('#m-' + CSS.escape(m.id), log);
  if (el) el.outerHTML = messageHtml(m);
  else if (m) log.insertAdjacentHTML('beforeend', messageHtml(m));
  else log.innerHTML = thread.messages.map(messageHtml).join('');
  if (stick) log.scrollTop = log.scrollHeight;
}

function render(body, { space: sp }) {
  enterPanel('threads');
  const threads = sp.threads || [];
  let root = $('[data-threads]', body);
  if (root?.dataset.threads !== sp.id) {
    body.innerHTML = `<div class="thread-panel" data-threads="${esc(sp.id)}"><nav aria-label="${tr('讨论串')}"></nav><section data-thread-detail></section></div>`;
    root = $('[data-threads]', body);
  }
  const open = threads.filter(t => t.status === 'open'), closed = threads.filter(t => t.status === 'closed');
  const active = lookup(sp, selected.get(sp.id)) || open.at(-1);
  if (active) selected.set(sp.id, active.id);
  const nav = $('nav', root), expanded = $('details', nav)?.open;
  const showNav = open.length > 1 || closed.length > 0;
  nav.hidden = !showNav;
  const row = t => `<button type="button" class="btn sm ${t.id === active?.id ? 'on' : 'ghost'}" data-open-thread="${esc(t.id)}" aria-pressed="${t.id === active?.id}">${esc(t.title)}</button>`;
  nav.innerHTML = showNav ? open.slice().reverse().map(row).join('') + (closed.length ? `<details ${expanded ? 'open' : ''}><summary>${tr('已关闭（{0}）', [closed.length])}</summary>${closed.slice().reverse().map(row).join('')}</details>` : '') : '';
  const detail = $('[data-thread-detail]', root);
  if (!active) {
    delete detail.dataset.key;
    detail.innerHTML = threads.length ? '' : `<p class="hint">${tr('暂无讨论串')}</p>`;
    return;
  }
  const writable = !sp.archived && active.status === 'open';
  const key = [active.id, writable, ...sp.members.map(m => m.id + m.name), sp.taskSettings?.coordinatorId].join('/');
  if (detail.dataset.key !== key) {
    detail.dataset.key = key;
    detail.dataset.threadId = active.id;
    detail.innerHTML = `<h3>${esc(active.title)}</h3><small class="hint">${esc(memberNames(sp, active))}</small>
      ${active.ref?.text ? `<details class="thread-reference"><summary>${tr('引用内容')}</summary><div class="spec">${esc(active.ref.text)}</div></details>` : ''}
      <div class="thread-log" aria-label="${tr('讨论消息')}"></div>${writable ? composer(active, sp) : ''}`;
  }
  drawLog($('.thread-log', detail), active);
  if (!writable) return;
  const form = $('.thread-input', detail);
  form.elements.text.disabled = !!active.concluding;
  $('[type="submit"]', form).disabled = !!active.concluding || !!drafts.get(active.id)?.sending || !membersOf(sp, active).length;
  $('[data-thread-stop]', form).hidden = !active.running;
  const conclude = $('[data-conclude]', detail);
  conclude.textContent = active.concluding ? tr('正在整理结论') : active.draft ? tr('确认讨论结论') : tr('整理结论');
  conclude.disabled = active.running || !active.messages.some(m => m.text?.trim());
}
register('panels', { id: 'threads', label: tr('讨论串'), icon: ICON.chat, order: 32, when: ctx => ctx.space?.kind === 'task', render });

export function onThreadEvent(sp, { threadId, event: ev }) {
  let thread = lookup(sp, threadId);
  if (ev.type === 'update') {
    if (thread) Object.assign(thread, { draft: null }, ev.thread);
    else { thread = ev.thread; (sp.threads ||= []).push(thread); }
  }
  if (!thread) return;
  let messageId;
  if (ev.type === 'message' || ev.type === 'message_done') {
    const i = thread.messages.findIndex(m => m.id === ev.message.id);
    if (i < 0) thread.messages.push(ev.message); else thread.messages[i] = ev.message;
    if (ev.message.kind === 'user') delete thread.draft;
    messageId = ev.message.id;
  } else if (ev.type === 'delta' || ev.type === 'activity') {
    const m = thread.messages.find(m => m.id === ev.id);
    if (!m) return;
    if (ev.type === 'delta') m.text += ev.text; else (m.activities ||= []).push(ev.activity);
    messageId = ev.id;
  } else if (ev.type === 'state') {
    Object.assign(thread, { running: ev.running, speaking: ev.speaking, queue: ev.queue, concluding: ev.concluding || null });
  } else if (ev.type !== 'update') return;
  sp.running = sp.threads.some(t => t.running);
  const card = $(`[data-thread-card="${CSS.escape(threadId)}"]`);
  if (card && ev.type === 'update') card.innerHTML = cardBody(sp, thread);
  else if (card && messageId) {
    const last = $('.thread-preview', card);
    if (last) { last.textContent = preview(thread); last.hidden = !last.textContent; }
  }
  if (currentPanel() !== 'threads') return;
  if (!messageId) { renderPanelBody(); return; }
  const log = $(`[data-thread-id="${CSS.escape(threadId)}"] .thread-log`);
  if (log) drawLog(log, thread, messageId);
}

for (const root of [$('#messages'), $('#filesBody')]) root.addEventListener('click', e => {
  const open = e.target.closest('[data-open-thread]');
  if (open) { selectThread(open.dataset.openThread); return; }
  const from = e.target.closest('[data-discuss]');
  if (from && !state.space.archived) {
    const { discuss, refId, refRound } = from.dataset;
    openDialog(state.space, { [discuss]: refId, ...(refRound && { roundId: refRound }) });
  }
});

const body = $('#filesBody');
const draftOf = id => {
  if (!drafts.has(id)) drafts.set(id, {});
  return drafts.get(id);
};
body.addEventListener('input', e => {
  const form = e.target.closest('.thread-input');
  if (form) Object.assign(draftOf(form.closest('[data-thread-id]').dataset.threadId), { text: form.elements.text.value, only: form.elements.only?.value });
});
body.addEventListener('keydown', e => {
  const form = e.target.closest('.thread-input');
  if (form && e.target === form.elements.text) sendOnEnter(e, () => form.requestSubmit());
});
body.addEventListener('submit', async e => {
  const form = e.target.closest('.thread-input');
  if (!form) return;
  e.preventDefault();
  const id = form.closest('[data-thread-id]').dataset.threadId, draft = draftOf(id);
  const sp = state.space, text = form.elements.text.value.trim(), only = form.elements.only?.value;
  if (!text || draft.sending || form.elements.text.disabled) return;
  draft.sending = true;
  $('[type="submit"]', form).disabled = true;
  try {
    await runAction('thread-message', { id, text, only: only || null }, sp);
    if ((draft.text || '').trim() === text) draft.text = '';
    if (draft.only === only) draft.only = '';
    const live = $(`[data-thread-id="${CSS.escape(id)}"] .thread-input`);
    if (live) {
      live.elements.text.value = draft.text || '';
      if (live.elements.only) live.elements.only.value = draft.only || '';
    }
  } catch (err) { toast(err.message, 'error'); }
  finally {
    draft.sending = false;
    if (state.space?.id === sp.id && currentPanel() === 'threads') renderPanelBody();
  }
});
body.addEventListener('click', async e => {
  const btn = e.target.closest('[data-thread-stop], [data-thread-close], [data-conclude]');
  if (!btn) return;
  const detail = btn.closest('[data-thread-id]'), id = detail.dataset.threadId, sp = state.space;
  btn.disabled = true;
  try {
    if (btn.hasAttribute('data-thread-stop')) await runAction('thread-stop', { id }, sp);
    else if (btn.hasAttribute('data-thread-close')) await runAction('thread-close', { id }, sp);
    else {
      let thread = lookup(sp, id);
      if (!thread.draft) {
        await runAction('thread-conclude', { id, memberId: $('[data-writer]', detail).value }, sp);
        if (state.space?.id !== sp.id || currentPanel() !== 'threads' || !detail.isConnected || detail.dataset.threadId !== id) return;
        thread = lookup(state.space, id);
        if (!thread?.draft) thread = lookup(await api('/api/spaces/' + sp.id), id);
      }
      if (thread?.draft && thread.status === 'open' && state.space?.id === sp.id && !state.space.archived
          && currentPanel() === 'threads' && detail.isConnected && detail.dataset.threadId === id) editConclusions(sp, thread);
    }
  } catch (err) { toast(err.message, 'error'); }
  finally {
    btn.disabled = false;
    if (state.space?.id === sp.id && currentPanel() === 'threads') renderPanelBody();
  }
});
