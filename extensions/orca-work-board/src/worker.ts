import type { OrcaWorkerApi } from "orca/worker"
import { installedPanel } from "../../../skills/orch/scripts/lib/board-queries/runtime-panel.ts"

export default function activate(orca: OrcaWorkerApi) {
  const { read, act } = installedPanel((panel) => orca.panels.post("board.changed", null, { panel }))
  orca.panels.handle("board.action", (input, { panel }) => (panel.surface === "panel" && panel.contributionId === "panel" ? act(panel.id, input) : "denied"))
  orca.panels.handle("board.read", (input, { panel, signal }) => {
    if (panel.surface !== "panel" || panel.contributionId !== "panel") return { ok: false, kind: "denied" } as const
    return read(input, signal)
  })
}
