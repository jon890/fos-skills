import type { OrcaWorkerApi } from "orca/worker"
import { installedReader } from "../../../skills/orch/scripts/lib/board-queries/runtime-panel.ts"

export default function activate(orca: OrcaWorkerApi) {
  const read = installedReader()
  orca.panels.handle("board.read", (input, { panel, signal }) => {
    if (panel.surface !== "panel" || panel.contributionId !== "panel") return { ok: false, kind: "denied" } as const
    return read(input, signal)
  })
}
