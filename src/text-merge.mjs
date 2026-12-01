// Line tokens include their terminator. The last token can end at EOF.
export function splitLines(text) {
  return (text ?? '').match(/[^\n]*\n|[^\n]+/g) || [];
}

function hunk(a, b, start, x, y) {
  return { oldStart: start, oldCount: x - start, newStart: start, newCount: y - start,
    removed: a.slice(start, x), added: b.slice(start, y) };
}

// Myers' frontier at distance d has d+1 reachable diagonals. Keep only their
// endpoints for backtracking. Bound both frontier memory and snake comparisons.
function shortestEdits(a, b, start, n, m) {
  const limit = Math.min(2000, n + m);
  if (Math.abs(n - m) > limit) return null;
  const trace = [new Int32Array([0])]; // common prefix has already been stripped
  let work = 0;
  for (let d = 1; d <= limit; d++) {
    const prev = trace[d - 1], next = new Int32Array(d + 1);
    for (let i = 0; i <= d; i++) {
      const down = i === 0 || (i < d && prev[i - 1] < prev[i]);
      let x = down ? prev[i] : prev[i - 1] + 1;
      let y = x - (2 * i - d);
      while (x < n && y < m && a[start + x] === b[start + y]) { x++; y++; work++; }
      if (++work > 4_000_000) return null;
      next[i] = x;
      if (x !== n || y !== m) continue;
      const edits = [];
      for (let dist = d; dist > 0; dist--) {
        const frontier = trace[dist - 1], index = (x - y + dist) / 2;
        const insert = index === 0 || (index < dist && frontier[index - 1] < frontier[index]);
        const diagonal = x - y + (insert ? 1 : -1);
        x = frontier[insert ? index : index - 1];
        y = x - diagonal;
        edits.push({ x: start + x, y: start + y, insert });
      }
      return edits.reverse();
    }
    trace.push(next);
  }
  return null;
}

export function createPatch(before, after) {
  const a = splitLines(before), b = splitLines(after);
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  if (start === endA && start === endB) return [];
  const edits = start < endA && start < endB && shortestEdits(a, b, start, endA - start, endB - start);
  if (!edits) return [hunk(a, b, start, endA, endB)];
  const patch = [];
  for (const { x, y, insert } of edits) {
    let h = patch.at(-1);
    if (!h || x !== h.oldStart + h.oldCount || y !== h.newStart + h.newCount) {
      h = { oldStart: x, oldCount: 0, newStart: y, newCount: 0, removed: [], added: [] };
      patch.push(h);
    }
    if (insert) { h.added.push(b[y]); h.newCount++; }
    else { h.removed.push(a[x]); h.oldCount++; }
  }
  return patch;
}

export function validPatch(patch) {
  if (!Array.isArray(patch)) return false;
  let oldEnd = 0, newEnd = 0;
  for (const h of patch) {
    if (!h || ![h.oldStart, h.newStart, h.oldCount, h.newCount].every(n => Number.isSafeInteger(n) && n >= 0)
        || h.oldStart < oldEnd || h.oldStart - oldEnd !== h.newStart - newEnd
        || !Array.isArray(h.removed) || h.oldCount !== h.removed.length
        || !Array.isArray(h.added) || h.newCount !== h.added.length
        || !h.removed.every(s => typeof s === 'string') || !h.added.every(s => typeof s === 'string')) return false;
    oldEnd = h.oldStart + h.oldCount;
    newEnd = h.newStart + h.newCount;
  }
  return true;
}

function apply(text, patch, reverse) {
  if (!validPatch(patch)) return { ok: false };
  const lines = splitLines(text), chunks = [];
  let end = 0;
  for (const h of patch) {
    const start = reverse ? h.newStart : h.oldStart;
    const expected = reverse ? h.added : h.removed;
    if (start > lines.length || !expected.every((line, i) => line === lines[start + i])) return { ok: false };
    chunks.push(lines.slice(end, start).join(''), (reverse ? h.removed : h.added).join(''));
    end = start + expected.length;
  }
  chunks.push(lines.slice(end).join(''));
  return { ok: true, text: chunks.join('') };
}

export const applyPatch = (before, patch) => apply(before, patch, false);
export const reversePatch = (after, patch) => apply(after, patch, true);

function overlaps(a, b) {
  const aEnd = a.oldStart + a.oldCount, bEnd = b.oldStart + b.oldCount;
  if (!a.oldCount) return a.oldStart >= b.oldStart && a.oldStart <= bEnd;
  if (!b.oldCount) return b.oldStart >= a.oldStart && b.oldStart <= aEnd;
  return a.oldStart < bEnd && b.oldStart < aEnd;
}

export function merge3Strict(base, ours, theirs) {
  const left = createPatch(base, ours), right = createPatch(base, theirs);
  const lines = splitLines(base), chunks = [];
  let i = 0, j = 0, end = 0;
  while (i < left.length || j < right.length) {
    const a = left[i], b = right[j];
    if (a && b && overlaps(a, b)) return { ok: false, conflict: true };
    const h = !b || (a && a.oldStart < b.oldStart) ? left[i++] : right[j++];
    chunks.push(lines.slice(end, h.oldStart).join(''), h.added.join(''));
    end = h.oldStart + h.oldCount;
  }
  chunks.push(lines.slice(end).join(''));
  return { ok: true, text: chunks.join('') };
}
