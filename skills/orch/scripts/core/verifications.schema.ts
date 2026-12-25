// store/merge/verifications/<키>.json 의 형식. PR 의 HEAD 브랜치마다 파일 하나이고 <키> 는 브랜치 이름의 SHA-256 앞 32자리다.
// 쓰는 곳은 lib/verification/store.ts 하나다. `<파일>.lock` 을 잡고 다시 읽은 뒤 바꾼다. 머지 큐(queue/steps/merge.ts)는 같은 잠금 안에서 기록을 다시 읽고 merge 사건을 쓴 뒤 머지한다.
// 파일이 없으면 기록이 없는 것이고, 깨졌거나 읽지 못하면 그 PR 의 머지를 막는다. 원본을 여기 둔 이유는 docs/features/merge/verify-before-merge/design.md 의 DECISION15 다.
// 검증의 상태는 저장하지 않고 core/verification.ts 가 사건에서 계산한다. 그 계산이 이 타입을 쓰는데 core 는 core 밖을 import 하지 못해 여기에 둔다.
// 맥 사이 인계 메시지의 `verifications` 칸도 이 형식의 목록이다(lib/distribution/handoff-records.ts).
import { isObject } from "./json.ts"

export const STORED = {
  path: "store/merge/verifications/<키>.json",
  summary: "독립 검증의 요청, 담당자, 결과와 머지 시도를 HEAD 브랜치마다 일어난 순서대로 적는다.",
  cleanup:
    "정기 정리가 파일에 든 PR 이 모두 MERGED 이고 기한이 지난 기록을 휴지통으로 옮긴다. 기한은 `merge` 사건만 있으면 `cleanup.state_days`, 검증 사건이 하나라도 있으면 30일이다. 머지 없이 닫은 PR 과 PR 에 연결하지 못한 사건이 있는 기록은 남긴다.",
}

export const VERIFICATION_VERSION = 1

// 검증을 맡은 쪽. worker 면 dispatch 와 터미널(모르면 null), 하위 에이전트면 맡긴 코디네이터의 Run 이다
export type Assignee = { kind: "worker"; dispatch: string; terminal: string | null } | { kind: "agent"; run: string }

// 사건을 적은 쪽
export type VerificationActor = { kind: "coordinator"; run: string } | { kind: "worker"; dispatch: string }

type Common = {
  // 사건마다 하나인 UUID. 다른 맥에서 받은 사건을 합칠 때와 기록이 바뀌었는지 볼 때 쓴다
  id: string
  // 적은 시각(ISO 8601 UTC)
  at: string
  // 이 사건이 속한 PR. 브랜치만 알고 적어 아직 PR 에 연결하지 않았으면 null 이다
  pr: number | null
  // `orch verification` 명령과 준비됨 보고가 적은 사건에만 있다. 없는 사건도 읽는다
  by?: VerificationActor
}

// round 는 검증 한 번을 가리키는 번호(UUID)다. 재검증은 새 번호를 받는다
type Round = Common & { round: string }

// 검증을 요청했다. 띄우기, 후속 지시, 준비됨 보고, `orch verification request`, 루프의 보충이 적는다. 중단된 검증을 새 담당자가 이어 새로 열 때는 앞 요청의 source, key, reason 을 그대로 쓴다
type RequestEvent = Round & {
  type: "request"
  // 요청의 출처. spec 은 지시서의 merge.verification 칸, ready 는 준비됨 보고의 needed, verify-spec 은 검증 지시서 띄우기, worker 와 coordinator 는 request 명령을 부른 쪽이다
  source: string
  // 출처 키. spec, ready, verify-spec 은 이 값으로 같은 요청을 두 번 등록하지 않는다. worker 와 coordinator 는 누가 요청했는지만 남기고 부를 때마다 사건을 더한다.
  // spec 은 지시서의 실경로, ready 와 worker 는 그 worker 의 dispatch, coordinator 는 Run 이다.
  // verify-spec 은 띄울 때 받은 등록 번호이고, 번호가 없는 옛 띄우기 기록은 dispatch 가 대신한다
  key: string
  // 요청한 이유. 사람이 읽는 글이다
  reason: string
}

// 담당자를 정하거나 바꿨다. 띄우기, 이어하기, 메인 교체, 후속 지시, `request --assign` 과 `--assign-self`, 루프의 보충과 같은 세션 정리(loop/steps/resume-twins.ts)가 적는다
type AssignEvent = Round & {
  type: "assign"
  assignee: Assignee
  // Orca 에서 이미 끝난 dispatch 의 터미널에 다시 맡긴 것이다. 그 dispatch 가 끝나 있다고 중단으로 보지 않는다
  ended?: true
}

// 검증 결과. `orch verification result` 만 적는다. verdict 가 pass, required 가 all, blocking 이 none 일 때만 통과다
type ResultEvent = Round & {
  type: "result"
  // 검증한 커밋의 소문자 40자리 SHA
  commit: string
  verdict: "pass" | "fail"
  // 필수 조건을 모두 확인했으면 all, 빠진 것이 있으면 missing
  required: "all" | "missing"
  // 머지를 막는 지적이 없으면 none, 있으면 found
  blocking: "none" | "found"
  // 근거. 실행 결과나 보고의 위치다
  evidence: string
}

// 담당자가 결과 없이 끝났다. 루프가 적고, 다른 맥에서 받은 담당자가 이 맥에 없을 때 인계 받기가 적는다
type StoppedEvent = Round & {
  type: "stopped"
  // 끝난 담당자
  assignee: Assignee
  // 중단으로 본 이유. 사람이 읽는 글이다
  reason: string
}

// 메인 코디네이터가 `orch verification cancel` 로 취소했다
type CancelEvent = Round & {
  type: "cancel"
  // wrong 은 잘못 등록한 것, unneeded 는 필요 없어진 것이다
  cause: "wrong" | "unneeded"
  // 취소한 이유. 사람이 읽는 글이다
  reason: string
  // 취소한 코디네이터의 Run
  run: string
}

// 이 PR 에 독립 검증이 필요한지의 답. 준비됨 보고가 적고, 클라우드 작업의 PR 에는 지시서의 merge.verification 이나 merge.no_verification 칸을 읽은 루프가 적는다
type ChoiceEvent = Common & {
  type: "choice"
  choice: "needed" | "not-needed"
  // 고른 worker. 지시서가 고른 것이면 그 클라우드 작업의 id 다. 이 칸이 없으면 옛 버전이 기록 전체를 깨진 것으로 읽는다
  dispatch: string
  // 지시서가 골랐을 때만 있다. path 는 지시서의 경로, reason 은 거기 적힌 이유다. 옛 버전은 이 칸을 무시하고 읽는다
  spec?: { path: string; reason: string }
}

// 머지 큐가 머지를 시도한 기록. 검증을 맡기지 않은 PR 에도 적는다
type MergeEvent = Common & {
  type: "merge"
  // 머지를 시도한 HEAD. GitHub 가 준 값을 큐가 그대로 적는다
  head: string
  // attempt 는 머지를 부르기 직전, done 은 호출이 성공한 것, failed 는 호출이 실패했거나 부른 뒤 PR 이 머지되지 않은 것을 확인한 것이다
  step: "attempt" | "done" | "failed"
  // 기준 브랜치와 겹쳤지만 앞 통과를 이어 쓴 이유(queue.verification_carry_over). 이어 쓰지 않았으면 없다. 옛 버전은 이 칸을 무시하고 읽는다
  carried?: string
}

export type VerificationEvent = RequestEvent | AssignEvent | ResultEvent | StoppedEvent | CancelEvent | ChoiceEvent | MergeEvent

// 파일에 저장되는 모양
type VerificationFile = {
  version: typeof VERIFICATION_VERSION
  // 키가 가리키는 브랜치. 읽을 때 대조한다
  branch: string
  // 끝에만 추가한다. 이미 적은 사건은 비어 있던 PR 번호(`pr: null`)를 채울 때만 고친다
  events: readonly VerificationEvent[]
}

const text = (value: unknown): value is string => typeof value === "string" && value !== ""
const oneOf = (value: unknown, ...allowed: string[]): boolean => typeof value === "string" && allowed.includes(value)
export const isCommit = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{40}$/.test(value)

function isAssignee(value: unknown): value is Assignee {
  if (!isObject(value)) return false
  if (value.kind === "agent") return text(value.run)
  return value.kind === "worker" && text(value.dispatch) && (value.terminal === null || text(value.terminal))
}

function isActor(value: unknown): value is VerificationActor {
  if (!isObject(value)) return false
  return value.kind === "coordinator" ? text(value.run) : value.kind === "worker" && text(value.dispatch)
}

// 사건 종류마다 꼭 있어야 하는 칸. 공통 칸(id, at, pr)과 round 는 eventProblem 이 본다
const FIELDS: Record<VerificationEvent["type"], (event: Record<string, unknown>) => boolean> = {
  request: (e) => text(e.source) && text(e.key) && text(e.reason),
  assign: (e) => isAssignee(e.assignee),
  result: (e) => isCommit(e.commit) && oneOf(e.verdict, "pass", "fail") && oneOf(e.required, "all", "missing") && oneOf(e.blocking, "none", "found") && text(e.evidence),
  stopped: (e) => isAssignee(e.assignee) && text(e.reason),
  cancel: (e) => oneOf(e.cause, "wrong", "unneeded") && text(e.reason) && text(e.run),
  choice: (e) => oneOf(e.choice, "needed", "not-needed") && text(e.dispatch) && (e.spec === undefined || (isObject(e.spec) && text(e.spec.path) && text(e.spec.reason))),
  // head 의 꼴을 여기서 좁히면 큐가 쓴 기록을 스스로 읽지 못한다
  merge: (e) => text(e.head) && oneOf(e.step, "attempt", "done", "failed") && (e.carried === undefined || text(e.carried)),
}
const WITHOUT_ROUND = ["choice", "merge"]

function eventProblem(event: unknown): string | null {
  if (!isObject(event)) return "객체가 아니다"
  const type = event.type
  if (typeof type !== "string" || !Object.hasOwn(FIELDS, type)) return `모르는 종류다(${String(type)})`
  if (!text(event.id) || !text(event.at) || !Number.isFinite(Date.parse(event.at))) return "id 나 at 이 틀렸다"
  if (event.pr !== null && !(Number.isInteger(event.pr) && (event.pr as number) > 0)) return "pr 이 번호나 null 이 아니다"
  if (event.by !== undefined && !isActor(event.by)) return "by 가 틀렸다"
  if (!WITHOUT_ROUND.includes(type) && !text(event.round)) return "round 가 없다"
  return FIELDS[type as VerificationEvent["type"]](event) ? null : `${type} 의 칸이 틀렸다`
}

export type Parsed = { ok: true; events: VerificationEvent[] } | { ok: false; error: string }

// 기록 파일의 글을 해석한다. 모르는 버전이나 사건 종류, 틀린 칸이 하나라도 있으면 전체가 오류다. 빈 기록으로 바꾸면 막아야 할 PR 을 머지한다.
// 오류에 파일 내용을 옮기지 않는다
export function parseVerification(raw: string, branch: string): Parsed {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return { ok: false, error: "JSON 이 아니다" }
  }
  if (!isObject(data)) return { ok: false, error: "객체가 아니다" }
  if (data.version !== VERIFICATION_VERSION) return { ok: false, error: `모르는 version 이다(${String(data.version)})` }
  if (data.branch !== branch) return { ok: false, error: "다른 브랜치의 기록이다" }
  if (!Array.isArray(data.events)) return { ok: false, error: "events 가 목록이 아니다" }
  for (const [i, event] of data.events.entries()) {
    const problem = eventProblem(event)
    if (problem) return { ok: false, error: `${i + 1}번째 사건: ${problem}` }
  }
  return { ok: true, events: data.events as VerificationEvent[] }
}

export function renderVerification(branch: string, events: readonly VerificationEvent[]): string {
  const file: VerificationFile = { version: VERIFICATION_VERSION, branch, events }
  return `${JSON.stringify(file, null, 2)}\n`
}
