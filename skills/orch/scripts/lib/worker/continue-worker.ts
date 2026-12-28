// PR 이 열린 채 worker_done 을 보낸 worker 에게 「머지될 때까지 맡는다」 를 되돌려 보내 같은 워크트리에서 이어 맡게 한다.
// 상주 루프(loop/completion-watch.ts)와 `orch worker continue`(worker/continue-worker.ts)가 같은 판정과 전송을 쓴다.
//
// 왜 새 명령(relaunch)이 아니라 send-to-worker 의 후속 지시인가: 끝난 dispatch 에 Orca send 를 보내면 같은 워크트리에 새 터미널과
// 새 Task·dispatch 가 열린다(delivery: reopened 또는 follow_up. docs/features/orch/orch-lib-layers/design.md 「설계 단계 실측」 2번).
// 그래서 completed dispatch 도 이어 맡길 수 있다. 막힌 것은 본문만 보내는 길이 닫힌 터미널을 ENDED 로 돌려보내는 것이었다.
// 지시서를 함께 주면(--spec) 후속 Task 가 되고, 띄우기 기록·보드·이벤트도 send-to-worker 가 남긴다. 여기서는 그 길에 이유(--note)를 붙인다.
//
// 대상 판정(continueTarget):
//     띄우기 기록(없으면 영구 이력)에서 지시서와 브랜치를 읽는다. 브랜치는 기록의 branch, 없으면 지시서의 첫 `브랜치:` 줄이다.
//     리뷰 dispatch(`리뷰 PR:` 지시서)와 PR 없는 dispatch(completion: none)는 PR 을 열지 않으므로 대상이 아니다.
//     그 브랜치의 열린 PR 이 있어야 한다. 이미 MERGED 이거나 PR 이 없으면 worker_done 이 맞다. 조회가 실패하면 판단하지 않는다.
//     dispatch 가 아직 살아 있으면(pending, dispatched, running) worker_done 이 정리되기 전이라 보내지 않는다.
//     exclude 에 든 PR 은 대상에서 뺀다. 루프가 같은 PR 을 되돌린 뒤 이어 맡은 worker 가 또 일찍 끝내도 끝없이 되돌리지 않으려는 것이다.
// 결과(Continued): ok 면 새 dispatch 와 PR, skip 이면 이어 맡길 대상이 아닌 이유, fail 이면 실패한 이유다.
//     skip 의 why 는 부르는 쪽이 문구를 읽지 않고 이유를 구분하는 종류다(SkipKind). branch 는 열린 PR 을 찾아본 브랜치다.
//     fail 의 unsure 는 지시가 worker 에게 갔을 수 있지만 결과를 확인하지 못한 까닭이다(lib/pr/conflicts.ts 의 sentVerdict 와 같은 기준). 다시 띄운 뒤 확인하다가
//     실패한 것도 든다. 이때 다시 보내면 같은 지시로 worker 가 둘이 될 수 있어 부르는 쪽은 자동으로 다시 보내지 않는다. unsure 가 없는 fail 은 보내지 못한 것이다.
//
// 멈춘 worker 이어 보내기(stopped 옵션. `orch worker continue` 가 켜고 상주 루프는 켜지 않는다):
//     PR 을 열기 전에 보고 없이 턴을 끝낸 worker 도 이어 가게 한다. 후속 지시 끝의 세 줄(send-to-worker 의 FOLLOW_UP_TURN)이 닿고,
//     첫머리에 「확인만 하고 끝내지 않는다」 를 둔 지시도 Codex 는 파일을 몇 개 읽고 「진행하겠습니다」 로 턴을 끝냈다
//     (2026-11-27 ai-analysis ctx_1138929eaecc 의 rollout 기록). 문구로는 막히지 않아 멈춘 뒤 다시 보내는 길을 둔다.
//     열린 PR 이 없으면 같은 브랜치의 MERGED PR 을 본다. 이 worker 를 띄운 뒤에 머지된 것이 있으면 끝난 일이라 대상이 아니고, 없으면 PR 없는 대상(pr null)이다.
//     띄운 시각은 영구 이력에서 그 dispatch 의 at 이다. 이어 맡긴 dispatch 면 처음 띄운 dispatch 의 at 이다(lib/launch/launch-history.ts 의 launchedAt).
//     같은 지시서와 브랜치로 다시 띄운 새 worker 가 예전 머지 때문에 건너뛰지 않게 하려는 것이다(loop/completion-watch.ts 의 branchMerged 와 같은 기준).
//     orch worker resume 과 메인 교체(loop/takeover.ts)가 만든 dispatch 는 이력에 없다. 띄우기 기록의 resumed 나 dispatch 가 바뀐 기록(lib/board/dispatch-links.ts)으로 앞 dispatch 를 찾는다.
//     그 기록에는 새로 띄운 연결도 있어 이력에 없는 dispatch 에만 쓴다. 앞 dispatch 를 찾지 못하면(시작이 멈춘 띄우기도 이력이 없다) 같은 지시서와 브랜치로 띄운 가장 이른 시각을 쓴다.
//     띄운 시각을 모르면 머지된 PR 이 하나라도 있을 때 끝난 일로 본다. 조회가 실패하면 판단하지 않는다.
//     dispatch 가 살아 있어도 Orca 가 턴이 끝났다고 보면(worker-show 의 projection.stage.activity 가 done 이고 backgroundWait 가 없다) 대상이다.
//     그 dispatch 에 본문만 보낸다(send-to-worker --no-reply --body). 작업 중(working)이거나 백그라운드 작업을 기다리면 지금처럼 건너뛴다.
//     끝난 dispatch 는 PR 이 없어도 --spec --note 로 후속 Task 를 연다.
//     이 길로 보낸 횟수는 브랜치와 단계(PR 없음, PR 번호)마다 <orch 루트>/state/continue-stops.json 에 센다. STOP_LIMIT 번이면 더 보내지 않는다.
//     세는 규칙과 형식은 continue-stops.schema.ts 가 정의한다.
//
// PR 을 열기 전에 온 완료 보고 되돌리기(early 옵션. 상주 루프가 근거 없는 worker_done 에 켠다):
//     worker 가 PR 을 열기 전에 worker_done 을 보내면 dispatch 가 completed 로 닫혀 코디네이터가 다시 띄워야 했다
//     (2026-12-04 fos-assistant purchase-pr5, verify-tools-pr2-3). 열린 PR 이 없을 때도 멈춘 worker 와 같은 기준으로 대상을 고르고
//     (띄운 뒤 머지된 PR 이 있으면 끝난 일), 후속 Task 로 earlyNote 를 보낸다(사용자 결정 2026-12-05).
//     같은 브랜치의 PR 없는 단계는 한 번만 되돌린다. 루프가 되돌린 브랜치를 excludeBranches 로 넘기고, 두 번째는 수동 명령을 이유에 적어 건너뛴다.
//     continue-stops.json 의 횟수는 세지 않는다. 그 기록은 멈춘 worker 이어 보내기의 몫이다.

import { readFileSync } from "node:fs"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { textOf } from "../fs.ts"
import { isObject } from "../../core/json.ts"
import { readyCommand } from "../../core/verification.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { withGhReserveErrors } from "../github/gh.ts"
import { failureText, github } from "../github/port.ts"
import { previousDispatch } from "../board/dispatch-links.ts"
import { launchedAt, launchHistory } from "../launch/launch-history.ts"
import { readLaunch } from "../launch/launched.ts"
import type { Launch } from "../launch/launched-workers.schema.ts"
import { orcaJson } from "../orca.ts"
import { lostReason, sentVerdict } from "../pr/conflicts.ts"
import { reviewPrOfSpec } from "../review/review.ts"
import { branchesOf } from "../spec/spec.ts"
import { parseContinueStops, type ContinueStops } from "./continue-stops.schema.ts"
import { LIVE_DISPATCH } from "./workers.ts"
import { sendToWorker } from "../../worker/send-to-worker.ts"

export type OpenPr = { number: number; title: string; url: string; branch: string }
export type Target = { dispatch: string; run: string | null; spec: string; branch: string; pr: OpenPr | null }
// returned 는 이미 한 번 되돌린 PR 이나 브랜치, no-open-pr 은 그 브랜치에 열린 PR 이 없음(머지됐거나 아직 열지 않음), other 는 그 밖의 이유다
export type SkipKind = "returned" | "no-open-pr" | "other"
type Skip = { skip: string; why: SkipKind; branch?: string }
export type Continued =
  | { kind: "ok"; target: Target; dispatch: string; task: string; line: string; tries?: number }
  | { kind: "skip"; reason: string; why: SkipKind; branch?: string }
  | { kind: "fail"; reason: string; target?: Target; unsure?: string }

// 보내기를 기다리는 한도. send-to-worker 는 새 터미널을 띄우므로 조회보다 오래 걸린다
const SEND_MS = 180_000
const FOLLOW_UP = /^FOLLOW-UP (\S+) (\S+) (\S+)$/m
// 멈춘 worker 에게 같은 브랜치와 단계로 다시 보내는 횟수 상한
export const STOP_LIMIT = 2

type Json = Record<string, unknown>

// 지시서를 읽어 낸다. 없거나 못 읽으면 null
function readSpec(path: string | null | undefined): string | null {
  if (!path) return null
  try {
    return readFileSync(path, "utf8")
  } catch {
    return null
  }
}

function launchOf(repo: string, dispatch: string): Launch | null {
  const recorded = readLaunch(repo, dispatch)
  if (recorded) return recorded
  const found = launchHistory(repo)
    .filter((row) => row.dispatch === dispatch)
    .at(-1)
  return found ?? null
}

// 이어 맡길 곳(지시서, 브랜치). 알아내지 못하면 이유를 낸다
export function specOf(repo: string, dispatch: string): { spec: string; text: string; branch: string; run: string | null } | string {
  const launch = launchOf(repo, dispatch)
  if (!launch) return "띄우기 기록과 이력에 이 dispatch 가 없다"
  if (launch.completion === "none") return "PR 없는 작업으로 띄운 dispatch 다"
  if (!launch.spec) return "지시서 경로를 모른다"
  const text = readSpec(launch.spec)
  if (text === null) return `지시서를 읽지 못했다: ${launch.spec}`
  if (reviewPrOfSpec(text) !== null) return "리뷰 worker 다. 리뷰 worker 는 PR 을 열지 않는다"
  const branch = launch.branch || branchesOf(text)[0]
  if (!branch) return "브랜치를 모른다"
  return { spec: launch.spec, text, branch, run: launch.run ?? null }
}

// 브랜치의 열린 PR. 조회가 실패하면 error, 없으면 null
export function openPrOf(repo: string, branch: string): { ok: true; pr: OpenPr | null } | { ok: false; error: string } {
  const listed = github().pulls.list({ state: "open", head: branch, fields: "number,title,url,headRefName", limit: 5, order: "head-first" }, { cwd: repo })
  if (!listed.ok) return { ok: false, error: failureText(listed.failure) }
  const got = { data: listed.value as Json[] }
  if (!Array.isArray(got.data)) return { ok: false, error: "gh pr list 의 출력이 목록이 아니다" }
  const row = got.data.find((item) => item && typeof item.number === "number" && item.headRefName === branch)
  if (!row) return { ok: true, pr: null }
  return { ok: true, pr: { number: row.number as number, title: String(row.title ?? ""), url: String(row.url ?? ""), branch } }
}

// worker 에게 되돌려 보내는 글. 지시서의 후속 지시 줄 뒤에 붙는다
export function continueNote(pr: number): string {
  return (
    `PR #${pr} 이 아직 열려 있다. 앞서 보낸 worker_done 은 취소한다. 머지될 때까지 이 worker 가 맡는다. ` +
    `CI 실패, 충돌, 리뷰 스레드를 직접 처리한다. 고쳐 push 한 뒤 머지 전 검사가 통과하면 ${readyCommand(pr)} 로 알린다. ` +
    "PR 이 MERGED 인 것을 확인한 뒤에만 worker_done 을 다시 보낸다."
  )
}

// PR 을 열기 전에 worker_done 을 보낸 worker 에게 보내는 글. 할 일을 첫머리에 둔다
export function earlyNote(): string {
  return (
    "앞서 보낸 worker_done 은 취소한다. 아직 PR 이 없어 지시서의 완료 기준을 채우지 않았다. " +
    "이 턴에서 바로 지시서의 남은 할 일을 이어 한다. 계획이나 「이어 가겠다」 만 쓰고 턴을 끝내지 않는다. " +
    "PR 을 열고 머지될 때까지 맡으며, 지시서의 완료 기준을 채운 뒤에만 worker_done 을 보낸다. " +
    "판단이 필요하면 ask 로 묻고, 의도한 대기는 orca orchestration task-update --note 로 기록한다. 끝낼 수 없으면 worker_done --outcome failed 로 이유를 알린다."
  )
}

// 보고 없이 턴을 끝낸 worker 에게 보내는 글. 할 일을 첫머리에 둔다
export function stoppedNote(pr: number | null): string {
  const head = "앞 턴이 보고 없이 끝났다. 이 턴에서 바로 지시서의 남은 할 일을 이어 한다. 계획이나 「이어 가겠다」 만 쓰고 턴을 끝내지 않는다. "
  const tail =
    pr === null
      ? "아직 PR 이 없다. 구현과 검증을 마쳐 PR 을 열고 지시서의 완료 조건을 채운 뒤 worker_done 을 보낸다."
      : `PR #${pr} 이 열려 있다. 머지될 때까지 맡고, PR 이 MERGED 인 것을 확인한 뒤에만 worker_done 을 보낸다.`
  return `${head}${tail} 판단이 필요하면 ask 로 묻고, 의도한 대기는 orca orchestration task-update --note 로 기록한다.`
}

// 이 dispatch 의 일을 처음 띄운 시각(ms). 모르면 null
function launchedSince(repo: string, dispatch: string, spec: string, branch: string): number | null {
  const rows = launchHistory(repo)
  let broken = false
  const at = launchedAt(new Map(rows.map((row) => [row.dispatch, row])), dispatch, (id) => {
    const before = readLaunch(repo, id)?.resumed?.from ?? previousDispatch(repo, id)
    broken ||= before === null
    return before
  })
  if (at !== null && !broken) return Date.parse(at)
  // 처음 띄운 dispatch 까지 거스르지 못했다. 늦은 시각을 쓰면 그 전에 머지된 일을 놓쳐 끝난 worker 에게 다시 보낸다
  const times = rows.filter((row) => row.spec === spec && (row.branch || branch) === branch).map((row) => row.at)
  if (at !== null) times.push(at)
  return times.length > 0 ? Math.min(...times.map((time) => Date.parse(time))) : null
}

// 브랜치에 since 뒤 MERGED PR 이 있는지. since 가 null 이면 머지된 PR 이 하나라도 있는지다. 조회가 실패하면 error
function mergedPrOf(repo: string, branch: string, since: number | null): { ok: true; merged: boolean } | { ok: false; error: string } {
  const listed = github().pulls.list({ state: "merged", head: branch, fields: "number,headRefName,mergedAt", limit: 5, order: "head-first" }, { cwd: repo, prHistory: false })
  if (!listed.ok) return { ok: false, error: failureText(listed.failure) }
  const got = { data: listed.value as Json[] }
  if (!Array.isArray(got.data)) return { ok: false, error: "gh pr list 의 출력이 목록이 아니다" }
  return { ok: true, merged: got.data.some((item) => item && typeof item.number === "number" && item.headRefName === branch && (since === null || Date.parse(String(item.mergedAt ?? "")) >= since)) }
}

// 이어 맡길 대상인지 본다. 대상이 아니면 이유를 낸다. noPr 이면 아직 PR 을 열지 않은 브랜치도 대상이다(pr null)
// excludeBranches 에 든 브랜치는 PR 없는 대상에서 뺀다(머리 주석의 「PR 을 열기 전에 온 완료 보고 되돌리기」)
export function continueTarget(
  repo: string,
  dispatch: string,
  knownPr: number | null = null,
  exclude: readonly number[] = [],
  noPr = false,
  excludeBranches: readonly string[] = [],
): { target: Target } | Skip | { error: string } {
  const spec = specOf(repo, dispatch)
  if (typeof spec === "string") return { skip: spec, why: "other" }
  const open = openPrOf(repo, spec.branch)
  if (!open.ok) return { error: open.error }
  if (!open.pr && noPr) {
    const merged = mergedPrOf(repo, spec.branch, launchedSince(repo, dispatch, spec.spec, spec.branch))
    if (!merged.ok) return { error: merged.error }
    if (merged.merged) return { skip: `${spec.branch} 의 PR 이 이 worker 를 띄운 뒤 이미 머지됐다`, why: "no-open-pr", branch: spec.branch }
    if (excludeBranches.includes(spec.branch)) {
      return { skip: `${spec.branch} 은 PR 을 열기 전에 이미 한 번 되돌렸다. 또 되돌리지 않는다. 이어 맡기려면 orch worker continue --dispatch ${dispatch}`, why: "returned" }
    }
    return { target: { dispatch, run: spec.run, spec: spec.spec, branch: spec.branch, pr: null } }
  }
  if (!open.pr) return { skip: `${spec.branch} 의 열린 PR 이 없다(머지됐거나 아직 열지 않았다)`, why: "no-open-pr", branch: spec.branch }
  if (exclude.includes(open.pr.number)) return { skip: `PR #${open.pr.number} 은 이미 한 번 되돌렸다. 또 되돌리지 않는다`, why: "returned" }
  if (knownPr !== null && open.pr.number !== knownPr) return { skip: `준비 보고의 PR #${knownPr} 이 아니라 #${open.pr.number} 이 열려 있다`, why: "other" }
  return { target: { dispatch, run: spec.run, spec: spec.spec, branch: spec.branch, pr: open.pr } }
}

// dispatch 상태와, 턴을 끝내고 입력을 기다리는지(projection.stage.activity 가 done 이고 백그라운드 대기가 없다)
function dispatchStatus(dispatch: string): { ok: true; status: string; turnEnded: boolean } | { ok: false; error: string } {
  const shown = orcaJson<Json>(["orchestration", "worker-show", "--dispatch", dispatch])
  if (!shown.ok) return shown
  const info = shown.data?.dispatch
  const status = info && typeof info === "object" ? String((info as Json).status ?? "") : ""
  const projection = shown.data?.projection
  const stage = isObject(projection) && isObject(projection.stage) ? projection.stage : {}
  return { ok: true, status, turnEnded: stage.activity === "done" && !stage.backgroundWait }
}

const stopsFile = (repo: string): StateFile => stateFile(repo, "continue-stops.json")
const stopKey = (target: Target): string => `${target.branch}#${target.pr ? `pr${target.pr.number}` : "nopr"}`

function readStops(repo: string): ContinueStops {
  const raw = textOf(stopsFile(repo))
  if (raw === null) return {}
  try {
    return parseContinueStops(JSON.parse(raw))
  } catch {
    // 깨진 기록은 처음부터 센다
    return {}
  }
}

// 멈춘 worker 에게 보낸 횟수를 하나 올린다. 쓰는 도중에 끝나도 앞 내용이 남게 임시 파일에 쓰고 이름을 바꾼다
function countStop(repo: string, key: string): number {
  return stopsFile(repo).write((file) => {
    const all = readStops(repo)
    const tries = (Number.isInteger(all[key]) ? all[key] : 0) + 1
    all[key] = tries
    writeFileAtomic(file, `${JSON.stringify(all, null, 2)}\n`)
    return tries
  })
}

// 대상이면 send-to-worker 로 후속 지시를 보낸다. run 은 지정이 우선이고 없으면 띄우기 기록의 Run 이다
// stopped 는 `orch worker continue` 가 켠다. PR 없는 브랜치와, 살아 있지만 턴을 끝낸 dispatch 도 이어 보낸다(머리 주석의 「멈춘 worker 이어 보내기」)
// early 는 상주 루프가 근거 없는 worker_done 에 켠다. 끝난 dispatch 의 PR 없는 브랜치도 한 번 되돌린다(머리 주석의 「PR 을 열기 전에 온 완료 보고 되돌리기」)
export async function continueWorker(
  repo: string,
  dispatch: string,
  options: { notMain?: string; run?: string | null; knownPr?: number | null; exclude?: readonly number[]; excludeBranches?: readonly string[]; stopped?: boolean; early?: boolean } = {},
): Promise<Continued> {
  const stopped = options.stopped === true
  const early = options.early === true && !stopped
  // 상주 루프가 다른 서비스의 GitHub 몫을 남기려고 조회를 쉬면 던진다. 이어 맡기지 못한 것으로 알리지 않고 다음 틱에 다시 본다. 아직 아무것도 보내지 않았다
  const found = withGhReserveErrors(() => continueTarget(repo, dispatch, options.knownPr ?? null, options.exclude ?? [], stopped || early, options.excludeBranches ?? []))
  if ("skip" in found) return { kind: "skip", reason: found.skip, why: found.why, branch: found.branch }
  if ("error" in found) return { kind: "fail", reason: `PR 상태를 읽지 못했다: ${found.error}` }
  const target = found.target
  const status = dispatchStatus(dispatch)
  if (!status.ok) return { kind: "fail", reason: `dispatch 상태를 읽지 못했다: ${status.error}`, target }
  const live = LIVE_DISPATCH.has(status.status)
  if (live && !(stopped && status.turnEnded)) return { kind: "skip", reason: `${dispatch} 는 아직 살아 있다(${status.status}). 끝난 뒤에 다시 한다`, why: "other" }
  // 상한을 세는 길: 멈춘 채 살아 있는 dispatch 와 PR 없는 브랜치. 머지 전 worker_done 을 되돌리는 길은 루프의 exclude 가 막는다
  const counted = live || (stopped && target.pr === null)
  const key = stopKey(target)
  const before = counted ? (readStops(repo)[key] ?? 0) : 0
  if (counted && before >= STOP_LIMIT) {
    return { kind: "skip", reason: `${target.branch} 에 이미 ${before}번 이어 보냈다(상한 ${STOP_LIMIT}). 화면과 지시서를 코디네이터가 직접 보고 새 worker 로 이어받을지 정한다`, why: "other" }
  }
  const run = options.run ?? target.run
  const note = counted ? stoppedNote(target.pr?.number ?? null) : target.pr ? continueNote(target.pr.number) : earlyNote()
  const args = live
    ? ["--dispatch", dispatch, "--no-reply", "--body", note, ...(run ? ["--run", run] : [])]
    : ["--dispatch", dispatch, "--spec", target.spec, "--note", note, "--origin", counted ? "stopped" : "returned", ...(run ? ["--run", run] : [])]
  if (options.notMain !== undefined) args.push("--not-main", options.notMain)
  const sent = await sendToWorker(args, { timeoutMs: SEND_MS })
  const shown = `${sent.stdout}${sent.stderr}`.trim()
  // 새 dispatch 를 받은 뒤 기록하다가 시한이 지나거나 실패해도 지시는 이미 갔다. 실패로 알리면 같은 지시를 다시 보낸다
  const follow = FOLLOW_UP.exec(sent.stdout)
  const tries = counted && (sent.code === 0 || follow) ? countStop(repo, key) : undefined
  if (follow) return { kind: "ok", target, dispatch: follow[2], task: follow[3], line: follow[0], tries }
  // delivered(새 Task 없이 전달)와 살아 있는 dispatch 에 보낸 SENT 도 코드 0 이다. 새 dispatch 는 없거나 모른다
  if (sent.code === 0) return { kind: "ok", target, dispatch, task: "", line: shown.split("\n").at(-1) ?? "", tries }
  const reason = `send-to-worker 가 종료 코드 ${sent.code} 로 끝났다: ${shown.split("\n").at(-1) ?? ""}`
  const verdict = sentVerdict(sent, live).kind
  if (verdict !== "unknown" && verdict !== "stalled" && verdict !== "delivered") return { kind: "fail", reason, target }
  const unsure = lostReason(sent) ?? `다시 띄운 뒤 종료 코드 ${sent.code}`
  return { kind: "fail", reason: `지시가 worker 에게 갔는지 모른다(${unsure}). 다시 보내기 전에 worker 화면을 확인한다. ${reason}`, target, unsure }
}
