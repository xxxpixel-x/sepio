// 空间目录内的持久化布局。files 是托管工作区，删除时还要检查其他空间是否在用。
export const SPACE_LAYOUT = Object.freeze({
  messages: 'messages.jsonl',
  history: 'history.json',
  historyLog: 'history.jsonl',
  historyBlobs: 'history-blobs',
  attachments: 'attachments',
  memory: 'memory',
  runs: 'runs',
  files: 'files',
});

export function isStorageFile(name, base) {
  if (name === base) return true;
  if (!name.startsWith(base + '.')) return false;
  const suffix = name.slice(base.length);
  return suffix === '.bak' || suffix.startsWith('.tmp') || suffix.endsWith('.tmp') || suffix.includes('.corrupt.');
}

const names = Object.values(SPACE_LAYOUT);
export function isSpaceInternal(name) {
  return names.some(base => isStorageFile(name, base)) || name.endsWith('.tmp') || name.includes('.corrupt.');
}
