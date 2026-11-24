// 拼接多行时累计未取整的 token 数，最后对整段文本取整。
export function unroundedTokens(text) {
  let tokens = 0;
  for (const ch of String(text || '')) tokens += /\p{Script=Han}/u.test(ch) ? 1 : 0.25;
  return tokens;
}

export const estimateTokens = (text) => Math.ceil(unroundedTokens(text));

export function tokenize(text) {
  const segments = String(text ?? '').normalize('NFKC').toLowerCase()
    .split(/(\p{Script=Han}+|\p{Script=Hiragana}+|[\p{Script=Katakana}\u30fc]+|\p{Script=Hangul}+|\p{Script=Thai}+)/u);
  const words = [];
  for (const [index, segment] of segments.entries()) {
    // split 的捕获段按同一文字的相邻两字切，其间的其他文字按整词切。
    if (index % 2 === 1) {
      const chars = [...segment];
      if (chars.length === 1 && /\p{Script=Han}/u.test(segment)) words.push(segment);
      for (let i = 1; i < chars.length; i++) words.push(chars[i - 1] + chars[i]);
    } else {
      for (const [word] of segment.matchAll(/[\p{L}\p{N}_]+/gu)) {
        if ([...word].length >= 2) words.push(word);
      }
    }
  }
  return words;
}
