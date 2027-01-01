import { randomUUID } from "node:crypto"
import { realpathSync } from "node:fs"
import { isAbsolute } from "node:path"
import { mainCheckout } from "../../../skills/orch/scripts/lib/git.ts"

type Context = { workspaceId?: string } | null
type Listing = { workspaces: { id: string; hostId: string | null; path: string }[]; truncated: boolean }
type Workspace = { id: string | null; root: string | null; generation: string }

// 이름과 브랜치로 다른 저장소를 고르지 않는다. 경로를 확인하지 못해도 목록에서 직접 고를 수 있다.
export function workspaceRoot(id: string, list: Listing) {
  if (!id || list.truncated) return null
  const rows = list.workspaces.filter((row) => row.id === id)
  if (rows.length !== 1 || rows[0].hostId !== "local" || !isAbsolute(rows[0].path)) return null
  try {
    return mainCheckout(realpathSync(rows[0].path))
  } catch {
    return null
  }
}

export function workspaceMonitor(context: () => Promise<Context>, list: () => Promise<Listing>, changed: () => void) {
  let active: Workspace | undefined
  let revision = 0

  function invalidate() {
    revision++
    if (!active) return
    active = undefined
    changed()
  }

  function focus(next: Context) {
    if (!active || !next?.workspaceId || next.workspaceId !== active.id) invalidate()
  }

  async function inspect(onChanged?: () => void) {
    const before = revision
    try {
      const id = (await context())?.workspaceId || null
      const root = id ? workspaceRoot(id, await list()) : null
      // 처음 읽는 중에는 아직 active가 없어 focus가 패널에 갱신을 알리지 못한다.
      if (before !== revision) {
        onChanged?.()
        return
      }
      if (active && (active.id !== id || active.root !== root)) {
        invalidate()
        onChanged?.()
        return
      }
      active ??= { id, root, generation: randomUUID() }
      return active
    } catch {
      // 호스트가 읽기를 거절하면 이전 세대의 키와 승인 확인도 폐기한다.
      if (before === revision) invalidate()
      return
    }
  }

  function live(expected: Workspace) {
    return active === expected
  }

  async function current(expected: Workspace) {
    return live(expected) && (await inspect()) === expected && live(expected)
  }

  return { focus, inspect, current, live }
}
