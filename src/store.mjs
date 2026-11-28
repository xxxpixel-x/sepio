// 讨论记录持久化：每场讨论一个 JSON 文件。
import { t as tr } from './i18n.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { directChild, physicalPath } from './paths.mjs';

const ID_RE = /^[a-z0-9-]{8,64}$/i;
export function assertSpaceId(id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new Error(tr('非法的讨论 id'));
}

export function spaceDirectory(spacesDir, id) {
  assertSpaceId(id);
  directChild(path.dirname(spacesDir), path.basename(spacesDir));
  return directChild(spacesDir, id);
}

export class Store {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }

  file(id) {
    assertSpaceId(id);
    return path.join(this.dir, `${id}.json`);
  }

  loadAll() {
    const out = [];
    for (const name of fs.readdirSync(this.dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const data = JSON.parse(fs.readFileSync(directChild(this.dir, name), 'utf8'));
        assertSpaceId(data?.id);
        if (name !== `${data.id}.json`) throw new Error(tr('非法的讨论 id'));
        out.push(data);
      } catch (e) {
        console.warn(tr('跳过无法读取的记录 {0}：{1}', [name, e.message]));
      }
    }
    return out;
  }

  save(data) {
    const file = this.file(data.id);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }

  createLegacyBackup() {
    const root = directChild(physicalPath(path.dirname(this.dir)), 'legacy-backup');
    fs.mkdirSync(root, { recursive: true });
    const stamp = new Date().toISOString().replace(/:/g, '-');
    for (let n = 0; ; n++) {
      const dir = path.join(root, n ? `${stamp}-${n}` : stamp);
      try { fs.mkdirSync(dir); return dir; }
      catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
  }

  backupLegacy(id, backupDir, inUse) {
    const dir = spaceDirectory(this.dir, id);
    const root = directChild(physicalPath(path.dirname(this.dir)), 'legacy-backup');
    if (path.relative(directChild(root, path.basename(backupDir)), backupDir) !== '') throw new Error(tr('目录超出了空间的数据范围'));
    const record = directChild(this.dir, path.basename(this.file(id)));
    const moves = [];
    function collect(from, to) {
      if (!inUse(from)) { moves.push([from, to]); return; }
      // 完整的共享目录（包括联接）留在原处，只需拆分通往共享子目录的那些祖先。
      if (inUse(from, { includeChildren: false }) || !fs.lstatSync(from).isDirectory()) return;
      for (const name of fs.readdirSync(from)) collect(path.join(from, name), path.join(to, name));
    }
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) collect(dir, path.join(backupDir, id));
    moves.push([record, path.join(backupDir, path.basename(record))]); // 记录最后移，下次启动才能重试。
    for (const [, to] of moves) fs.mkdirSync(path.dirname(to), { recursive: true });

    const rename = (from, to) => {
      if (fs.lstatSync(to, { throwIfNoEntry: false })) throw new Error(tr('目标已存在：{0}', [to]));
      fs.renameSync(from, to);
    };
    const moved = [];
    try {
      for (const [from, to] of moves) {
        rename(from, to);
        moved.push([from, to]);
      }
    } catch (e) {
      const errors = [e.message];
      for (const [from, to] of moved.reverse()) {
        try { rename(to, from); }
        catch (restoreError) { errors.push(tr('无法将 {0} 移回 {1}：{2}', [to, from, restoreError.message])); }
      }
      throw new Error(errors.join('\n'));
    }
  }

  remove(id) {
    fs.rmSync(this.file(id), { force: true });
  }
}
