// 머지 큐(merge.ts 의 readyToMerge)와 `orch queue gate`(queue/gate.ts)가 머지 전 조건을 묻는 자리.
// 조건의 원본은 core/merge-readiness.ts 의 조건 표다. 여기는 lib/pr/merge-readiness.ts 의 checkReadiness 를 부르고 범위만 고른다.
// 걸린 이유는 첫 이유에서 멈추지 않고 모두 모은다. 고친 뒤 다시 걸었을 때 다음 이유로 또 멈추는 일을 줄이려는 것이다.
// PR 본문의 기능 완료 근거 블록은 판정에 쓰지 않는다. worker 가 적은 글이 아니라 이미 있는 사실만 본다(사용자 결정 2026-11-24).

import { baseHead, fetchPrHead } from "../../lib/pr/conflicts.ts"
import { callerGitSshEnv, conflicts } from "../../lib/git.ts"
import { checkReadiness, defaultThreadsCmd } from "../../lib/pr/merge-readiness.ts"
import type { ConditionKind, PrTarget, ReadinessAsk, ReadOptions } from "../../lib/pr/merge-readiness.ts"
import { renderShape } from "../../lib/github/port.ts"
import { recordVerificationHold } from "../../lib/verification/holds.ts"
import { carriedCommit, carriedNote, onlyNeedsBase } from "../../core/merge-readiness.ts"
import type { VerificationEvent } from "../../core/verifications.schema.ts"
import { withNext } from "../../lib/help/next.ts"
import { stopping } from "../../lib/proc.ts"
import { ownsQueueLock } from "../../lib/queue/queue-lock.ts"
import { requiredChecks } from "./checks.ts"
import type { Pr, StepContext } from "./model.ts"
import { Conflict, HeadChanged, NotReady, Stop, WorkerFix } from "./model.ts"
import type { GateReason, StepState } from "./model.ts"
import { field } from "./pr.ts"
import type { GatePr } from "./pr.ts"
import { restPr, restReads } from "./rest.ts"
import type { Seen } from "./rest.ts"
import { chomp, log, nap, out, stop } from "./runtime.ts"

// PR 하나의 값을 읽어 state.pr 과 필수 체크 목록을 채운다. 이미 MERGED 면 merged, OPEN 이 아니면 멈춘다
export async function loadPr(stepContext: StepContext, state: StepState, n: string, snapshot?: GatePr): Promise<"open" | "merged"> {
  const o = state.o
  const p: Pr = (state.pr = {
    n,
    ph: "",
    branch: "",
    cross: false,
    apiHost: "",
    owner: "",
    repo: "",
    base: "",
    beforeHead: null,
    commandHead: null,
    judgments: 0,
    judgedBase: null,
    riskSkipped: false,
    hookMergedHead: null,
    followedHead: null,
    pushedHead: null,
    followed: 0,
    ov: [],
    title: null,
    author: null,
    draft: false,
    localAck: null,
    carried: null,
    url: "",
  })

  // 한 번 읽은 REST 응답에서 모든 칸을 채운다. REST 로 읽지 못했으면 칸마다 읽는다
  const rest = snapshot ? snapshot.rest : restPr(state, n)
  const read = async (jsonField: string, jq = `.${jsonField}`) => (rest ? chomp(renderShape(jq, rest)) : field(stepContext, state, n, jsonField, jq))
  const st = snapshot?.state ?? (await read("state"))
  if (st === "MERGED") {
    log(`${n} 이미 MERGED`)
    const base = await read("baseRefName")
    if (base) state.sweepBases.add(base)
    return "merged"
  }
  if (st !== "OPEN") stop(`${n} state=${st || "조회 실패"}`)

  // 검사 대상 HEAD 를 체크를 보기 전에 고정한다
  p.ph = snapshot?.headRefOid ?? (await read("headRefOid"))
  p.branch = snapshot?.headRefName ?? (await read("headRefName"))
  const cross = await read("isCrossRepository")
  if (!p.ph) stop(`${n} headRefOid 조회 실패`)
  if (!p.branch) stop(`${n} headRefName 조회 실패`)
  if (cross !== "true" && cross !== "false") stop(`${n} isCrossRepository 조회 실패`)
  p.cross = cross === "true"

  // https://<호스트>/<owner>/<repo>/pull/<번호>. `://` 가 없으면 호스트가 비어 조회 실패다
  const url = await read("url")
  const scheme = url.indexOf("://")
  const [host, owner, repo] = (scheme >= 0 ? url.slice(scheme + 3) : "").split("/")
  p.apiHost = host ?? ""
  p.owner = owner ?? ""
  p.repo = repo ?? ""
  if (!(p.owner && p.repo && p.apiHost)) stop(`${n} url 조회 실패`)
  p.url = url
  // 이벤트 입력의 pr 을 채운다. 조회하지 못했으면 핸들러에 틀린 값을 넘기지 않도록 멈춘다
  const info = await read("title,author,isDraft", "{title, author: .author.login, isDraft} | tojson")
  try {
    const parsed = JSON.parse(info) as { title: unknown; author: unknown; isDraft: unknown }
    p.title = typeof parsed.title === "string" ? parsed.title : null
    p.author = typeof parsed.author === "string" ? parsed.author : null
    p.draft = parsed.isDraft === true
  } catch {
    stop(`${n} title, author, isDraft 조회 실패`)
  }
  p.base = snapshot?.baseRefName ?? (await read("baseRefName"))
  if (!p.base) stop(`${n} baseRefName 조회 실패`)

  const req = requiredChecks(state)
  for (const name of o.allowFail) {
    if (req.includes(name)) stop(`${n} --allow-fail 의 ${name} 는 필수 체크다. 필수 체크의 실패는 허용할 수 없다`)
  }
  state.requiredChecks = req
  return "open"
}

// 머지 전 검사와 머지 큐의 판단 대상
export function readinessTarget(state: StepState): PrTarget {
  const p = state.p
  return { repo: state.repoDir, number: Number(p.n), head: p.ph, base: p.base, branch: p.branch, host: p.apiHost, slug: `${p.owner}/${p.repo}`, draft: p.draft, cross: p.cross }
}

// 머지 큐 옵션(스펙 DECISION10), 저장소의 CI 설정과 재시도 값. PR 의 칸은 REST 로 한 번에 읽어 HEAD 와 함께 넘긴다(steps/rest.ts).
// seen 은 부르는 쪽이 방금 읽은 값이다
export function readOptions(stepContext: StepContext, state: StepState, seen?: Seen): ReadOptions {
  const o = state.o
  return {
    ghRepo: o.repo,
    gitCaller: state.caller,
    threadsCmd: o.threadsCmd,
    required: state.requiredChecks,
    allowFail: o.allowFail,
    allowNoChecks: state.allowNoChecks && !state.carryHeads.has(state.p.ph),
    retries: state.ghRetries,
    retrySeconds: state.ghRetrySeconds,
    nap: (seconds) => nap(stepContext, seconds),
    ...restReads(state, (seconds) => nap(stepContext, seconds), o.threadsCmd === defaultThreadsCmd(stepContext.here), seen),
  }
}

// 머지 전 조건을 묻는다. 어느 값을 읽다 HEAD 가 바뀌었든 head 이유는 머지 큐가 다시 시도하는 HeadChanged 로 던진다
export async function askReadiness(stepContext: StepContext, state: StepState, ask: Omit<ReadinessAsk, "scope">, seen?: Seen) {
  const n = state.p.n
  const declinedBot = state.o.declinedBot.filter((decision) => decision.pr === n)
  const readiness = await checkReadiness(
    readinessTarget(state),
    { scope: "full", declinedBot, reviewCapAck: state.o.reviewCapAck, allowLocal: state.o.allowLocal.filter((one) => one.pr === n), ...ask },
    readOptions(stepContext, state, seen),
  )
  const head = readiness.reasons.find((r) => r.kind === "head")
  if (head) throw new HeadChanged(`${n} ${head.text}`)
  return readiness
}

// 머지 전 조건에 걸린 이유를 모두 모은다. summary 는 로그에 남길 `fails=0 threads=0 mergeable=MERGEABLE` 꼴이다.
// notes 는 막지 않고 보이기만 하는 `통합 테스트 생략 <모듈>: <이유>` 줄이다
// 지금 HEAD 를 기준으로 본다. 조회 실패는 lookup 이유로 모으고, 검사하는 사이 HEAD 가 바뀌면 HeadChanged 를 던진다
// mergesBase 는 머지 큐처럼 기준 브랜치를 합친 뒤 다시 묻는 자리다
export function gateReasons(stepContext: StepContext, state: StepState, checks: "none" | "all", seen?: Seen, mergesBase = false) {
  const skip: ConditionKind[] = checks === "none" ? ["ci"] : []
  return askReadiness(stepContext, state, { skip, mergesBase }, seen)
}

// GitHub 가 이미 충돌을 확인했으면 CI 를 기다리기 전에 Git 에서 파일 이름을 구한다.
export function gateConflict(state: StepState): GateReason {
  const p = state.p
  const reason = `기준 브랜치 ${p.base} 와 충돌한다`
  const env = callerGitSshEnv(state.repoDir, state.caller)
  const base = baseHead(state.repoDir, p.base, env)
  if (!base.ok) return { kind: "conflict", stage: "ready", text: `${reason}. 충돌 파일을 읽지 못했다: ${base.error}` }
  const head = fetchPrHead(state.repoDir, { number: Number(p.n), headRefName: p.branch, headRefOid: p.ph, isCrossRepository: p.cross }, env)
  if (!head.ok) return { kind: "conflict", stage: "ready", text: `${reason}. 충돌 파일을 읽지 못했다: ${head.error}` }
  const found = conflicts(state.repoDir, base.sha, p.ph)
  const detail = !found.ok ? `충돌 파일을 읽지 못했다: ${found.error}` : found.files.length > 0 ? `충돌 파일: ${found.files.join(", ")}` : "현재 기준 브랜치에서 충돌 파일을 찾지 못했다"
  return { kind: "conflict", stage: "ready", text: `${reason}. ${detail}` }
}

// Draft 여부와 기준 브랜치를 한 번에 다시 읽는다. 기준 브랜치가 검사하던 것과 다르면 true 다.
// 머지 호출은 HEAD 만 대조한다. 검사하는 동안 바뀐 기준 브랜치는 여기서 찾아 다시 판정한다
export async function baseChanged(stepContext: StepContext, state: StepState): Promise<boolean> {
  const { n } = state.p
  let fresh: { isDraft?: unknown; baseRefName?: unknown } | null = null
  // 조회는 try 밖에 둔다. 한도 예외를 조회 실패로 바꾸면 기다리지 않고 PR 을 뺀다
  const raw = await field(stepContext, state, n, "isDraft,baseRefName", ".")
  try {
    fresh = JSON.parse(raw)
  } catch {
    /* 조회 실패는 아래에서 처리한다 */
  }
  if (typeof fresh?.isDraft !== "boolean" || typeof fresh.baseRefName !== "string" || !fresh.baseRefName) stop(`${n} isDraft, baseRefName 조회 실패`)
  state.p.draft = fresh.isDraft
  return fresh.baseRefName !== state.p.base
}

// 큐 차례 시작(start)과 실제 머지 직전(merge)에 Draft, 독립 검증, 로컬 워크트리의 변경을 확인한다. events 는 판정에 쓴 검증 사건이다(기록이 없으면 null).
// 머지 직전에 needsBase 의 이유가 있으면 앞 독립 검증을 이어 쓰기 전에 기준 브랜치를 합쳐야 한다. 부르는 쪽이 처음부터 다시 판정한다.
// 차례 시작에서는 막지 않는다. 최신화 단계(steps/update.ts)가 합친다
export async function refuseMergeHold(
  stepContext: StepContext,
  state: StepState,
  at: "start" | "merge",
): Promise<{ events: VerificationEvent[] | null; needsBase: GateReason[]; carriedBase?: string }> {
  const readiness = await askReadiness(stepContext, state, { only: ["draft", "verification", "local"], mergesBase: at === "start" })
  state.p.localAck = readiness.notes.find((note) => note.startsWith("LOCAL-WORK-ACK ")) ?? null
  state.p.carried = readiness.notes.map(carriedNote).find((why) => why !== null) ?? null
  // 차례 시작에서 CI 가 아직 돌고 있으면 체크 대기 단계로 간다.
  const reasons = at === "start" ? readiness.reasons.filter((reason) => reason.code !== "verification-ci") : readiness.reasons
  const needsBase = onlyNeedsBase(reasons)
  if (reasons.length > 0 && !needsBase) holdWith(state, reasons)
  const record = readiness.snapshot.facts.verification
  const carriedBase = state.p.carried ? carriedCommit(readiness.snapshot.facts)?.withoutBase : undefined
  return { events: record?.ok ? record.value : null, needsBase: needsBase ? reasons : [], carriedBase }
}

// 원격 브랜치에 base 를 합치기 바로 앞에서 로컬 변경을 다시 본다. 차례를 시작한 뒤 CI 를 기다리는 사이 worker 가 고치기 시작했으면
// 합치지 않고 보류한다. 합치면 worker 의 push 가 거절된다. --allow-local 로 넘긴 상태는 그대로 넘긴다. 합쳐도 되면 null 이다
export async function refuseLocalWork(stepContext: StepContext, state: StepState): Promise<null> {
  const readiness = await askReadiness(stepContext, state, { only: ["local"] })
  if (readiness.reasons.length > 0) holdWith(state, readiness.reasons)
  return null
}

// 큐가 독립 검증이나 로컬 변경(why) 때문에 뺀 PR 을 적는다. 이유가 풀린 뒤 자동 머지가 같은 HEAD 를 다시 건다. 적지 못해도 보류는 그대로 한다
export function noteRetryHold(state: StepState, n: string, head: string, why: string, reason: string): void {
  try {
    recordVerificationHold(state.repoDir, Number(n), head, reason)
  } catch (error) {
    out(`경고: ${n} ${why} 보류를 기록하지 못했다. 보류 이유가 풀리면 직접 다시 건다: ${(error as Error).message}`)
  }
}

// 직접 건 큐가 넘긴 PR 의 멈춤을 보류로 끝내지 않고 그 큐가 제 차례에 다시 판정하게 할지. 아래 둘 가운데 하나면 그렇다
//   이 HEAD 에 머지 전 명령을 내지 않았다. 이유가 제 차례 전에 풀릴 수 있다
//   이 큐가 끝나는 중이거나 잠금을 잃었다. PR 이 아니라 이 큐의 사정이다
export function judgedAgain(state: StepState): boolean {
  if (!state.joinReturns) return false
  const commanded = state.pr !== null && state.pr.commandHead !== null && state.pr.commandHead === state.pr.ph
  return !commanded || (state.stopped ?? stopping()) !== null || (state.queueLock !== null && !ownsQueueLock(state.queueLock, state.queueLockToken))
}

const WORKER_KINDS: readonly string[] = ["threads", "evidence", "migration", "private", "plan", "local"]

// 구현 worker 가 고칠 이유가 있는가
export const workerFixes = (reasons: readonly { kind: string }[]): boolean => reasons.some((reason) => WORKER_KINDS.includes(reason.kind))

// 모은 이유로 그 PR 을 멈춘다. 이유가 여럿이어도 STOP 줄 하나와 worker 에게 보내는 보류 이유 하나에 모두 담는다.
// 충돌이 있으면 큐에서 빼는 충돌 처리로, worker 가 고칠 것(스레드, 통합 테스트 기록, 로컬 변경)이 있으면 worker 에게 알리는 보류로, 그 밖에는 알리지 않는 보류로 간다.
// 체크 실패는 상주 루프의 CI 감시가 worker 에게 알리므로 체크만 걸렸을 때는 알리지 않는다
// 독립 검증은 구현 worker 가 고칠 것이 아니다. Draft 처럼 GATE-HOLD 로 내고, 다른 이유와 함께 걸려도 worker 에게 보내는 이유에는 넣지 않는다
// 리뷰 판정 대기와 보류는 일반 보류다. 리뷰 봇 재실행과 worker 수정 중 어느 쪽이 필요한지 알 수 없어 자동 알림을 보내지 않는다
// 앞지르기 시도(quick)는 보류하지 않는다. 제 차례가 오기 전에 풀릴 수 있어 기록과 알림 없이 넘기고 제 차례에 다시 본다.
// 상주 루프가 넘긴 PR(steps/join.ts, expectHead 가 있다)은 이 큐에 제 차례가 없어 보류로 답한다. 직접 건 큐가 넘긴 PR 은 그 큐에 제 차례가 있어 보류하지 않는다(judgedAgain).
// 이미 머지 전 명령을 낸 HEAD 도 보류한다(commandHead). 낼 명령이 없던 PR 은 보류하지 않는다. 제 차례에 다시 보면 before-merge 와 `PR:명령` 이 같은 HEAD 에서 두 번 돈다
export function holdWith(state: StepState, reasons: GateReason[]): never {
  const n = state.p.n
  if (state.mode === "quick" && (state.expectHead === null ? state.p.commandHead !== state.p.ph : judgedAgain(state))) {
    const why = reasons.map((r) => r.text).join("; ")
    if (state.expectHead === null) state.blocked.set(n, { head: state.p.ph, why, checks: false })
    throw new NotReady(why)
  }
  for (const r of reasons) if (r.kind === "draft" || r.kind === "verification") out(withNext(`GATE-HOLD ${r.text}`, r.next ?? null))
  const joined = reasons.map((r) => r.text).join("; ")
  // HEAD 가 그대로여도 풀릴 수 있는 이유다. 검증은 통과로, 로컬 변경은 되돌리면 풀린다
  const retried = reasons.filter((r) => r.kind === "verification" || r.kind === "local")
  if (retried.length > 0) {
    const why = [...new Set(retried.map((r) => (r.kind === "local" ? "로컬 변경" : "독립 검증")))].join(", ")
    state.retryHeld.set(n, why)
    noteRetryHold(state, n, state.p.ph, why, retried.map((r) => r.text).join("; "))
  }
  if (reasons.some((r) => r.kind === "conflict")) throw new Conflict(`${n} ${joined}`)
  if (workerFixes(reasons)) {
    // 스레드는 worker 가 고치는 동안 다른 PR 을 먼저 처리하고 정리 전에 한 번 다시 본다
    throw new WorkerFix(
      `${n} ${joined}`,
      reasons
        .filter((r) => r.kind !== "verification")
        .map((r) => r.text)
        .join("; "),
      reasons.some((r) => r.kind === "threads"),
    )
  }
  throw new Stop(`${n} ${joined}`)
}
