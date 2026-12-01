import fs from 'node:fs';
import path from 'node:path';
import { threadId } from 'node:worker_threads';

let serial = 0;
const temp = file => `${file}.${process.pid}.${threadId}.${++serial}.tmp`;
const pause = new Int32Array(new SharedArrayBuffer(4));

function rename(from, to) {
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(from, to); return; }
    catch (err) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(err.code) || attempt >= 4) throw err;
      Atomics.wait(pause, 0, 0, 5 * (attempt + 1));
    }
  }
}

// Stage the verified previous bytes too. A crash can leave either generation
// as primary, but never a partial backup or a gap between the two renames.
function replace(file, stage, verifyBackup) {
  const tmp = temp(file);
  try {
    const result = stage(tmp);
    if (verifyBackup && fs.existsSync(file)) {
      replace(file + '.bak', backup => {
        fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
        verifyBackup(backup);
      });
    }
    rename(tmp, file);
    return result;
  } finally { fs.rmSync(tmp, { force: true }); }
}

export function atomicWrite(file, bytes, verifyPrevious) {
  replace(file, tmp => fs.writeFileSync(tmp, bytes, { flag: 'wx' }),
    verifyPrevious && (backup => verifyPrevious(fs.readFileSync(backup, 'utf8'))));
}

export async function atomicWriteAsync(file, bytes, verifyPrevious, current) {
  const tmp = temp(file), backup = temp(file + '.bak');
  let stagedBackup = false;
  try {
    await fs.promises.writeFile(tmp, bytes, { flag: 'wx' });
    if (!current()) return;
    if (verifyPrevious && fs.existsSync(file)) {
      const previous = await fs.promises.readFile(file);
      if (!current()) return;
      verifyPrevious(previous.toString('utf8'));
      await fs.promises.writeFile(backup, previous, { flag: 'wx' });
      stagedBackup = true;
    }
    // A synchronous superseder waits for this publication to release its handles.
    if (!current()) return;
    if (stagedBackup) rename(backup, file + '.bak');
    rename(tmp, file);
  } finally {
    await Promise.all([tmp, backup].map(p => fs.promises.rm(p, { force: true })));
  }
}

export const encodeLines = rows => rows.map(row => JSON.stringify(row) + '\n').join('');

function append(file, write) {
  const fd = fs.openSync(file, 'a+');
  try {
    const { size } = fs.fstatSync(fd), last = Buffer.alloc(1);
    try {
      let start = size;
      if (size && fs.readSync(fd, last, 0, 1, size - 1) && last[0] !== 10) {
        fs.writeFileSync(fd, '\n');
        start++;
      }
      return write(fd, start);
    } catch (err) { fs.ftruncateSync(fd, size); throw err; }
  } finally { fs.closeSync(fd); }
}

export function appendLines(file, bytes) {
  if (bytes) append(file, fd => fs.writeFileSync(fd, bytes));
}

function writeRows(fd, rows, offset) {
  const positions = [];
  for (const row of rows) {
    const bytes = Buffer.from(JSON.stringify(row) + '\n');
    fs.writeFileSync(fd, bytes);
    positions.push({ offset, length: bytes.length - 1 });
    offset += bytes.length;
  }
  return positions;
}

export function appendRows(file, rows) {
  return rows.length ? append(file, (fd, start) => writeRows(fd, rows, start)) : [];
}

export function replaceRows(file, rows, validatePrevious) {
  return replace(file, tmp => {
    const fd = fs.openSync(tmp, 'wx');
    try { return writeRows(fd, rows, 0); } finally { fs.closeSync(fd); }
  }, validatePrevious && (backup => scanLines(backup, text => validatePrevious(JSON.parse(text)))));
}

export async function appendExistingAsync(file, bytes, current) {
  // No O_CREAT: an invalidated open must never resurrect a deleted space.
  const handle = await fs.promises.open(file, fs.constants.O_RDWR | fs.constants.O_APPEND);
  try {
    const { size } = await handle.stat(), last = Buffer.alloc(1);
    if (size && (await handle.read(last, 0, 1, size - 1)).bytesRead && last[0] !== 10) bytes = '\n' + bytes;
    if (current()) await handle.writeFile(bytes);
  } finally { await handle.close(); }
}

function quarantine(file) {
  const copy = `${file}.corrupt.${Date.now()}.${process.pid}.${++serial}`;
  fs.copyFileSync(file, copy, fs.constants.COPYFILE_EXCL);
  return copy;
}

export function restoreSnapshot(file, bytes, source, reason, report) {
  const copy = fs.existsSync(file) ? quarantine(file) : null;
  atomicWrite(file, bytes);
  report({ file, source, quarantine: copy, reason });
}

export function readVerified(file, parse, report) {
  try { return { value: parse(fs.readFileSync(file, 'utf8')), restored: false }; }
  catch (err) {
    // A busy or unreadable primary says nothing about its contents.
    if (err.unsupportedSchema || (err.code && err.code !== 'ENOENT')) throw err;
    let bytes;
    try { bytes = fs.readFileSync(file + '.bak'); }
    catch (backupError) { throw backupError.code === 'ENOENT' ? err : backupError; }
    const value = parse(bytes.toString('utf8')); // verify before touching the primary
    restoreSnapshot(file, bytes, 'backup', err.message, report);
    return { value, restored: true };
  }
}

export function verifyLines(text, validate) {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) validate(JSON.parse(line));
}

// Split on newline bytes before decoding. UTF-8 characters and long records
// may span multiple buffers. Offsets remain valid across subsequent appends.
function scanLines(file, visit) {
  const fd = fs.openSync(file, 'r'), buffer = Buffer.allocUnsafe(64 * 1024);
  let offset = 0, number = 0, fragments = [];
  function line(end) {
    const bytes = fragments.length ? Buffer.concat([...fragments, end]) : end;
    fragments = [];
    number++;
    const text = bytes.toString('utf8');
    visit(text, { file, offset, length: bytes.length }, number);
    offset += bytes.length + 1;
  }
  try {
    let size;
    while ((size = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      const chunk = buffer.subarray(0, size);
      let start = 0, newline;
      while ((newline = chunk.indexOf(10, start)) >= 0) {
        line(chunk.subarray(start, newline));
        start = newline + 1;
      }
      if (start < size) fragments.push(Buffer.from(chunk.subarray(start)));
    }
    if (fragments.length) line(Buffer.alloc(0));
  } finally { fs.closeSync(fd); }
}

export function readRow({ file, offset, length }) {
  const fd = fs.openSync(file, 'r'), bytes = Buffer.allocUnsafe(length);
  try {
    let n = 0;
    while (n < length) {
      const count = fs.readSync(fd, bytes, n, length - n, offset + n);
      if (!count) throw new Error('Truncated journal record in ' + file);
      n += count;
    }
    return JSON.parse(bytes.toString('utf8'));
  } finally { fs.closeSync(fd); }
}

export function readJsonLines(file, validate, report, project) {
  function read(target) {
    const rows = [];
    let reason;
    try {
      scanLines(target, (text, position, n) => {
        try {
          const row = validate(JSON.parse(text));
          rows.push(project ? project(row, position) : row);
        } catch (err) { reason ??= 'Line ' + n + ': ' + err.message; }
      });
    } catch (err) { return { rows, reason: err.message, missing: err.code === 'ENOENT' }; }
    return { rows, reason };
  }
  const primary = read(file);
  if (!primary.reason && primary.rows.length) return primary.rows;
  const backup = !primary.rows.length && fs.existsSync(file + '.bak') ? read(file + '.bak') : null;
  if (!primary.reason && !backup?.rows.length) return primary.rows;
  if (primary.missing && !backup) return [];
  if (primary.missing && backup?.reason && !backup.rows.length) throw new Error(backup.reason);
  const restored = !!backup?.rows.length;
  const rows = restored ? backup.rows : primary.rows;
  const copy = primary.missing ? null : quarantine(file);
  const positions = replaceRows(file, rows);
  report({ file, source: restored ? 'backup' : 'jsonl', quarantine: copy, reason: primary.reason || 'Empty log' });
  return project ? rows.map((row, i) => project(row, { file, ...positions[i] })) : rows;
}

export function reportRecovery(issues, issue) {
  issues.push({ ...issue, recoveredAt: Date.now() });
  console.warn(`Recovered ${path.basename(issue.file)} (${issue.source}): ${issue.reason}`);
}
