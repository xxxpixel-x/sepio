import { t as tr } from './i18n.mjs';
import { verifyLines } from './persistence.mjs';

export const SPACE_SCHEMA_VERSION = 2;
const ID_RE = /^[a-z0-9-]{8,64}$/i;
export function assertSpaceId(id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new Error(tr('非法的讨论 id'));
}

export function checkVersion(data) {
  if (!Object.hasOwn(data, 'schemaVersion')) return;
  const v = data.schemaVersion;
  if (!Number.isSafeInteger(v) || v < 1 || v > SPACE_SCHEMA_VERSION) {
    throw Object.assign(new Error('Unsupported space schemaVersion ' + JSON.stringify(v)), { unsupportedSchema: v > SPACE_SCHEMA_VERSION });
  }
}

export function metadata(id, raw) {
  const data = JSON.parse(raw);
  assertSpaceId(data?.id);
  if (data.id !== id) throw new Error(tr('非法的讨论 id'));
  checkVersion(data);
  if (data.messages != null && !Array.isArray(data.messages)) throw new Error('Invalid space messages');
  return data;
}

export function validOp(row) {
  if (row?.v !== 2 || !['meta', 'upsert'].includes(row.op)
      || (row.op === 'upsert' && (typeof row.message?.id !== 'string' || !row.message.id))
      || ('nextSeq' in row && (!Number.isSafeInteger(row.nextSeq) || row.nextSeq < 1))
      || ('seq' in row && (!Number.isSafeInteger(row.seq) || row.seq < 1))
      || ('updatedAt' in row && !Number.isFinite(row.updatedAt))) throw new Error('Invalid message log record');
  return row;
}

export const verifyLog = raw => verifyLines(raw, validOp);
