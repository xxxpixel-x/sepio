// 拼接多行时累计未取整的 token 数，最后对整段文本取整。
export function unroundedTokens(text) {
  let tokens = 0;
  for (const ch of String(text || '')) tokens += /\p{Script=Han}/u.test(ch) ? 1 : 0.25;
  return tokens;
}

export const estimateTokens = (text) => Math.ceil(unroundedTokens(text));

export const STOP_WORDS = new Set([
  ...'使用 不用 改用 采用 支持 需要 可以 不能 不要 项目 文件 代码 方式 默认 问题 方案 目前 现在 已经 一个 这个 进行 处理 设置 配置 项目文件 项目代码 配置文件'.split(' '),
  ...'the and for with not from that this are was were have has had will can should must only when into over also more same before after always never to in on of is it by as at or be no do if we an'.split(' '),
  ...'use using used project file files code default support need needs way issue plan'.split(' '),
  // 相邻泛词之间也会切出双字，如「项目文件」中的「目文」。
  ...tokenize('使用项目文件 项目代码 配置文件'),
]);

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
