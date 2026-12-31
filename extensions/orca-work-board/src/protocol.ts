import type { Decision, Proof, PressResult, Query, Answer, Command, Outcome } from "../../../modules/work-board/panel.ts"

declare module "orca" {
  interface PluginRequests {
    "board.prepare": { input: Decision; output: boolean }
    "board.press": { input: Proof; output: PressResult }
    "board.action": { input: Command; output: Outcome }
    "board.read": { input: Query; output: Answer }
  }
  interface PluginPanelEvents {
    "board.proof": Proof
    "board.changed": null
  }
}
