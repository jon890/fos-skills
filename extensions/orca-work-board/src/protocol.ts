import type { Decision, Proof, PressResult, Query, Answer, Command, Outcome } from "../../../modules/work-board/panel.ts"

type Scoped<T> = T & { generation?: string | null }

declare module "orca" {
  interface PluginRequests {
    "board.prepare": { input: Scoped<Decision>; output: boolean }
    "board.press": { input: Scoped<Proof>; output: PressResult }
    "board.inquiry": { input: Scoped<{ token: string }>; output: boolean }
    "board.action": { input: Scoped<Command>; output: Outcome }
    "board.read": { input: Scoped<Query>; output: Scoped<Answer> }
  }
  interface PluginPanelEvents {
    "board.proof": Proof
    "board.changed": null
    "board.workspace": null
  }
}
