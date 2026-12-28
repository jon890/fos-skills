// PR 조회, 이벤트 입력과 큐 차례 기록.

import { currentChecks, judgeChecks } from "../../core/checks.ts"
import type { FireContext } from "../../lib/coordinator/events.ts"
import { baseHead, fetchPrHead } from "../../lib/pr/conflicts.ts"
import { baseMergesOnly } from "../../lib/pr/feature-evidence.ts"
import { checkSnapshot, earlierReset, GhRateLimit } from "../../lib/github/gh.ts"
import { noteGhRead } from "../../lib/github/gh-caller.ts"
import type { CheckSnapshot } from "../../lib/github/gh.ts"
import { github, renderShape } from "../../lib/github/port.ts"
import type { RestPr } from "../../lib/github/rest-pr.ts"
import { TURN_PHASES, writeTurn, writeTurnAt } from "../../lib/queue/queue-turn.ts"
import type { QueueTurn } from "../../lib/queue/queue-turn.schema.ts"
import type { StepContext } from "./model.ts"
import { HeadChanged } from "./model.ts"
import type { StepState } from "./model.ts"
import { runArg } from "./options.ts"
import { restFields, restPr, restRollup } from "./rest.ts"
import { chomp, nap, stop } from "./runtime.ts"

// PR 하나의 필드. REST 로 먼저 읽고(steps/rest.ts), 읽지 못하면 gh pr view 로 읽는다. 둘 다 실패하면 ghRetries 번까지 다시 부르고, 그래도 실패하면 빈 문자열이다
export async function field(stepContext: StepContext, state: StepState, n: string, jsonField: string, jq: string): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    state.restHeld = undefined
    const byRest = restFields(state, n, jsonField)
    if (byRest) return chomp(renderShape(jq, byRest))
    const got = github().pulls.view(n, jsonField, { shape: jq })
    if (got.ok) return chomp(renderShape(jq, got.value))
    // 종료 코드 0 인데 꼴을 읽지 못한 출력은 옛 명령처럼 그대로 돌려준다
    if (got.failure.kind === "parse") return chomp(got.failure.stdout)
    if (attempt >= state.ghRetries) return unread(state) ?? ""
    await nap(stepContext, state.ghRetrySeconds)
  }
}

export type GatePr = {
  state: string
  headRefOid: string
  headRefName: string
  baseRefName: string
  mergeable: string
  mergeCommit?: { oid?: string } | null
  // REST 로 읽었으면 PR 의 나머지 칸도 같은 응답에 있다. loadPr 이 다시 읽지 않는다
  rest?: RestPr
}

// 대기 앞뒤로 상태와 HEAD 를 같은 응답에서 읽는다. 공유 캐시는 쓰지 않는다.
export async function gatePr(stepContext: StepContext, state: StepState, n: string): Promise<GatePr> {
  const rest = restPr(state, n)
  if (rest) return { ...rest, rest }
  const raw = await field(stepContext, state, n, "state,headRefOid,headRefName,baseRefName,mergeable,mergeCommit", ".")
  let pr: GatePr | undefined
  try {
    pr = JSON.parse(raw) as GatePr
  } catch {
    /* 조회 실패는 아래에서 처리한다 */
  }
  if (!pr?.state) stop(`${n} PR 상태 조회 실패`)
  return pr
}

// unknown 은 원격을 받지 못해 가려내지 못한 것이다. 읽지 않은 커밋이 있다는 뜻이 아니다
export type AddedKind = { kind: "base" } | { kind: "other" } | { kind: "unknown"; why: string }

// from 뒤에 들어온 새 커밋이 기준 브랜치 합치기뿐인지(base) Git 객체로 확인한다. 합치기마다 자동으로 합친 결과와 tree 가 같아야 한다.
// 누가 만들었는지는 보지 않는다. GitHub Enterprise 는 서버가 합친 커밋의 committer 주소가 저마다 다르고, 내용이 자동 합치기와 같으면 새로 읽을 것이 없다.
// 충돌을 풀거나 내용을 바꾼 합치기는 tree 가 달라 other 다
export function addedKind(state: StepState, pr: GatePr, from: string): AddedKind {
  const p = state.p
  if (pr.headRefName !== p.branch || pr.baseRefName !== p.base || !/^[a-f0-9]{40}$/.test(pr.headRefOid)) return { kind: "other" }
  const base = baseHead(state.repoDir, p.base)
  if (!base.ok) return { kind: "unknown", why: base.error }
  const head = fetchPrHead(state.repoDir, { number: Number(p.n), headRefName: p.branch, headRefOid: pr.headRefOid, isCrossRepository: p.cross })
  if (!head.ok) return { kind: "unknown", why: head.error }
  return { kind: baseMergesOnly(state.repoDir, pr.headRefOid, from, p.base) ? "base" : "other" }
}

// 검사하던 HEAD 뒤의 새 커밋이 기준 브랜치 합치기뿐이라고 확인했을 때만 true 다. 확인하지 못했으면 false 다
export function followedBaseMerge(state: StepState, pr: GatePr): boolean {
  return addedKind(state, pr, state.p.ph).kind === "base"
}

// 지금 HEAD 의 체크 롤업 그대로. 판정하는 쪽은 currentChecks 로 걸러 쓴다. HEAD 가 바뀌면 체크를 해석하기 전에 HeadChanged 를 던져 머지 큐가 다시 시도하게 한다.
// 한 번 읽은 값을 부르는 쪽이 변수로 넘겨 쓴다. 같은 결과를 다시 읽지 않는다
export async function checkRollup(stepContext: StepContext, state: StepState, fresh = false): Promise<CheckSnapshot | null> {
  const { n, ph } = state.p
  for (let attempt = 1; ; attempt++) {
    state.restHeld = undefined
    const got = readSnapshot(state, fresh)
    if (got.ok) {
      const pr = got.data
      if (pr === null) return unread(state)
      if (!pr.headRefOid || pr.headRefOid !== ph) throw new HeadChanged(`${n} 검사 중 HEAD 가 바뀌었다 checked=${ph.slice(0, 8)} now=${pr.headRefOid?.slice(0, 8) || "?"}`)
      const { pending, missing, none } = judgeChecks(currentChecks(pr.statusCheckRollup, ph), { required: state.requiredChecks, allowNoChecks: state.allowNoChecks })
      noteGhRead(pending === 0 && missing.length === 0 && (!none || state.allowNoChecks))
      return pr
    }
    if (attempt >= state.ghRetries) return unread(state)
    await nap(stepContext, state.ghRetrySeconds)
  }
}

// REST 를 다른 서비스의 몫 때문에 쉬었고 GraphQL 도 답을 주지 못했으면 쉰 까닭과 시각을 던진다. 큐가 PR 을 빼지 않고 그 시각 뒤에 다시 판정한다(limit.ts)
function unread(state: StepState): null {
  if (state.restHeld) throw state.restHeld
  return null
}

// REST 로 먼저 읽고, 읽지 못하면 GraphQL 로 읽는다. 어느 쪽에서든 GraphQL 이 한도에 걸리면 REST 를 쉰 시각과 견줘 먼저 풀리는 쪽까지 기다리게 한다
function readSnapshot(state: StepState, fresh: boolean): ReturnType<typeof checkSnapshot> {
  const { n, ph } = state.p
  try {
    const byRest = restRollup(state, n, ph, fresh, state.requiredChecks)
    return byRest ? { ok: true, data: byRest } : checkSnapshot(state.o.repo, n, ph, fresh, state.requiredChecks)
  } catch (error) {
    const { reserved, resource, resetAt } = state.restHeld ?? {}
    if (!(error instanceof GhRateLimit) || !reserved || !resource || resetAt === undefined) throw error
    throw earlierReset(error, { until: resetAt, resource, reserved })
  }
}

export function prEnv(stepContext: StepContext, state: StepState): Record<string, string> {
  const p = state.p
  return { PR: p.n, BRANCH: p.branch, OWNER: p.owner, REPO: p.repo }
}

// 이벤트 입력의 pr 객체(lib/coordinator/events.ts 머리 주석의 「이벤트별 필드」)
export function prInput(stepContext: StepContext, state: StepState): Record<string, unknown> {
  const p = state.p
  return { number: Number(p.n), title: p.title, branch: p.branch, head: p.ph, author: p.author, draft: p.draft, url: p.url }
}

export function eventContext(stepContext: StepContext, state: StepState): FireContext {
  return { repo: state.repoDir, base: state.p.base, run: null }
}

// 차례 기록을 쓴다(머리 주석의 「차례 기록」). 쓰지 못해도 큐는 이어 간다. 첫 실패만 stderr 에 남긴다
// 묶음을 처리하는 동안에는 단계를 「묶음 처리」 하나로 적고, 묶음 PR 대신 구성 PR 번호를 적는다. 보드와 알림에 아무도 맡기지 않은 PR 번호가 나오지 않는다
export function turn(stepContext: StepContext, state: StepState, phase: string, pr: number | null = state.pr ? Number(state.pr.n) : null): void {
  if (!state.repoDir) return
  const { batching } = state
  if (batching && phase !== TURN_PHASES.end) {
    phase = TURN_PHASES.batch
    if (pr !== null && pr === batching.pull) pr = batching.pr
  }
  try {
    const turn: QueueTurn = { pid: process.pid, prs: state.remaining, pr, phase, since: new Date().toISOString(), held: state.heldReasons, verification: 1 }
    const run = runArg(state.o.sweepArgs)
    if (run) turn.run = run
    if (state.waiting.length > 0) turn.waiting = state.waiting
    if (state.turnPath) writeTurnAt(state.turnPath, turn)
    else state.turnPath = writeTurn(state.repoDir, turn)
  } catch (e) {
    if (state.turnWarned) return
    state.turnWarned = true
    process.stderr.write(`경고: 머지 큐 차례 기록을 쓰지 못했다: ${(e as Error)?.message ?? String(e)}\n`)
  }
}

// 끝난 큐의 기록을 남긴다. 지우지 않는다. 끝난 뒤 들어온 틱이 held 를 루프 로그에 옮기고 지운다(lib/queue/queue-turn.ts)
export function endTurn(stepContext: StepContext, state: StepState): void {
  if (!state.turnPath) return
  state.remaining = []
  turn(stepContext, state, TURN_PHASES.end, null)
}
