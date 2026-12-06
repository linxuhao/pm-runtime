export type PmView = {
  goal: string
  focus: string
  tree: { depth: number; mark: string; label: string; isFocus: boolean }[]
  decisions: string[]
  questions: string[]
}

declare module 'claude-code' {
  interface PluginState {
    'pm-runtime': { view: Shaped<PmView | null> }
  }
}
