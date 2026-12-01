import test from 'node:test';
import assert from 'node:assert/strict';
import { splitLines, createPatch, applyPatch, reversePatch, merge3Strict } from '../src/text-merge.mjs';

test('line tokens and multi-hunk patches preserve mixed line endings, empty lines and EOF', () => {
  for (const s of ['', '\n', '\r\n', '\r', 'a\n\nb', 'a\r\nb\nc\r']) assert.equal(splitLines(s).join(''), s);
  assert.deepEqual(splitLines(''), []);
  const before = 'a\r\nb\nc\r\nd', after = 'A\r\nb\nc\r\nD\nlast';
  const patch = createPatch(before, after);
  assert.deepEqual(patch, [
    { oldStart: 0, newStart: 0, oldCount: 1, newCount: 1, removed: ['a\r\n'], added: ['A\r\n'] },
    { oldStart: 3, newStart: 3, oldCount: 1, newCount: 2, removed: ['d'], added: ['D\n', 'last'] },
  ]);
  assert.deepEqual(applyPatch(before, patch), { ok: true, text: after });
  assert.deepEqual(reversePatch(after, patch), { ok: true, text: before });
  assert.deepEqual(applyPatch('different\n' + before, patch), { ok: false });
  assert.deepEqual(reversePatch(after.replace('D\n', 'wrong\n'), patch), { ok: false });
  assert.deepEqual(applyPatch(before, [{ ...patch[0], oldCount: 10 }]), { ok: false });
  assert.deepEqual(applyPatch(null, createPatch(null, 'new')), { ok: true, text: 'new' });
});

test('Myers gives a shortest edit script on repeated lines and bounds work on complete replacements', () => {
  // Compare with an independent insertion/deletion distance, exhaustively for short inputs.
  const texts = [''];
  for (let n = 1; n <= 4; n++) for (let bits = 0; bits < 2 ** n; bits++) {
    texts.push(Array.from({ length: n }, (_, i) => bits & (1 << i) ? 'x\n' : 'y\n').join(''));
  }
  for (const before of texts) for (const after of texts) {
    const a = splitLines(before), b = splitLines(after);
    let distance = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (const line of a) {
      const next = [distance[0] + 1];
      for (let j = 0; j < b.length; j++) next.push(line === b[j] ? distance[j] : Math.min(next[j], distance[j + 1]) + 1);
      distance = next;
    }
    const patch = createPatch(before, after);
    assert.equal(patch.reduce((sum, h) => sum + h.oldCount + h.newCount, 0), distance.at(-1));
    assert.equal(applyPatch(before, patch).text, after);
    assert.equal(reversePatch(after, patch).text, before);
  }
  const old = 'head\n' + 'a\n'.repeat(25_000) + 'tail', replacement = 'head\n' + 'b\n'.repeat(25_000) + 'tail';
  const patch = createPatch(old, replacement);
  assert.equal(patch.length, 1);
  assert.equal(patch[0].oldCount, 25_000);
  assert.equal(applyPatch(old, patch).text, replacement);
});

test('strict merge interleaves disjoint hunks and rejects identical or touching edits', () => {
  const base = 'a\r\nb\r\nc\r\nd';
  assert.deepEqual(merge3Strict(base, 'A\r\nb\r\nc\r\nD', 'a\r\nB\r\nc\r\nd'), { ok: true, text: 'A\r\nB\r\nc\r\nD' });
  const insert = 'a\r\nnew\r\nb\r\nc\r\nd';
  assert.equal(merge3Strict(base, insert, 'a\r\nb\r\nc\r\nnew\r\nd').text, 'a\r\nnew\r\nb\r\nc\r\nnew\r\nd');
  for (const other of [insert, insert.replace('new', 'other'), base.replace('b\r\n', 'B\r\n'), base.replace('a\r\n', '')]) {
    assert.deepEqual(merge3Strict(base, insert, other), { ok: false, conflict: true });
  }
  const same = base.replace('c\r\n', 'C\r\n');
  assert.deepEqual(merge3Strict(base, same, same), { ok: false, conflict: true });
});
