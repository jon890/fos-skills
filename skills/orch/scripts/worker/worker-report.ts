// worker 가 코디네이터의 행동이 필요한 보고(준비됨, 검증 요청)를 메일로 보낸다. 답을 기다리지 않는다.
//
// 사용: worker-report.ts [--from HANDLE] [--task-id ID] [--dispatch-id ID] (--ready PR --verification needed|not-needed [--head SHA] [--body TEXT] | --body TEXT | --body-file FILE)
//                       [--subject TEXT]
// 빠진 터미널과 dispatch 값은 스스로 채운다(fillIds). 준 값은 그대로 쓴다.
//   --from        없으면 ORCA_TERMINAL_HANDLE 이다.
//   --dispatch-id Orca 에 그 터미널의 지금 dispatch 를 묻는다(`check --terminal <터미널> --peek`, 메시지를 읽음 처리하지 않는다).
//                 조회가 실패하거나 dispatch 가 없으면 그 터미널의 띄운 기록(lib/launch/launched.ts 의 allLaunches)에서 찾는다.
//                 같은 워크트리에 더 새 기록이 있으면 대체된 옛 dispatch 라 채우지 않고 2 다.
//   --task-id     그 dispatch 의 띄운 기록, 없으면 Orca 가 알려 준 Run 의 worker-list 행에서 찾는다.
//   준 값과 다른 후보는 뺀다(Task 를 모르는 후보는 --task-id 와 비교하지 않는다). 기록을 읽지 못해도 2 다. 후보가 없거나 둘 이상이면 보내지 않고 2 로 끝나며 찾은 후보를 알린다.
//   띄운 기록의 워크트리가 지금 워크트리와 다르면 채우지 않고 2 다. resume 뒤 남은 옛 터미널 handle 로 다른 worker 의 dispatch 에 보내지 않으려는 것이다.
//   채운 값은 stderr 에 한 줄로 알린다.
// 왜 따로 두나: Orca 는 진행 중인 dispatch 가 자기 코디네이터에게 보낸 `--type status` 를 진행 메모로만 남기고 메일로 보내지 않는다.
//   응답이 `recordedOnTask` 와 「NOT delivered as mail」 이다(2026-12-03 실측). 그래서 「준비됨」 status 는 코디네이터를 깨우지 못했다.
//   준비됨은 `--type merge_ready`, 검증 요청은 `--type question` 으로 보낸다. 완료 판정은 옛 준비됨 question 도 계속 읽는다.
// --ready: 첫 줄을 `준비됨 #<PR>, head <40자리 SHA>` 로 만든다. --head 가 없으면 `gh pr view <PR> --json headRefOid,headRefName` 로 PR head 를 읽는다.
//   지금 폴더 HEAD 와 같으면 그 SHA 다. 다르면 `git worktree list` 에서 headRefName 을 체크아웃한 워크트리의 HEAD 와 비교해 같으면 그 SHA 다.
//   그래도 다르거나 그런 워크트리가 없으면 보내지 않고 2 로 끝난다. push 하지 않았거나 PR 이 앞서 있다는 뜻이다.
//   비교한 SHA 들과 `--head <PR head>` 로 직접 넘기는 길을 함께 알린다.
//   PR 을 조회하지 못하면 선택을 저장할 브랜치를 몰라 보내지 않고 1 로 끝난다. 조회했는데 head 만 알 수 없으면 로컬 HEAD 를 쓰고 stderr 에 경고 한 줄을 낸다. --body 를 함께 주면 둘째 줄부터 붙인다(HOLD 이유 같은 덧붙임).
//   보내기 전에 PR 의 기준 브랜치(baseRefName)로 plan 스킬의 plan_folders.ts 를 돌린다. 머지 전 검사와 같은 함수(planFolderCandidates)로
//   기준 브랜치에 없는 계획 폴더를 찾으면 보내지 않고 2 로 끝나며 지울 경로를 한 줄씩 알린다.
//   계획 폴더를 git exclude 로 숨기지 않는 까닭: 계획 폴더를 건드린 커밋이 PR 을 기능에 잇고(core/feature-link.ts), verify 가 브랜치에서 계획을 읽는다.
//   검사는 보고할 head 를 체크아웃한 워크트리(지금 폴더 먼저)에서 돌린다. --head 로 준 SHA 를 HEAD 로 둔 워크트리가 없으면 검사하지 않는다.
//   기준 브랜치를 읽지 못했거나, 그런 워크트리가 없거나, 검사가 돌지 못하면(종료 코드 2) 경고 한 줄을 내고 보낸다. 머지 전 검사가 다시 본다.
// --verification: 이 PR 에 독립 검증이 필요한지의 선택(설계 docs/features/merge/verify-before-merge/design.md 의 "준비됨 보고"). --ready 에 꼭 준다.
//   없으면 아무것도 읽거나 보내지 않고 2 이며, 받은 인자에 선택만 붙인 두 명령을 낸다.
//   HEAD 와 계획 폴더를 확인한 뒤, 메시지를 보내기 전에 선택을 저장한다. needed 면 검증도 등록해 통과할 때까지 머지를 막는다.
//   저장하지 못하면 보내지 않고 1 이다. 저장한 뒤 전송이 실패하면 기록은 남고, 같은 명령을 다시 실행해도 검증이 늘지 않는다.
//   막힌 검증이 있으면 `VERIFICATION-HOLD` 한 줄로 그 사실과 할 일을 낸다.
// --subject: 없으면 본문의 비어 있지 않은 첫 줄이다.
// Orca 응답이 진행 메모(passive)면 보내지 못한 것으로 보고 4 로 끝난다. 메일로 갔다는 근거는 응답의 result 에 있는 메시지 ID 다.
// 종료 코드가 0 이어도 응답이 ok: false 면 send 실패다(lib/orca.ts 의 orcaJson 과 같은 기준).
// 확인된 메일 뒤 수정 요청의 Draft 를 해제한다. 새 커밋과 같은 요청의 기록이 있어야 해제한다.
// 종료: 0 보냈다(`REPORTED <메시지 id>`), 1 수정 요청 Draft 처리나 독립 검증 선택의 저장 실패, 2 사용법 오류나 send 실패, 4 진행 메모로만 남았다(`PASSIVE`).
// ORCA 환경 변수로 orca 실행 파일을 바꾼다.

import { judgeFallbackReview } from "../core/fallback-review.ts"
import { readReviewEvidence, reviewTrust } from "../lib/pr/fallback-review.ts"
import { objectOr } from "../core/json.ts"
import { verificationHold } from "../core/verification.ts"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { legacyHandoffRefusal, legacyHandoffRefusals } from "../lib/cleanup/legacy-handoff.ts"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { orchWord } from "../lib/commands.ts"
import { realPath } from "../lib/fs.ts"
import { github } from "../lib/github/port.ts"
import { allLaunches, readLaunch } from "../lib/launch/launched.ts"
import type { Launch } from "../lib/launch/launched-workers.schema.ts"
import { failureDetail, orcaBin, orcaJson, withFull } from "../lib/orca.ts"
import { run } from "../lib/proc.ts"
import { short } from "../lib/output.ts"
import { shQuote } from "../lib/py.ts"
import { prepareFixDraftRelease } from "../lib/board/fix-hold.ts"
import { workerRows, worktreePaths } from "../lib/worker/workers.ts"
import { renderHelp } from "../lib/help/format.ts"
import { NEEDED_WHEN, REPORT } from "../lib/help/worker.ts"
import { withNext } from "../lib/help/next.ts"
import { oldQueueWarnings } from "../lib/verification/old-queue.ts"
import { registerChoice } from "../lib/verification/register.ts"

const USAGE = renderHelp(REPORT)
const SHA = /^[0-9a-f]{40}$/i

type Json = Record<string, unknown>

function err(line: string): void {
  process.stderr.write(`${line}\n`)
}

// 출력의 마지막 JSON 객체(Orca 의 응답 봉투). 없으면 빈 객체다.
// orca --json 은 JSON 을 stdout 에 낸다. 부르는 쪽은 stdout 만 넘긴다.
// stderr 를 합치면 옛 설치본 경고(lib/bundle.ts 의 STALE-BUNDLE) 한 줄만 섞여도 메시지 ID 를 놓쳐 PASSIVE 로 끝난다(2026-12-07 실측)
function envelopeOf(text: string): Json {
  for (const candidate of [text, ...text.split("\n").reverse()]) {
    try {
      const found = objectOr(JSON.parse(candidate), null)
      if (found) return found
    } catch {
      // 다음 줄을 본다
    }
  }
  return {}
}

// 진행 메모로만 남았는가. Orca 는 result 의 recordedOnTask 와 「NOT delivered as mail」 안내를 낸다.
// 안내 문구는 메시지 ID 가 없을 때만 본다. 보낸 본문이 응답에 돌아오면 본문의 같은 문구를 안내로 잘못 읽는다
function isPassive(result: Json, id: string, output: string): boolean {
  return "recordedOnTask" in result || (!id && /NOT delivered as mail|passive progress note/i.test(output))
}

// send 결과의 메시지 ID. 봉투 바깥쪽의 id 는 메시지가 갔다는 근거가 아니라서 result 만 받는다
function sentIdOf(result: Json): string {
  return String(objectOr(result.message, null)?.id || result.messageId || result.id || "").trim()
}

// --head 를 생략했을 때의 보고 SHA. 캐시를 쓰지 않는다. gate 가 본 head 와 어긋난 값을 보내면 안 된다.
// PR head 가 지금 폴더 HEAD 와 다르면 PR 의 headRefName 을 체크아웃한 워크트리의 HEAD 와 다시 비교한다.
// 다른 워크트리에서 보고하는 worker 가 같은 보고를 거듭 거절당하지 않게 하려는 것이다.
// base 는 PR 의 기준 브랜치다. 못 읽으면 null
// branch 는 PR 의 head 브랜치다. 못 읽으면 빈 글이다
type ReadyHead = { head: string; base: string | null; branch: string }
type PrRefs = { headRefOid?: unknown; headRefName?: unknown; baseRefName?: unknown }
const branchOf = (data: PrRefs): string => (typeof data.headRefName === "string" ? data.headRefName.trim() : "")
const baseOf = (data: PrRefs): string | null => (typeof data.baseRefName === "string" && data.baseRefName.trim() ? data.baseRefName.trim() : null)

function resolveReadyHead(pr: string): ReadyHead | { error: string } {
  const rev = run(["git", "rev-parse", "HEAD"])
  const local = rev.stdout.trim().toLowerCase()
  if (rev.code !== 0 || !SHA.test(local)) return { error: "worker-report: HEAD 를 읽지 못했다. --head 로 준다" }
  const viewed = github().pulls.viewJson(pr, "headRefOid,headRefName,baseRefName", { cache: false })
  const got = viewed.ok ? { ok: true as const, data: viewed.value as PrRefs } : { ok: false as const }
  const remote = got.ok && typeof got.data.headRefOid === "string" ? got.data.headRefOid.trim().toLowerCase() : ""
  const base = got.ok ? baseOf(got.data) : null
  const branch = got.ok ? branchOf(got.data) : ""
  if (!got.ok || !SHA.test(remote)) {
    // 브랜치도 모르면 부르는 쪽이 보내지 않고 거절한다
    if (branch) err("worker-report: PR head 를 읽지 못해 로컬 HEAD 를 쓴다")
    return { head: local, base, branch }
  }
  if (remote === local) return { head: remote, base, branch }
  const tree = branch ? worktreePaths(process.cwd()).get(branch) : undefined
  const direct = `--head ${remote} 로 직접 넘길 수 있다`
  if (!tree) {
    const where = branch ? `${branch} 를 체크아웃한 워크트리가 없다` : "PR 의 브랜치 이름을 읽지 못했다"
    return { error: `worker-report: PR #${pr} 의 head ${remote} 와 로컬 HEAD ${local} 가 다르고 ${where}. push 하지 않았거나 PR 이 앞서 있다. 그 SHA 가 보고할 커밋이면 ${direct}` }
  }
  const other = run(["git", "-C", tree, "rev-parse", "HEAD"])
  const treeHead = other.stdout.trim().toLowerCase()
  if (other.code === 0 && treeHead === remote) return { head: remote, base, branch }
  const seen = other.code === 0 && SHA.test(treeHead) ? `HEAD ${treeHead}` : "HEAD(읽지 못함)"
  return { error: `worker-report: PR #${pr} 의 head ${remote} 와 ${branch} 워크트리(${tree})의 ${seen} 가 다르다. push 하지 않았거나 PR 이 앞서 있다. 그 SHA 가 보고할 커밋이면 ${direct}` }
}

// --head 를 직접 줬을 때 계획 폴더 검사에 쓸 PR 의 기준 브랜치와 검증 선택을 저장할 head 브랜치. 못 읽으면 null 과 빈 글이다
function readyRefs(pr: string): { base: string | null; branch: string } {
  const got = github().pulls.viewJson(pr, "baseRefName,headRefName", { cache: false })
  return got.ok ? { base: baseOf(got.value as PrRefs), branch: branchOf(got.value as PrRefs) } : { base: null, branch: "" }
}

const CHOICES = ["needed", "not-needed"] as const
type Choice = (typeof CHOICES)[number]

// 선택 없는 준비됨의 거절. 받은 인자를 그대로 옮긴 두 명령을 내어 하나를 골라 바로 실행하게 한다
function choiceMissing(pr: string, argv: string[]): string {
  const command = (choice: Choice): string => `\`${[orchWord(), "worker", "report", ...argv.map(shQuote), "--verification", choice].join(" ")}\``
  return withNext(
    `worker-report: PR #${pr} 에 독립 검증이 필요한지 고르지 않아 준비됨을 보내지 않았다. ${NEEDED_WHEN}`,
    `둘 가운데 하나를 실행한다.\n  필요하다: ${command("needed")}\n  필요 없다: ${command("not-needed")}`,
  )
}

const notSaved = (why: string): string =>
  withNext(`worker-report: 독립 검증 선택을 저장하지 못해 준비됨을 보내지 않았다: ${why}`, "원인을 확인하고 같은 명령을 다시 실행한다. 풀리지 않으면 orch worker ask 로 알린다")

// 선택을 저장하고, 막힌 검증이 있으면 알린다. 저장하지 못하면 이유를 내고 false 다
function saveChoice(pr: number, branch: string, choice: Choice, dispatch: string): boolean {
  try {
    const hold = verificationHold(registerChoice(process.cwd(), { branch, pr }, choice, dispatch), pr)
    if (hold) process.stdout.write(`${withNext(`VERIFICATION-HOLD #${pr} ${hold.text}. 통과할 때까지 머지되지 않는다`, `메인 코디네이터가 이어서 한다. ${hold.next}`)}\n`)
  } catch (e) {
    err(notSaved((e as Error).message))
    return false
  }
  try {
    for (const warning of oldQueueWarnings(process.cwd(), branch, pr)) err(withNext(warning.text, warning.next))
  } catch (e) {
    err(`worker-report: 옛 머지 큐가 있는지 확인하지 못했다: ${(e as Error).message}`)
  }
  return true
}

const PLAN_FOLDERS = join(import.meta.dirname, "..", "..", "..", "plan", "scripts", "plan_folders.ts")
const PLAN_LINE = /^(.+): 계획 폴더는 PR 에 넣지 않는다$/

// 기준 브랜치에 없는 계획 폴더. 머지 전 검사(lib/pr/merge-readiness.ts)와 같은 planFolderCandidates 를 쓰는 plan_folders.ts 를 부른다.
// 검사가 돌지 못하면 error 다
function leftPlanFolders(repo: string, base: string): { left: string[] } | { error: string } {
  const done = run([process.execPath, "--disable-warning=ExperimentalWarning", PLAN_FOLDERS, "--base", base, "--repo", repo])
  if (done.code === 0) return { left: [] }
  const left = done.stdout
    .split("\n")
    .map((line) => PLAN_LINE.exec(line.trim())?.[1])
    .filter((dir): dir is string => Boolean(dir))
  if (done.code === 1 && left.length) return { left }
  return { error: (done.stderr || done.stdout).trim().split("\n")[0] || `종료 코드 ${done.code}` }
}

// HEAD 가 head 인 워크트리. 지금 폴더를 먼저 보고, 아니면 git worktree list 에서 찾는다. 없으면 null
function treeAt(head: string): string | null {
  const here = run(["git", "rev-parse", "HEAD"])
  if (here.code === 0 && here.stdout.trim().toLowerCase() === head) return process.cwd()
  const list = run(["git", "worktree", "list", "--porcelain"])
  let path: string | null = null
  for (const line of list.code === 0 ? list.stdout.split("\n") : []) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length)
    else if (path && line.toLowerCase() === `head ${head}`) return path
  }
  return null
}

// 준비됨을 보내도 되는지 계획 폴더로 본다. 남았으면 거절 줄들, 아니면 null 이다. 검사를 못 하면 경고만 내고 null 이다
function planRefusal(pr: string, base: string | null, head: string): string[] | null {
  if (!base) {
    err("worker-report: PR 의 기준 브랜치를 읽지 못해 계획 폴더를 확인하지 않고 보낸다. 머지 전 검사가 다시 본다")
    return null
  }
  const repo = treeAt(head)
  if (!repo) {
    err(`worker-report: head ${head} 를 체크아웃한 워크트리가 없어 계획 폴더를 확인하지 않고 보낸다. 머지 전 검사가 다시 본다`)
    return null
  }
  const found = leftPlanFolders(repo, base)
  if ("error" in found) {
    err(`worker-report: 계획 폴더를 확인하지 못하고 보낸다(${found.error}). 머지 전 검사가 다시 본다`)
    return null
  }
  if (found.left.length === 0) return null
  return [
    `worker-report: PR #${pr} 에 기준 브랜치(${base})에 없는 계획 폴더가 남아 준비됨을 보내지 않는다. 머지 전 검사가 막는다`,
    ...found.left.map((dir) => `worker-report: 지울 계획 폴더: ${dir}`),
    `worker-report: 폴더를 지우는 커밋을 push 하고 plan_folders.ts --base ${base} 가 「계획 폴더 없음」 으로 끝난 뒤 다시 보고한다`,
  ]
}

type Ids = { from: string; task: string; dispatch: string }
type Candidate = { dispatch: string; task: string | null; worktree: string | null }

const LOOKUP_TIMEOUT_MS = 15_000

// Orca 가 아는 그 터미널의 지금 dispatch 와 Run. 조회가 실패하거나 dispatch 가 없으면 null
function orcaDispatchOf(terminal: string): { dispatch: string; run: string | null } | null {
  const got = orcaJson<unknown>(["orchestration", "check", "--terminal", terminal, "--peek"], { timeoutMs: LOOKUP_TIMEOUT_MS })
  if (!got.ok) return null
  const result = objectOr(got.data)
  const dispatch = typeof result.dispatchId === "string" ? result.dispatchId.trim() : ""
  if (!dispatch) return null
  return { dispatch, run: typeof result.runId === "string" && result.runId ? result.runId : null }
}

// 그 Run 의 worker-list 에서 dispatch 의 Task. 못 찾으면 null
function taskFromRun(run: string, dispatch: string): string | null {
  const got = workerRows(run, { timeoutMs: LOOKUP_TIMEOUT_MS })
  if (!got.ok) return null
  const row = got.rows.find((r) => r.dispatchId === dispatch)
  return typeof row?.taskId === "string" && row.taskId ? row.taskId : null
}

function worktreeHere(): string | null {
  const top = run(["git", "rev-parse", "--show-toplevel"])
  return top.code === 0 && top.stdout.trim() ? realPath(top.stdout.trim()) : null
}

function describe(c: Candidate): string {
  return `${c.dispatch} (Task ${c.task ?? "모름"}${c.worktree ? `, ${c.worktree}` : ""})`
}

// 빠진 --from, --task-id, --dispatch-id 를 채운다. 규칙은 파일 머리 주석의 「빠진 터미널과 dispatch 값」 이다.
function fillIds(given: { from?: string; task?: string; dispatch?: string }): { ids: Ids; filled: string[] } | { error: string[] } {
  const filled: string[] = []
  const from = given.from || process.env.ORCA_TERMINAL_HANDLE?.trim() || ""
  if (from && !given.from) filled.push(`--from ${from}(ORCA_TERMINAL_HANDLE)`)
  const missingNames = (): string => [!from && "--from", !given.task && "--task-id", !given.dispatch && "--dispatch-id"].filter(Boolean).join(", ")
  const missingLine = `worker-report: ${missingNames()} 가 필요하다. dispatch 머리말의 값을 쓴다`
  if (!from) return { error: [missingLine] }
  if (given.task && given.dispatch) return { ids: { from, task: given.task, dispatch: given.dispatch }, filled }

  const repo = process.cwd()
  const here = worktreeHere()
  let launches: Launch[]
  try {
    launches = allLaunches(repo)
  } catch (e) {
    return { error: [missingLine, `worker-report: 띄운 기록을 읽지 못했다: ${(e as Error).message}`] }
  }
  const records = launches.filter((l) => l.terminal === from)
  const recordOf = (dispatch: string) => records.find((l) => l.dispatch === dispatch) ?? readLaunch(repo, dispatch)
  let candidates: Candidate[]
  let source: string
  const live = orcaDispatchOf(from)
  if (live) {
    const record = recordOf(live.dispatch)
    const task = record?.task ?? (live.run ? taskFromRun(live.run, live.dispatch) : null)
    candidates = [{ dispatch: live.dispatch, task, worktree: record?.worktree ?? null }]
    source = "Orca 조회"
  } else {
    candidates = records.map((l) => ({ dispatch: l.dispatch, task: l.task ?? null, worktree: l.worktree }))
    source = "띄운 기록"
  }
  const found = candidates
  // Task 를 모르는 후보는 준 --task-id 와 비교하지 않고 남긴다
  candidates = candidates.filter((c) => (!given.dispatch || c.dispatch === given.dispatch) && (!given.task || !c.task || c.task === given.task))
  const tail = (why: string): { error: string[] } => ({
    error: [missingLine, `worker-report: 터미널 ${from} 의 ${source}에서 ${why}`, ...(found.length ? [`worker-report: 찾은 후보: ${found.map(describe).join(", ")}`] : [])],
  })
  if (candidates.length === 0) return tail("맞는 dispatch 를 찾지 못했다")
  if (candidates.length > 1) return tail(`dispatch 가 ${candidates.length}개라 하나로 정하지 못했다`)
  const pick = candidates[0]
  if (here && pick.worktree && realPath(pick.worktree) !== here) {
    return tail(`찾은 dispatch 가 다른 워크트리(${pick.worktree})의 것이다. 터미널 handle 이 옛 값일 수 있다`)
  }
  // 띄운 기록에서 골랐으면 같은 워크트리의 더 새 기록이 없어야 한다. 있으면 resume 등으로 대체된 옛 dispatch 다
  if (!live && pick.worktree) {
    const newest = launches.find((l) => l.worktree === pick.worktree || realPath(l.worktree) === realPath(pick.worktree!))
    if (newest && newest.dispatch !== pick.dispatch) {
      return tail(`찾은 dispatch 보다 새 dispatch ${newest.dispatch} 가 같은 워크트리에 있다. 터미널 handle 이 옛 값일 수 있다`)
    }
  }
  const task = given.task || pick.task
  if (!task) return tail(`dispatch ${pick.dispatch} 의 Task 를 찾지 못했다`)
  if (!given.dispatch) filled.push(`--dispatch-id ${pick.dispatch}(${source})`)
  if (!given.task) filled.push(`--task-id ${task}(${source})`)
  return { ids: { from, task, dispatch: given.dispatch || pick.dispatch }, filled }
}

// 테스트는 같은 프로세스 실행기(tests/fixtures/github-memory-main.ts)로 부른다
export function main(argv: string[]): number {
  let values
  try {
    const spec = {
      from: { type: "string" },
      "task-id": { type: "string" },
      "dispatch-id": { type: "string" },
      ready: { type: "string" },
      head: { type: "string" },
      verification: { type: "string" },
      body: { type: "string", default: "" },
      "body-file": { type: "string", default: "" },
      subject: { type: "string", default: "" },
      help: { type: "boolean", short: "h" },
    } as const
    values = parseArgs({ args: expandArgs(argv, spec, ["from", "task-id", "dispatch-id", "ready", "head", "verification", "body", "body-file", "subject"]), options: spec }).values
  } catch (e) {
    err(`${USAGE}\nworker-report: ${(e as Error).message}`)
    return 2
  }
  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const choice = CHOICES.find((name) => name === values.verification)
  if (values.verification !== undefined && (!choice || values.ready === undefined)) {
    err(`${USAGE}\nworker-report: ${choice ? "--verification 은 --ready 와 함께 준다" : `--verification 은 ${CHOICES.join(" 이나 ")} 다: ${values.verification}`}`)
    return 2
  }
  if (values.ready !== undefined && !/^[1-9][0-9]*$/.test(values.ready)) {
    err(`worker-report: --ready 는 PR 번호다: ${values.ready}`)
    return 2
  }
  if (values.ready !== undefined && !choice) {
    err(choiceMissing(values.ready, argv))
    return 2
  }
  const resolved = fillIds({ from: values.from, task: values["task-id"], dispatch: values["dispatch-id"] })
  if ("error" in resolved) {
    err(`${USAGE}\n${resolved.error.join("\n")}`)
    return 2
  }
  const ids = resolved.ids
  if (resolved.filled.length) err(`worker-report: 빠진 값을 채웠다: ${resolved.filled.join(", ")}`)
  let body = values.body as string
  const bodyFile = values["body-file"] as string
  if (bodyFile) {
    if (body) {
      err(`${USAGE}\nworker-report: --body 와 --body-file 은 함께 줄 수 없다`)
      return 2
    }
    // 정리가 이미 옮긴 옛 handoff/ 파일이면 읽기가 실패하므로 읽기 전에 옮긴 곳을 알린다(lib/cleanup/legacy-handoff.ts)
    const moved = legacyHandoffRefusal(bodyFile, process.cwd())
    if (moved) {
      err(`worker-report: ${moved}`)
      return 2
    }
    try {
      body = readFileSync(bodyFile, "utf8").replace(/\r?\n$/, "")
    } catch {
      err(`worker-report: --body-file 을 읽을 수 없다: ${bodyFile}`)
      return 2
    }
  }
  // 옛 handoff/ 는 더 읽지 않는다. 본문 안의 절대경로가 옛 폴더면 옮긴 곳을 알리고 2 로 끝난다(lib/cleanup/legacy-handoff.ts)
  const legacy = legacyHandoffRefusals(body, process.cwd())
  if (legacy.length) {
    for (const line of legacy) err(`worker-report: ${line}`)
    return 2
  }
  let releaseDraft: (() => string | undefined) | undefined
  if (values.ready !== undefined) {
    let head = values.head
    let base: string | null = null
    let branch = ""
    if (head === undefined) {
      const resolved = resolveReadyHead(values.ready)
      if ("error" in resolved) {
        err(resolved.error)
        return 2
      }
      ;({ head, base, branch } = resolved)
    } else if (SHA.test(head)) {
      ;({ base, branch } = readyRefs(values.ready))
    }
    if (!SHA.test(head)) {
      err(`worker-report: head 는 40자리 SHA 다: ${head}`)
      return 2
    }
    if (!branch) {
      err(notSaved(`PR ${values.ready} 의 브랜치를 읽지 못했다`))
      return 1
    }
    const readyHead = head.toLowerCase()
    const refusal = planRefusal(values.ready, base, readyHead)
    if (refusal) {
      for (const line of refusal) err(line)
      return 2
    }
    try {
      releaseDraft = prepareFixDraftRelease(process.cwd(), values.ready, ids.dispatch, readyHead)
    } catch (e) {
      err(`worker-report: 수정 요청 Draft 를 확인하지 못했다: ${(e as Error).message}`)
      return 1
    }
    const trust = reviewTrust()
    if (trust) {
      const number = Number(values.ready)
      const evidence = readReviewEvidence(process.cwd(), number)
      if (!evidence.ok) {
        err(notSaved(evidence.error))
        return 1
      }
      // 명시한 head와 로컬 대체값도 증거 조회 뒤에 GitHub 원본과 다시 맞춘다.
      const got = github().pulls.viewJson(values.ready, "url,headRefOid,headRefName,baseRefName,isCrossRepository,state", { cache: false })
      const latest = got.ok ? (got.value as PrRefs & { url?: string; isCrossRepository?: boolean; state?: string }) : null
      if (
        !latest ||
        latest.state !== "OPEN" ||
        latest.isCrossRepository !== false ||
        latest.headRefOid !== readyHead ||
        latest.headRefName !== branch ||
        latest.baseRefName !== base ||
        latest.url?.toLowerCase() !== `https://${trust.repository}/pull/${number}`
      ) {
        err(notSaved("현재 PR의 저장소와 브랜치, head를 확인하지 못했다"))
        return 1
      }
      const decision = judgeFallbackReview({ number, head: readyHead, branch, base: base ?? "", repository: trust.repository }, trust, evidence.value)
      if (decision.status !== "passed") {
        err(notSaved(decision.text))
        return 1
      }
    }
    if (!saveChoice(Number(values.ready), branch, choice as Choice, ids.dispatch)) return 1
    body = [`준비됨 #${values.ready}, head ${readyHead}`, body].filter(Boolean).join("\n")
  } else if (values.head !== undefined) {
    err(`${USAGE}\nworker-report: --head 는 --ready 와 함께 준다`)
    return 2
  }
  if (!body.trim()) {
    err(`${USAGE}\nworker-report: --ready, --body, --body-file 중 하나가 필요하다`)
    return 2
  }
  const subject = (values.subject as string) || body.trim().split(/\r?\n/)[0].trim()
  const type = values.ready !== undefined ? "merge_ready" : "question"
  const sent = run([
    orcaBin(),
    ...withFull(["orchestration", "send", "--from", ids.from, "--type", type, "--subject", subject, "--body", body, "--task-id", ids.task, "--dispatch-id", ids.dispatch, "--json"]),
  ])
  const output = `${sent.stdout}${sent.stderr}`
  const envelope = envelopeOf(sent.stdout)
  if (sent.code !== 0 || envelope.ok === false) {
    err(output.trim())
    err(`worker-report: send 가 실패했다: ${failureDetail(sent.stdout, sent.stderr)}`)
    return 2
  }
  const result = objectOr(envelope.result)
  const id = sentIdOf(result)
  if (isPassive(result, id, output)) {
    process.stdout.write(short() ? "PASSIVE\n" : `PASSIVE\n${output}\n`)
    err("worker-report: Orca 가 진행 메모로만 남겨 코디네이터에게 가지 않았다. orch worker ask 로 같은 내용을 묻는다")
    return 4
  }
  if (!id) {
    process.stdout.write(short() ? "PASSIVE\n" : `PASSIVE\n${output}\n`)
    err("worker-report: 응답에 메시지 ID 가 없어 메일로 갔는지 알 수 없다. orch worker ask 로 같은 내용을 묻는다")
    return 4
  }
  process.stdout.write(short() ? `REPORTED ${id}\n` : `REPORTED ${id}\n${output}\n`)
  try {
    const note = releaseDraft?.()
    if (note) process.stdout.write(`${note}\n`)
  } catch (e) {
    err(`worker-report: 준비 보고는 보냈지만 수정 요청 Draft 를 해제하지 못했다: ${(e as Error).message}`)
    return 1
  }
  return 0
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
