// 저장소의 메인 코디네이터를 Orca 에서 읽어 정한다. 판정은 core/main-coordinator.ts 의 judgeMain 이 소유한다. 이렇게 정한 이유는 docs/features/orch/orch-main-coordinator/design.md 의 「결정」 에 있다.
//
// findMain(repo):
//     등록이 없으면 조회하지 않고 none 이다.
//     있으면 `orca orchestration run-list` 를 nextCursor 끝까지 읽어 Run 마다 coordinator_handle 을 얻고,
//     `orca terminal list --limit 10000` 으로 터미널마다 agentIdentity 와 connected 를 얻는다.
//     조회가 하나라도 실패하거나 형식이 다르면 unknown 과 이유다. 부르는 쪽은 unknown 이면 넘겨받지 않는다.
// resolveRepoArg(value): 띄우기의 --repo 를 작업 트리 루트 경로로 푼다(함수 위 주석).
// resolveReceiver(to, fromRepo): request 의 --to 를 받는 저장소의 주 checkout 으로 푼다.
//     있는 경로면 그 경로다. 경로가 아니거나 없으면 값의 마지막 이름 조각으로 본다.
//     슬래시가 있는 없는 경로도 그렇다. 지운 경로나 잘못 쓴 경로는 그 이름의 다른 저장소로 갈 수 있다.
//     보낸 저장소 주 checkout 의 부모 아래 같은 이름인 폴더와, `orca repo list` 에서 폴더 이름이나
//     displayName 이 같고 kind 가 없거나 git 인 경로를 본다. 그 폴더 자신이 작업 트리 루트일 때만 후보로 센다.
//     다른 저장소 안의 일반 폴더는 바깥 저장소로 풀지 않는다. 같은 주 checkout 은 하나로 본다.
//     하나가 아니면 후보 목록이다. 목록을 읽지 못하면 error 이고 후보는 쓰지 않는다.
// findReceivingMain(repo, fromRepo): 요청을 받을 메인이다. 그 저장소의 메인(findReachableMain)이 있으면 그 메인이고 via 는 null 이다.
//     없으면 다른 저장소 설정의 pipeline.main_repos 에 그 저장소가 있는 메인이 맡는다(한 메인이 여러 저장소를 맡는다, 사용자 결정 2026-12-11).
//     찾는 순서는 보낸 저장소, 그다음 `orca repo list` 의 git 저장소다. 메인이 있는 첫 저장소를 via 로 돌려준다.
//     main_repos 의 항목은 저장소 경로다. 상대경로는 그 설정을 가진 저장소의 주 checkout 기준이고 `~` 를 홈으로 푼다.
//     설정을 읽지 못한 저장소는 건너뛴다. 작업 폴더를 정하지 못한 저장소도 건너뛰고 한 줄로 알린다(lib/folder-place.ts 의 visitOther). 아무도 맡지 않았는데 목록을 읽지 못했거나 건너뛴 저장소가 있으면 unknown 이다. 그 저장소의 메인이 맡고 있을 수 있어, 없다고 하면 메인 세션을 하나 더 띄운다.
// runAlive(run): 그 Run 의 coordinator_handle 터미널에서 에이전트가 실행 중인가. 읽지 못하면 null.
// findReachableMain(repo), runReachable(run, repo): 요청과 알림을 받을 곳이다. 터미널이 모두 죽었어도 루프가 등록된 Run 으로 살아 있으면 그 Run 이다(함수 위 주석).
// 사용처: loop/lifecycle.ts(loop start), loop/takeover.ts, lib/coordinator/requests.ts(받는 메인과 답 대상), status/orch-status.ts,
//     request/orch-request.ts(resolveReceiver), worker/launch-worker.ts(resolveRepoArg).

import { statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { judgeMain, liveTerminal, loopHeldMain } from "../../core/main-coordinator.ts"
import type { MainVerdict, TerminalFact } from "../../core/main-coordinator.ts"
import { loadConfig } from "../config.ts"
import { real } from "../fs.ts"
import { git, mainCheckout, registeredRoot } from "../git.ts"
import { isRegistered, loopStatus, readLoop, registeredRuns } from "./loop.ts"
import { orcaJson } from "../orca.ts"
import { rethrowUnavailable, visitOther } from "../folder-place.ts"

type Json = Record<string, unknown>
export type MainResult = MainVerdict | { kind: "unknown"; error: string }

const PAGE_LIMIT = "100"

// from 이 있으면 그 터미널 명의로 한 번만 읽는다. 거절돼도 핸들을 다시 고르거나 Run 을 옮기지 않는다(lib/orca.ts 의 asTerminal).
export function runCoordinators(timeoutMs?: number, from?: string): Map<string, string> | string {
  const found = new Map<string, string>()
  const seen = new Set<string>()
  let cursor: string | null = null
  for (;;) {
    const got: { ok: true; data: Json } | { ok: false; error: string } = orcaJson<Json>(["orchestration", "run-list", "--limit", PAGE_LIMIT, ...(cursor ? ["--cursor", cursor] : [])], {
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(from ? { asTerminal: from } : {}),
    })
    if (!got.ok) return got.error
    const runs = got.data?.runs
    if (!Array.isArray(runs)) return "run-list 의 runs 가 배열이 아니다"
    for (const row of runs as Json[]) {
      if (typeof row?.id === "string" && typeof row.coordinator_handle === "string" && row.coordinator_handle) found.set(row.id, row.coordinator_handle)
    }
    const next = got.data?.nextCursor
    if (next === undefined || next === null || next === "") return found
    if (typeof next !== "string" || seen.has(next)) return "run-list 의 cursor 가 문자열이 아니거나 반복된다"
    seen.add(next)
    cursor = next
  }
}

// `orca terminal list` 의 응답을 터미널마다 에이전트가 있는지로 읽는다. Orca 1.4.323 은 셸이면 agentIdentity 칸을 빼고 답한다.
// 목록이 잘렸거나 형식이 다르면 이유를 낸다
export function terminalFactsOf(data: { terminals?: Json[]; truncated?: boolean } | null | undefined): Map<string, TerminalFact> | string {
  if (!Array.isArray(data?.terminals) || data.truncated) return "터미널 목록이 잘렸거나 형식이 잘못됐다"
  const facts = new Map<string, TerminalFact>()
  for (const row of data.terminals) {
    if (typeof row?.handle !== "string") continue
    const agent = row.agentIdentity !== undefined && row.agentIdentity !== null && row.agentIdentity !== ""
    facts.set(row.handle, { handle: row.handle, agent, connected: row.connected !== false && row.status !== "exited" })
  }
  return facts
}

export function terminalFacts(timeoutMs?: number): Map<string, TerminalFact> | string {
  const got = orcaJson<{ terminals?: Json[]; truncated?: boolean }>(["terminal", "list", "--limit", "10000"], timeoutMs === undefined ? undefined : { timeoutMs })
  return got.ok ? terminalFactsOf(got.data) : got.error
}

export function findMain(repo: string): MainResult {
  const entries = registeredRuns(repo)
  if (entries.length === 0) return { kind: "none", stale: [] }
  const coordinators = runCoordinators()
  if (typeof coordinators === "string") return { kind: "unknown", error: coordinators }
  const terminals = terminalFacts()
  if (typeof terminals === "string") return { kind: "unknown", error: terminals }
  return judgeMain(entries, coordinators, terminals)
}

// 요청과 알림을 받을 메인. findMain 이 none 이어도 저장소 루프가 등록된 Run 으로 살아 있으면 그 Run 이다(core 의 loopHeldMain).
// 넘겨받기와 다시 묶기 안내(loop/lifecycle.ts, main-guard.ts)는 findMain 을 그대로 쓴다.
// 루프만 살아 있는 것을 메인으로 보면 새 세션이 RUN-UNBOUND 와 다시 묶을 Run 안내를 받지 못한다.
export function findReachableMain(repo: string): MainResult {
  const main = findMain(repo)
  if (main.kind !== "none" || main.stale.length === 0) return main
  const bound = readLoop(repo)?.bound_run
  return loopHeldMain(registeredRuns(repo), loopStatus(repo, Date.now()).alive, typeof bound === "string" && bound ? bound : null)
}

// 보낸 Run 에 답이 닿는가. 코디네이터 터미널이 살아 있거나, 터미널은 죽었어도 그 Run 이 repo 루프에 등록돼 있고 루프가 살아 있으면 true 다.
// Orca 를 읽지 못하면 null 이다
export function runReachable(run: string, repo: string): boolean | null {
  const alive = runAlive(run)
  if (alive !== false) return alive
  return isRegistered(repo, run) && loopStatus(repo, Date.now()).alive
}

export type ReceiverResolve = { ok: true; repo: string } | { ok: false; candidates: string[]; error: string | null }

type ListedRepo = { path?: unknown; displayName?: unknown; kind?: unknown }

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function pathExists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

// 없는 경로도 마지막 조각이 저장소 이름이다. `/` 나 `.` 처럼 폴더 이름이 아니면 null.
function receiverName(to: string): string | null {
  const name = basename(to.trim())
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\") || /[\0\r\n]/.test(name)) return null
  return name
}

// 폴더 자신이 작업 트리 루트일 때만 주 checkout 을 돌려준다.
// 상위 저장소 안의 일반 폴더는 --is-inside-work-tree 를 통과하지만 루트가 아니므로 뺀다.
function repoRootCheckout(path: string): string | null {
  if (!isDirectory(path)) return null
  const top = git(path, ["rev-parse", "--show-toplevel"])
  const topDir = top.stdout.trim()
  if (top.code !== 0 || !topDir || real(topDir) !== real(path)) return null
  return mainCheckout(path)
}

function listedRepos(): { ok: true; repos: ListedRepo[] } | { ok: false; error: string } {
  const got = orcaJson<{ repos?: unknown }>(["repo", "list"])
  if (!got.ok) return got
  if (!Array.isArray(got.data?.repos)) return { ok: false, error: "orca repo list 의 repos 가 배열이 아니다" }
  return { ok: true, repos: got.data.repos as ListedRepo[] }
}

// Orca 에 등록된 git 저장소의 주 checkout 실경로. 폴더가 사라졌거나 작업 트리 루트가 아닌 것은 뺀다
export function registeredCheckouts(strict = false): { ok: true; repos: string[] } | { ok: false; error: string } {
  const listed = listedRepos()
  if (!listed.ok) return listed
  const gitRepos = listed.repos.filter((row) => row?.kind === undefined || row.kind === "git")
  const paths = gitRepos.map((row) => (typeof row?.path === "string" && row.path ? repoRootCheckout(row.path) : null))
  if (strict && paths.includes(null)) return { ok: false, error: "등록 저장소의 경로를 모두 확인하지 못했습니다." }
  return { ok: true, repos: uniqueCheckouts(paths.filter((path) => path !== null)) }
}

// 작업보드 목록용 주 체크아웃. 등록 순서를 유지하고 같은 주 체크아웃은 처음 행의 표시명으로 한 번만 둔다.
// 표시명이 없으면 폴더 이름이다. 조회 실패의 error 는 화면으로 내보내지 않는다.
export type RegisteredCheckout = { root: string; label: string }

export type CheckoutHint = { root: string; roots: string[] }

export function registeredCheckoutRows(hint?: CheckoutHint): { ok: true; repos: RegisteredCheckout[]; selected?: true } | { ok: false; error: string } {
  const listed = listedRepos()
  if (!listed.ok) return listed
  const registrations = listed.repos.filter((row) => row?.kind === undefined || row.kind === "git")
  let verified: { path: string; checkout: string | null } | undefined
  // 이전 목록의 주 경로와 등록이 순서까지 같아야 한 곳만 확인한다. 별칭이나 워크트리 등록은 전체를 다시 푼다.
  if (hint && registrations.length === hint.roots.length && registrations.every((row, i) => row?.path === hint.roots[i])) {
    const row = registrations[hint.roots.indexOf(hint.root)]
    if (row) verified = { path: hint.root, checkout: isDirectory(hint.root) ? registeredRoot(hint.root) : null }
    if (verified?.checkout === hint.root) {
      const label = typeof row.displayName === "string" ? row.displayName.trim() : ""
      return { ok: true, selected: true, repos: [{ root: hint.root, label: label || basename(hint.root) }] }
    }
  }
  const repos: RegisteredCheckout[] = []
  const seen = new Set<string>()
  for (const row of registrations) {
    if (typeof row?.path !== "string" || !row.path) continue
    if (!isDirectory(row.path)) continue
    const checkout = verified?.path === row.path ? verified.checkout : registeredRoot(row.path)
    if (!checkout) continue
    const root = real(checkout)
    if (seen.has(root)) continue
    seen.add(root)
    const named = typeof row.displayName === "string" ? row.displayName.trim() : ""
    repos.push({ root, label: named || basename(root) })
  }
  return { ok: true, repos }
}

// 자기 저장소, 담당 저장소, 등록한 Run 의 대기를 다시 볼 수 있는 루프의 Run 목록이다
export function launchLoopRuns(repo: string, rootOverride?: string): string[] {
  const loop = loopStatus(repo, Date.now(), rootOverride)
  if (!loop.alive) return []
  const runs = registeredRuns(repo, rootOverride).map((entry) => entry.run)
  return runs.length > 0 ? runs : loop.state.run ? [loop.state.run] : []
}

// 사용자 지정 작업 폴더의 대기는 그 폴더를 쓰는 루프나 등록한 Run 의 루프가 맡는다
export function otherLaunchLoop(repo: string, run?: string, customRoot = false): boolean | null {
  const listed = registeredCheckouts()
  if (!listed.ok) return null
  let skipped = false
  for (const via of listed.repos) {
    if (via === repo && !customRoot) continue
    const found = visitOther(
      via,
      () => {
        const runs = launchLoopRuns(via)
        return (run !== undefined && runs.includes(run)) || (!customRoot && runs.length > 0 && coveredRepos(via).includes(repo))
      },
      () => void (skipped = true),
    )
    if (found) return true
  }
  return skipped ? null : false
}

// ORCH_DIR 은 호출한 저장소 설정이다. 다른 저장소의 등록은 그 주 checkout 의 기본 루트에서 읽는다. 작업 폴더를 정하지 못한 저장소는 건너뛰고 한 줄로 알린다.
// 건너뛴 저장소가 있어도, 목록을 읽지 못한 때처럼 null 이다. 여기서 시작을 거절하면 관계없는 저장소 하나가 막혀도 이 컴퓨터의 루프를 모두 시작하지 못한다
export function otherLoopRepo(repo: string, run: string): string | null {
  const listed = listedRepos()
  if (!listed.ok) return null
  const own = real(mainCheckout(repo))
  for (const row of listed.repos) {
    if (typeof row?.path !== "string" || !row.path || (row.kind !== undefined && row.kind !== "git")) continue
    const checkout = repoRootCheckout(row.path)
    if (checkout && real(checkout) !== own && visitOther(checkout, () => isRegistered(checkout, run, "") && loopStatus(checkout, Date.now(), "").alive)) return checkout
  }
  return null
}

function sameRepoName(repo: ListedRepo, name: string): boolean {
  if (typeof repo.path !== "string" || !repo.path) return false
  if (repo.kind !== undefined && repo.kind !== "git") return false
  return basename(repo.path) === name || repo.displayName === name
}

function uniqueCheckouts(paths: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const path of paths) {
    const key = real(path)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(key)
  }
  return out
}

export function resolveReceiver(to: string, fromRepo: string): ReceiverResolve {
  const direct = resolve(to)
  if (pathExists(direct)) return { ok: true, repo: mainCheckout(direct) }
  const name = receiverName(to)
  if (!name) return { ok: false, candidates: [], error: null }
  const found: string[] = []
  const sibling = repoRootCheckout(join(dirname(mainCheckout(fromRepo)), name))
  if (sibling) found.push(sibling)
  const listed = listedRepos()
  if (!listed.ok) return { ok: false, candidates: [], error: listed.error }
  for (const repo of listed.repos) {
    if (!sameRepoName(repo, name) || typeof repo.path !== "string") continue
    const checkout = repoRootCheckout(repo.path)
    if (checkout) found.push(checkout)
  }
  const candidates = uniqueCheckouts(found)
  return candidates.length === 1 ? { ok: true, repo: candidates[0] } : { ok: false, candidates, error: null }
}

// 띄우기의 --repo 값을 저장소 경로로 푼다. 값이 작업 트리 루트면 그 절대경로다.
// 아니면 값의 마지막 이름 조각을 `orca repo list` 의 폴더 이름이나 displayName 과 맞춰 작업 트리 루트인 경로 하나를 고른다.
// 하나가 아니거나 목록을 읽지 못하면 이유를 돌려준다. 부르는 쪽은 아무것도 만들지 않고 거부한다.
// 상대경로를 그대로 쓰면 지금 폴더 아래에 같은 이름의 orch 루트를 만든다(2026-12-12 `--repo fos-assistant`)
export function resolveRepoArg(value: string): { ok: true; repo: string } | { ok: false; error: string } {
  const direct = resolve(value)
  if (repoRootCheckout(direct)) return { ok: true, repo: direct }
  const name = receiverName(value)
  if (!name) return { ok: false, error: `--repo ${value} 는 git 저장소 루트가 아니다` }
  const listed = listedRepos()
  if (!listed.ok) return { ok: false, error: `--repo ${value} 는 git 저장소 루트가 아니고, Orca 저장소 목록을 읽지 못해 이름으로 찾지 못했다(${listed.error})` }
  const found: string[] = []
  for (const repo of listed.repos) {
    if (!sameRepoName(repo, name) || typeof repo.path !== "string") continue
    if (repoRootCheckout(repo.path)) found.push(repo.path)
  }
  const candidates = [...new Map(found.map((path) => [real(path), path])).values()]
  if (candidates.length === 1) return { ok: true, repo: candidates[0] }
  return {
    ok: false,
    error:
      candidates.length === 0
        ? `--repo ${value} 는 git 저장소 루트가 아니고, Orca 에 그 이름으로 등록된 저장소도 없다`
        : `--repo ${value} 이름의 Orca 저장소가 여럿이다: ${candidates.join(", ")}. 경로로 준다`,
  }
}

// 설정 pipeline.main_repos 에 적힌 저장소 경로를 주 checkout 의 실경로로 푼다. 없는 경로는 뺀다
export function coveredRepos(repo: string): string[] {
  let listed: unknown
  try {
    listed = loadConfig(repo).pipeline?.main_repos
  } catch (error) {
    rethrowUnavailable(error)
    return []
  }
  if (!Array.isArray(listed)) return []
  const home = mainCheckout(repo)
  const out: string[] = []
  for (const entry of listed) {
    if (typeof entry !== "string" || !entry) continue
    const expanded = entry === "~" ? homedir() : entry.startsWith("~/") ? join(homedir(), entry.slice(2)) : entry
    const path = isAbsolute(expanded) ? expanded : join(home, expanded)
    if (pathExists(path)) out.push(real(mainCheckout(path)))
  }
  return out
}

// 작업 폴더를 정하지 못해 건너뛴 저장소 때문에 맡은 메인이 없다고 답하지 못하는 이유
export const unseenMain = (via: string, why: string): string => `${via} 의 메인이 맡았는지 읽지 못했다. ${why}`

export type ReceivingMain = { main: MainResult; via: string | null }

export function findReceivingMain(repo: string, fromRepo: string): ReceivingMain {
  const own = findReachableMain(repo)
  if (own.kind !== "none") return { main: own, via: null }
  const target = real(mainCheckout(repo))
  const listed = listedRepos()
  const paths = [
    fromRepo,
    ...(listed.ok
      ? listed.repos
          .filter((r) => r.kind === undefined || r.kind === "git")
          .map((r) => r.path)
          .filter((p): p is string => typeof p === "string" && !!p)
      : []),
  ]
  let unknown: string | null = null
  let skipped: string | null = null
  for (const via of uniqueCheckouts(paths.filter(pathExists).map((p) => mainCheckout(p)))) {
    if (via === target) continue
    const main = visitOther(
      via,
      () => (coveredRepos(via).includes(target) ? findReachableMain(via) : null),
      (why) => void (skipped ??= unseenMain(via, why)),
    )
    if (!main) continue
    if (main.kind === "main") return { main, via }
    if (main.kind === "unknown") unknown ??= main.error
  }
  unknown ??= skipped
  if (unknown !== null) return { main: { kind: "unknown", error: unknown }, via: null }
  if (!listed.ok) return { main: { kind: "unknown", error: listed.error }, via: null }
  return { main: own, via: null }
}

export function runAlive(run: string): boolean | null {
  const coordinators = runCoordinators()
  if (typeof coordinators === "string") return null
  const terminals = terminalFacts()
  if (typeof terminals === "string") return null
  const handle = coordinators.get(run)
  return handle ? liveTerminal([handle], terminals) !== null : false
}
