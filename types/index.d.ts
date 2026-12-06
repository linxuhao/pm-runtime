export type PmView = {
  goal: string
  focus: string
  tree: { depth: number; mark: string; label: string; isFocus: boolean }[]
  decisions: string[]
  questions: string[]
}

declare module 'claude-code' {
  interface PluginState {
    'pm-runtime': {
      view: Shaped<PmView | null>
      /** The session's books, kept with the transcript; src/store.ts and src/core/model.ts give their shapes. */
      project: any
      decisions: any
      log: any
      prompts: any
      runtime: any
      archive: any
      /** Whether this process already sent the brief into the conversation (not kept with the transcript). */
      briefed: boolean
    }
  }
}
