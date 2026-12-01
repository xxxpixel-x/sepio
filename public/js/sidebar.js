// 侧栏与主题
import { currentPage, openPage } from './pages.js';
import { rightbarOpen, toggleRightbar } from './rightbar.js';
import { onSlotsChange } from './slots.js';
import { openDeleteSpaceModal, openNewSpaceModal } from './space-form.js';
import { $, ICON, api, avatarHtml, emptyHtml, esc, load, plainPreview, relTime, state, store, toast, tr } from './util.js';

// ---------------- 侧栏 ----------------
export async function refreshSpaces() {
  try { state.spaces = await api('/api/spaces'); } catch { /* ignore */ }
  renderSpaceList();
}
let spacesTimer = null;
export const refreshSpacesSoon = () => { clearTimeout(spacesTimer); spacesTimer = setTimeout(refreshSpaces, 800); };
const expandedSchedules = new Set();
let archivesOpen = false;
let revealedSpaceId = null;
let spaceQuery = '';
let spaceKind = 'all';

function matchesFilter(s) {
  if (spaceKind !== 'all' && (s.kind === 'task' ? 'task' : 'chat') !== spaceKind) return false;
  if (!spaceQuery) return true;
  const q = spaceQuery.toLowerCase();
  return `${s.title || ''} ${plainPreview(s.preview || '')}`.toLowerCase().includes(q);
}

export function renderSpaceList() {
  const list = $('#spaceList');
  const filterBar = $('#sideFilter');
  const filtering = !!spaceQuery || spaceKind !== 'all';
  if (filterBar) filterBar.hidden = state.spaces.length < 2 && !filtering;
  if (!state.spaces.length) { list.innerHTML = emptyHtml(tr('还没有空间'), 'empty-list'); return; }
  // 右上角：需要你的事优先（等你确认 > 任务等你），否则显示最后一条消息的时间
  const side = (s) => (s.saveError ? `<b class="tag">${tr('保存失败')}</b>`
    : s.waiting ? `<b class="tag">${tr('等你确认')}</b>`
    : s.needsYou ? `<b class="tag">${tr('等你处理')}</b>`
      : `<span class="when">${relTime(s.lastAt || s.updatedAt)}</span>`);
  // 图标区分两类空间；正在干活的空间图标旁有一个小点，结束了的任务空间变淡
  const kindTitle = (s) => (s.kind === 'task' ? tr('任务空间') : s.readOnly ? tr('聊天空间（文件暂时只读）') : tr('聊天空间'));
  // 单人聊天（只有一个成员的聊天空间）显示这个 AI 的头像
  const solo = (s) => (s.kind !== 'task' && s.members?.length === 1 && s.members[0].engine ? s.members[0] : null);
  const icon = (s) => { const m = solo(s); return m ? avatarHtml(m.engine, m.name) : ICON[s.kind === 'task' ? 'task' : 'chat']; };
  const item = (s) => `
    <a class="space-item ${s.id === state.space?.id ? 'active' : ''} ${s.archived ? 'finished' : ''}" href="#/space/${esc(s.id)}" data-space-id="${esc(s.id)}">
      <span class="si-icon ${s.running ? 'live' : ''}" title="${solo(s) ? esc(solo(s).name) : kindTitle(s)}">${icon(s)}</span>
      <span class="si-body">
        <span class="t"><span class="title">${esc(s.title)}</span>${side(s)}</span>
        <span class="p">${s.finished && !s.archived ? tr('空闲') + ' · ' : ''}${s.preview ? esc(plainPreview(s.preview)) : tr('还没有消息')}</span>
      </span>
    </a>`;
  const groups = new Map();
  const matched = state.spaces.filter(matchesFilter);
  const visible = matched.filter(s => !s.archived);
  const archived = matched.filter(s => s.archived);
  if (!matched.length) { list.innerHTML = `<div class="empty-list">${tr('没有匹配的空间')}</div>`; return; }
  for (const s of visible) {
    if (s.scheduleId == null) continue;
    if (!groups.has(s.scheduleId)) groups.set(s.scheduleId, []);
    groups.get(s.scheduleId).push(s);
  }
  const active = state.space;
  const older = groups.get(active?.scheduleId)?.slice(1).some((s) => s.id === active.id);
  if (older && revealedSpaceId !== active.id) expandedSchedules.add(active.scheduleId);
  revealedSpaceId = older ? active.id : null;
  list.innerHTML = visible.map((s) => {
    const group = groups.get(s.scheduleId);
    if (!group || group.length === 1) return item(s);
    if (s !== group[0]) return '';
    const open = expandedSchedules.has(s.scheduleId);
    return `${item(s)}<button type="button" class="schedule-earlier" data-schedule-group="${esc(s.scheduleId)}"
      aria-expanded="${esc(open)}">${ICON.chevron}${esc(tr('更早的 {0} 个', [group.length - 1]))}</button>
      <div class="schedule-older-spaces"${open ? '' : ' hidden'}>${group.slice(1).map(item).join('')}</div>`;
  }).join('') + (archived.length ? `<button type="button" class="schedule-earlier" data-archives aria-expanded="${archivesOpen}">${ICON.chevron}${tr('已归档')} (${archived.length})</button>
    <div class="schedule-older-spaces" ${archivesOpen ? '' : 'hidden'}>${archived.map(s => `<div class="archived-space">${item(s)}
      <button type="button" class="btn sm" data-restore="${esc(s.id)}" aria-label="${esc(tr('恢复「{0}」', [s.title]))}">${tr('恢复空间')}</button></div>`).join('')}</div>` : '');
  list.onclick = (event) => {
    if (event.target.closest('[data-archives]')) { archivesOpen = !archivesOpen; renderSpaceList(); return; }
    const restore = event.target.closest('[data-restore]');
    if (restore) { setSpaceArchived(restore.dataset.restore, false); return; }
    const button = event.target.closest('[data-schedule-group]');
    if (!button) return;
    event.stopPropagation();
    const id = button.dataset.scheduleGroup;
    const open = !expandedSchedules.has(id);
    if (open) expandedSchedules.add(id); else expandedSchedules.delete(id);
    button.setAttribute('aria-expanded', String(open));
    button.nextElementSibling.hidden = !open;
  };
}
export async function setSpaceArchived(id, archived) {
  try {
    await api(`/api/spaces/${id}/run/${archived ? 'round-archive' : 'round-restore'}`, { method: 'POST', body: {} });
    await refreshSpaces();
  } catch (error) { toast(error.message, 'error'); }
}
function hideSpaceMenu() { $('#spaceMenu').hidden = true; }
function openSpaceMenu(item, x, y) {
  const menu = $('#spaceMenu');
  menu.dataset.spaceId = item.dataset.spaceId;
  const space = state.spaces.find(s => s.id === item.dataset.spaceId);
  const archive = $('[data-space-archive]', menu);
  archive.hidden = space?.kind !== 'task';
  archive.textContent = space?.archived ? tr('恢复空间') : tr('归档空间');
  menu.hidden = false;
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8))}px`;
  $('button:not([hidden])', menu).focus();
}
$('#spaceList').addEventListener('contextmenu', (e) => {
  const item = e.target.closest('[data-space-id]');
  if (!item) return;
  e.preventDefault();
  openSpaceMenu(item, e.clientX, e.clientY);
});
$('#spaceList').addEventListener('keydown', (e) => {
  const item = e.target.closest('[data-space-id]');
  if (!item || !(e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) return;
  e.preventDefault();
  const rect = item.getBoundingClientRect();
  openSpaceMenu(item, rect.left + 12, rect.bottom);
});
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('#spaceMenu')) hideSpaceMenu(); });
document.addEventListener('keydown', (e) => {
  const menu = $('#spaceMenu');
  if (menu.hidden || !['Escape', 'Tab'].includes(e.key)) return;
  hideSpaceMenu();
  $(`#spaceList [data-space-id="${menu.dataset.spaceId}"]`)?.focus();
  if (e.key === 'Escape') e.preventDefault();
});
window.addEventListener('resize', hideSpaceMenu);
window.addEventListener('blur', hideSpaceMenu);
document.addEventListener('scroll', hideSpaceMenu, true);
$('#spaceMenu').addEventListener('click', async (e) => {
  if (!e.target.closest('button')) return;
  const id = $('#spaceMenu').dataset.spaceId;
  hideSpaceMenu();
  if (e.target.closest('[data-space-archive]')) {
    await setSpaceArchived(id, !state.spaces.find(s => s.id === id)?.archived);
    return;
  }
  try {
    const sp = state.space?.id === id ? state.space : await api(`/api/spaces/${id}`);
    openDeleteSpaceModal(sp);
  } catch (err) { toast(err.message, 'error'); }
});
$('#newSpaceBtn').addEventListener('click', () => openNewSpaceModal());
$('#spaceSearch')?.addEventListener('input', (e) => {
  spaceQuery = e.target.value.trim();
  renderSpaceList();
});
$('#spaceKindFilter')?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-sf]');
  if (!b) return;
  spaceKind = b.dataset.sf;
  for (const btn of $('#spaceKindFilter').querySelectorAll('[data-sf]')) {
    const on = btn.dataset.sf === spaceKind;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
  }
  renderSpaceList();
});
$('#engineDots')?.addEventListener('click', (e) => {
  e.preventDefault();
  e.stopPropagation();
  openPage('settings', 'connections');
});
$('#engineDots')?.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  e.preventDefault();
  e.stopPropagation();
  openPage('settings', 'connections');
});

// 左下角：设置（含资源库）
export function renderSideFoot() {
  const page = currentPage();
  $('#settingsBtn').classList.toggle('active', page === 'settings');
}
onSlotsChange(renderSideFoot);

// ---------------- 主题：跟随系统 / 浅色 / 深色（在设置的「通用」里选） ----------------
const THEMES = { system: tr('跟随系统'), light: tr('浅色'), dark: tr('深色') };
export let theme = 'system';
export function applyTheme(t) {
  theme = THEMES[t] ? t : 'system';
  // 桌面版连窗口一起换，页面配色自动跟着走；浏览器里用 data-theme 盖过系统设置
  if (window.desktop?.setTheme) window.desktop.setTheme(theme);
  else {
    if (theme === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
    store('rt:theme', theme);
  }
}
for (const el of document.querySelectorAll('[data-icon]')) el.innerHTML = ICON[el.dataset.icon] || '';
$('#welcomeView').addEventListener('click', (e) => {
  const team = e.target.closest('[data-welcome-team]');
  if (team) { openNewSpaceModal({ teamId: team.dataset.welcomeTeam }); return; }
  const b = e.target.closest('[data-act=new]');
  if (b) openNewSpaceModal({ kind: b.dataset.kind });
  else if (e.target.closest('.engine-card, [data-open-connections]')) openPage('settings', 'connections');
});
// 折叠侧栏：按钮或 Ctrl/⌘+B，记住上次的状态
const sideKey = `${/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'}+B`;
for (const [id, label] of [['#sideCollapseBtn', '收起侧栏'], ['#sideExpandBtn', '展开侧栏']]) {
  $(id).title = `${tr(label)} (${sideKey})`;
  $(id).setAttribute('aria-label', tr(label));
}
function setSideCollapsed(on, focus = false) {
  $('#app').classList.toggle('side-collapsed', on);
  store('sideCollapsed', on);
  const tbBtn = $('#tbSideToggle');
  if (tbBtn) {
    const label = tr(on ? '展开侧栏' : '收起侧栏');
    tbBtn.title = `${label} (${sideKey})`;
    tbBtn.setAttribute('aria-label', label);
    tbBtn.setAttribute('aria-pressed', String(!on));
  }
  if (focus) {
    const target = document.documentElement.classList?.contains?.('desktop') ? tbBtn : $(on ? '#sideExpandBtn' : '#sideCollapseBtn');
    target?.focus();
  }
}
setSideCollapsed(!!load('sideCollapsed'));
$('#sideCollapseBtn').addEventListener('click', () => setSideCollapsed(true, true));
$('#sideExpandBtn').addEventListener('click', () => setSideCollapsed(false, true));
$('#tbSideToggle')?.addEventListener('click', () => setSideCollapsed(!$('#app').classList.contains('side-collapsed'), true));
document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'b' || innerWidth <= 760 || $('#modal').open) return;
  e.preventDefault();
  setSideCollapsed(!$('#app').classList.contains('side-collapsed'));
});
$('#menuBtn').addEventListener('click', () => {
  if (rightbarOpen() && innerWidth <= 760) toggleRightbar(false);
  $('#app').classList.add('nav-open');
});
$('#scrim').addEventListener('click', () => {
  if ($('#app').classList.contains('nav-open')) $('#app').classList.remove('nav-open');
  else if (rightbarOpen() && innerWidth <= 1180) toggleRightbar(false);
});
$('#sidebar').addEventListener('click', (e) => { if (e.target.closest('a, button')) $('#app').classList.remove('nav-open'); });

