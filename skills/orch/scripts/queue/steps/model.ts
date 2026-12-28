// 큐 실행 상태와 제어 오류. 단계 사이에서 같은 정의를 쓴다.

import type { StateFile } from "../../lib/fs.ts"
import type { GhRateLimit } from "../../lib/github/gh.ts"
import type { RequiredRule } from "../../core/config-keys.ts"
import type { GateWait } from "./gate-waits.schema.ts"
import type { DeclinedBotDecision, LocalAllowance, Reason } from "../../core/merge-readiness.ts"
import type { ConfigError } from "../../lib/config.ts"

// 첫 판정 뒤에 base 가 움직여 다시 판정하는 횟수의 상한. 넘으면 멈춘다
export const REJUDGE_LIMIT = 5
// before-merge 의 base 합치기 요청(종료 코드 11)을 큐 실행 하나에서 PR 마다 따르는 횟수. 넘는 요청이면 보류한다
export const HOOK_UPDATE_LIMIT = 3
export const DOCS_ONLY_NOTE = "--docs-glob 은 hooks/after-queue.ts 나 hooks/verify-merged.ts 와 함께 쓴다(--up-to-date-when overlap, risky 와도 쓴다)"
// 사본 이름(merge-queue-pr<PR>-<pid>)을 찾는 glob `merge-queue-pr[0-9]*-[0-9]*` 와 같다
export const COPY_NAME = /^merge-queue-pr[0-9].*-[0-9].*$/s
// 머지 큐가 내는 이벤트다.
export const QUEUE_EVENTS = ["before-merge", "verify-merged", "after-merge", "after-queue"] as const
export type QueueEvent = (typeof QUEUE_EVENTS)[number]
export type GhPr = { number: number; author: { login: string } | null; url: string }

// 롤업의 마지막 끝난 시각. 체크 실행은 completedAt, 커밋 상태는 startedAt 이다. 시각이 없는 체크가 하나라도 있으면 빈 값이다
export const SETTLED_JQ = '[.statusCheckRollup[] | (.completedAt // .startedAt // "")] | ' + 'if length == 0 or any(.[]; . == "" or startswith("0001-")) then "" else max end'
// 도는 체크 가운데 가장 먼저 시작한 시각. 없으면 빈 값이다
export const RUNNING_SINCE_JQ =
  '[.statusCheckRollup[] | select((.status // "COMPLETED") != "COMPLETED" or (.state // "") == "PENDING") | (.startedAt // "")] | ' +
  'map(select(. != "" and (startswith("0001-") | not))) | if length == 0 then "" else min end'
// 체크가 끝난 뒤 새 체크가 붙는지 다시 보기 전에 기다리는 초. waitChecks 의 nap(60) 과 같다
export const SETTLED_SEC = 60

// 사용법 오류. 종료 코드 2 로 끝난다. 메시지가 비면 머리 주석을 찍는다
export class Usage extends Error {}

// PR 하나가 조건에 못 미쳐 멈춘다. 종료 코드 1 이고 --stop-on-hold 가 아니면 다음 PR 로 간다
export class Stop extends Error {}

export class HeadChanged extends Stop {}

// 처음 확인한 HEAD 뒤에 worker 나 사람의 커밋이 섞였다. 아무도 읽지 않은 커밋이라 이 큐는 다시 판정하지 않는다(steps/read-head.ts)
export class UnreadCommits extends Stop {
  readonly checked: string
  readonly head: string
  constructor(message: string, checked: string, head: string) {
    super(message)
    this.checked = checked
    this.head = head
  }
}

// 필수 체크를 기다리다 넘지 못한 보류(실패, 대기 초과, 나타나지 않음). 다른 보류 이유와 한 번에 내려고 이유(reason)를 따로 둔다.
// 메시지는 `<PR> <이유>` 다. 머지 큐는 이것을 잡아 스레드, 충돌, 통합 테스트 기록의 이유를 함께 모아 STOP 한다(steps/gate.ts)
// failed 는 실패로 끝난 체크를 보고 멈췄는가다. 건너뛴 필수 체크, 대기 초과, 나타나지 않은 체크면 거짓이다. 묶음이 다시 볼지 정할 때만 읽는다(steps/batch-failure.ts)
export class CheckStop extends Stop {
  reason: string
  failed: boolean
  constructor(n: string, reason: string, failed = false) {
    super(`${n} ${reason}`)
    this.reason = reason
    this.failed = failed
  }
}

export class CheckPending extends Error {}

// PR 하나가 base 와 충돌한다. 머리 주석의 「충돌」 대로 큐에서 빼고 다음 PR 로 간다
export class Conflict extends Stop {}

// worker 가 고쳐야 하는 보류. 머리 주석의 「보류」 대로 그 PR 의 살아 있는 worker 에게 이유를 보낸다. why 가 보낼 이유다
export class WorkerFix extends Stop {
  why: string
  retryable: boolean
  constructor(message: string, why: string, retryable = false) {
    super(message)
    this.why = why
    this.retryable = retryable
  }
}

// 차례 PR 의 체크 대기를 미룬 까닭. updated 는 update-branch 뒤의 대기, first 는 차례를 처음 볼 때의 대기,
// join 은 체크를 기다리는 동안 넘김(steps/join.ts)이 온 것이다. join 이면 넘긴 PR 만 앞지른다. limit 은 GitHub API 한도로 조회하지 못한 것이다
export type DeferWhy = "updated" | "first" | "join" | "limit"

// 차례 PR 이 체크를 기다려야 한다. 머리 주석의 「앞지르기」 대로 그 대기를 미룬다. Stop 이 아니다
export class Deferred extends Error {
  n: string
  files: string[]
  why: DeferWhy
  constructor(n: string, files: string[], why: DeferWhy = "updated") {
    super(`${n} 앞지르기`)
    this.n = n
    this.files = files
    this.why = why
  }
}

// 앞지르기 시도에서 PR 이 아직 준비되지 않았다(체크가 돌거나 최신화가 필요하거나 미룬 PR 과 겹친다). 그 PR 은 제 차례에 다시 본다
export class NotReady extends Error {}

// 체크는 통과했고 seconds 초가 지나야 풀린다. 넘겨받은 PR 은 결과를 적지 않고 그때 다시 본다(select.ts 의 overtakeJoins)
export class NotSettled extends NotReady {
  seconds: number
  constructor(message: string, seconds: number) {
    super(message)
    this.seconds = seconds
  }
}

export type Mode = "normal" | "defer" | "quick"
export type Attempt =
  | { kind: "merged" }
  | { kind: "held"; reason: string; retryable?: boolean }
  | { kind: "config"; error: ConfigError }
  | { kind: "deferred"; deferred: Deferred }
  | { kind: "not-ready"; reason: string; retryIn?: number }

export type Options = {
  declinedBot: (DeclinedBotDecision & { pr: string })[]
  // 재리뷰 회차가 상한을 넘긴 차단만 건너뛴다. 앞뒤 공백은 빼고, 비면 옵션을 두지 않은 것과 같다.
  reviewCapAck?: string
  // 코디네이터가 확인하고 넘기는 로컬 변경(--allow-local)
  allowLocal: (LocalAllowance & { pr: string })[]
  // 부른 쪽이 확인한 PR 마다의 HEAD(--read-head). 큐가 읽은 HEAD 대신 처음 확인한 HEAD 로 쓴다
  readHeads: { pr: string; head: string }[]
  wait?: boolean
  maxWait?: number
  notMain?: string
  repo: string
  method: string
  threadsCmd: string
  checkTimeout: string
  missingTimeout: string
  // 머지 전 검사 --wait 가 믿는 봇의 리뷰를 기다리는 한도(분). 머지 큐는 받지만 쓰지 않는다
  reviewTimeout: string
  required: string[]
  allowFail: string[]
  upToDate: boolean
  upToDateWhen: string
  sharedPaths: string
  // --shared-group 의 값(이름=정규식) 그대로. 판정 때 core/overlap.ts 의 parseSharedGroup 으로 읽는다
  sharedGroups: string[]
  unitPrefix: string
  unitGroups: string[]
  keepBranch: boolean
  sweep: boolean
  sweepArgs: string[]
  overlap: boolean
  verifyWhen: string
  docsGlob: string
  updateDocs: boolean
  continueOnHold: boolean
  pollMinSec: string
  pollMaxSec: string
  ciExpectedSec: string
  copyDir: string
  lastOfTask: string[]
  chains: string[][]
  items: string[]
  // items 의 PR 을 임시 브랜치에 합쳐 한 번의 CI 로 머지한다(--batch). 이 칸이 없으면 PR 마다 따로 머지한다
  batch?: boolean
  // 이어 갈 묶음의 id(--batch-resume)
  batchResume?: string
}

// HEAD 의 체크 가운데 롤업에 있는 것(counted)과 롤업에 없던 것(extra). retryAt(ms) 전에는 폴링에서 롤업을 다시 읽지 않는다.
// 막는 쪽으로만 쓴다. 이 값으로 체크를 빼고 통과시키지 않는다
export type RestProof = { head: string; counted: Set<string>; extra: Set<string>; retryAt: number }

// 앞지르기에 걸린 까닭. update 는 base 최신화, docs 는 문서 PR 의 갱신, clash 는 앞 PR 과의 겹침이다
type BlockedBy = "update" | "docs" | "clash"
// 그때의 base SHA, 그 PR 앞에 있던 큐의 PR 번호와 그때 읽은 PR
export type BlockedUntil = { by: BlockedBy; sha: string; ahead: string; pr: Pr }

// PR 하나를 처리하는 동안 쓰는 값
export type Pr = {
  n: string
  ph: string
  branch: string
  cross: boolean
  apiHost: string
  owner: string
  repo: string
  base: string
  beforeHead: string | null
  // 머지 전 명령(before-merge 핸들러나 `PR:명령`)을 실제로 낸 HEAD. 둘 다 없는 PR 은 null 이다
  commandHead: string | null
  judgments: number
  judgedBase: string | null
  // --up-to-date-when risky 가 최신화하지 않아도 된다고 정했다. 머지 직전에 라벨과 파일을 다시 본다
  riskSkipped: boolean
  // before-merge 의 합치기 요청으로 큐가 합친 HEAD. 이 HEAD 의 체크 대기는 체크가 없어도 멈추지 않고 붙기를 기다린다
  hookMergedHead: string | null
  // 차례의 최신화나 검사 중 GitHub 의 기준 브랜치 합치기로 바뀐 HEAD(steps/update.ts, steps/merge.ts 의 followBaseMerge). 이 HEAD 의 체크 대기도 체크가 붙기를 기다린다
  followedHead: string | null
  // 계약 합치기로 큐가 직접 push 한 HEAD. 한도를 기다리는 사이 HEAD 가 이것으로 바뀌었으면 큐가 바꾼 것이다
  pushedHead: string | null
  // 위처럼 새 HEAD 로 검사를 이어 간 횟수
  followed: number
  ov: string[]
  title: string | null
  author: string | null
  draft: boolean
  // --allow-local 로 넘긴 로컬 변경의 기록 줄(LOCAL-WORK-ACK). 넘긴 것이 없으면 null
  localAck: string | null
  // 기준 브랜치와 겹쳤지만 앞 독립 검증을 이어 쓴 이유(queue.verification_carry_over). 이어 쓰지 않았으면 null
  carried: string | null
  url: string
}

export class StepState {
  o: Options
  readonly caller = process.cwd()
  // 정리를 부를 base. 머지한 PR 과 이미 MERGED 인 PR 의 base 만 든다
  sweepBases = new Set<string>()
  // [번호, code|docs]. after-queue 입력을 만들 때 읽는다
  merged: [string, "code" | "docs"][] = []
  // 머지한 PR 번호에서 그 PR 의 base 로. after-queue 를 base 마다 낸다. base 브랜치가 머지되고 없어지면 그 브랜치를 머지한 base 로 바꾼다
  mergedBases = new Map<string, string>()
  // 큐를 끝내라고 받은 신호. 받은 자리에서 바로 적는다(merge_queue.ts 의 finishActiveQueue)
  stopped: NodeJS.Signals | null = null
  held: string[] = []
  // 충돌로 뺀 PR. held 에도 든다
  conflicted: string[] = []
  copy = ""
  afterFailed = false
  // after-merge 가 실패하거나 시간을 넘겼다. 모두 머지했으면 종료 코드 3 이다
  notifyFailed = false
  // 주 checkout 이 아니라 --repo 로 옮겨 간 작업 디렉터리다. 이벤트의 repo 와 핸들러 위치는 fire 가 이것으로 정한다
  repoDir = ""
  queueLock: StateFile | null = null
  queueLockToken = ""
  // 이 큐가 쥔 PR 실행권의 token(부모가 넘긴 것과 스스로 잡은 것). 보류로 뺀 PR 의 실행권을 놓는 데 쓴다(lib/queue/pr-claim.ts)
  claimTokens: string[] = []
  // 큐를 시작할 때 있던 핸들러 파일의 이벤트. 입력에 조회가 드는 이벤트(after-merge)와 검사를 켜는 이벤트(verify-merged)가 본다
  hooks = new Set<QueueEvent>()
  // 합친 사본 검사를 하는가. hooks/verify-merged.ts 가 있으면 한다
  verify = false
  // 호스트마다 「내 PR」 작성자 목록. null 은 정하지 못한 것이다
  authors = new Map<string, string[] | null>()
  realTmp = ""
  copyDir = ""
  ghRetries = 3
  ghRetrySeconds = 10
  pr: Pr | null = null
  requiredChecks: string[] = []
  allowNoChecks = false
  // 앞 독립 검증을 이어 쓰려고 기준 브랜치를 합친 HEAD. 겹친 변경은 이 HEAD 의 CI 만 확인하므로 체크가 없어도 되는 설정을 인정하지 않고 붙기를 기다린다.
  // Pr 은 미룸과 재판정에서 새로 만들어지므로 큐 실행 하나에 둔다
  carryHeads = new Set<string>()
  // 앞 독립 검증을 이어 쓰는 PR 번호. 기준 브랜치만 합친 HEAD 를 carryHeads 에 넣을지 정한다
  carrying = new Set<string>()
  // 이어 쓰는 설정을 켰는가. 처음 쓸 때 읽는다(steps/update.ts 의 carriedPass)
  carryOver: boolean | null = null
  // 설정의 리뷰 체크(queue.auto_review.review_checks). 한도로 실패했는지 볼 체크다. 비었으면 이름에 review 가 든 체크를 본다.
  // 처음 쓸 때 읽는다(steps/checks.ts 의 queueChecks)
  reviewChecks: string[] | null = null
  // 설정의 필수 체크 규칙(queue.required_rules)과 SKIPPED 차단(queue.block_skipped_required). 처음 쓸 때 읽는다(steps/checks.ts 의 queueChecks)
  requiredRules: RequiredRule[] | null = null
  blockSkippedRequired: boolean | null = null
  // 규칙이 이 HEAD 에 더한 필수 체크. HEAD 가 바뀌거나 캐시 없이 다시 읽을 때 새로 구한다
  ruleChecks: { head: string; names: string[] } | null = null
  // 차례 기록(lib/queue/queue-turn.ts)의 prs. 차례 PR 부터 큐 끝까지다
  remaining: number[] = []
  turnWarned = false
  // 처음 쓴 차례 기록. 다음부터는 저장소를 다시 찾지 않고 바로 쓴다
  turnPath: StateFile | null = null
  // 차례 기록의 held. 뺀 PR 과 이유다
  heldReasons: { pr: number; reason: string }[] = []
  // 차례 기록의 waiting. GitHub API 한도를 기다리는 동안만 채운다(steps/limit.ts)
  waiting: { pr: number; reason: string }[] = []
  // 한도를 끝까지 기다려도 풀리지 않아 PR 을 뺐다. 다음 PR 도 같은 한도에 걸리면 기다리지 않고 뺀다. 판정 하나가 한도 없이 끝나면 푼다
  limitGaveUp = false
  // processPr 의 방식. defer 는 첫 체크 대기와 update-branch 뒤 대기를 미루고, quick 은 기다리지 않고 바로 머지할 수 있을 때만 머지한다
  mode: Mode = "normal"
  // 차례 PR 을 앞지를 수 있는 뒤 PR 번호(steps/select.ts 의 candidates)
  candidates: string[] = []
  // 앞지르기를 시도했다가 머지 전 조건이나 체크 실패(checks)에 걸린 PR 과 그때의 HEAD. HEAD 가 같으면 제 차례까지 다시 시도하지 않는다(steps/checks.ts 의 notWorthTrying).
  // until 이 있으면 base 최신화나 앞 PR 과의 겹침에 걸린 것이다. base 나 앞 PR 목록이 바뀌면 다시 시도한다
  blocked = new Map<string, { head: string; why: string; checks: boolean; until?: BlockedUntil }>()
  // GitHub API 한도를 기다리기 전에 뒤 PR 을 먼저 보는 함수. 차례를 고르는 쪽(steps/select.ts)이 둔다. 앞지를 수 없는 차례면 null 이다
  whileLimited: ((n: string, files: string[]) => Promise<void>) | null = null
  // 차례 PR 이 한도에 걸린 동안 뒤 PR 을 보는 중이다. 이때는 머지 전 명령을 내지 않는다(steps/merge.ts 의 readyOnce)
  limitLook = false
  // 이 큐가 REST 로 읽을 저장소(steps/rest.ts). 정하지 못하면 null 이고 GraphQL 로 읽는다
  restRepo: { host: string; slug: string } | null | undefined = undefined
  // 이 큐의 REST 조회가 다른 서비스의 몫을 남기려고 쉰 까닭(steps/rest.ts). 대신 부른 GraphQL 도 답을 주지 못하면 pr.ts 의 field 와 checkRollup 이 던진다
  restHeld: GhRateLimit | undefined = undefined
  // PR 번호에서 REST 의 체크를 체크 롤업(GraphQL)과 맞춰 본 결과(steps/rest.ts 의 confirmed)
  restProof = new Map<string, RestProof>()
  // 첫 체크 대기에서 앞지를 PR 이 있는지 이미 본 차례 PR. 한 번만 본다(steps/checks.ts 의 deferFirstWait)
  firstDeferred = new Set<string>()
  // 독립 검증이나 로컬 변경 때문에 뺀 PR 번호와 그 이유 이름. 이 PR 뒤에서 건너뛴 묶음의 PR 도 보류 기록에 적는다(steps/select.ts)
  retryHeld = new Map<string, string>()
  // 앞지르기 중이면 미룬 차례 PR 이 바꾼 파일. quick 의 PR 이 이것과 겹치면 앞지르지 않는다
  against: { n: string; files: string[] } | null = null
  // 한도 앞지르기에서 머지하지 않고 지나온 앞 PR 이 바꾼 파일. 이것과 겹쳐도 앞지르지 않는다. files 가 null 이면 읽지 못한 것이다
  passedOver: { n: string; files: string[] | null }[] = []
  // 마지막 재판정에서만 CI 대기를 최대 5분으로 줄인다. 보통 차례의 대기 설정은 그대로다.
  rechecking = false
  recheckWaited = 0
  retryItems = new Set<string>()
  // PR 번호에서 before-merge 의 합치기 요청을 따른 횟수. Pr 은 미룸과 재판정에서 새로 만들어지므로 큐 실행 하나에 둔다
  hookUpdates = new Map<string, number>()
  // PR 번호에서 머지 전 명령(before-merge 핸들러와 `PR:명령`)을 끝까지 마친 HEAD 와 그때의 base. 한도 대기, 앞지르기, 재판정으로 Pr 을 새로 만들어도 같은 HEAD 에 다시 내지 않는다
  commandsDone = new Map<string, { head: string; base: string }>()
  gateWait: GateWait = { ci: 0, idle: 0, settle: 0, review: 0 }
  // 넘김 폴더(steps/join.ts). merge-with-finish 가 ORCH_QUEUE_JOIN_DIR 로 준다. 비면 넘김을 보지 않는다
  joinDir = ""
  // 이번 실행에서 결과를 적은 넘김(steps/join.ts 의 seenKey). 같은 넘김을 두 번 보지 않는다
  joinSeen = new Set<string>()
  // 시간이 지나야 풀리는 넘김을 다시 볼 단조 시각(performance.now 의 ms). 열쇠는 joinSeen 과 같다
  joinLater = new Map<string, number>()
  // 앞지르기에서 체크가 끝난 뒤 SETTLED_SEC 를 채우기를 본 PR. 열쇠는 PR 번호와 HEAD 다.
  // latest 는 마지막 체크가 끝난 시각(GitHub 가 적은 ms), until 은 다 채우는 단조 시각(performance.now 의 ms)이다
  settleWait = new Map<string, { latest: number; until: number }>()
  // 넘긴 PR 을 앞지르는 동안 상주 루프가 판정한 HEAD. 지금 HEAD 가 다르면 머지하지 않는다
  expectHead: string | null = null
  // 앞지르는 넘긴 PR 이 직접 건 큐의 것이다. 여기서 머지하지 못해도 그 큐가 제 차례에 다시 판정한다(steps/gate.ts 의 judgedAgain)
  joinReturns = false

  constructor(opts: Options) {
    this.o = opts
  }

  // 묶음(steps/batch.ts)을 처리하는 동안의 묶음 PR 번호(열기 전에는 null)와 차례 기록에 대신 적을 구성 PR 번호. 묶음을 처리하지 않으면 null 이다.
  // prs 는 그 묶음 PR 에 든 구성 PR 이다. 묶음 PR 을 연 뒤에만 둔다
  batching: { pull: number | null; pr: number; prs?: number[] } | null = null
  // 래퍼가 PR 마다 띄운 마무리의 인자(lib/queue/batch-entry.ts 의 BATCH_FINISH_ENV). 묶음 기록에 적는다
  finishArgs = new Map<number, string[]>()

  // PR 마다 처음 확인한 HEAD. 큐를 걸 때나 처음 판정할 때 적고, 기준 브랜치만 합친 새 HEAD 로만 옮긴다(steps/read-head.ts)
  readHeads = new Map<string, string>()
  // 큐를 걸 때 HEAD 를 읽지 못한 PR 과 이유. 그 뒤 올라온 커밋을 가려낼 수 없어 보류한다
  unreadableHeads = new Map<string, string>()

  // 기준 브랜치만 합친 새 HEAD 를 적는다. 앞 독립 검증을 이어 쓰는 PR 이면 이 HEAD 의 CI 를 꼭 기다린다
  followHead(n: string, head: string): void {
    this.readHeads.set(n, head)
    if (this.carrying.has(n)) this.carryHeads.add(head)
  }

  get p(): Pr {
    if (!this.pr) throw new Error("처리 중인 PR 이 없다")
    return this.pr
  }
}

export type StepContext = {
  script: string
  here: string
  sleepScale: number
  waitLeft?: () => number
  slept?: (seconds: number) => void
  // API 한도를 기다린 뒤에 부른다(steps/limit.ts). 길게는 한 시간이라 그 전에 읽은 값은 낡았을 수 있다
  limited?: () => void
  // 한도가 풀린 뒤 더 기다릴 시간(ms). 테스트가 준다. 없으면 steps/runtime.ts 의 resumeDelay 가 정한다
  resumeSpread?: () => number
  recordWait?: () => (() => void) | undefined
  checkProgress?: string
  // 마지막으로 알린 한도 늦추기 배수(steps/runtime.ts 의 slowedPoll). 바뀔 때만 GH-SLOWDOWN 줄을 낸다
  slowdown?: number
}
// 단계는 최종 상태 조각과 결과를 함께 돌려준다. 신호 정리가 읽는 진행 상태는 같은 객체에 즉시 반영한다.
export type StepResult<T extends object = {}> = T & { changes: Partial<StepState> }

export type SelectionResult = StepResult<{ kind: "config"; error: ConfigError } | { kind: "held" } | { kind: "done" }>

export type GateReason = Pick<Reason, "kind" | "stage" | "text" | "next">
