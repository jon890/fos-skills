import type { OrcaWorkerApi, PanelCaller } from "orca/worker"
import { installedPanel } from "../../../skills/orch/scripts/lib/board-queries/runtime-panel.ts"
import { workspaceMonitor } from "./workspace.ts"

function allowed(panel: PanelCaller) {
  return panel.surface === "panel" && panel.contributionId === "panel"
}

export default function activate(orca: OrcaWorkerApi) {
  let runtime: ReturnType<typeof installedPanel> | undefined
  const monitor = workspaceMonitor(
    () => orca.host.call("workspace.readContext"),
    () => orca.host.call("workspace.list"),
    () => {
      runtime?.dispose()
      runtime = undefined
      orca.panels.post("board.workspace", null)
    },
  )
  orca.events.on("workspace.changed", ({ context }) => monitor.focus(context))

  async function session(panel: PanelCaller, generation?: string | null, first = false, onChanged?: () => void) {
    if (!allowed(panel)) return
    const space = await monitor.inspect(onChanged)
    if (!space || !monitor.live(space) || (!first && generation !== space.generation)) return
    const current = () => monitor.current(space)
    runtime ??= installedPanel(
      (panel) => orca.panels.post("board.changed", null, { panel }),
      (panel, proof) => orca.panels.post("board.proof", proof, { panel }),
      current,
      space,
    )
    return { space, current, runtime }
  }

  orca.panels.handle("board.prepare", async (input, { panel }) => {
    const { generation, ...decision } = input ?? {}
    const selected = await session(panel, generation)
    return !!selected && selected.runtime.prepare(panel.id, decision)
  })
  orca.panels.handle("board.press", async (input, { panel }) => {
    const { generation, ...proof } = input ?? {}
    const selected = await session(panel, generation)
    return selected ? selected.runtime.press(panel.id, proof) : { ok: false }
  })
  orca.panels.handle("board.inquiry", async (input, { panel }) => {
    const { generation, ...token } = input ?? {}
    const selected = await session(panel, generation)
    return selected ? selected.runtime.inquire(panel.id, token) : false
  })
  orca.panels.handle("board.action", async (input, { panel }) => {
    const { generation, ...command } = input ?? {}
    const selected = await session(panel, generation)
    return selected ? selected.runtime.act(panel.id, command) : "denied"
  })
  orca.panels.handle("board.read", async (input, { panel, signal }) => {
    const denied = { ok: false, kind: "denied" } as const
    const { generation, ...query } = input ?? {}
    const first = query.part === "list" && query.cursor === null && generation == null
    let changed = false
    const selected = await session(panel, generation, first, () => {
      changed = true
    })
    if (!selected || signal.aborted) return first && changed && !signal.aborted ? ({ ok: false, kind: "changed" } as const) : denied
    if (first) selected.runtime.clear(panel.id)
    const result = await selected.runtime.read(query, signal, selected.space.root, panel.id)
    if (signal.aborted || !(await selected.current())) return denied
    return result.ok ? { ...result, generation: selected.space.generation } : result
  })
}
