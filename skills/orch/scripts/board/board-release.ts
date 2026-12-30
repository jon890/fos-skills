// 릴리스에 든 PR 의 보드 항목에서 [release] 단계를 끝낸다(lib/board/milestones.ts).
//
// 코어는 릴리스가 무엇인지 정하지 않는다. 언제 이 명령을 부를지는 저장소가 정한다(오버레이의 절차나 after-deploy 같은 이벤트 핸들러).
//
// 사용법:
//     board-release.ts (--release PR | --pr N [--pr N ...]) [--repo DIR] [--board PATH] [--dry-run]
//
//     --release     릴리스 PR 번호. 그 PR 의 머지 커밋(머지 전이면 head 커밋)이 기준 커밋이다.
//                   항목의 pr 칸의 PR 이 MERGED 이고 그 머지 커밋이 기준 커밋의 조상이면 그 항목은 릴리스에 들었다.
//                   기준 커밋이 로컬에 없으면 origin 을 받아 오고, 그래도 없으면 refs/pull/<PR>/head 를 받아 온다
//     --pr          릴리스에 든 PR 번호를 직접 준다. 여러 번 준다. pr 칸이나 merged-pr 칸에 그 번호가 든 항목이 대상이다
//     --repo        gh 와 git 을 돌릴 저장소. 기본은 현재 디렉터리
//     --board       board.json. 기본은 work-board 의 board.ts 가 정한 위치
//     --dry-run     보드를 고치지 않고 바뀔 항목과 보드 동작(board.ts 명령 꼴 글)만 낸다
//     옵션은 고유 접두로 줄여 쓸 수 있다(lib/args.ts)
//
// 항목에서 제외한 PR(orch board ignore)은 그 항목의 릴리스 단계를 끝내지 않고, 남은 PR 로도 보지 않는다.
// 줄 끝 사건 꼬리표가 있는 항목은 릴리스에 든 PR 의 release 줄만 끝낸다.
//     다른 줄과 항목 상태는 그대로 둔다. 꼬리표가 없으면 아래 마일스톤 규칙을 쓴다.
// 대상 항목: done 이 아니고, stages 칸에 release 가 있고, 그 단계가 끝나지 않은 항목이다.
//     --release 로 찾을 때는 pr 칸의 PR 만 본다. 마일스톤 항목은 업무의 마지막 PR 을 pr 칸에 남긴다(board-sync.ts).
//     pr 칸이 비었거나 그 PR 이 머지되지 않았으면 건너뛴다. 업무의 뒤 PR 이 아직 남은 항목이다
// 끝내기: lib/board/board-ops.ts 의 mergedOps 를 마지막 PR 로 부른다. [release] 와 그 앞 사건 단계를 끝내고 남은 일 줄을 지우고,
//     done 지점(board.done_after, 기본 merge)에 닿았으면 그 번호까지의 남은 단계를 끝내고 done 으로 바꾼다
// GH 환경 변수로 gh 실행 파일을 바꾼다.
//
// 짧은 출력(진입점의 orch board release, lib/output.ts): 항목마다 `BOARD <id> release PR <N>[ done]`(dry-run 은 would-release), 끝 줄 `BOARD-RELEASE <바뀐 항목 수>` 다.
// 종료 코드: 0 반영했다(또는 --dry-run, 대상 없음), 1 보드나 gh 를 읽지 못했거나 보드 명령이 실패했다, 2 사용법 오류(설정 파일 오류 포함)

import { boardRepo, guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { boardHelp } from "../lib/help/board.ts"
import { expandArgs } from "../lib/args.ts"
import { boardOwnership, foreignPrs, itemsOfRepo, taggedBoardSteps, boardSteps, prNumbers, linesRev } from "../lib/board/board.ts"
import { absorbedMergeOps, mergedOps, opArgs, rewriteFirst, sameLinesPlan } from "../lib/board/board-ops.ts"
import { stepPrScope, withLocalPrScope } from "../lib/board/step-pr-scope.ts"
import { find, type BoardOp } from "../../../../modules/work-board/ops.ts"
import { boardFormatProblem } from "../../../../modules/work-board/format.ts"
import { ConfigError } from "../lib/config.ts"
import { git } from "../lib/git.ts"
import { github, jsonResult } from "../lib/github/port.ts"
import { boardSettings, eventKinds, stagesOf } from "../lib/board/milestones.ts"
import { boardPath, writeBoard } from "../lib/board/board-file.ts"
import { followLinks, ignoredPrs } from "../lib/board/board-unmatched.ts"
import { readReleased, releasedHeld } from "../lib/advance/step-ready.ts"
import { parseEventTag } from "../../../../extensions/work-board/hooks/event-tags.js"
import { absorbedIds } from "../core/board.ts"
import { emit, short } from "../lib/output.ts"
import { withNext } from "../lib/help/next.ts"

const USAGE = "사용법: board-release.ts (--release PR | --pr N [--pr N ...]) [--repo DIR] [--board PATH] [--dry-run]"
const SKIP_STATUS = new Set(["done"])

const OPTIONS = {
  ...MAIN_GUARD_OPTIONS,
  release: { type: "string" },
  pr: { type: "string", multiple: true },
  repo: { type: "string" },
  board: { type: "string" },
  "dry-run": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const

type Pr = { state?: unknown; mergeCommit?: { oid?: unknown } | null; headRefOid?: unknown }

// 짧은 출력(진입점의 orch board release)은 아래 brief 줄만 낸다. 설명 줄은 버린다
function out(line: string): void {
  emit(line)
}

function brief(line: string): void {
  if (short()) process.stdout.write(`${line}\n`)
}

function err(line: string): void {
  process.stderr.write(`${line}\n`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function number(value: string): string | null {
  const m = /^\s*#?(\d+)\s*$/.exec(value)
  return m ? m[1] : null
}

function view(repo: string, pr: string): Pr | null {
  const got = jsonResult<Pr>(github().pulls.viewJson(pr, "state,mergeCommit,headRefOid", { cwd: repo, killSignal: "SIGKILL" }))
  return got.ok && isRecord(got.data) ? got.data : null
}

function oidOf(value: unknown): string {
  return typeof value === "string" && /^[0-9a-f]{7,64}$/.test(value) ? value : ""
}

// 커밋이 로컬에 있는지. 없으면 origin 을, 그래도 없으면 그 PR 의 head 를 받아 온다
function ensureCommit(repo: string, oid: string, pr: string): boolean {
  const has = () => git(repo, ["cat-file", "-e", `${oid}^{commit}`], { killSignal: "SIGKILL" }).code === 0
  if (has()) return true
  git(repo, ["fetch", "-q", "origin"], { killSignal: "SIGKILL" })
  if (has()) return true
  git(repo, ["fetch", "-q", "origin", `refs/pull/${pr}/head`], { killSignal: "SIGKILL" })
  return has()
}

// 테스트는 main 을 함수로 부른다. 직접 실행할 때만 스스로 부른다.
// 실행 파일 경로(process.argv[1])로는 고르지 않는다. 테스트 실행기(memory-main.ts)가 argv[1] 을 이 파일로 바꾼 뒤 main 을 따로 불러 두 번 돈다
export function main(argv: string[]): number {
  let values
  try {
    values = parseArgs({ args: expandArgs(argv, OPTIONS), options: OPTIONS, allowPositionals: false }).values
  } catch (e) {
    err(`${USAGE}\nboard-release: ${(e as Error).message}`)
    return 2
  }
  if (values.help) {
    out(boardHelp("release", []))
    return 0
  }
  const given = values.pr ?? []
  if (Boolean(values.release) === given.length > 0) {
    err(`${USAGE}\nboard-release: --release 와 --pr 중 하나만 준다`)
    return 2
  }
  const release = values.release ? number(values.release) : null
  const prs = given.map(number)
  if ((values.release && !release) || prs.some((pr) => pr === null)) {
    err(`board-release: PR 번호가 아니다: ${[values.release, ...given].filter(Boolean).join(" ")}`)
    return 2
  }
  const repo = resolve(values.repo ?? ".")
  let board: string
  const dryRun = values["dry-run"] === true
  let doneAfter
  try {
    board = values.board ? resolve(values.board) : boardPath(repo)
    doneAfter = boardSettings(repo).doneAfter
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    err(`board-release: ${e.message.replace(/\s+/g, " ")}`)
    return 2
  }
  if (!values["dry-run"]) {
    const mainGuard = guardWrite(boardRepo(repo, board), "board release", values["not-main"])
    if (mainGuard.code !== 0) return mainGuard.code
  }

  let items: Record<string, unknown>[]
  let foreignWorktrees: Set<string>
  try {
    const parsed = JSON.parse(readFileSync(board, "utf8")) as { items?: unknown }
    const problem = boardFormatProblem(parsed)
    if (problem) throw new Error(problem)
    // 보드를 함께 쓰는 다른 저장소의 항목은 PR 번호가 같아도 이 저장소의 릴리스가 아니다
    const all = (Array.isArray(parsed.items) ? parsed.items : []).filter(isRecord)
    items = itemsOfRepo(repo, board, all, { byRows: true })
    foreignWorktrees = boardOwnership(repo, all).foreignWorktrees
  } catch (e) {
    err(`board-release: 보드를 읽지 못했다: ${board}: ${(e as Error).message}`)
    return 1
  }

  // 기준 커밋. --pr 로 줬으면 쓰지 않는다
  let target = ""
  const views = new Map<string, Pr | null>()
  if (release) {
    err(`board-release: 릴리스 PR ${release} 확인 중`)
    const got = view(repo, release)
    views.set(release, got)
    if (!got) {
      err(`board-release: 릴리스 PR ${release} 를 읽지 못했다`)
      return 1
    }
    target = oidOf(got.mergeCommit?.oid) || oidOf(got.headRefOid)
    if (!target || !ensureCommit(repo, target, release)) {
      err(`board-release: 릴리스 PR ${release} 의 커밋을 찾지 못했다: ${target || "없음"}`)
      return 1
    }
  }

  const changed: string[] = []
  const links = followLinks(repo)
  let stale = false
  const ancestors = new Map<string, boolean>()
  function included(pr: string): boolean | null {
    if (!views.has(pr)) views.set(pr, view(repo, pr))
    const got = views.get(pr)
    if (!got) return null
    const merge = oidOf(got.mergeCommit?.oid)
    if (got.state !== "MERGED" || !merge) return false
    if (!ancestors.has(merge)) ancestors.set(merge, git(repo, ["merge-base", "--is-ancestor", merge, target], { killSignal: "SIGKILL" }).code === 0)
    return ancestors.get(merge)!
  }
  // 항목의 동작을 한 트랜잭션으로 쓴다. 읽은 뒤 줄이 바뀌었거나, 끝낼지 정할 때 본 상태와 PR 칸이 바뀌었으면 아무것도 쓰지 않고 다시 실행을 알린다
  function writeLines(item: Record<string, unknown>, ops: BoardOp[]): "ok" | "stale" | "failed" {
    const id = String(item.id)
    const plan = sameLinesPlan(id, linesRev(item), ops)
    const done = writeBoard(board, (fresh) => {
      const now = find(fresh, id)
      const moved = now && ["status", "pr", "merged-pr"].some((name) => String(now[name] ?? "") !== String(item[name] ?? ""))
      return moved ? { refuse: { kind: "retry-later", message: `읽은 뒤 ${id} 의 상태나 PR 칸이 바뀌어 저장하지 않았다` } } : plan(fresh)
    })
    if (!done.result.ok && done.result.refusal.kind === "retry-later") {
      stale = true
      err(`board-release: ${id} 의 줄이나 상태, PR 칸이 바뀌어 다시 실행해야 한다`)
      brief(withNext(`BOARD ${id} stale`, "`orch board release` 를 같은 옵션으로 다시 부른다"))
      return "stale"
    }
    if (done.code !== 0) {
      if (done.stderr) process.stderr.write(done.stderr)
      err(`board-release: 보드 명령이 실패했다: ${id}`)
      return "failed"
    }
    return "ok"
  }
  for (const item of items) {
    if (item.status === "done") continue
    err(`board-release: ${item.id} 확인 중`)
    // 한 항목을 여러 저장소가 나눠 맡으면 다른 저장소 줄의 PR 번호는 이 저장소의 PR 이 아니다
    const theirs = foreignPrs(item, (row) => foreignWorktrees.has(row.worktree))
    const ignored = ignoredPrs(repo, { ...item, id: String(item.id) }, links)
    const tagged = taggedBoardSteps(String(item.id), board, item)
    if (tagged === null) {
      err(`board-release: 단계 목록을 읽지 못했다: ${item.id}`)
      return 1
    }
    if (tagged.length > 0) {
      const hits: { pr: string; op: BoardOp }[] = []
      for (const step of tagged.filter((step) => !step.done)) {
        const tag = parseEventTag(step.text)!
        if (tag.event !== "release" || theirs.has(tag.pr) || ignored.has(tag.pr)) continue
        if (release) {
          const found = included(tag.pr)
          if (found === null) {
            err(`board-release: ${item.id} 의 PR ${tag.pr} 를 읽지 못했다`)
            return 1
          }
          if (!found) continue
        } else if (!prs.includes(tag.pr)) continue
        hits.push({ pr: tag.pr, op: { kind: "step", id: String(item.id), number: String(step.number) } })
      }
      if (hits.length === 0) continue
      if (dryRun) {
        for (const { pr, op } of hits) {
          if (short()) brief(`BOARD ${item.id} would-release PR ${pr}`)
          else out(`${item.id} (PR #${pr})\n  ${opArgs(op).join(" ")}`)
        }
      } else {
        const written = writeLines(
          item,
          hits.map(({ op }) => op),
        )
        if (written === "failed") return 1
        if (written === "stale") continue
        for (const { pr } of hits) brief(`BOARD ${item.id} release PR ${pr}`)
      }
      changed.push(String(item.id))
      continue
    }
    if (SKIP_STATUS.has(String(item.status))) continue
    const stages = stagesOf(item)
    if (!stages || stages.release === undefined) continue
    const id = String(item.id)
    const own = [...prNumbers(item.pr)].filter((n) => !theirs.has(n) && !ignored.has(n))
    let pr: string | undefined
    if (release) {
      pr = own[0]
      if (!pr) continue
      const found = included(pr)
      if (found === null) {
        err(`board-release: ${id} 의 PR ${pr} 를 읽지 못했다`)
        return 1
      }
      if (!found) continue
    } else {
      pr = [...own, ...prNumbers(item["merged-pr"])].find((n) => prs.includes(n) && !theirs.has(n) && !ignored.has(n))
      if (!pr) continue
    }
    // pr 칸에 아직 반영하지 않은 다른 PR(열린 후속 PR 등)이 남았으면 릴리스 대상에 든 PR 만으로 항목 전체를 끝내지 않는다.
    // 남은 PR 도 모두 이번 릴리스에 들었을 때만 끝낸다(core/milestones.ts 의 「PR 묶음」)
    const reflected = prNumbers(item["merged-pr"])
    // 다른 저장소의 PR 이 아직 pr 칸에 남았으면 그 저장소가 반영할 때까지 항목을 끝내지 않는다
    let waiting = [...prNumbers(item.pr)].some((n) => theirs.has(n) && !reflected.has(n))
    for (const other of own.filter((n) => n !== pr && !reflected.has(n))) {
      const found = release ? included(other) : prs.includes(other)
      if (found === null) {
        err(`board-release: ${id} 의 PR ${other} 를 읽지 못했다`)
        return 1
      }
      if (!found) waiting = true
    }
    if (waiting) continue
    const read = boardSteps(id, board)
    if (read === null) {
      err(`board-release: 단계 목록을 읽지 못했다: ${id}`)
      return 1
    }
    const steps = withLocalPrScope(read, stepPrScope(repo, board).bare(item, read))
    if (steps.some((step) => step.number === stages.release && step.done)) continue
    // 릴리스 단계는 항목에 하나라 묶음은 항목 stages 그대로다. kinds 로 후속 묶음의 사건 단계를 수동 단계로 세지 않는다
    // 합친 항목은 릴리스 단계만 끝내고 앞의 수동 단계를 남긴다. 남은 일이 없으면 board-sync 가 닫는다
    const kinds = eventKinds(item)
    // 시각 대기를 푼 단계는 릴리스로도 끝내지 않는다. 기록을 읽지 못하면 알리고 이 항목은 건너뛴다
    let held: Set<number>
    try {
      held = releasedHeld(readReleased(board), item, steps, pr)
    } catch (error) {
      err(`board-release: ${id} 의 시각 대기를 푼 단계의 기록을 읽지 못해 건너뛴다: ${(error as Error).message}`)
      continue
    }
    const made =
      absorbedIds(item).length > 0
        ? { ops: [{ kind: "step", id, number: String(stages.release) } as const, ...absorbedMergeOps(item, steps, stages, pr, { doneAfter, remaining: [], kinds, held })], done: false }
        : mergedOps(item, steps, stages, pr, "release", { last: true, doneAfter, note: null, kinds, held })
    const ops = rewriteFirst(made.ops)
    if (dryRun) {
      changed.push(id)
      if (short()) brief(`BOARD ${id} would-release PR ${pr}${made.done ? " done" : ""}`)
      else out([`${id}${made.done ? " -> done" : ""} (PR #${pr})`, ...ops.map((op) => opArgs(op).join(" "))].join("\n  "))
      continue
    }
    const written = writeLines(item, ops)
    if (written === "failed") return 1
    if (written === "stale") continue
    changed.push(id)
    out(`board-release: ${id} 의 [release] 단계를 끝냈다 (PR #${pr})${made.done ? ", done" : ""}`)
    brief(`BOARD ${id} release PR ${pr}${made.done ? " done" : ""}`)
  }
  if (short()) brief(`BOARD-RELEASE ${changed.length}`)
  else out(`board-release: ${changed.join(", ") || "바뀐 항목 없음"}`)
  return stale ? 1 : 0
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2))
}
