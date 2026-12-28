// 루프가 꺼진 다른 저장소의 주인 없는 것을 대신 볼 때의 확인이다.
// 설계는 docs/features/orch/orphan-cleanup/design.md 의 "루프 없는 저장소" 다.
// 사용처: loop/steps/orphan-repos.ts(차례로 볼 저장소), cleanup/steps/cli.ts 와 cleanup/steps/orphans.ts(--other-repo 로 불린 자식).
//
// 머신 잠금: <머신 폴더>/orphan-repos.lock(형식은 orphan-repos-lock.schema.ts). 쥔 루프 하나만 다른 저장소를 돈다. 회수 규칙은 lib/coordinator/loop-lock.ts 다.
// 차례: <머신 폴더>/orphan-repos.json(형식은 orphan-repos.schema.ts).
// 확인하지 못한 것은 모두 "루프가 있다" 로 본다. 도는 루프와 함께 같은 저장소를 판정하지 않게 하려는 것이다.

import { existsSync, mkdirSync } from "node:fs"
import { basename, join } from "node:path"
import { loadConfig } from "../config.ts"
import { loopAncestor } from "../coordinator/main-guard-context.ts"
import { registeredCheckouts } from "../coordinator/main-coordinator.ts"
import { anyLoop, lockHolder, lockPid, loopOf, readText, releaseLock, tryLoopLock } from "../coordinator/loop-lock.ts"
import { lockFile, loopFile, loopStatus, readLoop } from "../coordinator/loop.ts"
import { jsonOf, namesIn, plainFile, real, saveText, type StateFile } from "../fs.ts"
import { defaultBase, mainCheckout } from "../git.ts"
import { machineDir } from "../machine/machine.ts"
import { oneLine } from "../output.ts"
import { legacyPaths } from "../paths.ts"
import { folderDoubt, usesWorkFolder } from "../folder-place.ts"
import { processes, repoArgOf } from "../queue/queue-process.ts"
import { stateFile } from "../state-layout.ts"
import { parseTurns, type OrphanRepos, type RepoTurns } from "./orphan-repos.schema.ts"

// 저장소 하나를 다시 볼 때까지의 간격
export const OTHER_REPO_CYCLE_MS = 30 * 60 * 1000

// 명령줄이 실행한 파일이 루프인지. 저장소나 checkout 의 경로에 orch-loop 가 들어 있는 다른 명령(정리 자식 등)은 루프가 아니다
const RUNS_LOOP = /(?:^|[\s/])orch-loop\.ts(?:\s|$)/

// 저장소의 워크트리를 두는 폴더
export function dedicatedFolder(repo: string): string {
  return join(repo, "worktrees", basename(repo))
}

export function reposLock(): StateFile {
  return plainFile(join(machineDir(), "orphan-repos.lock"))
}

// 저장소에 루프가 있거나 없다고 확인하지 못하면 그 이유, 없으면 null.
// ORCH_DIR 로 다른 폴더를 쓰는 루프는 상태 파일에 보이지 않아 프로세스 목록에서 찾는다
export function loopPresent(repo: string): string | null {
  try {
    if (loopFile(repo).read(readText) !== null && readLoop(repo) === null) return "loop.json 을 읽지 못한다"
    const status = loopStatus(repo, Date.now())
    if (status.alive) return "루프가 돈다"
    if (status.recheck) return `응답이 없는 루프 프로세스가 있다(${status.reason})`
    const holder = lockHolder(lockFile(repo), loopOf(repo))
    if (holder !== null) return `루프 잠금을 쥔 프로세스가 있다(pid ${holder})`
  } catch (e) {
    return `루프 상태를 읽지 못했다: ${oneLine((e as Error).message)}`
  }
  const list = processes()
  if (list === null) return "프로세스 목록을 읽지 못했다"
  const target = real(mainCheckout(repo))
  const other = list.some(({ command }) => {
    if (!RUNS_LOOP.test(command)) return false
    const named = repoArgOf(command)
    return named !== null && real(named) === target
  })
  return other ? "다른 상태 폴더를 쓰는 루프 프로세스가 있다" : null
}

// 이 저장소를 볼 수 없는 이유. 볼 수 있으면 null.
// 기준 브랜치를 main 으로 짐작하지 않는다. 틀리면 실제 기준 브랜치가 지울 후보가 된다
export function skipReason(repo: string): string | null {
  // 폴더를 정하지 못한 채 읽으면 살아 있는 worker 의 워크트리가 주인 없는 것으로 보인다
  const doubt = folderDoubt(repo)
  if (doubt !== null) return doubt
  if (legacyPaths(repo).length > 0) return "orch 폴더의 옛 위치가 남아 있다"
  try {
    loadConfig(repo)
  } catch (e) {
    return `설정을 읽지 못했다: ${oneLine((e as Error).message)}`
  }
  if (defaultBase(repo) === null) return "origin/HEAD 를 읽지 못해 기준 브랜치를 모른다"
  return loopPresent(repo)
}

// 다른 저장소에 쓰는 명령(--other-repo)을 받을 수 없는 이유. 받을 수 있으면 null.
// 메인만 살아 있는 저장소에도 써야 해서 guardWrite 대신 이 확인을 쓴다(설계 DECISION10).
// 부른 프로세스의 조상에 머신 잠금을 쥔 루프가 있어야 한다
export function otherRepoProblem(repo: string): string | null {
  const pid = lockPid(reposLock())
  if (!Number.isFinite(pid) || !loopAncestor(pid)) return "--other-repo 는 다른 저장소를 맡은 루프만 부른다"
  return skipReason(repo)
}

// 머신 잠금을 기다리지 않고 잡아 work 를 돈다. 다른 루프가 쥐고 있으면 부르지 않고 false 다
export async function withReposLock(work: () => Promise<void>): Promise<boolean> {
  const lock = reposLock()
  mkdirSync(machineDir(), { recursive: true })
  let got = lock.write((path) => tryLoopLock(path, anyLoop))
  // 회수했거나 막 사라진 잠금이면 다시 잡아 본다. 그 사이 다른 루프가 잡으면 넘긴다
  for (let i = 0; got === "retry" && i < 3; i++) got = lock.write((path) => tryLoopLock(path, anyLoop))
  if (typeof got !== "object" || got.holder !== null) return false
  try {
    await work()
  } finally {
    releaseLock(lock)
  }
  return true
}

// orch 로 워크트리를 만든 흔적. 없으면 그 저장소의 브랜치는 사용자의 것이라 보지 않는다
function hasTrace(repo: string): boolean {
  if (!usesWorkFolder(repo)) return false
  // 기다리지 않고 볼 저장소로 둔다. skipReason 이 이유를 남긴다
  if (folderDoubt(repo) !== null) return true
  if (existsSync(dedicatedFolder(repo))) return true
  try {
    return namesIn(stateFile(repo, "launched-workers")).some((name) => name.endsWith(".json")) || stateFile(repo, "launch-history.jsonl").read((path) => existsSync(path))
  } catch {
    // 상태를 읽지 못하면 볼 저장소로 두고, skipReason 이 이유를 남기게 한다
    return true
  }
}

// own 을 뺀, 이 컴퓨터에서 볼 저장소. 저장소 목록을 읽지 못하면 이유다
export function otherRepos(own: string): { ok: true; repos: string[] } | { ok: false; error: string } {
  const listed = registeredCheckouts()
  if (!listed.ok) return listed
  const self = real(mainCheckout(own))
  return { ok: true, repos: listed.repos.filter((repo) => repo !== self && hasTrace(repo)) }
}

const turnsFile = (): StateFile => plainFile(join(machineDir(), "orphan-repos.json"))

export function loadTurns(): RepoTurns {
  return parseTurns(jsonOf(turnsFile()))
}

export function saveTurns(repos: RepoTurns): void {
  saveText(turnsFile(), `${JSON.stringify({ repos } satisfies OrphanRepos, null, 2)}\n`)
}

// 볼 차례가 된 저장소를 낸다. 앞 차례에 삭제가 기한에 걸린 저장소가 먼저고, 그다음은 오래 못 본 순서다. 시계가 뒤로 가 앞날의 시각이 적혀 있으면 차례가 된 것으로 본다
export function dueRepos(repos: readonly string[], turns: RepoTurns, now: number): string[] {
  const at = (repo: string): number => {
    const time = Date.parse(turns[repo]?.checked_at ?? "")
    return Number.isFinite(time) && time <= now ? time : 0
  }
  const first = (repo: string): number => (turns[repo]?.deferred ? 0 : 1)
  return repos.filter((repo) => !first(repo) || now - at(repo) >= OTHER_REPO_CYCLE_MS).sort((a, b) => first(a) - first(b) || at(a) - at(b))
}
