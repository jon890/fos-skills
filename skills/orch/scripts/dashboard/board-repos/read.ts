// 패널은 등록 전체를 읽고 웹은 열린 메인이 있는 곳만 고른다.
// 주 체크아웃 실경로로 워크트리를 합치고, run-list 의 모든 페이지와 터미널 목록을 한 번씩 읽은 뒤 judgeMain 에 넘긴다.
// 루프만 살아 있는 저장소는 메인이 없다고 본다. 다른 저장소를 대신 맡는 설정은 넣지 않는다.
// 등록이 없으면 그 저장소를 빼는 빈 결과다. 등록이나 Orca 를 읽지 못하면 목록 전체가 실패다.
// 이 함수는 git 과 Orca 를 동기로 부른다. 대시보드 이벤트 루프에서는 createLiveBoardRepos 가 다른 스레드에서 부른다.
// 설계: docs/features/board/dashboard-board/design.md 의 「로컬 조회」.

import { judgeMain } from "../../core/main-coordinator.ts"
import type { TerminalFact } from "../../core/main-coordinator.ts"
import { readRunEntries } from "../../lib/coordinator/loop.ts"
import type { RunRead } from "../../lib/coordinator/loop.ts"
import { type CheckoutHint, registeredCheckoutRows, runCoordinators, terminalFacts } from "../../lib/coordinator/main-coordinator.ts"
import { givenRoot } from "../../lib/paths.ts"

const COMMAND_TIMEOUT_MS = 10_000

export type CheckoutLabel = { root: string; label: string }

export type OpenMainDeps = {
  checkouts(): { ok: true; repos: CheckoutLabel[]; selected?: true } | { ok: false }
  coordinators(): Map<string, string> | string
  terminals(): Map<string, TerminalFact> | string
  runs(root: string): RunRead
}

export type OpenMain = { root: string; label: string; runs: string[] }

export type OpenMainRead = { ok: true; repos: OpenMain[]; selected?: true } | { ok: false }

export function readOpenMains(deps: OpenMainDeps = liveDeps()): OpenMainRead {
  const read = readRegisteredMains(deps)
  return read.ok ? { ok: true, repos: read.repos.filter((row) => row.runs.length > 0) } : read
}

export function readRegisteredMains(deps: OpenMainDeps = liveDeps()): OpenMainRead {
  const checkouts = deps.checkouts()
  if (!checkouts.ok) return { ok: false }
  const coordinators = deps.coordinators()
  if (typeof coordinators === "string") return { ok: false }
  const terminals = deps.terminals()
  if (typeof terminals === "string") return { ok: false }
  const repos: OpenMain[] = []
  const seen = new Set<string>()
  for (const row of checkouts.repos) {
    if (!row.root || seen.has(row.root)) continue
    seen.add(row.root)
    const read = deps.runs(row.root)
    if (!read.ok) return { ok: false }
    const verdict = judgeMain(read.entries, coordinators, terminals)
    repos.push({ root: row.root, label: row.label, runs: verdict.kind === "main" ? [...verdict.alive] : [] })
  }
  return { ok: true, repos, ...(checkouts.selected ? { selected: true as const } : {}) }
}

// 프로세스의 ORCH_DIR 은 그 프로세스가 띄운 저장소의 설정이다.
// 그 값이 이 주 체크아웃의 작업 폴더이거나 비어 있을 때만 그대로 쓴다. 다른 고정 경로이거나 옮긴 옛 폴더면 이 저장소의 기본 작업 폴더를 쓴다.
export function ownRegistrationDir(checkout: string, env: string | undefined = process.env.ORCH_DIR): string {
  try {
    const given = givenRoot(checkout, env)
    if (given === null || given.moves) return env ?? ""
    return ""
  } catch {
    return ""
  }
}

export function openMainRuns(root: string): RunRead {
  return readRunEntries(root, ownRegistrationDir(root))
}

export function liveDeps(hint?: CheckoutHint): OpenMainDeps {
  return {
    checkouts() {
      return registeredCheckoutRows(hint)
    },
    coordinators: () => runCoordinators(COMMAND_TIMEOUT_MS),
    terminals: () => terminalFacts(COMMAND_TIMEOUT_MS),
    runs: openMainRuns,
  }
}
