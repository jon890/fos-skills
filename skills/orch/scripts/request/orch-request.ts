// 메인 코디네이터 사이 요청 명령 `orch request …` 이다. 계약은 docs/features/orch/orch-main-coordinator/design.md 의
// 「요청 기록」, 「보드 항목」, 「메시지」, 「명령 표」 이고 기록과 보드는 lib/coordinator/requests.ts, 판정은 core/main-coordinator.ts 가 소유한다.
//
// 사용법:
//     orch-request.ts send --to <받는 저장소 경로 또는 이름> --title <제목> (--body <글> | --body-file <파일>) --repo <보낸 저장소> --run <보낸 Run> [--notice]
//     orch-request.ts receiver --to <받는 저장소 경로 또는 이름> --repo <보낸 저장소> [--json]
//     orch-request.ts (accept | hold | reject | done | fail) --id <번호> [--reason <이유>] --repo <받는 저장소> [--run <답한 Run>]
//     orch-request.ts (done | fail) ... (--knowledge <후보 id>[,<후보 id>] | --no-knowledge <이유>)
//     orch-request.ts list [--open] --repo <받는 저장소>
//
//     연동: send --delivery-id <식별자> --json, get --repo <저장소> --id <번호> --json.
//     연동 전송, 송신 조회(--to), 범위 제안의 --run 은 선택이다. 송신 조회는 --delivery-id 로도 찾으며 --after-version 은 해당 버전 뒤의 변경을 조회한다.
//     연동 JSON 의 칸은 lib/coordinator/requests.ts 의 RequestResponse, 오류 코드는 아래 RequestFailure 의 주석이 정한다.
//     동작별 사용법과 옵션, 출력 줄 끝의 `다음:` 은 lib/help/request.ts 에 있다.
//
//     기존 send    --run 이 없으면(Run 없는 세션) from.run 을 null 로 기록해 그대로 보낸다. 답 알림을 받을 Run 이 없으므로
//             REQUEST-SENT 줄 뒤에 받는 저장소의 요청 목록(list, get)으로 확인하라는 줄을 더한다.
//             --to 가 있는 경로면 그 경로의 주 checkout 이다. 경로가 아니거나 없으면 마지막 이름 조각이다.
//             슬래시가 있는 없는 경로도 그렇다. 지운 경로나 잘못 쓴 경로는 그 이름의 다른 저장소로 갈 수 있다.
//             보낸 저장소 주 checkout 의 부모 아래 같은 이름 폴더와, Orca 에 등록된 같은 이름 경로를 찾는다
//             (lib/coordinator/main-coordinator.ts 의 resolveReceiver). 그 폴더 자신이 작업 트리 루트일 때만 후보다.
//             실경로가 하나면 그 경로로 보낸다. 없거나 둘 이상이면 보내지 않고
//             후보와 함께 2. 목록을 읽지 못하면 REQUEST-REPO-FAIL 과 1.
//             그 경로의 메인을 찾고, 없으면 설정 pipeline.main_repos 로 그 저장소를 맡은 다른 저장소의 메인을 찾는다
//             (lib/coordinator/main-coordinator.ts 의 findReceivingMain). 맡은 메인이면 REQUEST-SENT 줄에 via=<맡은 메인의 저장소> 를 더한다.
//             둘 다 없으면 REQUEST-NO-MAIN 과 MAIN-OPEN-ASK/MAIN-OPEN-WITH(3)를 낸다. --open-main <사용자 답> [--agent claude|codex] [--model <이름>] 으로 열어 이어 보낸다.
//             MAIN-OPEN-OTHER 는 3, MAIN-OPEN-FAIL/UNKNOWN/TIMEOUT 은 1 이다. 메인을 판정하지 못하면 REQUEST-MAIN-UNKNOWN 과 1, 부른 Run 자신이면 REQUEST-SELF 와 3 이다.
//             번호를 잡고 기록을 sent 로 쓴 뒤 메인 Run 에 REQUEST 메시지를 보낸다. Orca 가 거절하면 기록을 지우고 REQUEST-SEND-FAIL 과 1.
//             시간 초과나 영수증 id 가 없으면 기록을 delivery_state pending 으로 남기고 REQUEST-SEND-UNCONFIRMED 와 1. 받는 저장소 루프가 다시 확인한다.
//             성공하면 양쪽 보드 항목을 쓰고 REQUEST-SENT <번호> repo=<받는 저장소> main=<메인 Run> [via=<저장소>] <요청 이름> 과 0.
//             <요청 이름> 은 사람이 읽는 「REQ<n> 「<제목>」」 이다(lib/coordinator/requests.ts 의 requestName). 답과 list 줄도 끝에 같은 이름을 붙인다.
//     send 의 확인 생략 문장
//             제목이나 본문이 사용자 확인을 생략하라고 하는데(core/request-consent.ts) 본문에 `> ` 로 시작하는 인용 줄이 없으면
//             아무것도 보내거나 기록하지 않고 REQUEST-CONSENT-UNQUOTED 와 3. --notice 와 연동 전송(--json)도 같다.
//     send --notice
//             답을 기다리지 않는 알림이다. 받는 메인을 찾는 단계와 그 실패 줄은 send 와 같다. 번호, 기록, 보드 항목을 만들지 않고
//             메인 Run 에 REQUEST-NOTICE 메시지만 보낸다(lib/coordinator/requests.ts 의 sendNotice). 기록이 없어 답 없음 알림과 재전송도 없다.
//             성공하면 REQUEST-NOTICE-SENT repo=<받는 저장소> main=<메인 Run> [via=<저장소>] 「<제목>」 과 0.
//             Orca 가 거절하면 REQUEST-SEND-FAIL, 시간 초과나 영수증 id 가 없으면 REQUEST-SEND-UNCONFIRMED 와 1. 다시 보낼지는 보낸 쪽이 정한다.
//             연동 send(--json)와 send 밖의 명령에는 쓰지 않는다(2).
//     accept, hold, reject, done, fail
//             받은 저장소의 기록을 바꾸고 답 대상(lib/coordinator/requests.ts 의 replyRunOf)에 답을 보낸다. hold, reject, fail 은 --reason 이 없으면 2.
//             REQUEST-<상태> <번호> to=<답을 받은 Run> <요청 이름> 과 0. 없는 번호는 REQUEST-UNKNOWN, 끝난 요청은 REQUEST-CLOSED <번호> <상태>,
//             지금 상태가 받지 않는 동작(받은 뒤의 거절 같은 것)은 REQUEST-REFUSED <번호> <상태> <동작> 과 3.
//             보내기가 실패하면 기록과 보드를 바꾸지 않고 REQUEST-SEND-FAIL 과 1.
//             보낸 Run 이 끝났고 보낸 저장소에 메인도 없으면 보내지 않고 기록과 보드를 바꾼 뒤 REQUEST-NOTIFY-SKIP <번호> <이유> 경고를
//             먼저 내고 REQUEST-<상태> 줄과 0. Orca 조회가 실패해 살아 있는지 모르면 이 예외를 쓰지 않는다.
//     done, fail 의 지식 점검(docs/features/knowledge/knowledge-harvest/design.md 의 「요청 닫기」)
//             --knowledge 는 쉼표로 나눈 후보 id, --no-knowledge 는 후보가 없는 이유다. 둘을 함께 주거나 값이 비면 2.
//             보드 항목의 worker 가 일한 기간에 적은 후보가 있으면 옵션 없이도 닫힌다. 셋 다 없으면 기록과 보드를 바꾸지 않고
//             REQUEST-KNOWLEDGE-REQUIRED <번호> 와 고치는 방법 줄, 4. 없는 후보나 뺀 후보 id 는 REQUEST-KNOWLEDGE-UNKNOWN <번호> <id> 와 2.
//             후보 줄이 있는데 --no-knowledge 도 주면 이유는 쓰지 않고 REQUEST-KNOWLEDGE-WARN <번호> <내용> 을 낸다(--json 이면 stderr).
//             닫으면 결과 요약 끝에 `지식 후보:` 절을 고정한다. 지식 묶음 요청(전송 ID knowledge-<날짜>-<버전>)은 점검하지 않는다.
//     done, fail 의 PR 근거
//             --result-file 의 merged_prs 가운데 PR 마무리가 기록하지 않은 PR 은 GitHub 에서 머지 여부를 조회해, 닫을 때 근거로 함께 남긴다.
//             받는 저장소의 PR 이 아니면 stderr 에 REQUEST-PR-OTHER-REPO 를, 머지되지 않았으면 REQUEST-PR-NOT-MERGED 를 내고 REQUEST-RESULT-UNCONFIRMED 와 3. 조회하지 못하면 REQUEST-PR-LOOKUP-FAIL 과 1.
//             그 PR 의 deployment 가 success 인데 summary 가 비면 2.
//     done 의 뒤에 성공한 배포
//             마무리가 배포를 success 로 남기지 못한 PR 을 결과가 success 라고 하면 summary 의 https://<호스트>/<owner>/<저장소>/actions/runs/<번호> 를 GitHub 에서 확인한다.
//             finish.deploy_workflow 가 deploy_branch 에서 성공한 실행이고 실행한 커밋이 머지 커밋을 품으면 근거를 success 로 바꾼다. 그 설정이 없으면 바꾸지 않는다.
//             실행을 읽지 못하면 REQUEST-PR-LOOKUP-FAIL 과 1. 조건이 다르면 REQUEST-RESULT-UNCONFIRMED 줄에 어긋난 칸과 다음에 할 일을 적고 3.
//     list    REQUEST <번호> <상태> from=<보낸 저장소 이름> <요청 이름> 줄을 번호 순으로 낸다. --open 은 끝나지 않은 것만이다. 0.
//     보드를 쓰지 못하면 BOARD-SKIP <저장소> <항목>(보드 파일 없음)이나 BOARD-FAIL <저장소> <항목> <이유> 를 더 낸다. 종료 코드는 바꾸지 않는다.
//
// 종료 코드: 0 성공, 1 조회나 전송 실패, 2 사용법 오류, 3 보낼 수 없거나 받을 수 없는 요청, 4 done, fail 에 지식 점검이 빠짐
// 옵션은 고유 접두로 줄여 쓸 수 있다(lib/args.ts).

import { isKnowledgeDelivery, KNOWLEDGE_CRITERIA } from "../core/knowledge-harvest.ts"
import { nextAction, withNext } from "../lib/help/next.ts"
import { CONSENT_FIX, REQUEST_NEXT, requestHelp, requestUsage } from "../lib/help/request.ts"
import { unquotedSkips } from "../core/request-consent.ts"
import { callerIsMain, callerRun, guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { legacyHandoffRefusal } from "../lib/cleanup/legacy-handoff.ts"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { callCaptured } from "../lib/coordinator/captured-call.ts"
import type { RunResult } from "../lib/proc.ts"
import { isClosed, needsReason, REQUEST_ACTIONS } from "../core/main-coordinator.ts"
import type { RequestAction } from "../core/main-coordinator.ts"
import { expandArgs } from "../lib/args.ts"
import { hasRequestJsonArgs, orchWord } from "../lib/commands.ts"
import { loadConfig } from "../lib/config.ts"
import { rawSection } from "../core/config-zone.ts"
import { apiTarget } from "../lib/github/gh.ts"
import { github, jsonResult } from "../lib/github/port.ts"
import { git, mainCheckout, repoArgProblem } from "../lib/git.ts"
import { parseRemote } from "../lib/distribution/multi-mac-policy.ts"
import { originHost } from "../lib/records/feedback-loop.ts"
import { findReceivingMain, resolveReceiver, runAlive } from "../lib/coordinator/main-coordinator.ts"
import { clearOpenedMain, ensureMain, OPEN_MAIN_OPTIONS, openMainUsage, type FoundMain, type OpenMainClock } from "../lib/coordinator/open-main.ts"
import { shQuote } from "../lib/py.ts"
import { isPublicDelivery } from "../core/knowledge-public.ts"
import {
  allocateNumber,
  answerRequest,
  boardLines,
  listRequests,
  newRecord,
  openRequest,
  parseRequestId,
  readDelivery,
  readRequest,
  readRequestStrict,
  changeRequestScope,
  completionEvidence,
  type KnowledgeInput,
  type PrEvidence,
  type RequestResult,
  registerDelivery,
  repoName,
  requestId,
  requestName,
  requestNotice,
  requestResponse,
  requestsDir,
  requestText,
  retryDelivery,
  sendNotice,
  validResult,
} from "../lib/coordinator/requests.ts"

class Usage extends Error {}

// 연동 JSON 의 실패. 표준 출력에 `{ "code": "...", "reason": "..." }` 한 줄을 쓰고 0 이 아닌 종료 코드로 끝난다. 해당 요청이 이미 있으면 id 를 더한다.
//     REQUEST-USAGE                    인자나 결과 파일의 칸이 틀렸다. reason 에 틀린 칸과 허용 값이 있다
//     REQUEST-CONSENT-UNQUOTED         제목이나 본문의 확인 생략 문장에 사용자의 말 인용이 없다. reason 에 걸린 문장과 고치는 방법이 있다
//     REQUEST-UNKNOWN                  없는 번호이거나 최초로 보낸 저장소, Run 과 다르다
//     REQUEST-VERSION-MISMATCH         --after-version 이 현재 버전보다 높다
//     REQUEST-NO-MAIN                  받을 메인이 없다
//     REQUEST-SELF                     보낸 Run 이 받는 메인이다
//     REQUEST-DELIVERY-CONFLICT        같은 전송 ID 로 저장한 제목이나 본문이 다르다. 제목은 공백을 한 칸으로 모으고 본문은 줄바꿈을 통일하고 양끝 공백을 뺀 뒤 비교한다
//     REQUEST-SEND-FAIL, REQUEST-SEND-UNCONFIRMED
//                                      보내지 못했거나 갔는지 모른다. id 가 있으면 기록이 남은 것이다. 같은 전송 ID 로 다시 보내면 기존 번호가 돌아오고,
//                                      받는 저장소의 루프가 알림을 다시 보낼 때까지 delivery_state 는 pending 이다. 보드만 쓰지 못했으면 성공으로 응답하고 board.pending 에 남긴다
//     REQUEST-SCOPE-VERSION-MISMATCH   준 범위 버전이 현재 버전과 다르다. 그 사이 새 범위를 수락했다
//     REQUEST-SCOPE-NOT-APPLIED        수락한 범위를 계획에 반영했다는 표시가 없다
//     REQUEST-SCOPE-CONFLICT           같은 제안 ID 의 내용이나 이미 한 답과 다르다
//     REQUEST-SCOPE-UNKNOWN            없는 제안이다
//     REQUEST-WORK-REMAINING           연결된 PR, worker, 단계, 후속 작업이 남았거나 보드나 배포 뒤 할 일 기록을 읽지 못했다
//     REQUEST-RESULT-REQUIRED          done 에 결과가 없거나, 결과에 머지된 PR 도 요약도 없다
//     REQUEST-RESULT-UNCONFIRMED       결과의 PR 이나 배포가 기록한 근거와 다르다. done 에서 배포가 unknown 이거나, 배포가 필요한 저장소의 PR 인데 success 가 아니어도 이 코드다. reason 에 어긋난 칸과 다음에 할 일이 있다
//     REQUEST-PR-LOOKUP-FAIL           PR 의 머지 여부나 summary 의 배포 실행을 조회하지 못했다. 요청은 그대로다
//     REQUEST-FINISHING                머지 뒤 마무리가 요청을 닫는 중이다
//     REQUEST-CLOSED                   이미 끝난 요청이다
//     REQUEST-REFUSED                  지금 상태가 받지 않는 답이다
//     REQUEST-KNOWLEDGE-REQUIRED       done, fail 에 지식 점검이 빠졌다
//     REQUEST-KNOWLEDGE-UNKNOWN        없거나 뺀 지식 후보 ID 다
//     REQUEST-MAIN-UNKNOWN             받는 메인을 판정하지 못했다
//     REQUEST-REPO-FAIL                저장소를 찾거나 읽지 못했다
//     REQUEST-IO-FAIL                  요청 기록이나 번호 파일을 읽거나 쓰지 못했다. 다른 코드에 들지 않는 실패도 이 코드다
class RequestFailure extends Error {
  readonly status: 1 | 2 | 3 | 4
  readonly code: string
  readonly id?: string

  constructor(status: 1 | 2 | 3 | 4, code: string, reason: string, id?: string) {
    super(reason)
    this.status = status
    this.code = code
    this.id = id
  }
}

const OPTIONS = {
  ...MAIN_GUARD_OPTIONS,
  ...OPEN_MAIN_OPTIONS,
  to: { type: "string" },
  title: { type: "string" },
  body: { type: "string" },
  "body-file": { type: "string" },
  repo: { type: "string" },
  run: { type: "string" },
  id: { type: "string" },
  reason: { type: "string" },
  open: { type: "boolean" },
  notice: { type: "boolean" },
  "delivery-id": { type: "string" },
  "after-version": { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const
const SCOPE_VERBS = ["propose-scope", "answer-scope", "mark-scope-applied"]
const VERSION_OPTION = { "scope-version": { type: "string" } } as const
const FINISH_OPTIONS = { ...VERSION_OPTION, "result-file": { type: "string" }, knowledge: { type: "string" }, "no-knowledge": { type: "string" } } as const
const SCOPE_OPTIONS = { ...VERSION_OPTION, "proposal-id": { type: "string" }, decision: { type: "string" } } as const

function out(line: string): void {
  process.stdout.write(`${line}\n`)
}

// 사람이 읽는 판정 줄. 할 일이 있으면 끝에 붙인다. JSON 응답과 도움말은 out 으로 그대로 낸다
function say(line: string): void {
  out(withNext(line, nextAction(line, REQUEST_NEXT)))
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

function json(value: object): number {
  out(JSON.stringify(value))
  return 0
}

function bodyOf(values: Values): string {
  if ((values.body === undefined) === (values["body-file"] === undefined)) throw new Usage("--body 와 --body-file 가운데 하나만 준다")
  // 옛 handoff/ 는 더 읽지 않는다. 옮긴 곳을 알리고 사용법 오류(2)로 끝난다(lib/cleanup/legacy-handoff.ts)
  const legacy = values["body-file"] === undefined ? null : legacyHandoffRefusal(values["body-file"], values.repo ?? process.cwd())
  if (legacy) throw new Usage(legacy)
  const body = values.body ?? readFileSync(resolve(values["body-file"]!), "utf8")
  if (!body.trim()) throw new Usage("요청 본문이 비었다")
  return body
}

type Values = Partial<Record<keyof typeof OPTIONS | keyof typeof FINISH_OPTIONS | keyof typeof SCOPE_OPTIONS, string | boolean>> & {
  body?: string
  "body-file"?: string
  to?: string
  repo?: string
  run?: string
  title?: string
  id?: string
  "delivery-id"?: string
  "after-version"?: string
  "open-main"?: string
  agent?: string
  model?: string
  "after-unknown"?: string
  "scope-version"?: string
  "result-file"?: string
  "proposal-id"?: string
  decision?: string
  reason?: string
  knowledge?: string
  "no-knowledge"?: string
}

function required(value: string | undefined, name: string): string {
  if (!value?.trim()) throw new Usage(`--${name} 이 필요하다`)
  return value
}

function senderRun(run: string | undefined): string | null {
  return run === undefined ? null : required(run, "run")
}

function checkOptions(values: Values, allowed: (keyof Values)[]): void {
  const unexpected = Object.keys(values).find((key) => !allowed.includes(key as keyof Values))
  if (unexpected) throw new Usage(`이 명령에서는 --${unexpected} 를 받지 않는다`)
}

function checkout(value: string, name: "repo" | "to"): string {
  const repo = resolve(value)
  const problem = repoArgProblem(repo)
  if (problem) throw new RequestFailure(1, "REQUEST-REPO-FAIL", name === "to" ? problem.replace("--repo", "--to") : problem)
  return mainCheckout(repo)
}

function candidateUsage(to: string, candidates: string[]): string {
  const name = oneLine(basename(to.trim())) || oneLine(to)
  const head = candidates.length === 0 ? `받는 저장소 이름 ${name} 의 후보가 없다` : `받는 저장소 이름 ${name} 의 후보가 ${candidates.length}개다`
  return [head, ...candidates].join("\n")
}

// --to 를 받는 저장소의 주 checkout 으로 푼다. 이름이 없거나 둘 이상이면 사용법 오류, 목록 조회 실패는 1.
function receiverRepo(to: string, fromRepo: string): string {
  const found = resolveReceiver(to, fromRepo)
  if (found.ok) return found.repo
  if (found.error) throw new RequestFailure(1, "REQUEST-REPO-FAIL", oneLine(found.error).slice(0, 200))
  throw new Usage(candidateUsage(to, found.candidates))
}

function targetNumber(id?: string): number {
  const number = id === undefined ? null : parseRequestId(id)
  if (number === null || !Number.isSafeInteger(number) || number < 1) throw new Usage("요청 번호(12 나 R12)를 준다")
  return number
}

function scopeVersion(raw?: string): number {
  const value = Number(raw)
  if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1) throw new Usage("--scope-version 에 1 이상의 정수를 준다")
  return value
}

// readOnly 면 Run 에 묶이지 않은 세션도 지나간다. Run 없는 송신자가 답을 조회하는 길이다(보낸 요청의 상태 확인)
function receiverMain(repo: string, readOnly = false, number?: number): void {
  const { main, caller } = callerIsMain(repo)
  if (caller.kind === "unknown") throw new RequestFailure(1, "REQUEST-MAIN-CALLER-UNKNOWN", caller.error)
  if (readOnly && caller.run === null) return
  if (main.kind === "unknown") throw new RequestFailure(1, "REQUEST-MAIN-UNKNOWN", main.error)
  if (main.kind === "main" && caller.run === main.run) return
  // 받는 저장소에 메인이 없으면 설정 pipeline.main_repos 로 그 저장소를 맡은 메인이 답한다
  // 등록 Run 이 없는 저장소면 callerIsMain 이 호출 Run 을 읽지 않으므로 여기서 읽는다
  if (main.kind === "none") {
    const who = caller.run === null ? callerRun() : caller
    if (who.kind === "unknown") throw new RequestFailure(1, "REQUEST-MAIN-CALLER-UNKNOWN", who.error)
    // 요청을 받은 메인(기록의 to_run)이면 허용한다. 보내기가 고른 메인과 같다. 그 메인이 끝났을 때만 맡은 메인 판정으로 넘긴다
    const toRun = number === undefined ? null : (readRequestStrict(repo, number)?.to_run ?? null)
    if (who.run !== null && toRun !== null && who.run === toRun) return
    const alive = toRun === null ? false : runAlive(toRun)
    if (alive === null) throw new RequestFailure(1, "REQUEST-MAIN-UNKNOWN", `요청을 받은 메인 ${toRun} 이 끝났는지 조회하지 못했다. Orca 가 응답하면 다시 부른다`)
    if (alive) throw new RequestFailure(1, "NOT-MAIN", `요청을 받은 메인 ${toRun} 에서 호출한다`)
    const covering = who.run === null ? null : findReceivingMain(repo, repo).main
    if (covering?.kind === "unknown") throw new RequestFailure(1, "REQUEST-MAIN-UNKNOWN", covering.error)
    if (covering?.kind === "main" && who.run === covering.run) return
  }
  throw new RequestFailure(1, "NOT-MAIN", "받는 저장소의 메인이나 그 저장소를 맡은 메인에서 호출한다")
}

function scope(verb: string, values: Values): number {
  const number = targetNumber(values.id)
  const source = checkout(required(values.repo, "repo"), "repo")
  const proposing = verb === "propose-scope"
  const repo = proposing ? checkout(receiverRepo(required(values.to, "to"), source), "to") : source
  if (!proposing) receiverMain(repo, false, number)
  let action: Parameters<typeof changeRequestScope>[2]
  if (proposing) {
    checkOptions(values, ["id", "to", "repo", "run", "proposal-id", "scope-version", "body-file", "json"])
    action = {
      kind: "propose",
      id: required(values["proposal-id"], "proposal-id"),
      scopeVersion: scopeVersion(values["scope-version"]),
      body: bodyOf(values).replace(/\r\n?/g, "\n").trim(),
      senderRepo: source,
      senderRun: senderRun(values.run),
    }
  } else if (verb === "answer-scope") {
    checkOptions(values, ["id", "repo", "run", "proposal-id", "decision", "reason", "json"])
    if (values.decision !== "accept" && values.decision !== "reject") throw new Usage("--decision 에 accept 또는 reject 를 준다")
    action = { kind: "answer", id: required(values["proposal-id"], "proposal-id"), decision: values.decision === "accept" ? "accepted" : "rejected", reason: required(values.reason, "reason").trim() }
  } else {
    checkOptions(values, ["id", "repo", "scope-version", "json"])
    action = { kind: "apply", scopeVersion: scopeVersion(values["scope-version"]) }
  }
  const result = changeRequestScope(repo, number, action)
  if (!result.ok) throw new RequestFailure(3, result.code, result.reason, result.code === "REQUEST-UNKNOWN" ? undefined : requestId(number))
  return json(requestResponse(result.record))
}

// 사용자 확인을 생략하라는 문장은 사용자의 말을 인용한 줄이 있을 때만 보낸다(core/request-consent.ts).
// 기록하거나 메인 세션을 열기 전에 부른다. JSON 응답에는 `다음:` 이 붙지 않아 고치는 방법을 reason 에 담는다
function checkConsent(title: string, body: string, machine: boolean): void {
  const found = unquotedSkips(title, body)
  if (!found.length) return
  const reason = `사용자 확인을 생략하라는 문장이 있는데 본문에 사용자의 말 인용이 없다: ${found.map((sentence) => `「${oneLine(sentence).slice(0, 120)}」`).join(" ")}`
  throw new RequestFailure(3, "REQUEST-CONSENT-UNQUOTED", machine ? `${reason}. ${CONSENT_FIX}` : reason)
}

function sendDelivery(values: Values): number {
  checkOptions(values, ["to", "repo", "run", "title", "body", "body-file", "delivery-id", "json"])
  const deliveryId = required(values["delivery-id"], "delivery-id")
  const run = senderRun(values.run)
  const title = oneLine(required(values.title, "title"))
  const from = required(values.repo, "repo")
  const to = required(values.to, "to")
  const body = bodyOf(values).replace(/\r\n?/g, "\n").trim()
  checkConsent(title, body, true)
  const fromRepo = checkout(from, "repo")
  const repo = checkout(receiverRepo(to, fromRepo), "to")
  const saved = registerDelivery({ repo, title, body, deliveryId, from: { repo: fromRepo, run, terminal: process.env.ORCA_TERMINAL_HANDLE || null } }, () => {
    const { main } = findReceivingMain(repo, fromRepo)
    if (main.kind === "unknown") throw new RequestFailure(1, "REQUEST-MAIN-UNKNOWN", main.error)
    if (main.kind === "none") throw new RequestFailure(3, "REQUEST-NO-MAIN", `${repo} 에 메인이 없다`)
    // 공개 지식 요청은 같은 저장소의 메인도 받는 쪽 공개 처리에 등록한다(knowledge-public-repo 설계 「수신과 최종 승인」)
    if (main.run === run && !isPublicDelivery(deliveryId)) throw new RequestFailure(3, "REQUEST-SELF", `${run} 은 받는 저장소의 메인이다`)
    return main.run
  })
  const { record } = saved
  if (saved.kind === "conflict") throw new RequestFailure(3, "REQUEST-DELIVERY-CONFLICT", "같은 전송 식별자로 저장한 제목이나 본문이 다르다", record.id)
  if (saved.kind === "existing") return json(requestResponse(record))
  try {
    const result = retryDelivery(repo, record.number, record.to_run)
    for (const line of boardLines(result.boards)) process.stderr.write(`${line}\n`)
    if (result.error) throw new RequestFailure(1, result.unconfirmed ? "REQUEST-SEND-UNCONFIRMED" : "REQUEST-SEND-FAIL", result.error, record.id)
    if (!result.record) throw new Error("기록한 요청을 다시 읽지 못했다")
    return json(requestResponse(result.record))
  } catch (e) {
    if (e instanceof RequestFailure) throw e
    throw new RequestFailure(1, "REQUEST-SEND-FAIL", (e as Error).message, record.id)
  }
}

// 요청을 보내기 전에 받는 메인을 조회한다. 조회 결과는 종료 코드 0 이고 --json 이면 JSON 한 줄이다. state 마다의 칸은 이렇다.
//     main     요청을 받을 메인이 있다. run 은 받는 Run ID, via 는 위임을 맡은 저장소의 절대 경로다. 대상 저장소의 메인이 받으면 via 는 null 이다
//     none     요청을 받을 메인이 없다
//     unknown  Orca 조회에 실패해 메인을 판정할 수 없다. reason 은 조회 실패 이유다
// 잘못된 인자나 저장소 경로는 다른 요청 명령처럼 RequestFailure 의 꼴이다. --json 이 없으면 REQUEST-MAIN, REQUEST-NO-MAIN, REQUEST-MAIN-UNKNOWN 가운데 하나로 시작하는 한 줄이다
function receiver(values: Values): number {
  checkOptions(values, ["to", "repo", "json"])
  const to = required(values.to, "to")
  const fromRepo = checkout(required(values.repo, "repo"), "repo")
  const unknown = (reason: string): number => {
    if (values.json) return json({ state: "unknown", reason })
    say(`REQUEST-MAIN-UNKNOWN ${oneLine(reason).slice(0, 200)}`)
    return 0
  }
  let target: string
  try {
    target = receiverRepo(to, fromRepo)
  } catch (error) {
    if (error instanceof RequestFailure && error.code === "REQUEST-REPO-FAIL") return unknown(error.message)
    throw error
  }
  const repo = checkout(target, "to")
  const { main, via } = findReceivingMain(repo, fromRepo)
  if (main.kind === "unknown") return unknown(main.error)
  if (values.json) return json(main.kind === "main" ? { state: "main", run: main.run, via } : { state: "none" })
  out(main.kind === "main" ? `REQUEST-MAIN ${main.run}${via ? ` via=${via}` : ""}` : `REQUEST-NO-MAIN ${repo}`)
  return 0
}

function get(values: Values): number {
  checkOptions(values, ["to", "repo", "run", "id", "delivery-id", "after-version", "json"])
  const { id, to, run } = values
  const deliveryId = values["delivery-id"]
  const rawVersion = values["after-version"]
  const repoArg = required(values.repo, "repo")
  const number = id === undefined ? null : parseRequestId(id)
  if (id !== undefined && (number === null || !Number.isSafeInteger(number) || number < 1)) throw new Usage("--id 에 요청 번호를 준다")
  if (to !== undefined && (id === undefined) === (deliveryId === undefined)) throw new Usage("--id 와 --delivery-id 가운데 하나를 준다")
  const version = rawVersion === undefined ? null : Number(rawVersion)
  if (rawVersion !== undefined && (!/^\d+$/.test(rawVersion) || !Number.isSafeInteger(version))) throw new Usage("--after-version 에 0 이상의 정수를 준다")
  if (to === undefined) {
    if (number === null || deliveryId !== undefined || run !== undefined || rawVersion !== undefined) throw new Usage("받는 쪽 조회는 --repo 와 --id 를 준다")
    const repo = checkout(repoArg, "repo")
    receiverMain(repo, true, number)
    const record = readRequestStrict(repo, number)
    if (record?.repo !== repo) throw new RequestFailure(3, "REQUEST-UNKNOWN", "요청을 찾을 수 없다")
    return json({ ...requestResponse(record), title: record.title, body: record.body, applied_scope_version: record.applied_scope_version ?? 1 })
  }
  const fromRun = senderRun(run)
  const sender = checkout(repoArg, "repo")
  const repo = checkout(receiverRepo(required(to, "to"), sender), "to")
  const record = number === null ? readDelivery(repo, { repo: sender, run: fromRun, id: required(deliveryId, "delivery-id") }) : readRequestStrict(repo, number)
  if (record?.repo !== repo || record.from.repo !== sender || record.from.run !== fromRun) throw new RequestFailure(3, "REQUEST-UNKNOWN", "요청을 찾을 수 없다")
  const result = requestResponse(record)
  if (version === result.response_version) return json({ id: result.id, response_version: version, changed: false })
  if (version !== null && version > result.response_version) {
    throw new RequestFailure(3, "REQUEST-VERSION-MISMATCH", "마지막으로 읽은 버전이 현재 응답 버전보다 높다", record.id)
  }
  return json(result)
}

// 이미 쓴 번호인지 본다. 번호 파일을 잃으면 1 부터 다시 세므로 앞 요청을 덮지 않게 한다. 기록이나 보관본의 내용이 손상돼도 쓴 번호다.
// 보관본을 읽지 못하면 번호 파일이 있을 때만 보낸다. 번호 파일까지 없으면 어느 번호를 썼는지 알 수 없다
function usedNumbers(repo: string): (number: number) => boolean {
  return requestsDir(repo).read((dir) => {
    const file = join(dir, "closed.json")
    let closed: object = {}
    try {
      if (existsSync(file)) closed = Object(JSON.parse(readFileSync(file, "utf8")))
    } catch (error) {
      if (!existsSync(join(dir, "seq.json")))
        throw new RequestFailure(1, "REQUEST-IO-FAIL", `번호 파일이 없고 끝난 요청 보관본을 읽지 못해 새 번호를 정하지 못한다: ${file}: ${(error as Error).message}`)
    }
    return (number) => requestsDir(repo).read((now) => existsSync(join(now, `${requestId(number)}.json`))) || Object.hasOwn(closed, requestId(number))
  })
}

function send(values: Values, timing?: OpenMainClock): number {
  const to = values.to as string | undefined
  const title = values.title as string | undefined
  // Run 이 없는 세션(홈 폴더 세션 등)도 보낼 수 있다. 이때는 답 알림을 받을 Run 이 없어 from.run 을 null 로 기록한다
  const fromRun = (values.run as string | undefined) || null
  if (!to || !title || !oneLine(title)) throw new Usage("send 는 --to 와 --title 을 준다")
  const body = bodyOf(values)
  checkConsent(oneLine(title), body, false)
  const fromPath = resolve((values.repo as string | undefined) ?? process.cwd())
  // 없는 경로를 보낸 저장소로 적으면 보낸 Run 이 끝난 뒤 답을 받을 메인을 찾지 못한다. 홈 폴더처럼 git 밖에서 보내는 것은 막지 않는다
  if (!existsSync(fromPath)) throw new RequestFailure(1, "REQUEST-REPO-FAIL", `--repo 경로가 없다: ${fromPath}`)
  const fromRepo = mainCheckout(fromPath)
  const toRepo = receiverRepo(to, fromRepo)
  const initial = findReceivingMain(toRepo, fromRepo)
  if (initial.main.kind === "unknown") {
    say(`REQUEST-MAIN-UNKNOWN ${oneLine(initial.main.error).slice(0, 200)}`)
    return 1
  }
  let target: FoundMain
  if (initial.main.kind === "main") {
    target = { main: initial.main, via: initial.via }
  } else {
    if (toRepo === fromRepo) {
      out(`REQUEST-NO-MAIN ${toRepo}`)
      out(`  그 저장소를 맡는 메인 세션이 없다. 사용자에게 알리고, 그 저장소에서 메인 세션을 열거나(${orchWord()} loop start)`)
      out(
        `  이미 있는 메인 저장소의 설정 pipeline.main_repos 에 이 저장소를 더해 묶은 뒤 다시 보낸다. 그 메인 저장소에서 ${orchWord()} config set pipeline.main_repos '<기존 목록에 이 저장소 경로를 더한 JSON 배열>' --json`,
      )
      return 3
    }
    const args = [
      "request",
      "send",
      "--to",
      toRepo,
      "--repo",
      fromRepo,
      "--title",
      title,
      ...(values["body-file"] === undefined ? ["--body", body] : ["--body-file", resolve(values["body-file"])]),
      ...(fromRun ? ["--run", fromRun] : []),
      ...(values.notice ? ["--notice"] : []),
    ]
    const received = ensureMain({ repo: toRepo, fromRepo, title, kind: values.notice ? "알림" : "요청", args, options: values, out }, timing)
    if (!("main" in received)) {
      if (received.noMain) out(`REQUEST-NO-MAIN ${toRepo}`)
      for (const line of received.lines) out(line)
      return received.code ?? 3
    }
    target = received
  }
  const { main, via } = target
  if (main.terminal !== "loop") clearOpenedMain(toRepo, main.terminal, (line) => process.stderr.write(line + "\n"), true)
  if (main.run === fromRun) {
    say(`REQUEST-SELF ${main.run} ${toRepo}`)
    return 3
  }
  if (values.notice) {
    const sent = sendNotice(main.run, { repo: toRepo, fromRepo, title: oneLine(title), body })
    if (!sent.ok) {
      say(`${sent.unconfirmed ? "REQUEST-SEND-UNCONFIRMED" : "REQUEST-SEND-FAIL"} ${oneLine(sent.error).slice(0, 200)}`)
      return 1
    }
    out(`REQUEST-NOTICE-SENT repo=${toRepo} main=${main.run}${via ? ` via=${via}` : ""} 「${oneLine(title)}」`)
    return 0
  }
  const now = new Date().toISOString()
  const used = usedNumbers(toRepo)
  let number = allocateNumber(toRepo)
  while (used(number)) number = allocateNumber(toRepo)
  const record = newRecord({ repo: toRepo, number, title: oneLine(title), body, from: { repo: fromRepo, run: fromRun, terminal: process.env.ORCA_TERMINAL_HANDLE || null }, toRun: main.run, now })
  // 기록, 메시지, 첫 보드 쓰기를 답 명령과 같은 요청 잠금 안에서 한다. 메인이 깨어나 곧바로 답해도 첫 보드 쓰기가 그 답을 덮지 않는다
  const opened = openRequest(record, () => requestNotice(main.run, "REQUEST", record, requestText(record)))
  if (!opened.ok) {
    const code = opened.unconfirmed ? "REQUEST-SEND-UNCONFIRMED" : "REQUEST-SEND-FAIL"
    say(`${code} ${record.id} ${oneLine(opened.error).slice(0, 200)}`)
    return 1
  }
  out(`REQUEST-SENT ${record.id} repo=${toRepo} main=${main.run}${via ? ` via=${via}` : ""} ${requestName(record)}`)
  if (fromRun === null) {
    out(
      `  보낸 세션에 Run 이 없어 답 알림은 오지 않는다. 받는 저장소의 요청 목록에서 확인한다: ${orchWord()} request list --repo ${shQuote(toRepo)}, ${orchWord()} request get --repo ${shQuote(toRepo)} --id ${record.number} --json`,
    )
  }
  for (const line of boardLines(opened.boards)) say(line)
  return 0
}

function answer(action: RequestAction, values: Values, machine: boolean): number {
  const raw = values.id as string | undefined
  const number = raw === undefined ? null : parseRequestId(raw)
  if (number === null) throw new Usage(`${action} 에는 요청 번호(12 나 R12)를 준다`)
  const reason = typeof values.reason === "string" && oneLine(values.reason) ? oneLine(values.reason) : null
  if (needsReason(action) && !reason) throw new Usage(`${action} 에는 --reason 이 필요하다`)
  const repo = mainCheckout(resolve((values.repo as string | undefined) ?? process.cwd()))
  const mainGuard = guardWrite(repo, "request " + action, values["not-main"])
  if (mainGuard.code !== 0) {
    if (machine) return mainGuard.code === 2 ? jsonError(new Usage("쓰기 제한 옵션을 확인한다")) : jsonError(new RequestFailure(1, "REQUEST-MAIN-GUARD", "받는 저장소의 쓰기 제한을 확인한다"))
    return mainGuard.code
  }
  // 폴더를 복사하거나 옮긴 저장소에는 다른 저장소가 받은 기록이 남는다. 답하면 그 저장소의 요청이 바뀐다
  const stored = readRequest(repo, number)
  if (stored && mainCheckout(stored.repo) !== repo) throw new RequestFailure(3, "REQUEST-UNKNOWN", `${requestId(number)} ${repo} 이 기록은 ${stored.repo} 가 받은 요청이다`)
  const version = values["scope-version"] === undefined ? undefined : scopeVersion(values["scope-version"])
  const filename = values["result-file"]
  let resultFile: RequestResult | undefined
  if (filename !== undefined) {
    const raw = readFileSync(resolve(filename), "utf8")
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      throw new Usage("--result-file 의 JSON 을 읽을 수 없다")
    }
    const problem = validResult(parsed)
    if (problem !== null) throw new Usage(`--result-file 의 ${problem}`)
    resultFile = parsed as RequestResult
  }
  const knowledge = knowledgeInput(values)
  const direct = resultFile && (action === "done" || action === "fail") ? directEvidence(repo, number, resultFile) : []
  const config = action === "done" && resultFile ? rawSection(loadConfig(repo), "finish") : {}
  const later = action === "done" && resultFile ? redeployed(repo, number, resultFile, direct, config) : { evidence: [], notes: [] }
  const result = answerRequest(repo, number, action, reason, values.run ?? null, new Date().toISOString(), {
    scopeVersion: version,
    result: resultFile,
    deploymentRequired: Boolean(config.deploy_workflow || config.deploy_branch),
    direct,
    redeployed: later.evidence,
    deployNotes: later.notes,
    knowledge,
  })
  if (!result.ok) {
    const code = result.line.split(" ")[0]
    if (code === "REQUEST-KNOWLEDGE-UNKNOWN") {
      if (machine) throw new RequestFailure(2, code, result.line, requestId(number))
      say(result.line)
      return 2
    }
    if (code === "REQUEST-KNOWLEDGE-REQUIRED") {
      if (machine) throw new RequestFailure(4, code, result.line, requestId(number))
      out(result.line)
      out(`  지식 점검이 빠졌다. ${KNOWLEDGE_CRITERIA}을 적었는지 살핀다. --knowledge <후보 id> 나 --no-knowledge "<이유>" 를 붙여 다시 부른다`)
      return 4
    }
    if (result.code === 2) {
      const reason = result.line.split(" ").slice(2).join(" ")
      // 기계용 오류는 기록이 있으면 id 를 담는다(RequestFailure 의 주석)
      if (machine) throw new RequestFailure(2, "REQUEST-USAGE", reason, requestId(number))
      throw new Usage(reason)
    }
    if (machine) throw new RequestFailure(result.code, code, result.line, code === "REQUEST-UNKNOWN" ? undefined : requestId(number))
    say(result.line)
    return result.code
  }
  const warning = result.warning ? `REQUEST-KNOWLEDGE-WARN ${result.record.id} ${oneLine(result.warning)}` : null
  if (machine) {
    for (const line of [warning, result.skipped, result.pending, ...boardLines(result.boards)]) if (line) process.stderr.write(`${oneLine(line)}\n`)
    return json(requestResponse(result.record))
  }
  if (warning) out(warning)
  if (result.skipped) say(`REQUEST-NOTIFY-SKIP ${result.record.id} ${result.skipped}`)
  if (result.pending) say(`REQUEST-NOTIFY-PENDING ${result.record.id} ${oneLine(result.pending)}`)
  const answered = `REQUEST-${result.record.state.toUpperCase()} ${result.record.id} to=${result.target ?? "-"} ${requestName(result.record)}`
  out(
    action === "accept"
      ? withNext(
          answered,
          `worker 에게 맡기면 지시서의 board.id 에 ${result.record.board.to} 를 적는다. 머지 뒤 마무리가 완료를 보낸다. PR 없이 끝나거나 직접 처리하면 \`orch request done ${number} --repo ${shQuote(repo)}${result.record.delivery_id === undefined ? "" : " --scope-version <버전> --result-file <JSON>"}${isKnowledgeDelivery(result.record.delivery_id) ? "" : ' --knowledge <후보 id> 나 --no-knowledge "<이유>"'}\` 으로 닫는다`,
        )
      : answered,
  )
  for (const line of boardLines(result.boards)) say(line)
  return 0
}

// 받는 저장소의 GitHub 호스트와 이름이다. PR 과 배포 실행이 이 저장소의 것인지 견준다
function receiving(repo: string, number: number): { host: string; slug: string } {
  const slug = parseRemote(git(repo, ["remote", "get-url", "origin"]).stdout)?.repo
  const host = originHost(repo)
  if (!slug || !host)
    throw new RequestFailure(
      1,
      "REQUEST-PR-LOOKUP-FAIL",
      "받는 저장소의 origin 주소를 읽지 못해 PR 이 이 저장소의 것인지 확인하지 못했다. git remote get-url origin 의 주소를 고친 뒤 다시 부른다",
      requestId(number),
    )
  return { host, slug }
}

// 결과에 적은 PR 가운데 PR 마무리가 기록하지 않은 것을 GitHub 에서 조회해 머지 근거를 만든다. worker 없이 직접 머지한 PR 은 마무리를 거치지 않는다.
// 배포 결과는 부른 쪽이 확인한 값이라 성공이면 요약에 근거를 요구한다. 머지되지 않은 PR 은 근거를 만들지 않아 완료가 거절된다
function directEvidence(repo: string, number: number, result: RequestResult): PrEvidence[] {
  const record = readRequestStrict(repo, number)
  if (!record || isClosed(record.state)) return []
  const known = new Set((record.pr_evidence ?? []).map((pr) => pr.url))
  const missing = result.merged_prs.filter((url) => !known.has(url))
  if (missing.length && result.deployment === "success" && !result.summary) {
    throw new Usage("마무리를 거치지 않은 PR 의 배포 성공은 --result-file 의 summary 에 확인한 근거(배포 실행 주소나 확인한 내용)를 적는다")
  }
  if (!missing.length) return []
  // 남은 일 검사(directWorkProblem)는 번호만 본다. 다른 저장소의 같은 번호 PR 이 이 저장소 PR 의 근거가 되지 않게 한다.
  const { host, slug: own } = receiving(repo, number)
  const found: PrEvidence[] = []
  for (const url of missing) {
    const target = apiTarget(url)
    if (target?.slug.toLowerCase() !== own || target.host.toLowerCase() !== host.toLowerCase()) {
      process.stderr.write(`REQUEST-PR-OTHER-REPO ${requestId(number)} ${url} 받는 저장소(${host}/${own})의 PR 만 적는다. 다른 저장소의 PR 은 summary 에 적는다\n`)
      continue
    }
    const got = jsonResult<{ state?: unknown; mergeCommit?: { oid?: unknown } | null }>(github().pulls.viewJson(url, "state,mergeCommit", { cwd: repo, cache: false }))
    const merge = got.ok ? got.data.mergeCommit?.oid : null
    if (!got.ok || (got.data.state === "MERGED" && (typeof merge !== "string" || !merge))) {
      throw new RequestFailure(1, "REQUEST-PR-LOOKUP-FAIL", `PR 의 머지 여부를 읽지 못했다: ${url}. 잠시 뒤 같은 명령을 다시 부른다`, requestId(number))
    }
    if (got.data.state !== "MERGED") {
      process.stderr.write(`REQUEST-PR-NOT-MERGED ${requestId(number)} ${url} ${String(got.data.state)}\n`)
      continue
    }
    found.push({ url, merge_commit: merge as string, deployment: result.deployment, deploy_commit: result.deployment === "success" ? (merge as string) : null })
  }
  return found
}

const RUN_URL = /https:\/\/([\w.-]+)\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)/g

type DeployRun = { status?: string; conclusion?: string; head_sha?: string; head_branch?: string; path?: string; name?: string; workflow_id?: number }

// gh run list --workflow 처럼 workflow 이름, 파일 이름, 경로, 번호를 모두 받는다
function isWorkflow(run: DeployRun, wanted: string): boolean {
  const path = String(run.path ?? "").split("@")[0]
  return [run.name, path, basename(path), run.workflow_id].some((value) => String(value).toLowerCase() === wanted.toLowerCase())
}

// PR 마무리가 배포를 success 로 기록하지 못한 PR 을, 부른 쪽이 success 라고 하면 summary 에 적은 배포 실행으로 확인해 success 근거로 바꾼다.
// 받는 저장소의 실행이고, 성공했고, 실행한 커밋이 그 PR 의 머지 커밋을 품어야 한다. finish.deploy_workflow 가 deploy_branch 에서 돈 것만 센다.
// 그 설정이 없으면 어느 실행이 배포인지 알 수 없어 바꾸지 않는다. CI 실행을 배포 성공으로 남기지 않는다.
// notes 는 바꾸지 못한 까닭이다. 거절 줄에 붙인다
function redeployed(repo: string, number: number, result: RequestResult, direct: PrEvidence[], config: Record<string, unknown>): { evidence: PrEvidence[]; notes: string[] } {
  const none = { evidence: [], notes: [] }
  const workflow = String(config.deploy_workflow ?? "")
  if (result.deployment !== "success" || !workflow) return none
  const record = readRequestStrict(repo, number)
  if (!record || isClosed(record.state)) return none
  const branch = String(config.deploy_branch ?? "")
  const rows = [...completionEvidence(record), ...direct].filter((pr) => result.merged_prs.includes(pr.url))
  const unknown = rows.filter((pr) => pr.deployment === "unknown")
  const targets = unknown.length ? unknown : rows.every((pr) => pr.deployment === "not_required") ? rows : []
  if (!targets.length) return none
  const { host, slug } = receiving(repo, number)
  const runs = new Map([...(result.summary ?? "").matchAll(RUN_URL)].map((m) => [m[0], { host: m[1].toLowerCase(), slug: m[2].toLowerCase(), id: m[3] }]))
  if (!runs.size) return { evidence: [], notes: [`summary 에 배포 실행 주소(https://${host}/${slug}/actions/runs/<번호>)가 없다`] }
  const ref = { host, slug }
  const found = new Map<string, PrEvidence>()
  const notes: string[] = []
  let unread = ""
  for (const [url, at] of runs) {
    if (at.host !== host.toLowerCase() || at.slug !== slug) {
      notes.push(`${url} 은 받는 저장소(${host}/${slug})의 실행이 아니다`)
      continue
    }
    const got = jsonResult<DeployRun>(github().checks.run(ref, at.id, { cwd: repo, cache: false }))
    if (!got.ok) {
      unread = url
      continue
    }
    const run = got.data
    const head = run.head_sha ?? ""
    if (run.status !== "completed" || run.conclusion !== "success" || !head) {
      notes.push(`${url} 은 성공한 실행이 아니다(${run.conclusion || run.status || "상태 없음"})`)
      continue
    }
    if (!isWorkflow(run, workflow) || run.head_branch !== branch) {
      notes.push(`${url} 은 배포 workflow ${workflow} 의 ${branch} 실행이 아니다(${run.name ?? "이름 없음"}, ${run.head_branch ?? "브랜치 없음"})`)
      continue
    }
    for (const pr of targets) {
      if (found.has(pr.url)) continue
      // behind 0 은 머지 커밋의 커밋이 모두 실행한 커밋에 들어 있다는 뜻이다
      const behind = head === pr.merge_commit ? { ok: true as const, value: "0" } : github().repos.behindBy(ref, pr.merge_commit, head)
      if (!behind.ok) unread = url
      else if (behind.value.trim() === "0") found.set(pr.url, { url: pr.url, merge_commit: pr.merge_commit, deployment: "success", deploy_commit: head })
      else notes.push(`${url} 의 커밋 ${head.slice(0, 7)} 에 ${pr.url} 의 머지 커밋 ${pr.merge_commit.slice(0, 7)} 이 없다`)
    }
  }
  if (unread && found.size < targets.length) {
    throw new RequestFailure(1, "REQUEST-PR-LOOKUP-FAIL", `배포 실행을 읽지 못했다: ${unread}. 주소를 확인하고 잠시 뒤 같은 명령을 다시 부른다`, requestId(number))
  }
  return { evidence: [...found.values()], notes }
}

// done, fail 의 지식 점검 옵션. 받음, 보류, 거절은 이 값을 읽지 않는다(lib/coordinator/requests.ts 의 closingKnowledge)
function knowledgeInput(values: Values): KnowledgeInput {
  const ids = values.knowledge
  const none = values["no-knowledge"]
  if (ids !== undefined && none !== undefined) throw new Usage("--knowledge 와 --no-knowledge 는 함께 주지 않는다")
  if (none !== undefined && !oneLine(none)) throw new Usage("--no-knowledge 에는 지식 후보가 없는 이유를 준다")
  const list =
    ids === undefined
      ? []
      : ids
          .split(",")
          .map((id) => id.trim())
          .filter((id) => id !== "")
  if (ids !== undefined && list.length === 0) throw new Usage("--knowledge 에는 후보 id 를 쉼표로 나눠 준다")
  return { mode: "person", ids: list, none: none === undefined ? null : oneLine(none) }
}

function list(values: Record<string, unknown>): number {
  const repo = mainCheckout(resolve((values.repo as string | undefined) ?? process.cwd()))
  for (const record of listRequests(repo)) {
    if (values.open && isClosed(record.state)) continue
    out(`REQUEST ${record.id} ${record.state} from=${repoName(record.from.repo)} ${requestName(record)}`)
  }
  return 0
}

// 진입점(bin/orch.ts)을 함수로 부르는 테스트가 부른다. 직접 실행과 orchRequest 는 마지막 예외 처리를 더한 entry 를 쓴다
export function main(argv: string[], timing?: OpenMainClock): number {
  const scopeCommand = SCOPE_VERBS.includes(argv[0])
  const completionCommand = argv[0] === "done" || argv[0] === "fail"
  const options = { ...OPTIONS, ...(scopeCommand ? SCOPE_OPTIONS : completionCommand ? FINISH_OPTIONS : {}) }
  let machine = argv[0] === "get" || scopeCommand || hasRequestJsonArgs(argv)
  let parsed
  try {
    parsed = parseArgs({ args: expandArgs(argv, options, ["title", "body", "reason", "no-knowledge", "open-main"]), options, allowPositionals: true })
  } catch (e) {
    if (machine) return jsonError(new Usage((e as Error).message))
    process.stderr.write(`${requestUsage(argv[0])}\norch-request: ${(e as Error).message}\n`)
    return 2
  }
  const { values, positionals } = parsed
  machine = positionals[0] === "get" || scopeCommand || values.json === true || values["delivery-id"] !== undefined || values["after-version"] !== undefined
  if (values.help) {
    out(requestHelp(positionals[0]))
    return 0
  }
  try {
    const [verb, ...rest] = positionals
    if (rest.length > 0) throw new Usage(`알 수 없는 인자: ${rest.join(" ")}`)
    const opening = openMainUsage(values, verb === "send" && !machine)
    if (opening) throw new Usage(opening)
    if (values.notice && (verb !== "send" || machine)) throw new Usage("--notice 는 연동(--json)이 아닌 send 에만 준다")
    if (verb === "send") return machine ? sendDelivery(values) : send(values, timing)
    if (verb === "receiver") return receiver(values)
    if (verb === "get") return get(values)
    if (scopeCommand) return scope(verb, values)
    if (completionCommand && values["delivery-id"] === undefined && values["after-version"] === undefined) return answer(verb as RequestAction, values, machine)
    if (machine) throw new Usage("조회 옵션은 get 에, 전송 식별자는 send 또는 get 에 준다")
    if (verb === "list") return list(values)
    if ((REQUEST_ACTIONS as readonly string[]).includes(verb ?? "")) return answer(verb as RequestAction, values, false)
    throw new Usage("send, receiver, get, accept, hold, reject, done, fail, list 가운데 하나를 준다")
  } catch (e) {
    if (machine) return jsonError(e)
    if (e instanceof RequestFailure) {
      say(`${e.code} ${e.message}`)
      return e.status
    }
    if (!(e instanceof Usage)) throw e
    process.stderr.write(`${requestUsage(positionals[0])}\norch-request: ${e.message}\n`)
    return 2
  }
}

function jsonError(e: unknown): number {
  const failure = e instanceof RequestFailure ? e : null
  const status = failure?.status ?? (e instanceof Usage ? 2 : 1)
  const reason = (e as Error).message
  const code = failure?.code ?? (status === 2 ? "REQUEST-USAGE" : "REQUEST-IO-FAIL")
  if (status === 1) process.stderr.write(`orch-request: ${reason}\n`)
  json({ code, reason, ...(failure?.id ? { id: failure.id } : {}) })
  return status
}

// 명령의 마지막 예외 처리까지 포함한 종료 코드다. CLI 와 함수 호출(orchRequest)이 함께 쓴다
function entry(argv: string[]): number {
  try {
    return main(argv)
  } catch (e) {
    process.stderr.write(`orch-request: ${(e as Error)?.stack ?? String(e)}\n`)
    return 1
  }
}

// 다른 orch 스크립트가 자식 프로세스 대신 부르는 함수다. 인자는 CLI 와 같고 결과는 자식 실행과 같은 꼴이다(lib/coordinator/captured-call.ts)
export function orchRequest(argv: string[], opts: { timeoutMs: number }): RunResult {
  return callCaptured(() => entry(argv), opts)
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = entry(process.argv.slice(2))
}
