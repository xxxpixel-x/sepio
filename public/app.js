// Sepio —— 界面入口：路由与启动。各部分在 public/js/ 下。
import { leaveSpace, openSpace, showWelcome } from './js/chat.js';
import { onEnginesChange, refreshEngines } from './js/engines.js';
import { hidePage, pageRoute, setReturnHash, showPage } from './js/pages.js';
import { applyTheme, refreshSpaces, refreshSpacesSoon, renderSideFoot, renderSpaceList } from './js/sidebar.js';
import { $, api, applyDensity, getDensity, load, state, store, toast, tr } from './js/util.js';
import './js/space-form.js';
import './js/controls.js';
import './js/files.js';
import './js/tasks.js';
import './js/imports.js';
// 整页的分类：各自注册到 slots，新增一个分类就在这里加一行
import './js/settings/general.js';
import './js/library/roles.js';
import './js/library/teams.js';
import './js/library/extensions.js';
import './js/library/marketplace.js';
import './js/settings/connections.js';
// 空间设置的标签
import './js/space-tabs.js';
import './js/schedules.js';
// 成员标签上的用量小圈
import './js/usage-meter.js';
import './js/context-panel.js';
import './js/memory-view.js';

// ---------------- 路由与启动 ----------------
function route() {
  const page = pageRoute(location.hash);
  if (page) {
    leaveSpace();
    if (!showPage(page.page, page.id)) { location.hash = '#/'; return; }
    renderSideFoot();
    renderSpaceList();
    return;
  }
  hidePage();
  renderSideFoot();
  const m = location.hash.match(/^#\/space\/([a-f0-9-]{36})/i);
  setReturnHash(m ? location.hash : '#/');
  const first = !location.hash && state.spaces.find(s => !s.archived);
  if (m) openSpace(m[1]);
  else if (first) location.hash = `#/space/${first.id}`;
  else showWelcome();
}
window.addEventListener('hashchange', route);
window.addEventListener('beforeunload', (e) => {
  const v = state.files.views.files;
  if (v?.type === 'file' && v.draft !== v.content) { e.preventDefault(); e.returnValue = ''; }
});
setInterval(renderSpaceList, 60_000);
onEnginesChange(renderSpaceList);
// 所有空间的状态变化（发言中、等你确认、任务等你）：侧栏跟着刷新
new EventSource('/api/events').onmessage = refreshSpacesSoon;
// 点系统通知：打开那个空间
window.desktop?.onOpenSpace?.((id) => { location.hash = `#/space/${id}`; });

(async () => {
  if (window.desktop) {
    document.documentElement.classList.add('desktop');
    if (window.desktop.platform === 'darwin') document.documentElement.classList.add('mac');
  }
  $('#mockTag').hidden = !state.app.mock;
  if ($('#tbMockTag')) $('#tbMockTag').hidden = !state.app.mock;
  applyDensity(getDensity());
  applyTheme(window.desktop?.getTheme ? await window.desktop.getTheme() : load('rt:theme'));
  void refreshEngines();
  await refreshSpaces();
  route();
  const { backedUpLegacy, legacyBackupDir, desktop, corruptSpaces, recoveredSpaces, settingsCorrupt, settingsReadError } = state.app;
  if (corruptSpaces) toast(tr('有 {0} 个空间未能打开，请检查数据目录中的原始文件。', [corruptSpaces]), 'error');
  if (recoveredSpaces) toast(tr('已恢复 {0} 个空间的数据，请核对最近的消息和文件改动。', [recoveredSpaces]));
  if (settingsCorrupt?.source === 'backup') toast(tr('设置文件已从备份恢复。'));
  else if (settingsCorrupt?.source === 'invalid-backup') toast(tr('设置文件缺失，备份 {0} 也无法读取，当前使用默认设置。', [settingsCorrupt.file]), 'error');
  else if (settingsCorrupt) toast(tr('设置文件损坏，原文件已备份到 {0}，当前使用默认设置。', [settingsCorrupt.quarantine]), 'error');
  if (settingsReadError) toast(tr('暂时无法读取设置，当前使用默认设置。{0}', [settingsReadError.message]), 'error');
  if (backedUpLegacy && legacyBackupDir && load('rt:legacyNotified') !== legacyBackupDir) {
    store('rt:legacyNotified', legacyBackupDir);
    toast(tr('这个版本把空间分成了聊天空间和任务空间，旧版的 {0} 个空间已移到 {1}', [backedUpLegacy, legacyBackupDir]), 'info', desktop && {
      label: tr('在资源管理器中打开'),
      click: () => api('/api/open-path', { method: 'POST', body: { path: legacyBackupDir } }).catch(e => toast(e.message, 'error')),
    });
  }
})();
