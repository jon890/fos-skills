// 사용법, 옵션의 뜻과 기본값, 종료 코드는 lib/help/cleanup.ts 의 SWEEP 이 소유한다(`orch cleanup sweep --help`). 옵션은 고유 접두로 줄여 쓸 수 있다.
// 아래는 옵션의 내부 동작이다.
//     --repo        여기서 git worktree 목록과 gh 를 읽는다. 하나를 읽지 못해도 나머지는 돌고, 종료 코드만 2 가 된다
//     --run         주면 그 Run 의 worker 행이 없는 워크트리는 건너뛴다. 다른 Run 조회는 삭제 후보의 소유 확인에서만 한다
//     --specs-dir   저장소 기준 상대경로나 절대경로. worktree 이름과 같은 `<이름>.md` 와 `spec-<이름>.md` 를 지운다.
//                   살아 있는 dispatch 와 저장소별 worker 띄우기 대기 목록이 가리키는 지시서는 지우지 않는다.
//                   그 목록을 읽지 못하면 이번 실행에서는 지시서와 PR 본문을 하나도 지우지 않는다.
//                   같은 폴더의 부모(`<specs-dir>/..`)에 있는 그 PR 의 옛 위치 본문 파일 `pr-<이름>.md` 도 지운다(지금 PR 본문은 worker 세션 임시 폴더에 둔다).
//                   이름은 worktree 이름, 브랜치의 `/` 를 `-` 로 바꾼 것, 브랜치의 첫 `/` 뒤, PR 번호다.
//                   `브랜치:` 줄이 머지된 브랜치를 가리키는 지시서도 이름과 관계없이 지운다(lib/spec/spec.ts 의 specsOnBranch).
//                   다른 브랜치도 적은 지시서는 어떻게 찾았든 여기서 지우지 않는다. 아래 「워크트리 없는 지시서」 가 브랜치를 모두 보고 정한다.
//                   앞 워크트리를 이어 쓴 후속 지시서처럼 이름이 워크트리와 다른 지시서가 남지 않게 한다
//                   고르기와 지우기는 lib/spec/spec.ts 의 specCandidates, specsOnBranch 와 deleteSpecs 다
//                   워크트리를 지우면 launch-worker 가 그 워크트리에 준 지시서(lib/launch/launched.ts 의 기록. 이어받기, 충돌 해소, 후속 지시서처럼
//                   이름이 다른 것도 든다)를 --trash 로 옮긴다. 띄우기 기록에는 상태 파일 보존 기한이 따로 적용된다. 어느 Run 이든 살아 있는 dispatch 가 가리키는 지시서는 남긴다
//                   워크트리가 먼저 지워져 위 순회가 만나지 못한 지시서도 치운다(specs.ts 파일 맨 위 설명의 「워크트리 없는 지시서」)
//     --kill-holders  processes.ts 파일 맨 위 설명의 「남은 프로세스 끄기」
//     --agent-glob  효과가 없다. 옛 명령이 사용법 오류로 끝나지 않게 값까지 받고 읽지 않는다
//     --close-own-taken-over
//                   worktrees.ts 파일 맨 위 설명의 「넘겨받은 터미널」 조건을 모두 채우면 닫고 정리한다. 없으면 남긴다
//     --remove-kept 커밋 안 된 변경, 원격에 없는 커밋, 살아 있는 worker, 터미널 소유 확인은 그대로 막는다.
//                   다른 정리 대상도 평소처럼 함께 정리한다(worktrees.ts 파일 맨 위 설명의 「남기는 워크트리」)
//     --remote-branches  remote-branches.ts 파일 맨 위 설명의 「원격 브랜치 삭제」
//     --orphans          orphans.ts 파일 맨 위 설명. 주인 없이 남은 것을 판정해 기록하고, 유예가 지난 것을 지운다
//     --trash       기한이 지난 큐 로그와 상태 파일, 기록된 지시서(--specs-dir)를 옮길 휴지통 폴더
//
// worker 목록과 터미널 소유는 `orca orchestration ... --full` 로 읽는다(lib/orca.ts 의 withFull). Orca 1.4.246 의 줄인 보기에는
//     resource.worktreeId 가 없어 워크트리의 worker 를 하나도 찾지 못했고, 끝난 dispatch 를 반납하지 않아 그 프로세스가 워크트리를 쥔 채 남았다
//
// ORCA, GH, ORCH_KILL 환경 변수로 실행 파일을 바꾼다. 기본 orca, gh, kill.
// ORCH_HOOK_WAIT(정수 초, 기본 180)에 60초를 더한 만큼 remove-worktree.ts 를 기다린다. 그 명령이 session-end hook 을 그만큼 기다린다.
//
// 종료 코드 2 에는 아래도 든다. --specs-dir 없이 orch 작업 폴더를 옮기기 전인 저장소(lib/paths.ts 의 requireMigrated), 설정 파일 오류
// (lib/config.ts 의 ConfigError), 내 PR 의 작성자나 --remote-branches 의 후보를 읽지 못한 경우다. 그 저장소나 그 동작만 건너뛴다
//
// 테스트가 waitFree, stopHolders 를
import { guardWrite, MAIN_GUARD_OPTIONS } from "../../lib/coordinator/main-guard.ts"
import type { Args, Log, Terminal } from "./shared.ts"
import { otherRepoProblem } from "../../lib/cleanup/orphan-repos.ts"
import { LookupError, runWorkers, workerSnapshot } from "../../lib/cleanup/ownership.ts"
import type { SweepContext } from "./output.ts"
import type { WorkerRow } from "../../lib/cleanup/ownership.ts"
import { err } from "./shared.ts"
import { expandArgs } from "../../lib/args.ts"
import { liveTerminals } from "./terminals.ts"
import { homedir } from "node:os"
import { join } from "node:path"
import { allLiveSpecPaths, liveSpecPaths } from "../../lib/spec/spec.ts"
import { queuedSpecPaths } from "./specs.ts"
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { parseArgs } from "node:util"
import { realPath } from "../../lib/fs.ts"
import { short } from "../../lib/output.ts"
import { isObject } from "../../core/json.ts"
import { sweepLine } from "./output.ts"
import { CLEANUP_NEXT, SWEEP } from "../../lib/help/cleanup.ts"
import { renderHelp, usageError } from "../../lib/help/format.ts"
import { nextAction, splitNext, withNext, type NextRule } from "../../lib/help/next.ts"
import { folderDoubt } from "../../lib/folder-place.ts"

// 남기거나 실패한 줄에만 할 일을 붙인다
const NEEDS_NEXT = /^\s*(?:KEPT |FAILED |건너뜀|남김|거부:|.*(?:남긴다|실패))/

// git status 를 읽지 못한 문장은 CLEANUP_NEXT 보다 먼저 맞춘다.
// 「커밋 안 된 변경」은 커밋하거나 버리라고 하고, 「읽지 못」은 Orca 와 GitHub 조회를 확인하라고 한다.
// 둘 다 이 실패의 할 일이 아니다. sweep 출력이 이 문구에 할 일을 붙이는 자리다.
const STATUS_UNREAD_NEXT = "git 이 낸 오류를 고친 뒤 다시 실행한다. 변경이 있는 것으로 보고 커밋하거나 버리지 않는다"
const SWEEP_NEXT: NextRule[] = [[/커밋 안 된 변경을 읽지 못했다|git 이 추적하는 파일의 변경을 읽지 못했다/, STATUS_UNREAD_NEXT], ...CLEANUP_NEXT]

function nextFor(line: string): string | null {
  return NEEDS_NEXT.test(line) ? nextAction(line, SWEEP_NEXT) || null : null
}

// argparse 의 float 와 같은 꼴만 받는다. 무한대와 NaN 도 받아 범위 검사가 거부하게 한다. 수가 아니면 null 이다
function parseFloatArg(text: string): number | null {
  const t = text.trim()
  if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) return Number(t)
  const word = /^([+-]?)(inf|infinity|nan)$/i.exec(t)
  if (!word) return null
  if (word[2].toLowerCase() === "nan") return Number.NaN
  return word[1] === "-" ? -Infinity : Infinity
}

// 휴지통 폴더. 안 주면 handoff-cleanup.ts 와 같은 ~/.Trash/orch-cleanup-<날짜> 다
function trashDir(given: string | undefined): string {
  if (given) return given === "~" ? homedir() : given.startsWith("~/") ? join(homedir(), given.slice(2)) : given
  const day = new Date()
  const stamp = `${day.getFullYear()}${String(day.getMonth() + 1).padStart(2, "0")}${String(day.getDate()).padStart(2, "0")}`
  return join(homedir(), ".Trash", `orch-cleanup-${stamp}`)
}

type Session = { repos: string[]; args: Args; workers: WorkerRow[]; terminals: Terminal[]; log: Log; brief: boolean; tally: { removed: number; kept: number } }
export const SWEEP_OPTIONS = {
  ...MAIN_GUARD_OPTIONS,
  repo: { type: "string", multiple: true },
  base: { type: "string" },
  run: { type: "string" },
  "specs-dir": { type: "string" },
  "kill-holders": { type: "boolean", default: false },
  "agent-glob": { type: "string" },
  "close-own-taken-over": { type: "boolean", default: false },
  "remove-kept": { type: "string", multiple: true },
  "remote-branches": { type: "boolean", default: false },
  orphans: { type: "boolean", default: false },
  // 아래 넷은 루프(loop/steps/orphan-repos.ts)만 쓴다. 도움말에 적지 않는다
  "other-repo": { type: "boolean", default: false },
  "notice-run": { type: "string" },
  until: { type: "string" },
  "at-least-one": { type: "boolean", default: false },
  trash: { type: "string" },
  apply: { type: "boolean", default: false },
  wait: { type: "string", default: "5" },
  "poll-interval": { type: "string", default: "1" },
  help: { type: "boolean", short: "h" },
} as const

export async function prepareSession(argv: string[]): Promise<Session | { code: number }> {
  let values
  try {
    const expanded = expandArgs(argv, SWEEP_OPTIONS, ["repo", "base", "run", "specs-dir", "agent-glob", "remove-kept", "trash", "wait", "poll-interval", "notice-run", "until"])
    ;({ values } = parseArgs({ args: expanded, options: SWEEP_OPTIONS, allowPositionals: false }))
  } catch (e) {
    err(usageError(SWEEP, `cleanup-sweep: ${(e as Error).message}`))
    return { code: 2 }
  }
  if (values.help) {
    process.stdout.write(`${renderHelp(SWEEP)}\n`)
    return { code: 0 }
  }
  if (!values.repo?.length) {
    err(usageError(SWEEP, "cleanup-sweep: --repo 가 필요하다"))
    return { code: 2 }
  }
  const wait = parseFloatArg(values.wait)
  const pollInterval = parseFloatArg(values["poll-interval"])
  if (wait === null || pollInterval === null) {
    err(usageError(SWEEP, "cleanup-sweep: --wait 와 --poll-interval 은 수다"))
    return { code: 2 }
  }
  if (!(wait >= 0 && wait < Infinity) || !(pollInterval > 0 && pollInterval < Infinity)) {
    err("cleanup-sweep: --wait 는 0 이상, --poll-interval 은 0 초과의 유한한 수다")
    return { code: 2 }
  }
  if ((values.until !== undefined || values["at-least-one"]) && !values["other-repo"]) {
    err("cleanup-sweep: --until 과 --at-least-one 은 --other-repo 와 함께 쓴다")
    return { code: 2 }
  }
  if (values.until !== undefined && !/^\d+$/.test(values.until)) {
    err("cleanup-sweep: --until 은 epoch 밀리초다")
    return { code: 2 }
  }
  let run = values.run || null
  if (values["close-own-taken-over"] && !run) {
    err("cleanup-sweep: --close-own-taken-over 는 --run 과 함께 쓴다")
    return { code: 2 }
  }
  const hookWait = process.env.ORCH_HOOK_WAIT ?? "180"
  if (!/^\s*[+-]?\d+\s*$/.test(hookWait)) {
    err("cleanup-sweep: ORCH_HOOK_WAIT 는 정수다")
    return { code: 2 }
  }
  const repos = [...new Set<string>(values.repo.map((repo) => realPath(repo)))]
  // 폴더를 정하지 못하면 살아 있는 worker 를 끝난 것으로 볼 수 있다
  for (const repo of repos) {
    const unsure = folderDoubt(repo)
    if (!unsure) continue
    err(`cleanup-sweep: ${unsure}. 아무것도 지우지 않았다`)
    return { code: 1 }
  }
  const guardWorktrees = new Map<string, Set<string>>()
  if (values["other-repo"]) {
    if (repos.length !== 1 || !values.orphans || values.run) {
      err("cleanup-sweep: --other-repo 는 --repo 하나, --orphans 와 함께 쓰고 --run 을 받지 않는다")
      return { code: 2 }
    }
    const problem = otherRepoProblem(repos[0])
    if (problem) {
      err(`cleanup-sweep: ${problem}`)
      return { code: 1 }
    }
  } else if (values.apply)
    for (const repo of repos) {
      const gate = guardWrite(repo, "cleanup sweep", values["not-main"], { sweepRun: values.run })
      if (gate.code !== 0) return { code: gate.code }
      if (gate.worktrees) guardWorktrees.set(repo, gate.worktrees)
      if (gate.ownerRun && !values.run) run = gate.ownerRun
    }
  // 짧은 출력은 줄마다 sweepLine 으로 바꾸고 끝에 SWEEP 줄을 낸다(output.ts 파일 맨 위 설명의 「짧은 출력」)
  const brief = short()
  const tally = { removed: 0, kept: 0 }
  const sweepCtx: SweepContext = { path: null }
  const log: Log = (line) => {
    for (const one of line.split("\n")) {
      const { head, action } = splitNext(one)
      const made = brief ? sweepLine(head, sweepCtx) : head
      if (made === null) continue
      if (brief && /^(?:REMOVED|WOULD-REMOVE) /.test(made)) tally.removed++
      else if (brief && made.startsWith("KEPT ")) tally.kept++
      process.stdout.write(`${withNext(made, action ?? nextFor(made))}\n`)
    }
  }

  const terminals = liveTerminals()
  if (terminals === null) {
    err("cleanup-sweep: orca terminal list 를 읽지 못해 살아 있는 worker 를 판정할 수 없다")
    return { code: 2 }
  }
  const specsDir = values["specs-dir"] || null
  let queued: string[] | null = null
  try {
    queued = repos.flatMap(queuedSpecPaths)
  } catch (e) {
    err(`cleanup-sweep: 띄우기 대기 목록을 읽지 못해 지시서와 PR 본문을 남긴다: ${(e as Error).message}`)
  }
  const protectQueued = (live: Set<string> | null): Set<string> | null => (live === null || queued === null ? null : new Set([...live, ...queued]))
  // 루프가 만든 임시 폴더는 같은 틱의 Run 정리끼리만 공유한다. 삭제 직전 forWorktree 는 여전히 새로 조회한다.
  const cacheDir = process.env.ORCH_SWEEP_CACHE
  const snapshot = workerSnapshot(cacheDir ? join(cacheDir, "workers.json") : undefined)
  let supplied: WorkerRow[] | undefined
  if (cacheDir) {
    try {
      const known: unknown = JSON.parse(readFileSync(join(cacheDir, "known-workers.json"), "utf8"))
      if (isObject(known)) {
        for (const [id, rows] of Object.entries(known)) {
          if (Array.isArray(rows) && rows.every((row) => isObject(row) && (!row.runId || row.runId === id))) {
            snapshot.seedRun(id, rows)
            if (id === run) supplied = rows
          }
        }
      }
    } catch {
      /* 틱 목록이 없으면 필요한 Run 을 직접 읽는다 */
    }
  }
  let globalSpecs: Promise<Set<string> | null> | undefined
  const allLiveWorkerSpecs = () =>
    (globalSpecs ??= (async () => {
      const file = cacheDir ? join(cacheDir, "specs.json") : null
      if (file) {
        try {
          const value: unknown = JSON.parse(readFileSync(file, "utf8"))
          if (value === null) return null
          if (Array.isArray(value) && value.every((path) => typeof path === "string")) return new Set<string>(value)
        } catch {
          /* 같은 틱에서 처음 확인한다 */
        }
      }
      let live: Set<string> | null
      try {
        const workers = await snapshot.all()
        const runs = await snapshot.runIds()
        live = allLiveSpecPaths(runs ? { runs, workers } : undefined)
      } catch (e) {
        if (!(e instanceof LookupError)) throw e
        live = null
      }
      if (file) {
        writeFileSync(`${file}.tmp`, JSON.stringify(live === null ? null : [...live]))
        renameSync(`${file}.tmp`, file)
      }
      return live
    })())
  const args: Args = {
    base: values.base ?? "",
    guardWorktrees,
    notMain: values["not-main"],
    run,
    specsDir,
    killHolders: values["kill-holders"],
    closeOwnTakenOver: values["close-own-taken-over"],
    removeKept: new Set((values["remove-kept"] ?? []).map((path) => realPath(path))),
    remoteBranches: values["remote-branches"],
    orphans: values.orphans,
    otherRepo: values["other-repo"],
    noticeRun: values["notice-run"] || null,
    until: values.until === undefined ? null : Number(values.until),
    atLeastOne: values["at-least-one"],
    trash: trashDir(values.trash),
    apply: values.apply,
    wait,
    pollInterval,
    removeTimeoutSec: Number(hookWait) + 60,
    foreign: null,
    // 정리 한 번 안에서 모든 Run 의 소유 상태를 한 번만 읽는다. 소유 확인과 다른 Run 판정이 같은 행을 쓴다
    allWorkers: snapshot.all,
    worktreeWorkers: snapshot.forWorktree,
    liveSpecs: new Set(),
    allLiveSpecs: async () => protectQueued(await allLiveWorkerSpecs()),
  }
  let workers: WorkerRow[] = []
  let workersKnown = !run
  if (run) {
    try {
      workers = supplied ?? (await runWorkers(run))
      workersKnown = true
      snapshot.seedRun(run, workers)
    } catch (e) {
      if (!(e instanceof LookupError)) throw e
      err(`cleanup-sweep: ${run} 의 dispatch 상태를 읽지 못해 워크트리를 남긴다: ${e.message}`)
    }
    // 전체 Run 조회는 삭제 후보의 소유 확인까지 미룬다. 그 전에는 자기 worker 의 handle 만 닫을 수 있다.
  }
  const live = specsDir && workersKnown ? liveSpecPaths(run, run ? workers : undefined) : null
  args.liveSpecs = specsDir ? protectQueued(live) : new Set()
  if (specsDir && live === null) err("cleanup-sweep: 살아 있는 dispatch 의 지시서 목록을 읽지 못해 지시서와 PR 본문은 지우지 않는다")
  return { repos, args, workers, terminals, log, brief, tally }
}
