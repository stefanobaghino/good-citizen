// What the mod keeps in `$.state`, for this session only.

/** The hygiene loop guard's memory of one set of command kinds. */
export type LoopState = { count: number; rules: string[] }

declare module 'claude-code' {
  interface PluginState {
    'good-citizen': {
      /** Acknowledged deny-once findings: a retry of the same command passes. */
      acks: string[]
      /** Hygiene loop guard, keyed by the command kinds checked together. */
      loops: Record<string, LoopState>
    }
  }
}
