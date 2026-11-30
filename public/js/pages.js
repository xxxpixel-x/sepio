// 整页视图：左边分类、右边内容。全局设置（含资源库分组）用它，分类由各自的模块注册到 slots。
// 路由 #/settings/<id>；兼容旧路由 #/library/<id>（自动转到 #/settings/<id>）。
import { list, onSlotsChange } from './slots.js';
import { $, ICON, esc, tr } from './util.js';

const TITLES = { settings: '设置' };
let current = null;       // { page, def }
let returnHash = '#/';    // 关掉整页时回到哪里

function settingsGroups() {
  const groups = [];
  const main = list('settings', { page: 'settings' });
  if (main.length) groups.push({ id: 'settings', label: '', items: main });
  const lib = list('library', { page: 'settings' });
  if (lib.length) groups.push({ id: 'library', label: tr('资源库'), items: lib });
  return groups;
}

function pageGroups(page) {
  if (page === 'settings') return settingsGroups();
  const items = list(page, { page });
  return items.length ? [{ id: page, label: '', items }] : [];
}

export const pageRoute = (hash) => {
  const m = String(hash).match(/^#\/(settings|library)(?:\/([\w-]+))?\/?$/);
  if (!m) return null;
  if (m[1] === 'library') {
    const firstLib = list('library', { page: 'settings' })[0]?.id || '';
    return { page: 'settings', id: m[2] || firstLib };
  }
  return { page: m[1], id: m[2] || '' };
};
export const hasPage = (page) => (page === 'library'
  ? list('library', {}).length > 0
  : pageGroups(page).some((g) => g.items.length > 0));
export const currentPage = () => current?.page || null;

export function openPage(page, sectionId) {
  if (page === 'library') {
    const id = sectionId || list('library', { page: 'settings' })[0]?.id || '';
    location.hash = `#/settings${id ? `/${id}` : ''}`;
    return;
  }
  location.hash = `#/${page}${sectionId ? `/${sectionId}` : ''}`;
}
/** 离开整页时回到的地址（路由每次进空间或欢迎页时更新）。 */
export function setReturnHash(hash) { returnHash = hash || '#/'; }
export function closePage() { location.hash = returnHash; }

function dispose() {
  try { current?.def?.dispose?.(); } catch (e) { console.error(e); }
}

/** 显示整页；这个页面一个分类都没有时返回 false。 */
export function showPage(page, sectionId) {
  const groups = pageGroups(page);
  const sections = groups.flatMap((g) => g.items);
  if (!sections.length) return false;
  const def = sections.find((d) => d.id === sectionId) || sections[0];
  const canonical = `#/${page}/${def.id}`;
  if (typeof location !== 'undefined' && location.hash !== canonical) { history?.replaceState?.(null, '', canonical); }
  dispose();
  current = { page, def };
  const view = $('#pageView');
  view.hidden = false;
  const navHtml = groups.map((group) => {
    const head = group.label ? `<div class="page-nav-group" role="presentation">${esc(group.label)}</div>` : '';
    const links = group.items.map((d) => `<a class="page-link ${d === def ? 'active' : ''}" href="#/${page}/${d.id}" ${d === def ? 'aria-current="page"' : ''}>
        <span class="page-link-icon">${d.icon || ''}</span><span>${esc(d.label)}</span></a>`).join('');
    return head + links;
  }).join('');
  view.innerHTML = `<div class="page-shell">
    <nav class="page-nav" aria-label="${esc(tr(TITLES[page] || '设置'))}">
      <h2 class="page-nav-title">${esc(tr(TITLES[page] || '设置'))}</h2>
      ${navHtml}
    </nav>
    <div class="page-body">
      <header class="page-head"><h1>${esc(def.label)}</h1>
        <button class="icon-btn" type="button" data-page-close title="${esc(tr('关闭'))}" aria-label="${esc(tr('关闭'))}">${ICON.close}</button></header>
      <div class="page-content" id="pageContent"></div>
    </div>
  </div>`;
  document.title = `${def.label} · Sepio`;
  $('#mobileTitle').textContent = tr(TITLES[page] || '设置');
  try { def.render($('#pageContent'), { page, section: def.id }); } catch (e) { console.error(e); }
  return true;
}

export function hidePage() {
  dispose();
  current = null;
  const view = $('#pageView');
  view.hidden = true;
  view.innerHTML = '';
}

$('#pageView').addEventListener('click', (e) => { if (e.target.closest('[data-page-close]')) closePage(); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && current && !document.querySelector('dialog[open]') && !e.defaultPrevented
    && !e.target.closest?.('input, textarea, select')) closePage();
});
// 分类有增减时，正在看的整页跟着刷新
onSlotsChange((slot) => {
  if (current && (current.page === slot || (current.page === 'settings' && slot === 'library'))) {
    showPage(current.page, current.def.id);
  }
});
