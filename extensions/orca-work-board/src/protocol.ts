import type { Query, Answer, Command, Outcome } from "../../../modules/work-board/panel.ts"

declare module "orca" {
  interface PluginRequests {
    "board.action": { input: Command; output: Outcome }
    "board.read": { input: Query; output: Answer }
  }
  interface PluginPanelEvents {
    "board.changed": null
  }
}
