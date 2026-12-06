// A decision is the human's only if its quote is the human's own words. The adapter keeps
// the prompts the person typed; a quote must be found in one of them.

/** Folds what a model tends to change when it copies text: width, case, spacing, quotes, punctuation. */
export const fold = (s: string): string =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’“”"'`「」『』]/g, '')
    .replace(/[\s\p{P}]+/gu, '')

export const MIN_QUOTE = 2

/** The prompt the quote comes from, or undefined. */
export const findQuote = (quote: string, prompts: readonly string[]): string | undefined => {
  const q = fold(quote)
  if (q.length < MIN_QUOTE) return undefined
  for (let i = prompts.length - 1; i >= 0; i -= 1) if (fold(prompts[i]!).includes(q)) return prompts[i]
  return undefined
}
