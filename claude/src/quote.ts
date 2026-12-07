// GENERATED from core/quote.ts by scripts/sync-core.mjs. Do not edit: edit core/quote.ts and run npm run sync.
// A decision is the human's only if its quote is the human's own words. The adapter keeps
// the prompts the person typed; a quote must be found in one of them.

/** Folds what a model tends to change when it copies text: width, case, spacing, quotes, punctuation. */
export const fold = (s: string): string =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’“”"'`「」『』]/g, '')
    .replace(/[\s\p{P}]+/gu, '')

/**
 * A quote shorter than this (folded) is found only as a whole prompt, or a whole line of one:
 * "ok" must not match "token", nor "可以" the question "这样可以吗？", but "Q6 加上。" on a
 * line of its own under other text counts.
 */
export const MIN_QUOTE = 6
/** A short quote ("同意", "yes") counts only from this many recent prompts. */
export const SHORT_QUOTE_RECENT = 10

/** The prompt the quote comes from, or undefined. */
export const findQuote = (quote: string, prompts: readonly string[]): string | undefined => {
  const q = fold(quote)
  if (!q) return undefined
  if (q.length < MIN_QUOTE) {
    for (let i = prompts.length - 1; i >= Math.max(0, prompts.length - SHORT_QUOTE_RECENT); i -= 1) {
      const prompt = prompts[i]!
      if (fold(prompt) === q || prompt.split(/\r?\n/).some(line => fold(line) === q)) return prompt
    }
    return undefined
  }
  for (let i = prompts.length - 1; i >= 0; i -= 1) if (fold(prompts[i]!).includes(q)) return prompts[i]
  return undefined
}
