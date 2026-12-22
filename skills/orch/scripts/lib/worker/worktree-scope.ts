// worker 행의 워크트리가 이 저장소의 것인지 가린다. 사용처: status/orch-status.ts, session/remaining.ts.
// Run 하나가 여러 저장소의 worker 를 맡을 수 있어(ADR-035) Run 의 행을 그대로 세면 다른 저장소의 worker 를 이 저장소 일로 센다.
// 폴더가 있으면 그 주 checkout 으로, 없으면 경로 접두로 가린다. repo 는 주 checkout 이다

import { existsSync } from "node:fs"
import { resolve, sep } from "node:path"
import { worktreeOf } from "../../core/movement.ts"
import { mainCheckout } from "../git.ts"

export function ownWorktree(repo: string, row: Record<string, unknown>): boolean {
  const path = worktreeOf(row)
  if (!path) return false
  const full = resolve(path)
  if (existsSync(full)) return mainCheckout(full) === repo
  return full === repo || full.startsWith(repo + sep)
}
