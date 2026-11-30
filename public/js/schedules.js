import { closeCalendar, openCalendar } from './controls.js';
import { register } from './slots.js';
import { $, $$, ICON, api, clock, confirmDialog, emptyHtml, esc, getLanguage, spaceAccessOptions, state, toast, tr } from './util.js';

const schedulesUrl = '/api/schedules';
const weekdays = [[1, '一'], [2, '二'], [3, '三'], [4, '四'], [5, '五'], [6, '六'], [0, '日']];

function dateTime(at, shortToday = false) {
  const date = new Date(at);
  if (shortToday && date.toDateString() === new Date().toDateString()) return clock(at);
  return date.toLocaleString(getLanguage(), {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
}

function ruleText(rule) {
  if (rule.type === 'once') return dateTime(rule.at);
  if (rule.type === 'interval') return rule.minutes % 60 === 0
    ? tr('每隔 {0} 小时', [rule.minutes / 60]) : tr('每隔 {0} 分钟', [rule.minutes]);
  if (rule.days.length === 7) return tr('每天 {0}', [rule.time]);
  const days = weekdays.filter(([day]) => rule.days.includes(day)).map(([, label]) => tr(label));
  return tr('周{0} {1}', [days.join(tr('、')), rule.time]);
}

function actionText(action, spaces) {
  if (action.type === 'message') return tr('发消息：{0}', [action.text]);
  if (action.type === 'propose') return tr('定时优化 · {0}', [spaces.get(action.spaceId)?.title || tr('已删除的空间')]);
  return tr('新建任务空间：{0}', [action.template.goal?.trim().split(/\r?\n/)[0] || '']);
}

function scheduleRow(schedule, spaces, { owner, disabled = false, expanded }) {
  const time = ruleText(schedule.rule);
  const reason = schedule.unavailableReason;
  const next = reason ? tr(reason === 'space_deleted' ? '目标空间已删除' : '空间已归档') : schedule.enabled && schedule.nextAt != null && tr('下次 {0}', [dateTime(schedule.nextAt, true)]);
  const summary = [owner, actionText(schedule.action, spaces)].filter(Boolean).join(' · ');
  return `<div class="schedule-row" data-schedule="${esc(schedule.id)}">
    <button type="button" class="schedule-open"${disabled ? ' disabled' : ''}
      ${expanded === undefined ? '' : `aria-expanded="${esc(expanded)}"`}>
      <span class="schedule-time">${esc(time)}</span>
      <span class="schedule-meta"><span class="schedule-clip" title="${esc(summary)}">${esc(summary)}</span>
        ${next ? `<span class="schedule-next"> · ${esc(next)}</span>` : ''}</span>
    </button>
    <label class="switch"><input type="checkbox" role="switch" data-toggle="${esc(schedule.id)}"
      aria-label="${esc(tr('启用定时任务：{0}', [time]))}"${schedule.enabled && !reason ? ' checked' : ''}${disabled || reason ? ' disabled' : ''}><i aria-hidden="true"></i></label>
  </div>`;
}

// 只接收当前视图的最新响应，切走标签后保留草稿。
function watchList(el, read, draw, watchSpaces = false) {
  let source = null;
  let version = 0;
  const pending = new Map();
  async function refresh() {
    if (!source) return;
    const request = ++version;
    try {
      const data = await read();
      if (request !== version) return;
      draw(data);
      for (const box of $$('[data-toggle]', el)) {
        if (!pending.has(box.dataset.toggle)) continue;
        box.checked = pending.get(box.dataset.toggle);
        box.disabled = true;
      }
    } catch (e) { if (request === version) toast(e.message, 'error'); }
  }
  function stop() {
    source?.close();
    source = null;
    version++;
  }
  function sync() {
    if (el.hidden) { stop(); return; }
    if (source) return;
    source = new EventSource('/api/events');
    source.onerror = () => { if (source) source.onopen = refresh; };
    source.onmessage = (event) => {
      const { type } = JSON.parse(event.data);
      if (type === 'schedules' || (watchSpaces && type === 'spaces')) refresh();
    };
    refresh();
  }
  el.onchange = async ({ target: box }) => {
    const id = box.dataset.toggle;
    if (!id) return;
    if (pending.has(id)) {
      box.checked = pending.get(id);
      box.disabled = true;
      return;
    }
    let enabled = box.checked;
    pending.set(id, enabled);
    box.disabled = true;
    try {
      await api(`${schedulesUrl}/${id}`, { method: 'PATCH', body: { enabled } });
    } catch (e) {
      enabled = !enabled;
      toast(e.message, 'error');
    } finally {
      pending.delete(id);
      // 推送可能已替换最初点击的开关。
      const current = $$('[data-toggle]', el).find((input) => input.dataset.toggle === id);
      if (current) {
        current.checked = enabled;
        current.disabled = $('.schedule-open', current.closest('.schedule-row')).disabled;
      }
      await refresh();
    }
  };
  const observer = new MutationObserver(sync);
  observer.observe(el, { attributes: true, attributeFilter: ['hidden'] });
  sync();
  return { refresh, dispose() { observer.disconnect(); stop(); el.onchange = null; } };
}

function spaceTemplate(space) {
  const run = space.taskSettings || space.run;
  return {
    title: space.title,
    members: space.members.map(({ engine, source, name, model, effort, persona, color, id, roleId, roleCustomized, skills, mcp }) =>
      ({ engine, source, name, model, effort, persona, color, id, roleId, roleCustomized, skills, mcp })),
    coordinatorId: run ? run.coordinatorId : space.members[0]?.id,
    workspace: { type: 'folder', path: space.workspacePath },
    access: space.access,
    autonomy: run?.autonomy || 'key', checks: run?.checks || [], maxFixes: run?.maxFixes ?? 3,
    reviewPlan: run ? run.discuss !== false : true,
    maxParallel: run?.maxParallel || 3,
  };
}

function segment(name, label, choices) {
  return `<div class="seg" role="group" aria-label="${esc(tr(label))}">
    ${choices.map(([value, text]) => `<button type="button" class="seg-btn" data-segment="${esc(name)}"
      value="${esc(value)}">${esc(tr(text))}</button>`).join('')}</div>`;
}

function localInputTime(date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function createEditor(space, schedule, close, saved, spaces) {
  const rule = schedule?.rule;
  const action = schedule?.action;
  const taskOnly = space.kind === 'task';
  const template = action?.template || spaceTemplate(space);
  const { choices, access } = spaceAccessOptions(template.access, 'task');
  const selected = {
    rule: rule?.type || 'once',
    action: action?.type || (taskOnly ? 'task' : 'message'),
    plan: template.autonomy || (template.autoApprove === false ? 'step' : 'key'),
  };
  const days = new Set(rule?.days || weekdays.map(([day]) => day));
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  const once = localInputTime(rule?.type === 'once' ? new Date(rule.at) : tomorrow);
  const minutes = rule?.minutes || 60;
  const hours = minutes % 60 === 0;
  const members = (template.members || []).map((member) => member.name).join(tr('、'));
  const folder = template.workspace?.path?.split(/[\\/]/).filter(Boolean).pop();
  const hint = [members, folder].filter(Boolean).join(' · ');
  const targets = [...spaces.values()].filter(s => s.kind === 'task' && !s.archived);
  const targetId = action?.type === 'propose' ? action.spaceId : taskOnly ? space.id : targets[0]?.id;
  const actions = [...(taskOnly ? [] : [['message', '发一条消息']]), ['task', '新建任务空间'], ['propose', '找可以改进的地方']];
  const memberOptions = (target, id) => `<option value="">${esc(tr('验证成员（默认）'))}</option>` +
    (spaces.get(target)?.members || []).map(m => `<option value="${esc(m.id)}"${m.id === id ? ' selected' : ''}>${esc(m.name)}</option>`).join('');
  const pad2 = (n) => String(n).padStart(2, '0');
  const timeSelects = (prefix, hhmm) => {
    const [h = '09', m = '00'] = String(hhmm || '09:00').split(':');
    const hrs = Array.from({ length: 24 }, (_, i) => pad2(i));
    const mins = Array.from({ length: 60 }, (_, i) => pad2(i));
    return `<span class="time-pick"><select data-tp-h="${prefix}" aria-label="${esc(tr('时'))}">${hrs.map((v) => `<option value="${v}"${v === h ? ' selected' : ''}>${v}</option>`).join('')}</select><span class="tp-sep">:</span><select data-tp-m="${prefix}" aria-label="${esc(tr('分'))}">${mins.map((v) => `<option value="${v}"${v === m ? ' selected' : ''}>${v}</option>`).join('')}</select></span>`;
  };
  const [initOnceDate, initOnceTime] = once.split('T');
  let onceDate = initOnceDate;
  const weeklyTime = rule?.time || '09:00';
  const form = document.createElement('form');
  form.className = 'schedule-editor';
  form.noValidate = true;
  form.innerHTML = `<div class="field"><span class="label">${esc(tr('时间'))}</span>
    ${segment('rule', '时间', [['once', '一次'], ['weekly', '每周'], ['interval', '每隔']])}
    <div class="schedule-inputs" data-pane="once">
      <input type="hidden" name="at" value="${esc(once)}">
      <button type="button" class="date-pick" data-date-trigger aria-label="${esc(tr('选择日期'))}">${ICON.calendar}<span>${esc(onceDate)}</span></button>
      ${timeSelects('once', initOnceTime)}</div>
    <div class="schedule-inputs" data-pane="weekly">
      <div class="schedule-days">${weekdays.map(([day, label]) => `<button type="button" data-day="${esc(day)}"
        aria-label="${esc(tr('周{0}', [tr(label)]))}">${esc(tr(label))}</button>`).join('')}</div>
      <input type="hidden" name="time" value="${esc(weeklyTime)}">
      ${timeSelects('weekly', weeklyTime)}</div>
    <div class="schedule-inputs" data-pane="interval">
      <input type="number" name="amount" step="any" value="${esc(hours ? minutes / 60 : minutes)}" aria-label="${esc(tr('间隔'))}">
      <select name="unit" aria-label="${esc(tr('间隔单位'))}"><option value="1">${esc(tr('分钟'))}</option>
        <option value="60"${hours ? ' selected' : ''}>${esc(tr('小时'))}</option></select></div></div>
    <div class="field"><span class="label">${esc(tr('动作'))}</span>
      ${segment('action', '动作', actions)}
      <div data-pane="message"><label>${esc(tr('消息'))}<textarea name="message" rows="3" maxlength="8000" required>${esc(action?.text)}</textarea></label></div>
      <div data-pane="propose"><label>${esc(tr('目标任务空间'))}<select name="targetId">
        ${targets.some(s => s.id === targetId) ? '' : `<option value="">${esc(tr('请选择目标任务空间'))}</option>`}
        ${targets.map(s => `<option value="${esc(s.id)}"${s.id === targetId ? ' selected' : ''}>${esc(s.title)}</option>`).join('')}
      </select></label><label>${esc(tr('成员'))}<select name="memberId">${memberOptions(targetId, action?.memberId)}</select></label></div>
      <div data-pane="task"><label>${esc(tr('目标'))}<textarea name="goal" rows="3" required>${esc(template.goal ?? space.run?.objective)}</textarea></label>
        ${hint ? `<div class="hint schedule-clip" title="${esc(hint)}">${esc(hint)}</div>` : ''}
        <div class="hint">${esc(tr('AI 的权限'))} · ${esc(choices[access].desc)}</div>
        <div class="schedule-plan"><span>${esc(tr('自动化档位'))}</span>
          ${segment('plan', '自动化档位', [['auto', '全自动'], ['key', '关键点停'], ['step', '每步都停']])}</div></div></div>
    <div class="schedule-actions">${schedule ? `<button type="button" class="btn sm danger" data-remove>${esc(tr('删除'))}</button>` : ''}
      <span class="grow"></span><button type="button" class="btn sm" data-cancel>${esc(tr('取消'))}</button>
      <button type="submit" class="btn sm primary">${esc(tr('保存'))}</button></div>`;
  const fields = form.elements;
  function readRule() {
    if (selected.rule === 'weekly') {
      return days.size && fields.time.value ? { type: 'weekly', days: [...days], time: fields.time.value } : null;
    }
    if (selected.rule === 'interval') {
      const count = Number(fields.amount.value) * Number(fields.unit.value);
      if (!Number.isInteger(count) || count < 5 || count > 44640) return null;
      return { ...(rule?.type === 'interval' ? rule : {}), type: 'interval', minutes: count };
    }
    const at = rule?.type === 'once' && fields.at.value === once ? rule.at : new Date(fields.at.value).getTime();
    return Number.isFinite(at) ? { type: 'once', at } : null;
  }
  function sync() {
    for (const pane of $$('[data-pane]', form)) {
      pane.hidden = ![selected.rule, selected.action].includes(pane.dataset.pane);
    }
    for (const button of $$('[data-segment]', form)) {
      const on = selected[button.dataset.segment] === button.value;
      button.classList.toggle('on', on);
      button.setAttribute('aria-pressed', String(on));
    }
    for (const button of $$('[data-day]', form)) {
      button.setAttribute('aria-pressed', String(days.has(Number(button.dataset.day))));
    }
    validate();
  }
  function validate() {
    const validRule = readRule();
    fields.amount.setAttribute('aria-invalid', String(selected.rule === 'interval' && !validRule));
    const text = (selected.action === 'task' ? fields.goal : fields.message).value.trim();
    const validAction = selected.action === 'propose' ? !!fields.targetId.value : text && (selected.action === 'task' || [...text].length <= 8000);
    $('button[type=submit]', form).disabled = !validRule || !validAction;
  }
  async function write(remove = false) {
    if (form.inert) return;
    form.inert = true;
    try {
      const path = schedule ? `${schedulesUrl}/${schedule.id}` : schedulesUrl;
      if (remove) await api(path, { method: 'DELETE' });
      else {
        let updated;
        if (selected.action === 'propose') updated = { type: 'propose', spaceId: fields.targetId.value, max: action?.max ?? 5,
          ...(fields.memberId.value && { memberId: fields.memberId.value }) };
        else if (selected.action === 'message') updated = { type: 'message', text: fields.message.value.trim() };
        else updated = { type: 'task', template: { ...template, access, goal: fields.goal.value.trim(), autonomy: selected.plan } };
        const body = { rule: readRule(), action: updated };
        if (!schedule) body.spaceId = space.id;
        await api(path, { method: schedule ? 'PATCH' : 'POST', body });
      }
      saved();
    } catch (e) { toast(e.message, 'error'); }
    finally { form.inert = false; }
  }
  const syncTimeValues = () => {
    const oh = $('[data-tp-h="once"]', form)?.value || '09';
    const om = $('[data-tp-m="once"]', form)?.value || '00';
    fields.at.value = `${onceDate}T${oh}:${om}`;
    const wh = $('[data-tp-h="weekly"]', form)?.value || '09';
    const wm = $('[data-tp-m="weekly"]', form)?.value || '00';
    fields.time.value = `${wh}:${wm}`;
  };
  form.oninput = validate;
  form.onchange = event => {
    if (event.target === fields.targetId) fields.memberId.innerHTML = memberOptions(fields.targetId.value);
    if (event.target.matches?.('[data-tp-h], [data-tp-m]')) syncTimeValues();
    validate();
  };
  form.onclick = async (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.hasAttribute('data-date-trigger')) {
      openCalendar(button, onceDate, (picked) => {
        onceDate = picked;
        $('span', button).textContent = picked;
        syncTimeValues();
        validate();
      });
      return;
    }
    if (button.hasAttribute('data-cancel')) { closeCalendar(); close(); return; }
    if (button.hasAttribute('data-remove')) {
      closeCalendar();
      if (await confirmDialog(tr('删除这个定时任务？'), { title: tr('删除定时任务'), confirm: tr('删除'), danger: true })) write(true);
      return;
    }
    if (button.dataset.segment) selected[button.dataset.segment] = button.value;
    if (button.hasAttribute('data-day')) {
      const day = Number(button.dataset.day);
      if (days.has(day)) days.delete(day); else days.add(day);
    }
    sync();
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    if (!$('button[type=submit]', form).disabled) write();
  };
  sync();
  return form;
}

let spaceView, settingsView;
function renderSpace(el, { space }) {
  spaceView?.dispose();
  el.innerHTML = `<div class="set-list schedule-card" hidden><div data-before></div><div data-editor></div><div data-after></div></div>
    <button type="button" class="btn sm schedule-add">${ICON.plus}${esc(tr('添加'))}</button>`;
  let schedules = [];
  let spaces = new Map(state.spaces.map(s => [s.id, s]));
  let editingId = null;
  const card = $('.schedule-card', el);
  const editor = $('[data-editor]', el);
  const add = $('.schedule-add', el);
  function draw() {
    const index = schedules.findIndex((s) => s.id === editingId);
    const split = index < 0 ? schedules.length : index + 1;
    const row = (s) => scheduleRow(s, spaces, { expanded: s.id === editingId });
    $('[data-before]', card).innerHTML = schedules.slice(0, split).map(row).join('');
    $('[data-after]', card).innerHTML = schedules.slice(split).map(row).join('');
    card.hidden = !schedules.length && !editor.firstChild;
    // 正在新建时编辑器里已经有取消和保存，「添加」先藏起来
    add.hidden = !!editor.firstChild && editingId === null;
  }
  function close() {
    const previous = editingId;
    editingId = null;
    editor.replaceChildren();
    draw();
    const opener = $$('.schedule-open', card).find((b) => b.parentElement.dataset.schedule === previous);
    (opener || add).focus();
  }
  function open(schedule) {
    if (editor.firstChild?.inert) return;
    const id = schedule?.id || null;
    if (editor.firstChild && editingId === id) { close(); return; }
    editingId = id;
    editor.replaceChildren(createEditor(space, schedule, close, () => { close(); view.refresh(); }, spaces));
    draw();
    $('.seg-btn.on', editor).focus();
  }
  add.onclick = () => open();
  card.onclick = (event) => {
    const button = event.target.closest('.schedule-open');
    if (button) open(schedules.find((s) => s.id === button.parentElement.dataset.schedule));
  };
  const view = watchList(el, () => Promise.all([api(`${schedulesUrl}?spaceId=${encodeURIComponent(space.id)}`), api('/api/spaces')]), ([data, list]) => {
    schedules = data;
    spaces = new Map(list.map(s => [s.id, s]));
    draw();
  }, true);
  spaceView = view;
}

function runRow(run, schedule, spaces) {
  const results = {
    ok: run.added == null ? tr('成功') : tr('新增 {0} 条建议', [run.added]), failed: tr('失败'),
    skipped: tr(({ space_archived: '空间已归档，跳过', space_deleted: '目标空间已删除，跳过' })[run.reason] || '上一次还没结束，跳过'),
    missed: tr('错过 {0} 次', [run.count]), disabled: run.reason === 'space_deleted' ? tr('所属空间已删除，已停用') : tr('已停用'),
  };
  const target = run.status === 'ok' && run.spaceId ? run.spaceId : schedule?.spaceId;
  const summary = schedule ? actionText(schedule.action, spaces) : tr('已删除的定时任务');
  return `<button type="button" class="schedule-run" data-space="${esc(target)}"${spaces.has(target) ? '' : ' disabled'}
    ${run.status === 'failed' ? `title="${esc(run.error)}"` : ''}>
    <i class="schedule-dot" data-status="${esc(run.status)}" aria-hidden="true"></i>
    <span class="schedule-time">${esc(dateTime(run.at, true))}</span><span class="schedule-clip">${esc(summary)}</span>
    <span class="schedule-result">${esc(results[run.status])}</span></button>`;
}

function renderSettings(el) {
  settingsView?.dispose();
  el.innerHTML = `<section class="set-group" data-schedules-group>
      <div class="set-list schedule-card" data-schedules-card hidden>
        <div data-schedules-list></div>
        <div data-editor></div>
      </div>
      <div data-schedules-empty hidden></div>
    </section>
    <div class="schedule-bar" data-schedule-bar hidden>
      <button type="button" class="btn sm schedule-add">${ICON.plus}${esc(tr('添加'))}</button>
    </div>
    <section class="set-group" data-runs-group hidden>
      <h3 class="set-group-title">${esc(tr('运行记录'))}</h3>
      <div class="set-list schedule-card schedule-history" data-runs-list></div>
    </section>`;
  const card = $('[data-schedules-card]', el);
  const listEl = $('[data-schedules-list]', el);
  const editor = $('[data-editor]', el);
  const emptyEl = $('[data-schedules-empty]', el);
  const bar = $('[data-schedule-bar]', el);
  const add = $('.schedule-add', el);
  const runsGroup = $('[data-runs-group]', el);
  const runsList = $('[data-runs-list]', el);
  let byId = new Map();
  let owners = new Map();
  let latest = [[], [], []];
  let creating = false;
  let loadSeq = 0;

  const writableSpaces = () => [...owners.values()].filter((s) => !s.archived);

  function syncLayout() {
    const [schedules, runs] = latest;
    const writable = writableSpaces();
    const hasEditor = creating || !!editor.firstChild;
    const empty = !schedules.length && !runs.length && !hasEditor;
    card.hidden = !schedules.length && !hasEditor;
    emptyEl.hidden = !empty;
    if (empty) emptyEl.innerHTML = emptyHtml(tr('还没有定时任务'));
    bar.hidden = !writable.length || hasEditor;
    bar.classList.toggle('centered', empty);
    runsGroup.hidden = !runs.length;
  }

  function closeEditor() {
    loadSeq++;
    creating = false;
    editor.replaceChildren();
    syncLayout();
    add.focus();
  }

  async function openCreator(spaceId) {
    const writable = writableSpaces();
    if (!writable.length) return;
    const targetId = writable.some((s) => s.id === spaceId) ? spaceId : writable[0].id;
    const seq = ++loadSeq;
    creating = true;
    syncLayout();
    const wrap = document.createElement('div');
    wrap.className = 'schedule-creator';
    wrap.innerHTML = `<div class="schedule-space-pick"><label><span>${esc(tr('所属空间'))}</span>
      <select data-space-pick>${writable.map((s) => `<option value="${esc(s.id)}"${s.id === targetId ? ' selected' : ''}>${esc(s.title)}</option>`).join('')}</select></label></div>
      <div data-space-form></div>`;
    editor.replaceChildren(wrap);
    const select = $('[data-space-pick]', wrap);
    select.onchange = () => openCreator(select.value);
    try {
      const fullSpace = await api(`/api/spaces/${encodeURIComponent(targetId)}`);
      if (seq !== loadSeq || !creating) return;
      $('[data-space-form]', wrap).replaceChildren(createEditor(fullSpace, null, closeEditor, () => {
        closeEditor();
        view.refresh();
      }, owners));
      $('.seg-btn.on', wrap)?.focus();
    } catch (e) {
      if (seq !== loadSeq) return;
      toast(e.message, 'error');
      closeEditor();
    }
  }

  function draw([schedules, runs, spaces]) {
    latest = [schedules, runs, spaces];
    state.spaces = spaces;
    owners = new Map(spaces.map((s) => [s.id, s]));
    byId = new Map(schedules.map((s) => [s.id, s]));
    listEl.innerHTML = schedules.map((s) => scheduleRow(s, owners, {
      owner: owners.get(s.spaceId)?.title ?? tr('已删除的空间'),
      disabled: !owners.has(s.spaceId) || owners.get(s.spaceId).archived,
    })).join('');
    runsList.innerHTML = runs.slice(0, 50).map((run) => runRow(run, byId.get(run.scheduleId), owners)).join('');
    if (creating && !writableSpaces().length) closeEditor();
    else syncLayout();
  }

  add.onclick = () => openCreator();
  el.onclick = (event) => {
    const button = event.target.closest('.schedule-open, .schedule-run');
    if (!button || button.disabled) return;
    const id = button.dataset.space || byId.get(button.parentElement.dataset.schedule)?.spaceId;
    if (state.spaces.some((s) => s.id === id)) location.hash = `#/space/${id}`;
  };
  const view = watchList(el, () => Promise.all([api(schedulesUrl), api(schedulesUrl + '/runs'), api('/api/spaces')]), draw, true);
  settingsView = { dispose() { loadSeq++; creating = false; view.dispose(); } };
}

register('spaceTabs', {
  id: 'schedules', label: tr('定时'), order: 40, render: renderSpace, dispose() { spaceView?.dispose(); },
});
register('settings', {
  id: 'schedules', label: tr('定时任务'), icon: ICON.schedule, order: 30, render: renderSettings, dispose() { settingsView?.dispose(); },
});
