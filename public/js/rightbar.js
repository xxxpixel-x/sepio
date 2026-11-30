// 右侧栏：顶部切换面板，一次看一个，能收起。面板由各自的模块注册到 slots 的 panels，
// 当前空间用不上的面板（when 不通过）不显示。收起状态和上次看的面板记在本机（按空间类型分开记）。
// 只依赖 slots 和 util，不知道面板里是什么。
import { list, onSlotsChange } from './slots.js';
import { $, $$, ICON, esc, load, store, tr } from './util.js';

const KEY = 'rt:rightbar';
const MIN_W = 320;
const MAX_W = 680;
const DEFAULT_W = 400;
const clampWidth = (w) => Math.max(MIN_W, Math.min(MAX_W, Math.round(Number(w) || DEFAULT_W)));
const saved = load(KEY) || {};
let open = saved.open ?? load('rt:filesOpen') ?? true;   // rt:filesOpen：旧版文件面板的开关
let width = clampWidth(saved.width ?? DEFAULT_W);
const lastPanel = { chat: 'files', task: 'plan', ...(saved.panels || {}) };
// 按使用频率排列标签；放不下的收进「更多」
const PANEL_ORDER = {
  task: ['plan', 'backlog', 'threads', 'files', 'changes', 'memory', 'context'],
  chat: ['files', 'changes', 'memory', 'context'],
};
let space = null;
let active = null;          // 正在显示的面板定义
let overflowDefs = [];      // 被收进「更多」的面板定义
const badges = new Map();   // 面板 id -> 数字 / 'dot'
const listeners = new Set();

const persist = () => store(KEY, { open, panels: lastPanel, width });
function applyWidth(w) {
  width = clampWidth(w);
  document.documentElement?.style?.setProperty?.('--rb-w', `${width}px`);
}
applyWidth(width);
const kindOf = (sp) => (sp?.kind === 'task' ? 'task' : 'chat');
const panels = () => {
  if (!space) return [];
  const defs = list('panels', { space });
  const pref = PANEL_ORDER[kindOf(space)] || [];
  return [...defs].sort((a, b) => {
    const ia = pref.indexOf(a.id);
    const ib = pref.indexOf(b.id);
    if (ia < 0 && ib < 0) return 0;
    if (ia < 0) return 1;
    if (ib < 0) return -1;
    return ia - ib;
  });
};
const emit = () => { for (const fn of listeners) fn(); };

/** 右侧栏现在是不是展开着（有空间、有面板、没收起）。 */
export const rightbarOpen = () => open && !!space && panels().length > 0;
export const currentPanel = () => (rightbarOpen() ? active?.id || null : null);
/** 收起时也要提醒的事：有面板挂着 'dot'。 */
export const rightbarAlert = () => panels().some((d) => badges.get(d.id) === 'dot');
export const onRightbarChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

/** 换空间（null 表示离开空间：收起并清空）。 */
export function setRightbarSpace(sp) {
  if (sp?.id !== space?.id) badges.clear();
  space = sp || null;
  renderRightbar();
}

/** 切到某个面板（收起的话先展开）。这个空间没有这个面板时返回 false。 */
export function showPanel(id) {
  if (!panels().some((d) => d.id === id)) return false;
  lastPanel[kindOf(space)] = id;
  open = true;
  persist();
  renderRightbar();
  return true;
}

export function toggleRightbar(force) {
  open = force ?? !open;
  persist();
  renderRightbar();
}

/** 面板标签上的小标记：数字（例如改动条数）或 'dot'（等你处理）；null 去掉。 */
export function setPanelBadge(id, value) {
  const before = badges.get(id) ?? null;
  if (value === null || value === undefined || value === '' || value === 0) badges.delete(id); else badges.set(id, value);
  if ((badges.get(id) ?? null) !== before) { renderTabs(); emit(); }
}

function dispose() {
  try { active?.dispose?.(); } catch (e) { console.error(e); }
}

function badgeHtml(id) {
  const b = badges.get(id);
  return b === 'dot' ? '<i class="rb-dot" aria-hidden="true"></i>' : b ? `<span class="rb-count">${esc(b)}</span>` : '';
}

function tabHtml(d) {
  const on = d === active;
  return `<button class="rb-tab ${on ? 'active' : ''}" type="button" role="tab" aria-selected="${on}" data-panel="${esc(d.id)}">${esc(d.label)}${badgeHtml(d.id)}</button>`;
}

function hideMoreMenu() {
  const menu = $('#rbMoreMenu');
  const btn = $('#rbMoreBtn');
  if (menu) menu.hidden = true;
  btn?.setAttribute('aria-expanded', 'false');
}

function openMoreMenu() {
  const menu = $('#rbMoreMenu');
  const btn = $('#rbMoreBtn');
  if (!menu || !btn || !overflowDefs.length) return;
  menu.innerHTML = overflowDefs.map((d) => `<button type="button" role="menuitem" class="rb-more-item" data-panel="${esc(d.id)}"><span>${esc(d.label)}</span>${badgeHtml(d.id)}</button>`).join('');
  menu.hidden = false;
  btn.setAttribute('aria-expanded', 'true');
  const r = btn.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(r.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(r.bottom + 4, innerHeight - menu.offsetHeight - 8))}px`;
  $('button', menu)?.focus({ preventScroll: true });
}

function renderTabs() {
  const tabsEl = $('#rbTabs');
  const moreBtn = $('#rbMoreBtn');
  const defs = panels();
  hideMoreMenu();
  overflowDefs = [];
  if (moreBtn) moreBtn.hidden = true;
  tabsEl.innerHTML = defs.map(tabHtml).join('');

  // 无真实布局尺寸（如单测或隐藏态）时不折算溢出
  const kids = tabsEl.children;
  const fullAvail = tabsEl.clientWidth || 0;
  if (!moreBtn || !fullAvail || !kids?.length || defs.length <= 1) return;

  const gap = 2;
  const widths = new Map();
  let total = 0;
  for (let i = 0; i < defs.length; i++) {
    const w = kids[i]?.offsetWidth || 0;
    widths.set(defs[i].id, w);
    total += w + (i ? gap : 0);
  }
  if (total <= fullAvail) return;

  // 先露出「更多 ▾」按钮，测量剩余给可见标签的准确宽度
  moreBtn.innerHTML = `<span>${esc(tr('更多'))}</span><i class="rb-dot" aria-hidden="true" hidden></i>${ICON.expand}`;
  moreBtn.hidden = false;
  const avail = tabsEl.clientWidth || 0;
  const spanWidth = (listDefs) => listDefs.reduce((sum, d, i) => sum + (widths.get(d.id) || 0) + (i ? gap : 0), 0);

  const visible = [];
  for (const d of defs) {
    const next = [...visible, d];
    if (!visible.length || spanWidth(next) <= avail) visible.push(d);
    else break;
  }
  let overflow = defs.slice(visible.length);

  // 当前选中的面板被收起时，换到可见位置末尾并保证不溢出
  if (active && overflow.includes(active)) {
    overflow = overflow.filter((d) => d !== active);
    if (visible.length) {
      overflow.unshift(visible.pop());
      visible.push(active);
      while (visible.length > 1 && spanWidth(visible) > avail) {
        overflow.unshift(visible.splice(visible.length - 2, 1)[0]);
      }
    } else {
      visible.push(active);
    }
  }

  // 若某个溢出的面板亮红点，更新「更多 ▾」上的红点后再校一次宽度
  const hasOverflowDot = overflow.some((d) => badges.get(d.id) === 'dot');
  const dotEl = $('.rb-dot', moreBtn);
  if (dotEl) dotEl.hidden = !hasOverflowDot;
  const finalAvail = tabsEl.clientWidth || 0;
  while (visible.length > 1 && spanWidth(visible) > finalAvail) {
    const idx = active && visible.at(-1) === active ? visible.length - 2 : visible.length - 1;
    overflow.unshift(visible.splice(idx, 1)[0]);
  }
  if (dotEl) dotEl.hidden = !overflow.some((d) => badges.get(d.id) === 'dot');

  overflowDefs = overflow;
  tabsEl.innerHTML = visible.map(tabHtml).join('');
  if (!overflowDefs.length) moreBtn.hidden = true;
}

/** 整个右侧栏重画：标签和当前面板。 */
export function renderRightbar() {
  const aside = $('#rightbar');
  const defs = panels();
  const show = open && !!space && defs.length > 0;
  aside.hidden = !show;
  $('#app')?.classList?.toggle('rb-open', show);
  if (!show) {
    hideMoreMenu();
    dispose();
    active = null;
    $('#filesBody').innerHTML = '';
    emit();
    return;
  }
  const want = defs.find((d) => d.id === lastPanel[kindOf(space)]) || defs[0];
  if (want !== active) { dispose(); active = want; }
  renderTabs();
  renderPanelBody();
  emit();
}

/** 只重画当前面板的内容。 */
export function renderPanelBody() {
  if (!active || !rightbarOpen()) return;
  try { active.render($('#filesBody'), { space }); } catch (e) { console.error(e); }
}

$('#rbTabs').addEventListener('click', (e) => {
  const t = e.target.closest('[data-panel]');
  if (t) showPanel(t.dataset.panel);
});
$('#rbTabs').addEventListener('keydown', (e) => {
  const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
  if (!step) return;
  const tabs = [...$('#rbTabs').children];
  const i = tabs.indexOf(document.activeElement);
  if (i < 0) return;
  e.preventDefault();
  const next = tabs[(i + step + tabs.length) % tabs.length];
  showPanel(next.dataset.panel);
  $(`[data-panel="${CSS.escape(next.dataset.panel)}"]`, $('#rbTabs'))?.focus();
});
$('#rbMoreBtn')?.addEventListener('click', () => {
  const menu = $('#rbMoreMenu');
  if (menu && !menu.hidden) hideMoreMenu(); else openMoreMenu();
});
$('#rbMoreMenu')?.addEventListener('click', (e) => {
  const item = e.target.closest('[data-panel]');
  if (!item) return;
  hideMoreMenu();
  showPanel(item.dataset.panel);
});
document.addEventListener('pointerdown', (e) => {
  const menu = $('#rbMoreMenu');
  if (menu && !menu.hidden && !e.target.closest?.('#rbMoreMenu, #rbMoreBtn')) hideMoreMenu();
});
document.addEventListener('keydown', (e) => {
  const menu = $('#rbMoreMenu');
  if (menu && !menu.hidden) {
    if (e.key === 'Escape' || e.key === 'Tab') {
      hideMoreMenu();
      $('#rbMoreBtn')?.focus({ preventScroll: true });
      if (e.key === 'Escape') e.preventDefault();
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const items = $$('button', menu);
      if (!items.length) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      items[(items.indexOf(document.activeElement) + step + items.length) % items.length]?.focus();
      return;
    }
  }
  if (e.key === 'Escape' && !e.defaultPrevented && rightbarOpen()
    && window.matchMedia?.('(max-width: 1180px)')?.matches
    && !document.querySelector('dialog[open]')
    && !['#spaceMenu', '#fileMenu', '#spaceMoreMenu', '#memberPop'].some((sel) => { const el = $(sel); return el && !el.hidden; })) {
    e.preventDefault();
    toggleRightbar(false);
    $('#spaceActions [data-act="panel"]')?.focus({ preventScroll: true });
  }
});
window.addEventListener('resize', () => {
  hideMoreMenu();
  if (rightbarOpen()) renderTabs();
});
window.addEventListener('blur', hideMoreMenu);
if (typeof ResizeObserver === 'function') {
  const ro = new ResizeObserver(() => { if (rightbarOpen()) renderTabs(); });
  const aside = $('#rightbar');
  if (aside) ro.observe(aside);
}
$('#rbClose').addEventListener('click', () => toggleRightbar(false));
$('#rbClose').title = tr('收起侧栏');
$('#rbClose').setAttribute('aria-label', tr('收起侧栏'));
$('#rbClose').innerHTML = ICON.close;

// 右侧栏拖拽调宽（320–680px），双击还原默认宽度
const resizer = $('#rbResizer');
if (resizer) {
  resizer.title = tr('拖拽调整宽度，双击还原');
  resizer.setAttribute('aria-label', tr('拖拽调整宽度，双击还原'));
  let dragging = false;
  let startX = 0;
  let startW = width;
  resizer.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || window.matchMedia?.('(max-width: 1180px)')?.matches) return;
    dragging = true;
    startX = e.clientX;
    startW = width;
    resizer.setPointerCapture?.(e.pointerId);
    $('#app')?.classList?.add('rb-resizing');
    e.preventDefault();
  });
  resizer.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    applyWidth(startW + (startX - e.clientX));
  });
  const endDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    resizer.releasePointerCapture?.(e.pointerId);
    $('#app')?.classList?.remove('rb-resizing');
    persist();
    if (rightbarOpen()) renderTabs();
  };
  resizer.addEventListener('pointerup', endDrag);
  resizer.addEventListener('pointercancel', endDrag);
  resizer.addEventListener('dblclick', () => {
    applyWidth(DEFAULT_W);
    persist();
    if (rightbarOpen()) renderTabs();
  });
  resizer.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: 24, ArrowRight: -24 }[e.key];
    if (!step) return;
    e.preventDefault();
    applyWidth(width + step);
    persist();
    if (rightbarOpen()) renderTabs();
  });
}
onSlotsChange((slot) => { if (slot === 'panels') renderRightbar(); });
