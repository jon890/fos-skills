// 루프가 꺼진 다른 저장소의 주인 없는 것을 대신 볼 때의 확인이다.
// 설계는 docs/features/orch/orphan-cleanup/design.md 의 "루프 없는 저장소" 다.
// 사용처: loop/steps/orphan-repos.ts(차례로 볼 저장소), cleanup/steps/cli.ts 와 cleanup/steps/orphans.ts(--other-repo 로 불린 자식).
//
// 머신 잠금: <머신 폴더>/orphan-repos.lock. 쥔 루프 하나만 다른 저장소를 돈다. 회수 규칙은 lib/coordinator/loop-lock.ts 다.
// 확인하지 못한 것은 모두 "루프가 있다" 로 본다. 도는 루프와 함께 같은 저장소를 판정하지 않게 하려는 것이다.

import { join } from "node:path"
import { loadConfig } from "../config.ts"
import { loopAncestor } from "../coordinator/main-guard-context.ts"
import { lockHolder, lockPid, readText } from "../coordinator/loop-lock.ts"
import { lockFile, loopFile, loopStatus, readLoop } from "../coordinator/loop.ts"
import { plainFile, real, type StateFile } from "../fs.ts"
import { defaultBase, mainCheckout } from "../git.ts"
import { machineDir } from "../machine/machine.ts"
import { oneLine } from "../output.ts"
import { legacyPaths } from "../paths.ts"
import { run } from "../proc.ts"

// 저장소 하나를 다시 볼 때까지의 간격
export const OTHER_REPO_CYCLE_MS = 30 * 60 * 1000

export function reposLock(): StateFile {
  return plainFile(join(machineDir(), "orphan-repos.lock"))
}

// 도는 orch-loop 명령줄. 읽지 못하면 null
function loopCommands(): string[] | null {
  const done = run(["ps", "-axww", "-o", "command="], { env: { LC_ALL: "C" } })
  if (done.code !== 0) return null
  return done.stdout.split("\n").filter((line) => line.includes("orch-loop"))
}

// 명령줄의 --repo 값. 경로에 빈칸이 있을 수 있어 다음 옵션 앞까지 읽는다
function repoArg(command: string): string | null {
  return /\s--repo[=\s]\s*(.+?)(?=\s+--[a-z]|\s*$)/.exec(command)?.[1] ?? null
}

// 저장소에 루프가 있거나 없다고 확인하지 못하면 그 이유, 없으면 null.
// ORCH_DIR 로 다른 폴더를 쓰는 루프는 상태 파일에 보이지 않아 프로세스 목록에서 찾는다
export function loopPresent(repo: string): string | null {
  try {
    if (loopFile(repo).read(readText) !== null && readLoop(repo) === null) return "loop.json 을 읽지 못한다"
    const status = loopStatus(repo, Date.now())
    if (status.alive) return "루프가 돈다"
    if (status.recheck) return `응답이 없는 루프 프로세스가 있다(${status.reason})`
    const holder = lockHolder(lockFile(repo))
    if (holder !== null) return `루프 잠금을 쥔 프로세스가 있다(pid ${holder})`
  } catch (e) {
    return `루프 상태를 읽지 못했다: ${oneLine((e as Error).message)}`
  }
  const commands = loopCommands()
  if (commands === null) return "프로세스 목록을 읽지 못했다"
  const target = real(repo)
  const other = commands.some((command) => {
    const given = repoArg(command)
    return given !== null && (real(given) === target || real(mainCheckout(given)) === target)
  })
  return other ? "다른 상태 폴더를 쓰는 루프 프로세스가 있다" : null
}

// 이 저장소를 볼 수 없는 이유. 볼 수 있으면 null.
// 기준 브랜치를 main 으로 짐작하지 않는다. 틀리면 실제 기준 브랜치가 지울 후보가 된다
export function skipReason(repo: string): string | null {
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
