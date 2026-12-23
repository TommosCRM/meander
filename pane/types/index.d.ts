export type Step = { label: string; done: boolean; runs: boolean; red: boolean; waits?: boolean; unproven?: boolean; unread?: boolean; hand?: boolean }
export type Task = { id: string; title: string; status: 'new' | 'running' | 'blocked' | 'done'; note: string; source: string; explain: string; check: string; asks: string[]; steps: Step[]; prs: number[]; left: string[] }
export type OpenQuestion = { id: string; task: string; question: string }
export type Plan = { tasks: Task[]; questions: OpenQuestion[]; approved: string[]; paused: string[]; started: string[]; checked: string[]; error: string }
export type Act = { text: string; since: string }
export type LiveTask = { working: boolean; now: Act[]; waits: Act[]; steps: Step[] }
export type Stood = { task: string; title: string; since: string }
export type Cores = { at: string; busy1: number; busy3: number; load: number; cores: number; ramAvailMb?: number; psiMemSome?: number | null; freeTurn?: boolean; verdict: string; stopped: Stood[]; log: { at: string; text: string }[] }
export type Oracle = { at: string; ok: boolean; load: number | null; cores: number; slots: number; slotsBusy: number; gatesRunning?: boolean; error?: string | null }
export type Live = { at: string; error: string; tasks: { [id: string]: LiveTask }; box?: Cores; oracle?: Oracle }

declare module 'claude-code' {
  interface PluginState {
    'the-plan': { plan: Shaped<Plan>; chosen: Shaped<string>; told: Shaped<string>; live: Shaped<Live>; tick: Shaped<number> }
  }
}
