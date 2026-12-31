import type { Query, Answer } from "../../../modules/work-board/panel.ts"

declare module "orca" {
  interface PluginRequests {
    "board.read": { input: Query; output: Answer }
  }
  interface PluginPanelEvents {
    "board.changed": null
  }
}
