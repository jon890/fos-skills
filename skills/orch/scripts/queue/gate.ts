// 사용법: orch queue gate PR [--wait] [--max-wait SEC] [--repo DIR]
//
// 머지 큐가 머지 전에 보는 조건을 머지 없이 한 번 돌려 본다. worker 는 「준비됨」 을 보내기 전에 이 명령이 통과해야 한다.
// 조건은 머지 큐와 같은 조건 표(core/merge-readiness.ts)가 판정한다. 규칙을 두 곳에 두지 않는다.
// Draft 와 Draft 의 리뷰 미완료, 통과하지 못한 독립 검증은 머지만 막는다(`HOLD <이유>`).
//   1. 체크가 나타났고, 필수 체크가 빠짐없이 끝났으며 실패가 없다. --wait 를 주면 체크가 나타나 끝날 때까지 기다린다.
//      CI 가 없는 저장소는 queue.allow_no_checks 로 빈 체크 목록을 허용할 수 있다.
//      묶기(queue.batch)를 켠 저장소의 Draft 는 체크가 없거나 필수 체크가 나타나지 않았거나 건너뛰었어도 `HOLD <이유>` 로만 알린다.
//      Draft 인 동안 CI 가 돌지 않는 저장소에서도 worker 가 준비됨을 보고할 수 있게 하려는 것이다. 실패한 체크는 그대로 막는다.
//   2. 미해결 리뷰 스레드가 없다
//   3. base 와 충돌하지 않는다(mergeable 이 MERGEABLE)
//   4. queue.auto_review 에 trusted_bots 나 review_checks 가 있으면 지금 HEAD 의 봇 영수증이나 리뷰 체크 success 가 있다(core/auto-merge.ts 의 judgeReview)
//      둘 다 없으면 리뷰 영수증 검사를 건너뛴다고 stderr 로 알린다. 통과 여부에는 영향이 없다.
//      그때 이 PR 에 리뷰한 봇과 코디네이터가 넣을 설정 명령도 함께 낸다(lib/review/review-request.ts 의 autoReviewHintLines).
//      봇 리뷰 요청을 건너뛰면 `REVIEW-REQUEST-SKIP #<PR> <까닭>` 을 까닭이 바뀔 때만 한 줄 낸다(steps/review.ts).
//      리뷰 체크(review_checks 의 체크, 설정이 없으면 이름에 review 가 든 체크)가 리뷰 계정의 사용 한도로 실패했으면
//      (그 실행의 요약이나 job 로그에 core/merge-readiness.ts 의 REVIEW_QUOTA_PHRASES 문구가 있다)
//      1 과 4 에서 막는 실패로 세지 않고 `자동 리뷰 한도, 코디네이터 리뷰로 대신: <체크>` 알림 줄을 낸다.
//      새 HEAD 에 리뷰 상태가 없으면 같은 PR 의 최근 커밋에서 아직 유효한 한도인지 확인한다. 머지 큐는 지금 HEAD 의 코디네이터 확인 댓글도 본다.
//   5. 설정에 queue.integration_tests 가 있으면 바뀐 모듈마다 통합 테스트 통과 기록이 지금 HEAD 에 있거나 생략 이유가 있다(core/integration-evidence.ts)
//   6. 공개 저장소면 PR 본문과 댓글·리뷰에 비공개 낱말이 없다(steps/private-words.ts). 걸리면 위치만 낸다
//   7. 기준 브랜치에 없는 계획 폴더를 추가하지 않았다
//   8. 이 PC 에서 PR 브랜치를 연 워크트리에 PR 에 없는 커밋이나 커밋하지 않은 추적 파일이 없다(lib/pr/local-work.ts)
// PR 본문의 기능 완료 근거 블록은 보지 않는다(사용자 결정 2026-11-24).
// 걸린 이유는 첫 이유에서 멈추지 않고 모두 낸다. base 최신화, 겹침 판정, 합친 사본 검사, before-merge 이벤트는 머지 큐만 한다.
//
// 옵션은 머지 큐와 같은 이름과 뜻이다(--repo, --required, --required-check, --allow-fail, --allow-fail-check, --threads-cmd).
// --declined-bot PR번호:지적ID:RunID:질문ID  코디네이터가 반영하지 않기로 답한 봇 지적 하나를 지정한다. 여러 번 줄 수 있다.
// --review-cap-ack <이유>  재리뷰 회차가 상한에 닿았거나 넘었을 때 상한 판정과 지금 HEAD 영수증 요구를 건너뛴다. 봇의 미해결 스레드는 그대로 막는다. 빈 이유는 사용법 오류다.
// --allow-local PR번호:상태값:이유  코디네이터가 확인한 로컬 변경 하나를 넘긴다. 상태값은 막은 줄에 나온다. 로컬이 더 바뀌면 다시 막는다. worker 와 상주 루프는 쓸 수 없다.
// 명령줄에 없는 옵션은 머지 큐(merge-with-finish.ts)와 같은 길로 설정 파일의 queue 절(queue.required 등)에서 채운다. 명령줄에 준 옵션이 우선한다.
// --wait 는 머지 큐와 같은 --check-timeout, --missing-timeout, --poll-min-sec, --poll-max-sec 를 쓴다.
//   체크가 끝난 뒤 queue.auto_review.trusted_bots 가 있고 남은 이유가 봇 리뷰뿐이면 봇 리뷰도 기다린다(아래 「봇 리뷰 대기」).
// --max-wait SEC       한 실행의 전체 대기 한도(초). 기본 540.
// --no-review-request  --wait 가 리뷰 요청 댓글을 게시하지 않고 결과를 기다린다. 기본은 설정에 따라 댓글을 게시한다.
// --review-timeout MIN  --wait 가 봇 리뷰를 기다리는 한도(분). 기본 20, 0 이면 기다리지 않는다.
//                       Codex 리뷰가 보통 10분 안에 끝나고, 길어도 상한 안에 끝나지 않으면 GATE-PENDING 으로 넘긴다
// 기다리기 전에 이미 충돌한 PR 을 만나면 충돌 파일을 내고 멈춘다. 기다리는 동안 PR 이 머지되면 GATE-MERGED 다.
// 앞 HEAD 에 기준 브랜치를 합친 새 HEAD 는 새 체크와 리뷰를 기다린다. 그 밖의 HEAD 변경은 GATE-FAIL 이다.
// GitHub API 한도에 걸리면 GATE-PENDING 과 초기화 시각을 낸다. --wait 는 전체 한도 안에서 초기화 뒤 다시 조회한다.
// GitHub 에 연결하지 못하면 GATE-PENDING 과 재실행 안내를 낸다. --wait 는 전체 한도 안에서 조회를 다시 시도한다.
//
// 봇 리뷰 대기(--wait):
//   걸린 이유가 모두 리뷰 조건(kind review)이고 그 가운데 하나라도 아래면 기다린다. 다른 이유가 함께 있으면 바로 GATE-FAIL 이다.
//     - 지금 HEAD 의 봇 영수증도 리뷰 체크 success 도 없다(봇이 아직 리뷰를 시작하지 않았을 수 있다)
//     - 믿는 봇이 지금 HEAD 를 리뷰하는 중이다. 요약 댓글의 codex-review-state 가 그 HEAD 를 진행 중으로 적었거나, 대기 중인 리뷰가 있거나,
//       봇이 PR 본문에 👀 를 달았고 그 HEAD 의 영수증도 끝난 리뷰 상태도 없다(lib/review/review-bot.ts 의 botReviewInProgress)
//     - 막는 지적이 모두 PR 커밋 순서로 지금 HEAD 보다 앞 커밋에 묶였고, 지적을 남긴 봇의 HEAD 영수증이 아직 없다.
//       지적을 고친 커밋을 push 한 직후라 봇이 재리뷰를 시작하지 않았을 수 있다(lib/review/review-bot.ts 의 botRereviewAwaited).
//       커밋 순서로만 보고, HEAD 에 묶이거나 커밋·순서를 모르는 막는 지적이 있으면 기다리지 않는다
//     - 지금 HEAD 에 요청한 믿는 봇의 리뷰 결과가 아직 없다.
//   P1·P2 판정은 바꾸지 않는다. 리뷰가 끝나 지금 HEAD 에 P1 지적이 남았거나 P2 스레드가 미해결이면 GATE-FAIL 이다.
//   P0·P1·P2 지적을 고친 커밋은 문서만 바꾼 PR 과 loop none PR 에서도 재리뷰를 기다린다.
//   고친 커밋의 재리뷰는 대기 전에 요청한다. 그 밖의 봇 리뷰는 queue.auto_review.gate_request_after_sec(기본 360초)까지 시작 표시가 없으면 요청한다.
//   같은 HEAD 에는 request_comment 를 한 번만 단다.
//   영수증이 가리키는 서로 다른 커밋이 max_rounds(기본 5, 첫 리뷰 포함)에 닿으면 재요청하지 않고 REVIEW-CAP 을 남긴다.
//   회차가 상한을 넘으면 지적 여부와 관계없이 사람 판단 필요로 GATE-FAIL 이고 REVIEW-CAP-EXCEEDED 를 남긴다.
//   상한과 같고 마지막 회차에 새 지적이 있으면 사람 판단 필요로 GATE-FAIL 이다. 새 지적이 없으면 앞 영수증 인정을 그대로 둔다.
//   상한에 닿았고 고친 커밋의 새 영수증이 필요하면 대기 없이 코디네이터 판단 필요로 GATE-FAIL 이다.
//   --review-cap-ack 의 이유는 상한에 닿았거나 넘었을 때만 쓰인다. 상한 전 회차에서는 아무것도 건너뛰지 않는다. 이유는 비울 수 없다.
//   기다리는 동안 1분마다 `REVIEW-WAIT <PR> <분>분째 봇 리뷰를 기다린다(<이유>)` 를 낸다
// 리뷰 워크플로 대기(--wait):
//   queue.auto_review.review_workflows 가 있으면 체크와 봇 리뷰를 보기 전에 그 워크플로의 이 PR 실행이 끝나기를 기다린다
//   (같은 PR 의 실행은 lib/review/review-runs.ts 머리 주석). 리뷰 체크만 두고 믿는 봇이 없는 저장소에서 `/review` 로 다시 돌린 리뷰가
//   커밋 상태를 pending 으로 바꾸기 전에 옛 error 를 보고 GATE-FAIL 로 끝나지 않게 하려는 것이다.
//   대기 한도는 --review-timeout 이고 봇 리뷰 대기와 같은 시간을 나눠 쓴다. 한도 안에 끝나지 않으면 GATE-PENDING 이다.
//   기다리는 동안 1분마다 `REVIEW-WAIT <PR> <분>분째 리뷰 워크플로를 기다린다(<워크플로> 실행 <id>)` 를 낸다.
//   실행을 읽지 못하면 경고만 내고 기다리지 않는다. 통과 판정은 그대로 리뷰 체크 success 를 요구한다
// 머지 큐 전용 옵션을 주어도 받지만 쓰지 않는다. PR 은 하나만 받고 `PR:명령` 꼴은 받지 않는다.
//
// 출력(판정 줄은 `orch --full` 이어도 그대로다):
//   GATE-OK <PR>
//                 조건은 core/auto-merge.ts 머리 주석의 「judgeReview」 가 소유한다. GATE-FAIL 일 때는 내지 않는다
//   통합 테스트 생략 <모듈>: <이유>
//                 판정 줄과 이유 줄 뒤에 붙는다. PR 본문이 이유를 적어 통합 테스트 기록 없이 넘긴 모듈이다. 판정에는 넣지 않는다
//   자동 리뷰 한도, 코디네이터 리뷰로 대신: <체크>
//                 같은 자리에 붙는다. 한도로 실패한 리뷰 체크다. 코디네이터가 diff 를 직접 읽는다
//   HOLD <이유>     Draft, Draft 의 리뷰 대기, 묶기를 켠 저장소의 Draft 에서 돌지 않은 CI, 통과하지 못한 독립 검증을 한 줄씩 낸다. 보류는 gate 종료 코드에 넣지 않는다
//   GATE-MERGED <머지 커밋>
//                 이미 머지된 PR 의 판정을 마친다
//   GATE-FAIL <PR>
//     <이유>        걸린 이유를 한 줄씩. PR 이 닫혔거나 권한 부족 등으로 조회가 거절됐어도 GATE-FAIL 이다
//   GATE-PENDING <PR>
//     <이유>        전체 대기나 봇 리뷰 대기 한도에 도달했거나 GitHub 연결 실패 또는 API 한도 초과가 발생했다.
//                 같은 명령을 전경으로 다시 실행한다. 전체 한도에서 멈췄다면 같은 HEAD 의 대기를 이어 간다.
// --help, -h 는 인자 어디에 있든 도움말만 내고 0 으로 끝난다. 옵션의 값 자리도 같다(orch queue merge 와 같은 규칙).
// 종료 코드: 0 통과 또는 머지 완료, 1 걸림(조회 실패 포함), 2 사용법 오류(설정 파일 오류 포함), 3 대기 중(GATE-PENDING)
// PR 을 열거나 고쳐 push 한 턴에서 --wait 로 검사한다. GATE-OK 뒤 orch worker report --ready 로 알린다.
// HOLD 가 있으면 이유를 --body 로 덧붙인다. GATE-FAIL 이면 출력된 조건을 해결한 뒤 다시 검사한다. GATE-PENDING 이면 다시 기다린다.
//
// MERGE_QUEUE_GH_RETRIES, MERGE_QUEUE_GH_RETRY_SECONDS, MERGE_QUEUE_SLEEP_SCALE 는 머지 큐와 같다.

import { createHash } from "node:crypto"
import { existsSync, realpathSync, rmSync } from "node:fs"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { autoMergeConfig } from "../core/auto-merge.ts"
import { allowNoChecksOf, batchOf } from "../core/queue-settings.ts"
import { ConfigError, loadConfig } from "../lib/config.ts"
import { GhOffline, GhRateLimit, rateLimitReset, withGhRetryableErrors } from "../lib/github/gh.ts"
import { repoArgProblem } from "../lib/git.ts"
import { withOwnerLock } from "../lib/owner-lock.ts"
import { savedText, saveText } from "../lib/fs.ts"
import { stateFile, type StateFile } from "../lib/state-layout.ts"
import type { run } from "../lib/proc.ts"
import { RunDeadline, withRun, withRunDeadline } from "../lib/proc.ts"
import { queuePollSeconds } from "../lib/github/gh-budget.ts"
import { queueDefaults } from "../lib/queue/queue-defaults.ts"
import { QUEUE_VALUE_OPTIONS } from "../core/queue-options.ts"
import { renderHelp } from "../lib/help/format.ts"
import { withNext } from "../lib/help/next.ts"
import { GATE, gateNext } from "../lib/help/queue.ts"
import { defaultThreadsCmd } from "../lib/pr/merge-readiness.ts"
import { inspectProtection, inspectionLine, type Inspection } from "../lib/pr/inspection.ts"
import { autoReviewHint } from "../lib/review/review-request.ts"
import { activeReviewRuns } from "../lib/review/review-runs.ts"
import { allowLocalProblem } from "../lib/pr/local-work.ts"
import { recordGateWait } from "../lib/queue/gate-activity.ts"
import type { ReviewWaitResult } from "./steps/review.ts"
import { DEFAULT_MAX_WAIT, waitReview } from "./steps/review.ts"
import { WAIT_NOTE_SEC, waitChecks } from "./steps/checks.ts"
import type { Judged } from "./steps/checks.ts"
import { gateConflict, gateReasons, loadPr } from "./steps/gate.ts"
import type { GateReason, StepContext } from "./steps/model.ts"
import { parseGateCheckpoint, type GateCheckpoint } from "./steps/gate-waits.schema.ts"
import { CheckPending, CheckStop, HeadChanged, Stop, StepState, Usage } from "./steps/model.ts"
import { DECLINED_BOT_OPTION, parseArgs } from "./steps/options.ts"
import { followedBaseMerge, gatePr } from "./steps/pr.ts"
import type { GatePr } from "./steps/pr.ts"
import { log, nap, resumeDelay, slowedPoll, stop } from "./steps/runtime.ts"
import { readQueueEnv } from "./steps/setup.ts"

const SCRIPT = fileURLToPath(import.meta.url)
const NO_REVIEW_REQUEST = "--no-review-request"

// gate 전용 플래그만 뺀다. --review-cap-ack 등 다른 옵션의 값은 그대로 공통 파서에 넘긴다.
function gateArgs(argv: string[]): { args: string[]; requestReview: boolean } {
  const args: string[] = []
  let requestReview = true
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === NO_REVIEW_REQUEST) {
      requestReview = false
      continue
    }
    args.push(arg)
    if (i + 1 < argv.length && (QUEUE_VALUE_OPTIONS.includes(arg) || arg === DECLINED_BOT_OPTION || arg === "--not-main" || arg === "--max-wait")) args.push(argv[++i])
  }
  return { args, requestReview }
}

function print(lines: string[]): void {
  process.stdout.write(`${lines.join("\n")}\n`)
}

// 판정 줄과 이유 줄. 이유가 없으면 통과다.
// notes(통합 테스트 생략 줄)는 판정과 상관없이 그 뒤에 붙는다. pending 이 있으면 GATE-PENDING 이다
export function gateLines(n: string, reasons: GateReason[], notes: string[] = [], pending?: string): string[] {
  const ready = reasons.filter((r) => r.stage === "ready")
  const holds = reasons.filter((r) => r.stage === "merge")
  const result = pending ? [`GATE-PENDING ${n}`, `  ${pending}`, ...ready.map((r) => `  ${r.text}`)] : ready.length === 0 ? [`GATE-OK ${n}`] : [`GATE-FAIL ${n}`, ...ready.map((r) => `  ${r.text}`)]
  return [...result, ...notes, ...holds.map((r) => withNext(`HOLD ${r.text}`, r.next ?? null))]
}

type GateResult = ReviewWaitResult & { merged?: string }

class GateMerged extends Error {}

function merged(n: string, sha: string | undefined): never {
  if (!sha || !/^[a-f0-9]{40}$/.test(sha)) stop(`${n} 머지 커밋 조회 실패`)
  throw new GateMerged(sha)
}

// 없거나 JSON 이 아니거나 형식이 틀리면 null 이다. 그 밖의 읽기 오류는 던진다
function readCheckpoint(file: StateFile): GateCheckpoint | null {
  try {
    return parseGateCheckpoint(JSON.parse(savedText(file) ?? "null"))
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  return null
}

function checkpointFile(state: StepState): StateFile {
  const { apiHost, owner, repo, n } = state.p
  const decisions = state.o.declinedBot.filter((decision) => decision.pr === n)
  const hash = createHash("sha256").update(`${apiHost}/${owner}/${repo}/${n}`)
  if (decisions.length > 0) hash.update(JSON.stringify(decisions))
  const key = hash.digest("hex")
  return stateFile(state.repoDir, "gate-waits", `${key}.json`)
}

function saveCheckpoint(state: StepState, file: StateFile, before: GateCheckpoint | null, resume: boolean): void {
  if (!resume && !before) return
  withOwnerLock(file.beside(".lock"), () => {
    // 다른 실행이 먼저 기록했으면 그 기록을 보존한다.
    if (JSON.stringify(readCheckpoint(file)) !== JSON.stringify(before)) return
    if (resume) {
      const saved: GateCheckpoint = { head: state.p.ph, waited: state.gateWait }
      saveText(file, JSON.stringify(saved))
    } else {
      file.read((path) => rmSync(path, { force: true }))
    }
  })
}

function waitLimit(state: StepState): string {
  return `한 번의 전체 대기 한도(${state.o.maxWait ?? DEFAULT_MAX_WAIT}초)에 도달했다. 같은 명령을 전경으로 다시 실행한다`
}

// 머리 주석의 「리뷰 워크플로 대기」. 실행이 없거나 끝나면 null, 한도에 걸리면 pending 결과다
async function waitReviewRuns(stepContext: StepContext, state: StepState, remember: (progress: GateResult) => void): Promise<GateResult | null> {
  const workflows = Object.values(autoMergeConfig(loadConfig(state.repoDir)).review?.workflows ?? {})
  const limit = Number(state.o.reviewTimeout) * 60
  if (workflows.length === 0 || limit === 0) return null
  const p = state.p
  let waited = state.gateWait.review
  let attempt = 0
  let notes = Math.floor(waited / WAIT_NOTE_SEC)
  for (;;) {
    const { runs, errors } = activeReviewRuns(state.repoDir, { host: p.apiHost, slug: `${p.owner}/${p.repo}` }, p.ph, p.title, workflows)
    for (const error of errors) process.stderr.write(`경고: #${p.n} 리뷰 워크플로 실행을 읽지 못해 기다리지 않는다: ${error}\n`)
    if (runs.length === 0) return null
    const what = runs.map((run) => `${run.workflow} 실행 ${run.id ?? "?"} ${run.status}`).join(", ")
    const reasons: GateReason[] = [{ kind: "review", stage: "ready", text: `리뷰 워크플로가 아직 돈다(${what})` }]
    remember({ reasons, notes: [], pending: waitLimit(state), resume: true })
    if (waited >= limit) return { reasons, notes: [], pending: `리뷰 워크플로를 ${state.o.reviewTimeout}분 기다렸지만 끝나지 않았다` }
    const left = stepContext.waitLeft?.() ?? Infinity
    if (left === 0) return { reasons, notes: [], pending: waitLimit(state), resume: true }
    const seconds = Math.min(slowedPoll(stepContext, state.repoDir, queuePollSeconds(attempt++, Number(state.o.pollMinSec), Number(state.o.pollMaxSec))), limit - waited, left)
    await nap(stepContext, seconds)
    waited += seconds
    state.gateWait.review = waited
    await waitingPr(stepContext, state)
    if (Math.floor(waited / WAIT_NOTE_SEC) > notes) {
      notes = Math.floor(waited / WAIT_NOTE_SEC)
      log(`REVIEW-WAIT ${p.n} ${Math.floor(waited / 60)}분째 리뷰 워크플로를 기다린다(${what})`)
    }
  }
}

async function gate(stepContext: StepContext, state: StepState, n: string, requestReview: boolean): Promise<GateResult> {
  let file: StateFile | undefined
  let prior: GateCheckpoint | null = null
  let last: GateResult | undefined
  const remember = (progress: GateResult) => {
    last = progress
  }
  const inspect = async (): Promise<GateResult> => {
    // 대기를 시작하기 직전에 읽은 PR. 대기의 첫 확인이 한 번만 쓴다. 다시 시도하면 비어 있어 새로 읽는다
    let current: GatePr | undefined
    if (!file) {
      current = await gatePr(stepContext, state, n)
      if (current.state === "MERGED") merged(n, current.mergeCommit?.oid)
      await loadPr(stepContext, state, n, current)
      if (autoMergeConfig(loadConfig(state.repoDir)).review === null) {
        const p = state.p
        for (const line of autoReviewHint(state.repoDir, { host: p.apiHost, slug: `${p.owner}/${p.repo}`, number: p.n }, p.ph)) process.stderr.write(`${line}\n`)
      }
      if (!state.o.wait) return await gateReasons(stepContext, state, "all")
      file = checkpointFile(state)
      prior = readCheckpoint(file)
      if (prior?.head === state.p.ph) state.gateWait = { ...prior.waited }
    }
    for (;;) {
      try {
        stepContext.recordWait = () => recordGateWait(state.repoDir, n, process.env.ORCA_TERMINAL_HANDLE || "")
        try {
          return await waitGate(stepContext, state, remember, requestReview, current)
        } finally {
          delete stepContext.recordWait
        }
      } catch (error) {
        if (!(error instanceof HeadChanged)) throw error
        current = await gatePr(stepContext, state, n)
        if (current.state === "MERGED") merged(n, current.mergeCommit?.oid)
        if (current.state !== "OPEN" || !followedBaseMerge(state, current)) throw error
        log(`${n} 기준 브랜치를 합친 HEAD ${current.headRefOid.slice(0, 8)} 에서 검사를 이어 간다`)
        state.p.ph = current.headRefOid
        state.gateWait = { ci: 0, idle: 0, settle: 0, review: 0 }
        stepContext.checkProgress = undefined
        last = undefined
      }
    }
  }
  const inspectWithRetry = async (): Promise<GateResult> => {
    let networkRetries = 0
    let rateLimitRetries = 0
    for (;;) {
      try {
        return await withGhRetryableErrors(inspect)
      } catch (error) {
        if (error instanceof GateMerged) return { reasons: [], notes: [], merged: error.message }
        if (error instanceof GhOffline) {
          const pending = "GitHub 에 연결하지 못했다. 같은 명령을 전경으로 다시 실행한다"
          last = { reasons: [], notes: [], pending, resume: Boolean(file) }
          const seconds = queuePollSeconds(networkRetries++, Number(state.o.pollMinSec), Number(state.o.pollMaxSec))
          if (!state.o.wait || seconds >= (stepContext.waitLeft?.() ?? 0)) return last
          process.stderr.write(`NETWORK-WAIT ${n} GitHub 에 연결하지 못했다. ${seconds}초 뒤 다시 조회한다\n`)
          await nap(stepContext, seconds)
          continue
        }
        if (!(error instanceof GhRateLimit)) throw error
        const now = Date.now()
        let reset: number | undefined
        try {
          reset = rateLimitReset(error, state.repoDir, now)
        } catch (probeError) {
          if (!(probeError instanceof RunDeadline)) throw probeError
        }
        const retryAt = reset ?? now + Math.min(60 * 2 ** rateLimitRetries, 900) * 1000
        rateLimitRetries++
        const when = new Date(retryAt).toISOString()
        const pending = reset ? `GitHub API 한도 초과. 초기화 시각 ${when}` : `GitHub API 한도 초과. 초기화 시각을 읽지 못했다. ${when} 이후 다시 시도한다`
        last = { reasons: [], notes: [], pending, resume: Boolean(file) }
        const seconds = Math.max(1, Math.ceil((retryAt - Date.now()) / 1000))
        if (!state.o.wait || seconds >= (stepContext.waitLeft?.() ?? 0)) return last
        process.stderr.write(`API-WAIT ${n} ${pending}\n`)
        // 같은 한도를 기다린 다른 검사와 한꺼번에 다시 묻지 않게 흩는다. 남은 대기 시간을 넘기면 흩지 않는다
        const spread = reset === undefined ? 0 : resumeDelay(stepContext) / 1000
        await nap(stepContext, seconds + spread < (stepContext.waitLeft?.() ?? Infinity) ? seconds + spread : seconds)
      }
    }
  }
  try {
    let result: GateResult
    try {
      result = state.o.wait && stepContext.sleepScale === 1 ? await withRunDeadline(performance.now() + (stepContext.waitLeft?.() ?? 0) * 1000, inspectWithRetry) : await inspectWithRetry()
    } catch (error) {
      if (!(error instanceof RunDeadline)) throw error
      result = last ?? {
        reasons: [{ kind: "ci", stage: "ready", text: stepContext.checkProgress ?? "PR 과 체크 상태를 읽는 중이다" }],
        notes: [],
        pending: waitLimit(state),
        resume: true,
      }
    }
    if (file) saveCheckpoint(state, file, prior, result.resume === true)
    return result
  } catch (e) {
    if (!(e instanceof Stop)) throw e
    // 조회 실패와 HEAD 변경은 확인하지 못한 것이다. 통과로 보지 않고 이유로 낸다
    return { reasons: [{ kind: "lookup", stage: "ready", text: e.message.startsWith(`${n} `) ? e.message.slice(n.length + 1) : e.message }], notes: [] }
  }
}

async function waitingPr(stepContext: StepContext, state: StepState) {
  const { n, ph } = state.p
  const pr = await gatePr(stepContext, state, n)
  if (pr.state === "MERGED") merged(n, pr.mergeCommit?.oid)
  if (pr.state !== "OPEN") stop(`${n} state=${pr.state}`)
  if (!pr.headRefOid) stop(`${n} headRefOid 조회 실패`)
  if (pr.headRefOid !== ph) throw new HeadChanged(`${n} 검사 중 HEAD 가 바뀌었다 checked=${ph.slice(0, 8)} now=${pr.headRefOid.slice(0, 8)}`)
  return pr
}

// 묶기를 켠 저장소의 Draft 에서 체크 대기가 멈췄을 때 조건 표로 다시 판정한다. 대기는 건너뛴 필수 체크와 나타나지 않은 체크를 실패로 보고 멈추지만,
// 조건 표는 그것을 머지 단계의 이유(HOLD)로 낸다. 다른 체크가 아직 돌면 그 실패를 놓치지 않게 끝날 때까지 이어 기다린다.
async function waitDraftBatch(stepContext: StepContext, state: StepState, remember: (progress: GateResult) => void): Promise<GateResult> {
  const limit = Number(state.o.checkTimeout) * 60
  for (let attempt = 0; ;) {
    const { rest } = await waitingPr(stepContext, state)
    const readiness = await gateReasons(stepContext, state, "all", rest ? { pr: rest } : {})
    await waitingPr(stepContext, state)
    const blocking = readiness.reasons.filter((r) => r.stage === "ready" && r.kind !== "review")
    const running = blocking.length > 0 && blocking.every((r) => r.code === "ci-pending")
    if (!running || state.gateWait.ci >= limit) return readiness
    const pending: GateResult = { ...readiness, pending: waitLimit(state), resume: true }
    remember(pending)
    const left = stepContext.waitLeft?.() ?? 0
    if (left <= 0) return pending
    const seconds = Math.min(slowedPoll(stepContext, state.repoDir, queuePollSeconds(attempt++, Number(state.o.pollMinSec), Number(state.o.pollMaxSec))), limit - state.gateWait.ci, left)
    await nap(stepContext, seconds)
    state.gateWait.ci += seconds
  }
}

// current 는 부르는 쪽이 방금 읽은 PR 이다. 충돌이 없다고 답했으면 다시 읽지 않는다. 아직 계산하는 중이거나 충돌이면 다시 읽어 확인한다.
// 그 뒤에 바뀐 HEAD 와 상태는 체크를 읽은 뒤와 판정을 마친 뒤의 waitingPr 가 새로 읽어 찾는다
async function waitGate(stepContext: StepContext, state: StepState, remember: (progress: GateResult) => void, requestReview: boolean, current?: GatePr): Promise<GateResult> {
  if (current?.mergeable !== "MERGEABLE" && (await waitingPr(stepContext, state)).mergeable === "CONFLICTING") return { reasons: [gateConflict(state)], notes: [] }
  const running = state.p.draft ? null : await waitReviewRuns(stepContext, state, remember)
  if (running) return running
  let ci: GateReason | null = null
  let ciPending = false
  let checks: Judged = null
  try {
    checks = await waitChecks(stepContext, state)
  } catch (e) {
    if (!(e instanceof CheckStop || e instanceof CheckPending)) {
      // 머지 직후 체크가 사라졌으면 조회 실패보다 머지 상태를 앞세운다.
      if (e instanceof Stop && !(e instanceof HeadChanged)) await waitingPr(stepContext, state)
      throw e
    }
    ciPending = e instanceof CheckPending
    if (!ciPending && state.p.draft && batchOf(loadConfig(state.repoDir)) !== null) return await waitDraftBatch(stepContext, state, remember)
    ci = { kind: "ci", stage: "ready", text: e instanceof CheckStop ? e.reason : e.message }
    if (!ciPending) remember({ reasons: [ci], notes: [] })
  }
  const read = async () => {
    // 방금 읽은 PR 과 체크로 판정한다. 체크는 기다린 직후의 첫 판정에만 쓰고, 봇 리뷰를 기다린 뒤에는 다시 읽는다
    const { rest } = await waitingPr(stepContext, state)
    const rollup = checks?.rollup
    checks = null
    return await gateReasons(stepContext, state, ci ? "none" : "all", { ...(rest ? { pr: rest } : {}), ...(rollup ? { rollup } : {}) })
  }
  const readiness = await read()
  if (!ci) {
    const result = await waitReview(stepContext, state, readiness, read, { remember, waitLimit: waitLimit(state), requestReview })
    await waitingPr(stepContext, state)
    return result
  }
  await waitingPr(stepContext, state)
  const blocked = readiness.reasons.some((r) => r.stage === "ready" && r.kind !== "review")
  return { ...readiness, reasons: [ci, ...readiness.reasons], ...(ciPending && !blocked ? { pending: waitLimit(state), resume: true } : {}) }
}

export function main(argv: string[], runner?: typeof run, inspection?: Inspection): Promise<number> {
  return runner ? withRun(runner, () => mainImpl(argv, inspection)) : mainImpl(argv, inspection)
}

async function mainImpl(argv: string[], inspection?: Inspection): Promise<number> {
  const stepContext: StepContext = { script: SCRIPT, here: dirname(SCRIPT), sleepScale: 1 }
  if (argv.some((arg) => arg === "--help" || arg === "-h")) {
    print([renderHelp(GATE)])
    return 0
  }
  const { args, requestReview } = gateArgs(argv)
  let state: StepState
  let n: string
  try {
    const scale = process.env.MERGE_QUEUE_SLEEP_SCALE ?? "1"
    stepContext.sleepScale = Number(scale)
    if (!scale.trim() || !Number.isFinite(stepContext.sleepScale) || stepContext.sleepScale < 0) throw new Usage(`MERGE_QUEUE_SLEEP_SCALE 는 0 이상의 수다: ${scale}`)
    // 명령줄에 없는 옵션은 머지 큐와 같은 길로 설정 파일의 queue 절에서 채운다(lib/queue/queue-defaults.ts). 명령줄이 우선한다
    const repoAt = args.indexOf("--repo")
    const repoArg = repoAt >= 0 && repoAt + 1 < args.length ? args[repoAt + 1] : "."
    const repoPre = repoArgProblem(repoArg)
    if (repoPre) throw new Usage(repoPre)
    const config = loadConfig(repoArg)
    const opts = parseArgs([...queueDefaults(args, config), ...args], "gate")
    if (opts.items.length !== 1 || opts.items[0].includes(":")) throw new Usage("PR 번호를 하나만 준다(PR:명령 꼴은 받지 않는다)")
    n = opts.items[0]
    const repoProblem = repoArgProblem(opts.repo)
    if (repoProblem) throw new Usage(repoProblem)
    const localProblem = opts.allowLocal.length > 0 ? await allowLocalProblem(opts.repo) : null
    if (localProblem) throw new Usage(localProblem)
    state = new StepState(opts)
    state.allowNoChecks = allowNoChecksOf(config)
    try {
      process.chdir(opts.repo)
    } catch (e) {
      throw new Usage(`${opts.repo} 로 이동하지 못했다: ${(e as Error).message}`)
    }
    state.repoDir = process.cwd()
    readQueueEnv(stepContext, state)
    if (!inspection && autoMergeConfig(config).review === null) {
      process.stderr.write("경고: 리뷰 영수증 검사가 꺼져 있다. 검사하려면 queue.auto_review 에 trusted_bots 또는 review_checks 를 설정한다.\n")
    }
  } catch (e) {
    if (e instanceof ConfigError) {
      process.stderr.write(`${e.message}\n`)
      return 2
    }
    if (!(e instanceof Usage)) throw e
    process.stderr.write(`${e.message}\n${renderHelp(GATE)}\n`)
    return 2
  }
  try {
    if (inspection) {
      state.o.threadsCmd = defaultThreadsCmd(stepContext.here)
      const current = await gatePr(stepContext, state, n)
      if (current.state !== "OPEN") return 1
      await loadPr(stepContext, state, n, current)
      const p = state.p
      const pr = { number: Number(n), url: p.url, branch: p.branch, head: p.ph, draft: p.draft }
      const protection = inspectProtection(state.repoDir, pr)
      const result = await gateReasons(stepContext, state, "all")
      if (result.reasons.some((r) => r.kind === "conflict")) inspection.report(inspectionLine(pr, protection, gateConflict(state).text))
      inspection.report(inspectionLine(pr, protection, result.summary + " · 걸린 조건 " + (result.reasons.map((r) => r.kind).join(", ") || "없음")))
      return protection.status !== "꺼짐" || result.reasons.some((r) => r.stage === "ready") ? 1 : 0
    }
    if (state.o.wait) {
      const start = performance.now()
      let slept = 0
      const limit = state.o.maxWait ?? DEFAULT_MAX_WAIT
      stepContext.waitLeft = () => Math.max(0, limit - (stepContext.sleepScale === 1 ? (performance.now() - start) / 1000 : slept))
      stepContext.slept = (seconds) => {
        slept += seconds
      }
    }
    const { reasons, notes, pending, merged } = await gate(stepContext, state, n, requestReview)
    if (merged) {
      print([`GATE-MERGED ${merged}`])
      return 0
    }
    print(gateNext(gateLines(n, reasons, notes, pending)))
    if (pending) return 3
    return reasons.some((r) => r.stage === "ready") ? 1 : 0
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    process.stderr.write(`${e.message}\n`)
    return 2
  }
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (e) => {
      process.stderr.write(`${(e as Error)?.stack ?? String(e)}\n`)
      process.exitCode = 1
    },
  )
}
