import type { OrcaWorkerApi } from "orca/worker"
import { installedPanel } from "../../../skills/orch/scripts/lib/board-queries/runtime-panel.ts"

export default function activate(orca: OrcaWorkerApi) {
  const { read, act, prepare, press } = installedPanel(
    (panel) => orca.panels.post("board.changed", null, { panel }),
    (panel, proof) => orca.panels.post("board.proof", proof, { panel }),
  )
  orca.panels.handle("board.prepare", (input, { panel }) => panel.surface === "panel" && panel.contributionId === "panel" && prepare(panel.id, input))
  orca.panels.handle("board.press", (input, { panel }) => (panel.surface === "panel" && panel.contributionId === "panel" ? press(panel.id, input) : { ok: false }))
  orca.panels.handle("board.action", (input, { panel }) => (panel.surface === "panel" && panel.contributionId === "panel" ? act(panel.id, input) : "denied"))
  orca.panels.handle("board.read", (input, { panel, signal }) => {
    if (panel.surface !== "panel" || panel.contributionId !== "panel") return { ok: false, kind: "denied" } as const
    return read(input, signal)
  })
}
