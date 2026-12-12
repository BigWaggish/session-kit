export type CoordTask = { id: string; title: string; status: string; model?: string }
export type CoordView = { goal: string; tasks: CoordTask[] }

declare module 'claude-code' {
  interface PluginState {
    'session-kit': { view: Shaped<CoordView> }
  }
}
