export type Watch = {
  taskIds: number[]
  muted?: { tasks: number[]; prs: string[] }
  runs?: string[]
}

declare module 'claude-code' {
  interface PluginState {
    'pr-watch': { watch: Watch; band: string[] }
  }
}
