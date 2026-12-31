import { WriteHeld } from "../queue/protection.ts"
import { apiTarget } from "../github/gh.ts"
// 열린 PR 의 충돌 찾기, PR 하나의 처리, (PR, PR HEAD, 충돌 파일) 마다 한 번 알린 기록의 한 벌이다.
// 사용처: notify-conflicts.ts(머지 직후 한 번 보기), orch-loop.ts(틱의 마지막 단계). PR HEAD 받기(fetchPrHead)와
// 충돌 판정은 lib/git.ts 의 conflicts(merge-tree) 한 벌이다.
// GitHub 의 mergeable 은 머지 직후 한동안 UNKNOWN 이라 쓰지 않는다.
//
// 실패는 예외 대신 { ok: false, error } 로 낸다. 부르는 쪽이 조회 실패(종료 코드 2)나 보류로 바꾼다.
//
// 알린 기록: <orch 루트>/state/notify-conflicts.json. 형식과 다시 알리는 조건은 notify-conflicts.schema.ts 가 정한다.
//   파일이 없거나 깨졌으면 빈 기록이다.
//   `unsure:<열쇠>` 는 worker 에게 갔을 수 있지만 아직 결과를 기록하지 않은 충돌이고, 값은 `<dispatch> <이유>` 다. 상주 루프는 코디네이터에게 알린 뒤에만 기록하므로,
//   그 알림이 실패하면 다음 처리가 worker 에게 다시 보내지 않고 같은 결과를 다시 낸다. concludeConflict 가 지운다.
//   이 표시를 쓰지 못하면 stderr 에 남기고 결과는 그대로 낸다. 알림은 나가지만 기록이 없어 다음 처리가 worker 에게 다시 보낼 수 있다.
//
// PR 하나의 처리: 부르는 쪽이 기록을 보고, 브랜치의 워크트리와 worker 행을 찾은 뒤(lib/worker/workers.ts) 두 함수를 이 순서로 부른다.
//   resolveConflict   먼저 계약 머리 자동 합치기(lib/pr/contract-merge.ts)를 본다. config.json 의 contracts 절이 있고, 같은 저장소 PR 이고,
//                     충돌 파일이 모두 contracts.paths 에 맞으면 합쳐 push 하고 `CONTRACT-MERGED <PR> <새 HEAD 앞 8자리>` 를 낸 뒤 skip 이다.
//                     새 HEAD 를 다음 실행이 다시 본다. 합치지 못하면 `CONTRACT-MERGE-FAIL <PR> <이유>` 를 내고 아래처럼 worker 에게 보낸다.
//                     브랜치의 로컬 워크트리에 PR 에 없는 변경이 있거나 그 상태를 읽지 못해도 합치지 않는다. worker 의 push 가 거절되지 않게
//                     합치기 전과 push 바로 앞에서 본다(lib/pr/local-work.ts 의 localWorkHold). 이때 알릴 worker 가 없으면 skip 이다.
//                     기록하지 않아 변경이 push 되거나 없어지면 다음 실행이 다시 합친다.
//                     묶음 기록에 적힌 HEAD(lib/queue/batch-guard.ts)거나 묶음 기록을 읽지 못한 때도 합치지 않고 worker 에게 보낸다. worker 가 없으면 orphan 이다.
//                     dryRun 이면 `CONTRACT-MERGE <PR> 합칠 것` 만 내고 skip 이다.
//                     그다음 찾은 worker 에게 보내고 결과를 낸다. 보내는 방법과 send-to-worker 종료 코드의 분류는
//                     notify-conflicts.ts 머리 주석의 표가 원본이다. 그 명령의 줄은 out 으로, 이유 줄은 stderr 로 같은 문구로 낸다.
//                     결과가 record 면 기록하고, skip 이면 기록하지 않고(다음 실행이 다시 본다), usage 면 부르는 쪽이 충돌 처리를 멈춘다
//   concludeConflict  기록한 뒤 pr-conflict 를 낸다. 이벤트를 내지 못한 오류는 stderr 에 한 줄 남기고 넘어간다
//   conflictFailure   두 함수가 던진 예외를 그 PR 의 실패 이유로 바꾼다. 부르는 쪽은 그 PR 을 기록하지 않은 채 이유를 알리고 다음 PR 로 넘어간다
//   sentVerdict       send-to-worker 의 종료 코드와 출력을 결과 하나로 분류한다. worker 에게는 send-to-worker 함수(sendToWorker)로 보낸다
//
// 후속 지시서 이름: <지시서 폴더>/spec-conflict-<PR>.md(conflictSpecPath). PR 마다 하나이고 다시 알릴 때 덮어쓴다.
//   앞 base 의 지시서는 다음 base 에서 쓸모가 없다. `중간 과정: PR #<PR>` 줄을 담아 launch-worker 가 보드에 새 항목을 만들지 않는다.
//   그 PR 의 마무리(finish-pr.ts)가 머지 뒤 conflictSpecFiles 로 찾아 지운다. 옛 이름 spec-conflict-<PR>-<base SHA 앞 8자리>.md 도 그 목록에 든다.
//   worker 값은 늘 채운다. send-to-worker 가 worker 선택이 없는 지시서를 사용법 오류(2)로 거절해 매 틱 멈추기 때문이다.
//   에이전트, 모델, effort 는 원래 dispatch 의 띄우기 기록(실제 실행 값 effective 먼저)에서, 없는 칸은 원래 지시서의 worker 값에서 가져온다.
//   원래 지시서가 새 형식이면 프론트매터 worker 의 세 칸을 바꾸고, 옛 형식이거나 없으면 본문에 `worker 선택:` 줄을 쓴다(행은 알 때만).
//   셋 중 하나라도 채우지 못하면 지시서를 쓰지 않고 orphan 으로 기록해 CONFLICT-ORPHAN 을 한 번만 알린다.
//   충돌해도 파일 목록이 빌 수 있다. 폴더를 여러 곳으로 나눠 옮긴 충돌은 git 이 파일을 알려 주지 않는다. 그때 paths 는 앞 지시서의 값을 이어 쓰고,
//   그것도 없으면 전체(`**`)다. 알림과 지시서에는 목록 대신 파일을 알아내지 못했다는 안내(FILES_UNKNOWN)를 적는다.

import { BATCH_BRANCH_PREFIX } from "../../core/batch.ts"
import { readKeys } from "../../core/config-zone.ts"
import { notifiedKey } from "../../core/conflicts.ts"
import { readyCommand } from "../../core/verification.ts"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { INTERIM } from "../board/board.ts"
import { fire } from "../coordinator/events.ts"
import type { FireContext } from "../coordinator/events.ts"
import { ConfigError, loadConfig } from "../config.ts"
import { contractSettings, mergeContracts, onlyContracts } from "./contract-merge.ts"
import type { ContractMerge } from "./contract-merge.ts"
import { conflicts, git } from "../git.ts"
import { localWorkHold } from "./local-work.ts"
import { baseRefspec, retryRefLock } from "./merge-readiness.ts"
import { parseNotifyConflicts, type NotifyConflicts } from "./notify-conflicts.schema.ts"
import { oneLine } from "../output.ts"
import { RunDeadline } from "../proc.ts"
import type { RunOptions } from "../proc.ts"
import { splitNext } from "../help/next.ts"
import { github, jsonResult } from "../github/port.ts"
import { jsonOf, saveText } from "../fs.ts"
import { trackedFile, makeParent, pathOf } from "../paths.ts"
import { batchHold } from "../queue/batch-guard.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { LIVE_DISPATCH } from "../worker/workers.ts"
import { readLaunch } from "../launch/launched.ts"
import type { Launch } from "../launch/launched-workers.schema.ts"
import { selectionsOf } from "../spec/spec.ts"
import { allows, readSpecFrontmatter, specDiagnostics, writeSpecFrontmatter, type SpecFrontmatter } from "../spec/spec-frontmatter.ts"
import { sendToWorker } from "../../worker/send-to-worker.ts"

export type OpenPr = {
  number: number
  title: string
  headRefName: string
  headRefOid: string
  isCrossRepository: boolean
  isDraft: boolean
  author: { login: string }
  url: string
}

export type Failure = { ok: false; error: string }

// 한 번에 받는 열린 PR 수. 이만큼 받았으면 뒤가 잘렸을 수 있어 다음 수로 다시 받고, 마지막 수에도 닿으면 조회 실패로 돌려준다
const PR_LIMITS = [200, 1000] as const
const PR_FIELDS = "number,title,headRefName,headRefOid,isCrossRepository,isDraft,author,url"
export const ORPHAN = "orphan"
const UNSURE = "unsure:"

// origin 의 기준 브랜치만 받고 origin/<base> 의 SHA 를 낸다. 다른 브랜치까지 받으면 그 브랜치의 ref 잠금이나 이름 충돌로도 실패한다.
// 다른 프로세스와 ref 잠금이 부딪히면 다시 받는다
export function baseHead(repo: string, base: string, env?: RunOptions["env"]): { ok: true; sha: string } | Failure {
  const fetched = retryRefLock(() => git(repo, ["fetch", "-q", "origin", baseRefspec(base)], { env }))
  if (fetched.code !== 0) return { ok: false, error: `git fetch origin ${base} 실패: ${oneLine(fetched.stderr) || `종료 코드 ${fetched.code}`}` }
  const done = git(repo, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${base}`])
  const sha = done.stdout.trim()
  if (done.code !== 0 || !sha) return { ok: false, error: `origin/${base} 가 없다` }
  return { ok: true, sha }
}

// PR HEAD 커밋을 로컬에 둔다. 이미 있으면 받지 않는다. cross repo PR 은 refs/pull/<번호>/head 를, 아니면 refs/heads/<headRefName> 을 origin 에서 받는다.
// 짧은 이름을 넘기면 git 이 같은 이름의 태그를 먼저 골라 PR HEAD 를 받지 못한다.
// 받은 뒤에도 그 커밋이 없으면 ok: false 다.
export function fetchPrHead(repo: string, pr: Pick<OpenPr, "number" | "headRefName" | "headRefOid" | "isCrossRepository">, env?: RunOptions["env"]): { ok: true } | Failure {
  const has = () => git(repo, ["cat-file", "-e", `${pr.headRefOid}^{commit}`]).code === 0
  if (has()) return { ok: true }
  const ref = pr.isCrossRepository ? `refs/pull/${pr.number}/head` : `refs/heads/${pr.headRefName}`
  const done = git(repo, ["fetch", "-q", "origin", ref], { env })
  if (has()) return { ok: true }
  const why = done.code !== 0 ? `: ${done.stderr.trim() || `종료 코드 ${done.code}`}` : ""
  return { ok: false, error: `#${pr.number} 의 HEAD ${pr.headRefOid} 를 받지 못했다(origin ${ref})${why}` }
}

// base 와 충돌하는 열린 PR 과 충돌 파일. 작성자로 고르지 않는다. 내 PR 판정은 부르는 쪽이 lib/github/gh.ts 로 한다.
// 묶음 머지의 임시 브랜치(orch/batch/)에서 연 PR 은 보지 않는다. 충돌하면 묶음을 처리하는 머지 큐가 다시 묶는다. fork 의 같은 이름 브랜치는 본다.
// clean 은 충돌하지 않은 열린 PR 이다. HEAD 를 이미 받아 두었으므로 상주 루프의 최신화(lib/queue/refresh.ts)가 다시 받지 않고 쓴다.
export type Found = { ok: true; baseSha: string; found: { pr: OpenPr; files: string[] }[]; clean: OpenPr[] }

export function findConflicts(repo: string, base: string): Found | Failure {
  const head = baseHead(repo, base)
  if (!head.ok) return head
  let prs: OpenPr[] = []
  for (const limit of PR_LIMITS) {
    const listed = jsonResult<OpenPr[]>(github().pulls.list({ state: "open", base: base, limit, fields: PR_FIELDS }, { cwd: repo }))
    if (!listed.ok) return listed
    if (!Array.isArray(listed.data)) return { ok: false, error: "gh pr list 의 출력이 목록이 아니다" }
    prs = listed.data
    if (prs.length < limit) break
    if (limit === PR_LIMITS.at(-1)) return { ok: false, error: `열린 PR 목록이 ${limit}개에서 잘려 충돌을 모두 보지 못한다` }
  }
  const found: { pr: OpenPr; files: string[] }[] = []
  const clean: OpenPr[] = []
  for (const pr of prs) {
    if (!pr.isCrossRepository && pr.headRefName.startsWith(BATCH_BRANCH_PREFIX)) continue
    const fetched = fetchPrHead(repo, pr)
    if (!fetched.ok) return { ok: false, error: `#${pr.number} 를 base 와 합쳐 보지 못했다: ${fetched.error}` }
    const merged = conflicts(repo, head.sha, pr.headRefOid)
    if (!merged.ok) return { ok: false, error: `#${pr.number} 를 base 와 합쳐 보지 못했다: ${merged.error}` }
    if (merged.conflict) found.push({ pr, files: merged.files })
    else clean.push(pr)
  }
  return { ok: true, baseSha: head.sha, found, clean }
}

// PR 의 충돌 후속 지시서 경로(머리 주석의 「후속 지시서 이름」)
export function conflictSpecPath(repo: string, pr: number): string {
  return join(pathOf("specs", repo), `spec-conflict-${pr}.md`)
}

// 지시서 폴더에서 그 PR 의 충돌 후속 지시서 경로들. 옛 이름(base SHA 앞 8자리를 붙인 것)도 든다. 폴더가 없으면 빈 목록이다
export function conflictSpecFiles(repo: string, pr: number): string[] {
  const dir = pathOf("specs", repo)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const legacy = new RegExp(`^spec-conflict-${pr}-[0-9a-f]{8}\\.md$`)
  return names
    .filter((name) => name === `spec-conflict-${pr}.md` || legacy.test(name))
    .sort()
    .map((name) => join(dir, name))
}

export const notifiedFile = (repo: string): StateFile => stateFile(repo, "notify-conflicts.json")

export function loadNotified(file: StateFile): NotifyConflicts {
  return parseNotifyConflicts(jsonOf(file))
}

// 기록에 key 를 더하거나(value 가 null 이면 지우고) 파일 전체를 다시 쓴다. 옛 명령과 같이 키를 정렬하고 두 칸 들여 쓴다.
export function recordNotified(file: StateFile, key: string, value: string | null): void {
  const state = loadNotified(file)
  if (value === null) delete state[key]
  else state[key] = value
  const sorted = Object.fromEntries(
    Object.keys(state)
      .sort()
      .map((name) => [name, state[name]]),
  )
  saveText(file, `${JSON.stringify(sorted, null, 2)}\n`)
}

// send-to-worker 는 끝난 dispatch 를 이어 쓸 때 launch-worker 를 1시간까지, 살아 있는 worker 를 깨울 때 5분까지 기다린다
export const SEND_MS = 3_900_000
// 합친 뒤 마이그레이션 번호를 다시 받으라는 안내. 합친 base 에 같은 번호가 들어왔으면 머지 큐의 MIGRATION-CLASH 에서야 드러나
// 검증을 한 바퀴 더 돌기 때문이다. migrations.out_of_order 가 true 면 base 최고보다 낮은 번호도 머지되므로 겹칠 때만 부르게 한다.
// --again 은 번호를 다시 정해, 유효한 번호까지 새 번호로 바꾸고 검증을 다시 돌게 한다
const RESERVE_AGAIN =
  "마이그레이션을 더한 PR 이면 합친 뒤 같은 모듈과 이름으로 `orch queue reserve --again --rename` 을 다시 부른다. 줄 끝이 `new <옛 번호>` 면 번호가 바뀐 것이니 파일 안과 참조의 번호도 새 번호로 고친다. `same` 이면 번호는 그대로다."
const RESERVE_ON_CLASH =
  "마이그레이션을 더한 PR 이면 합친 뒤 base 의 다른 파일, 다른 열린 PR, 다른 브랜치의 예약에 같은 번호가 있을 때만 같은 모듈과 이름으로 `orch queue reserve --again --rename` 을 부르고, 파일 안과 참조의 번호도 새 번호로 고친다. base 최고보다 낮기만 한 번호는 그대로 둔다."

function reserveAdvice(repo: string): string {
  return readKeys(loadConfig(repo), "migrations", ["out_of_order"]).out_of_order ? RESERVE_ON_CLASH : RESERVE_AGAIN
}

// send-to-worker 의 한도(SEND_MS)를 넘긴 종료 코드. unsent 가 없으면 메시지나 다시 띄우기가 갔을 수 있다
const TIMED_OUT = 124
// 본문에 이름을 적는 충돌 파일 수
const SHOWN_FILES = 10
// 충돌 파일 목록이 비었을 때 목록 대신 적는 안내. 이런 충돌은 합친 뒤 `git status` 에도 나오지 않는다(git 2.43 실측)
const FILES_UNKNOWN = "충돌 파일을 알아내지 못했다. git 이 충돌이라고만 하고 파일을 알려 주지 않았다. `git status` 에 나오지 않을 수 있으니 합칠 때 나온 `CONFLICT` 줄을 보고 확인한다."
// 끝난 dispatch 의 send-to-worker 1 과 124 에서 worker-start 가 성공했다는 표시(notify-conflicts.ts 머리 주석의 「끝난 dispatch 의 1」)
const RELAUNCHED = /^LAUNCHED \S/m
// 시작은 성공했지만 확인 시간이 넘은 경우도 자동 재전송하지 않는다. 살아 있는 worker 일 수 있다.
const STALLED_START = /^STALLED-START \S+ \S+ .+/m
// send-to-worker 의 5 가운데 Orca 가 보내기를 받아들였지만 영수증이 모자란 두 줄이다. 메시지 id 가 없거나 후속 Task 를 확인하지 못했다(끝난 dispatch 의 --spec).
// 짧은 출력(FAIL)으로 부르는 곳(lib/distribution/relay.ts, loop/steps/movement.ts)도 있어 메시지 id 줄과 아래 SEND_UNREAD 는 긴 출력과 짧은 출력을 모두 읽는다.
// 후속 Task 줄은 긴 출력만 읽는다. 짧은 출력으로 --spec 을 보내고 이 결과를 읽는 곳은 없다
// 5 의 나머지(Orca 의 거절, 다른 dispatch 가 이어받음)와 종료 코드로는 가리지 못해 문구로 가린다
const NO_RECEIPT = /^(?:(?:send-to-worker:|FAIL) 새 메시지 id 를 받지 못해|note: 전송은 성공했지만 후속 Task 영수증을 확인하지 못했다)/m
// send-to-worker 의 5 가운데 보내기 명령이 깨진 응답을 낸 것이다. 메시지는 이미 갔을 수 있다. 시간 초과와 Orca 가 이미 반영됐을 수 있다고 답한 것은 send-to-worker 가 4 로 알린다.
// Orca 의 거절은 이유가 `runtime_unavailable: …` 처럼 밑줄이 든 오류 코드로 시작한다. `error: …` 같은 일반 글은 코드로 보지 않는다.
const SEND_UNREAD = /^(?:send-to-worker:|FAIL) orca orchestration send 실패:(?! [a-z][a-z0-9]*(?:_[a-z0-9]+)+(?:[: ]|$))/m

export type Worker = { task: unknown; dispatch: string; terminal: unknown; worktree: string; spec: string | null }
export type WorkerRow = Record<string, unknown>
// 찾은 워크트리와 worker 행, 또는 orphan 이유
export type WorkerFound = { path: string; row: WorkerRow } | { orphan: string }
export type ConflictOutcome =
  | { kind: "record"; value: string; action: "notified" | "resumed" | "orphan" | "stalled"; worker: Worker | null; reason: string | null }
  | { kind: "skip" }
  | { kind: "usage" }

function err(line: string): void {
  process.stderr.write(`${line}\n`)
}

function message(repo: string, number: number, base: string, baseSha: string, files: string[]): string {
  const shown = files.slice(0, SHOWN_FILES).join(", ") + (files.length > SHOWN_FILES ? ` 외 ${files.length - SHOWN_FILES}개` : "")
  const listed = files.length > 0 ? `충돌 파일: ${shown}.` : FILES_UNKNOWN
  return (
    `PR #${number} 이 base ${base}(${baseSha.slice(0, 8)}) 와 충돌한다. ${listed} ` +
    `origin/${base} 를 합쳐 충돌을 풀고 검사를 다시 돌린 뒤 push 한다. ${reserveAdvice(repo)} 머지 전 검사가 통과하면 ${readyCommand(number)} 로 알린다.`
  )
}

type WorkerChoice = { agent: string; model: string; effort: string; row: string | null }

// 충돌 지시서에 쓸 worker 값(머리 주석의 「후속 지시서 이름」). 셋 중 하나라도 모르면 null 이다
function workerChoice(launch: Launch | null, sourceText: string | null): WorkerChoice | null {
  const chosen = sourceText ? selectionsOf(sourceText)[0] : undefined
  const pick = (key: "agent" | "model" | "effort") => launch?.effective?.[key] || launch?.[key] || chosen?.[key] || null
  const [agent, model, effort] = [pick("agent"), pick("model"), pick("effort")]
  if (!agent || !model || !effort) return null
  return { agent, model, effort, row: chosen?.row ?? launch?.effective?.candidateOverride?.row ?? null }
}

function followUp(repo: string, pr: OpenPr, base: string, baseSha: string, files: string[], file: string, choice: WorkerChoice, dispatch: string, previous?: SpecFrontmatter): void {
  const common = trackedFile(repo, join("specs", "spec-common.md"))
  const lines: string[] = []
  if (!previous) {
    if (existsSync(common)) lines.push(`먼저 공통 지시서 ${common} 를 읽는다.`, "")
    else err(`notify-conflicts: 공통 지시서가 없어(${common}) 후속 지시서에 그 줄을 넣지 않는다`)
  }
  lines.push(`# PR #${pr.number} 의 base 충돌 풀기`, "")
  if (!previous)
    lines.push(
      `브랜치: \`${pr.headRefName}\``,
      `${INTERIM}PR #${pr.number}`,
      "허락: push 는 허락됐다. PR 은 이미 있으므로 새로 열지 않는다",
      `worker 선택: \`${choice.agent}\` \`${choice.model}\` effort \`${choice.effort}\`.${choice.row ? ` 행: ${choice.row}.` : ""} 이유: 원래 dispatch ${dispatch} 의 설정을 이어 쓴다.`,
      "",
    )
  lines.push(
    `PR #${pr.number}(${pr.url}) 이 base ${base}(${baseSha.slice(0, 8)}) 와 충돌한다. 같은 워크트리에서 이어 받는다.`,
    "",
    "## 할 일",
    "",
    `1. \`origin/${base}\` 를 합쳐 ${files.length > 0 ? "아래 충돌 파일을 푼다" : "충돌을 직접 확인하고 푼다"}`,
    `2. ${reserveAdvice(repo)}`,
    "3. 저장소 검증 명령을 돌린다",
    `4. push 한 뒤 머지 전 검사가 통과하면 ${readyCommand(pr.number)} 로 알린다`,
    "",
    "## 충돌 파일",
    "",
    ...(files.length > 0 ? files.map((name) => `- ${name}`) : [FILES_UNKNOWN]),
  )
  const body = `${lines.join("\n")}\n`
  const text = previous
    ? writeSpecFrontmatter(
        {
          version: 1,
          kind: "pr",
          branch: pr.headRefName,
          pr: pr.number,
          common: previous.common,
          paths: files.length > 0 ? files : (previous.paths ?? ["**"]),
          worker: { ...previous.worker, agent: choice.agent, model: choice.model, effort: choice.effort },
          board: previous.board.none ? { none: previous.board.none } : {},
          loop: { none: "이미 열린 PR 의 충돌을 해결한다" },
          permissions: ["push"],
          ...(previous.merge ? { merge: previous.merge } : {}),
        },
        body,
      )
    : body
  makeParent(file, repo)
  writeFileSync(file, text, "utf8")
}

function prInput(pr: OpenPr): Record<string, unknown> {
  return {
    number: pr.number,
    title: pr.title ?? null,
    branch: pr.headRefName ?? null,
    head: pr.headRefOid ?? null,
    author: pr.author?.login ?? null,
    draft: pr.isDraft ?? null,
    url: pr.url ?? null,
  }
}

function orphaned(out: (line: string) => void, number: number, reason: string, worker: Worker | null, dryRun: boolean): ConflictOutcome {
  out(`CONFLICT-ORPHAN ${number} ${reason}`)
  return dryRun ? { kind: "skip" } : { kind: "record", value: ORPHAN, action: "orphan", worker, reason }
}

// 충돌한 PR 하나를 찾은 worker 에게 보낸다(머리 주석의 「PR 하나의 처리」). found 는 찾은 워크트리와 worker 행, 또는 orphan 이유다.
// dryRun 이면 할 일만 out 으로 내고 skip 이다. 후속 지시서를 쓰지 않고 보내지 않는다.
export async function resolveConflict(args: {
  repo: string
  base: string
  baseSha: string
  pr: OpenPr
  files: string[]
  found: WorkerFound
  run: string | null
  dryRun: boolean
  out: (line: string) => void
}): Promise<ConflictOutcome> {
  const { repo, base, baseSha, pr, files, found, run, dryRun, out } = args
  const number = pr.number
  const contracts = pr.isCrossRepository ? null : contractSettings(loadConfig(repo))
  if (contracts && onlyContracts(files, contracts)) {
    if (dryRun) {
      out(`CONTRACT-MERGE ${number} 합칠 것: ${files.join(", ")}`)
      return { kind: "skip" }
    }
    let local: string | null = null
    // 묶음 기록에 적힌 HEAD 는 기록이 남는 동안 풀리지 않는다. 로컬 변경처럼 다음 실행으로 미루지 않고 worker 나 코디네이터에게 알린다
    const holdPush = (): string | null => {
      const batch = batchHold(repo, { url: pr.url, number, head: pr.headRefOid })
      return batch ? batch.reason : (local = localWorkHold(repo, pr.headRefName, pr.headRefOid))
    }
    const held = holdPush()
    let merged: ContractMerge
    try {
      merged =
        held === null
          ? await mergeContracts(repo, { ref: apiTarget(pr.url ?? "") ?? undefined, number, branch: pr.headRefName, head: pr.headRefOid, base, baseSha }, contracts, holdPush)
          : { kind: "failed", reason: held, output: "" }
    } catch (error) {
      if (!(error instanceof WriteHeld)) throw error
      out(`CONTRACT-MERGE-HOLD ${number} ${error.message}`)
      return { kind: "skip" }
    }
    if (merged.kind === "pushed") {
      out(`CONTRACT-MERGED ${number} ${merged.head.slice(0, 8)}`)
      if (merged.output) out(`  ${merged.output.replaceAll("\n", "\n  ")}`)
      return { kind: "skip" }
    }
    const why = merged.kind === "failed" ? merged.reason : merged.kind === "other" ? `다른 파일도 충돌한다: ${merged.files.join(", ")}` : "git 이 충돌 없이 합쳤다"
    out(`CONTRACT-MERGE-FAIL ${number} ${why}`)
    if (merged.kind === "failed" && merged.output) out(`  ${merged.output.replaceAll("\n", "\n  ")}`)
    // 알릴 worker 가 없는데 기록하면 로컬 변경이 없어져도 같은 HEAD 를 다시 합치지 않는다
    if (local !== null && "orphan" in found) {
      out("  로컬 변경이 없어지면 다시 합친다")
      return { kind: "skip" }
    }
  }
  if ("orphan" in found) return orphaned(out, number, found.orphan, null, dryRun)
  const { path, row } = found
  const dispatch = String(row.dispatchId)
  const live = LIVE_DISPATCH.has(String(row.dispatchStatus))
  const worker: Worker = { task: row.taskId ?? null, dispatch, terminal: row.agentTerminalHandle ?? null, worktree: path, spec: null }
  const launch = readLaunch(repo, dispatch)
  const source = launch?.spec
  let previous: SpecFrontmatter | undefined
  let sourceText: string | null = null
  if (source && existsSync(source)) {
    sourceText = readFileSync(source, "utf8")
    const spec = readSpecFrontmatter(sourceText)
    if (spec.format === "invalid") return orphaned(out, number, specDiagnostics(spec, source).join("; "), worker, dryRun)
    if (spec.format === "frontmatter") {
      if (!allows(spec.meta, "push") || spec.meta.branch !== pr.headRefName || (spec.meta.pr !== undefined && spec.meta.pr !== number)) {
        return orphaned(out, number, "이 PR 브랜치의 push 허락을 지시서에서 확인하지 못했다", worker, dryRun)
      }
      previous = spec.meta
    }
  }
  // 갔을 수 있는 결과는 부르는 쪽이 기록하기 전에 멈춰도 다시 보내지 않게 여기서 먼저 적는다(머리 주석의 `unsure:`)
  const unsureFile = notifiedFile(repo)
  const unsureKey = UNSURE + notifiedKey(number, pr.headRefOid, files)
  const stalled = (reason: string, value = dispatch): ConflictOutcome => {
    out(`CONFLICT-STALLED ${number} ${reason}`)
    return { kind: "record", value, action: "stalled", worker, reason }
  }
  const markUnsure = (reason: string): ConflictOutcome => {
    try {
      recordNotified(unsureFile, unsureKey, `${dispatch} ${reason}`)
    } catch (e) {
      err(`notify-conflicts: #${number} 의 알린 기록을 쓰지 못했다: ${e instanceof Error ? e.message : String(e)}`)
    }
    return stalled(reason)
  }
  const unsure = dryRun ? undefined : loadNotified(unsureFile)[unsureKey]
  if (unsure) return stalled(unsure.slice(unsure.indexOf(" ") + 1), unsure.split(" ")[0])
  const sendArgs = ["--dispatch", dispatch]
  if (live) {
    const body = message(repo, number, base, baseSha, files)
    if (dryRun) {
      out(`  ${dispatch} 에 알릴 것: ${body}`)
      return { kind: "skip" }
    }
    sendArgs.push("--body", body, "--no-reply")
  } else {
    const choice = workerChoice(launch, sourceText)
    if (!choice) return orphaned(out, number, `원래 dispatch ${dispatch} 의 에이전트, 모델, effort 를 찾지 못해 충돌 지시서를 만들지 않았다`, worker, dryRun)
    worker.spec = conflictSpecPath(repo, number)
    if (dryRun) {
      out(`  ${dispatch} 에 이어 쓸 것: ${worker.spec}`)
      return { kind: "skip" }
    }
    followUp(repo, pr, base, baseSha, files, worker.spec, choice, dispatch, previous)
    sendArgs.push("--spec", worker.spec)
  }
  if (run) sendArgs.push("--run", run)
  const sent = await sendToWorker(sendArgs, { timeoutMs: SEND_MS })
  const shown = (sent.stdout + sent.stderr).trim()
  if (shown) out(`  ${shown.replaceAll("\n", "\n  ")}`)
  const verdict = sentVerdict(sent, live)
  if (verdict.kind === "usage") {
    err("notify-conflicts: send-to-worker 가 사용법 오류(종료 코드 2)로 끝나 멈춘다")
    return { kind: "usage" }
  }
  if (verdict.kind === "orphan") return orphaned(out, number, `${dispatch} 에 보낼 수 없다(send-to-worker 종료 코드 3). 새 worker 는 띄우지 않는다`, worker, false)
  if (verdict.kind === "blocked") return orphaned(out, number, verdict.line, worker, false)
  if (verdict.kind === "stalled") {
    const reason = `${splitNext(verdict.line).head.replace(/^STALLED-START /, "")} 사용자 판단 필요`
    return markUnsure(reason)
  }
  if (verdict.kind === "unknown") {
    const reason = `${dispatch} 에 충돌 알림이 갔는지 모른다(${lostReason(sent)}). 다시 보내지 않는다. 사용자 판단 필요`
    return markUnsure(reason)
  }
  if (verdict.kind === "failed") {
    out(`  ${dispatch} 에 보내지 못했다(send-to-worker 종료 코드 ${sent.code})`)
    err(`notify-conflicts: #${number} 를 ${dispatch} 에 보내지 못해 기록하지 않는다. 다음 실행이 다시 본다`)
    return { kind: "skip" }
  }
  out(`  ${dispatch} 에 알렸다${verdict.note}`)
  return { kind: "record", value: dispatch, action: live ? "notified" : "resumed", worker, reason: null }
}

// 보내기가 끝났지만 갔는지 모르는 까닭. 갔거나 가지 않은 것이 분명하면 null 이다. 다시 띄운 표시(LAUNCHED, STALLED-START)는 보지 않는다.
// 이미 갔을 수 있어 부르는 쪽은 자동으로 다시 보내지 않는다. 시한이 보내기를 시작하기 전에 끝난 것(unsent)은 가지 않은 것이 분명하다.
// 상주 루프의 최신화, 머지 알림, CI 실패(loop/steps 의 refresh.ts, merged.ts, ci.ts)도 쓴다
export function lostReason(sent: { code: number; stdout: string; unsent?: true }): string | null {
  if (sent.code === TIMED_OUT) return sent.unsent ? null : "시간 초과"
  if (sent.code === 4) return "종료 코드 4"
  if (sent.code !== 5) return null
  if (NO_RECEIPT.test(sent.stdout)) return "영수증 확인 실패, 종료 코드 5"
  return SEND_UNREAD.test(sent.stdout) ? "보내기 응답을 읽지 못함, 종료 코드 5" : null
}

// failed 는 보내지 못한 것, unknown 은 갔는지 모르는 것(lostReason)이다
export type SentVerdict =
  | { kind: "usage" }
  | { kind: "blocked"; line: string }
  | { kind: "orphan" }
  | { kind: "stalled"; line: string }
  | { kind: "failed" }
  | { kind: "unknown" }
  | { kind: "delivered"; note: string }

// send-to-worker 의 종료 코드와 stdout 을 notify-conflicts.ts 머리 주석의 표대로 나눈다. live 는 살아 있는 dispatch 에 보낸 것이다
export function sentVerdict(sent: { code: number; stdout: string; unsent?: true }, live: boolean): SentVerdict {
  if (sent.code === 2) return { kind: "usage" }
  if (sent.code === 3) return { kind: "orphan" }
  // 끝난 worker 의 화면은 저절로 풀리지 않고 상주 루프의 멈춤 확인도 보지 않는다. 살아 있는 worker 는 다음 실행이 다시 보낸다
  if (sent.code === 6 && !live) return { kind: "blocked", line: /^send-to-worker: (.+)$/m.exec(sent.stdout)?.[1] ?? "worker 의 화면이 막혀 보내지 않았다" }
  if (sent.code === 0) return { kind: "delivered", note: "" }
  // 살아 있는 dispatch 의 1 은 메인 가드의 거절처럼 보내기 전에 멈춘 것이다. 끝난 dispatch 는 다시 띄우다 멈춘 자리를 출력으로 가린다
  if (!live && (sent.code === 1 || sent.code === TIMED_OUT)) {
    const stalled = STALLED_START.exec(sent.stdout)?.[0]
    if (stalled) return { kind: "stalled", line: stalled }
    if (RELAUNCHED.test(sent.stdout)) return { kind: "delivered", note: `(다시 띄운 뒤 종료 코드 ${sent.code} 로 끝났다)` }
  }
  return { kind: lostReason(sent) ? "unknown" : "failed" }
}

// resolveConflict 의 record 를 기록하고 pr-conflict 를 낸다(머리 주석의 「PR 하나의 처리」).
export async function concludeConflict(notified: StateFile, ctx: FireContext, pr: OpenPr, files: string[], baseSha: string, outcome: Extract<ConflictOutcome, { kind: "record" }>): Promise<void> {
  const key = notifiedKey(pr.number, pr.headRefOid, files)
  recordNotified(notified, key, outcome.value)
  // 명령은 --state 로 다른 파일에 기록할 수 있어 표시는 기본 파일에서 지운다
  const own = notifiedFile(ctx.repo)
  if (Object.hasOwn(loadNotified(own), UNSURE + key)) recordNotified(own, UNSURE + key, null)
  try {
    await fire("pr-conflict", { pr: prInput(pr), base_head: baseSha, files, worker: outcome.worker, action: outcome.action }, ctx)
  } catch (e) {
    // 알림과 기록은 이미 끝났다. 이벤트를 내지 못한 것은 결과를 바꾸지 않는다
    err(`notify-conflicts: pr-conflict 를 내지 못했다: ${(e as Error)?.message ?? String(e)}`)
  }
}

// PR 하나의 처리가 던진 예외를 그 PR 의 실패 이유로 바꾼다. 설정 파일 오류와 끝난 시간 한도는 뒤 PR 도 같은 이유로 실패하므로 다시 던진다
export function conflictFailure(e: unknown): string {
  if (e instanceof ConfigError || e instanceof RunDeadline) throw e
  return oneLine(e instanceof Error ? e.message : String(e))
}

export { notifiedKey } from "../../core/conflicts.ts"
