// 독립 검증의 요청, 조회, 결과 기록, 취소(설계 docs/features/merge/verify-before-merge/design.md 의 "명령").
//
// 사용법: orch verification <request|status|result|cancel>. 옵션과 종료 코드는 lib/help/verification.ts 가 갖는다.
// 상태, 권한, 거절 문구는 core/verification.ts, 호출자 확인은 lib/verification/caller.ts, 기록은 lib/verification/store.ts 가 맡는다.
//
// 권한은 잠금을 잡은 뒤 다시 읽은 사건으로 판정한다. 명령을 부른 뒤 담당자가 바뀌었으면 늦은 통과를 받지 않는다.
//
// 출력 줄:
//   VERIFICATION-REQUESTED <대상> ...   등록했다. 담당자가 없으면 `다음:` 이 붙는다
//   VERIFICATION-RESULT <대상> ...      결과를 적었다
//   VERIFICATION-CANCELLED <대상> ...   취소했다
//   VERIFICATION-REFUSED <이유>         거절했다. 기록은 그대로다(종료 코드 3)
//   VERIFICATION-FAILED <이유>          조회하거나 저장하지 못했다(종료 코드 1)
//   VERIFICATION-OLD-QUEUE <PR> ...     보류를 모르는 옛 큐가 그 PR 을 갖고 있다. 등록은 됐다

import { randomUUID } from "node:crypto"
import { parseArgs } from "node:util"
import type { ParseArgsOptionsConfig } from "node:util"
import { carriedCommit, carriedNote } from "../core/merge-readiness.ts"
import { allowNoChecksOf, verificationCarryOverOf } from "../core/queue-settings.ts"
import {
  refuseCancel,
  refuseRequest,
  refuseResult,
  callerRole,
  requestEvents,
  unrequested,
  VERIFICATION_COMMANDS,
  verificationNext,
  verificationState,
  lastChoice,
  lastPull,
} from "../core/verification.ts"
import type { Refusal, VerificationCaller, VerificationState } from "../core/verification.ts"
import { isCommit, type Assignee, type VerificationActor, type VerificationEvent } from "../core/verifications.schema.ts"
import { expandArgs } from "../lib/args.ts"
import { loadConfig } from "../lib/config.ts"
import { git, mainCheckout, repoArgProblem } from "../lib/git.ts"
import { requiredNames } from "../lib/github/gh.ts"
import { github } from "../lib/github/port.ts"
import { renderHelp, usageError } from "../lib/help/format.ts"
import type { HelpDoc } from "../lib/help/format.ts"
import { withNext } from "../lib/help/next.ts"
import { VERIFICATION_HELP } from "../lib/help/verification.ts"
import { oneLine } from "../lib/output.ts"
import { checkReadiness } from "../lib/pr/merge-readiness.ts"
import { shQuote } from "../lib/py.ts"
import { readAssignee, readCaller } from "../lib/verification/caller.ts"
import { oldQueueWarnings } from "../lib/verification/old-queue.ts"
import { pullState } from "../lib/verification/register.ts"
import { branchOfPull, linkVerification, registerVerification, verificationRecords, withVerificationLock } from "../lib/verification/store.ts"

const TARGET_OPTIONS = { branch: { type: "string" }, repo: { type: "string" }, help: { type: "boolean" } } as const
const OPTIONS = {
  request: { ...TARGET_OPTIONS, reason: { type: "string" }, assign: { type: "string" }, "assign-self": { type: "boolean" } },
  status: { ...TARGET_OPTIONS, json: { type: "boolean" } },
  result: { ...TARGET_OPTIONS, commit: { type: "string" }, verdict: { type: "string" }, required: { type: "string" }, blocking: { type: "string" }, evidence: { type: "string" } },
  cancel: { ...TARGET_OPTIONS, cause: { type: "string" }, reason: { type: "string" } },
} as const
type Verb = keyof typeof OPTIONS
const JOINED = ["reason", "evidence"]

class Usage extends Error {}

class Refused extends Error {
  readonly next: string
  constructor({ text, next }: Refusal) {
    super(text)
    this.next = next
  }
}

// arg 는 명령에 다시 적을 대상이다(`7`, `--branch feat/x`)
type Target = { branch: string; pr: number | null; arg: string }
type Values = Record<string, string | boolean | undefined>
type Call = { repo: string; target: Target; values: Values; again: string }

const text = (values: Values, name: string): string => (typeof values[name] === "string" ? (values[name] as string).trim() : "")

function reject(refusal: Refusal | null): void {
  if (refusal) throw new Refused(refusal)
}

type Lookup = { branch: string; state: string }

function lookUpPull(repo: string, pr: number): Lookup {
  const got = github().pulls.viewJson(pr, "headRefName,state", { cwd: repo, cache: false })
  const { headRefName, state } = got.ok ? got.value : {}
  if (typeof headRefName !== "string" || !headRefName || typeof state !== "string") throw new Error(`PR ${pr} 의 브랜치와 상태를 읽지 못했다`)
  return { branch: headRefName, state }
}

const branchTarget = (branch: string): Target => ({ branch, pr: null, arg: `--branch ${shQuote(branch)}` })

// 요청할 대상. 닫힌 PR 이나 없는 브랜치에 등록하면 성공이라고 답하고도 아무 머지도 막지 못한다
function requestTarget(repo: string, pr: number | null, branch: string): Target {
  if (pr !== null) {
    const found = lookUpPull(repo, pr)
    if (found.state !== "OPEN") throw new Refused({ text: `PR ${pr} 은 ${found.state} 상태라 막을 머지가 없다`, next: `\`${VERIFICATION_COMMANDS.status(String(pr))}\` 로 남은 기록을 본다` })
    return { branch: found.branch, pr, arg: String(pr) }
  }
  const known = [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`].some((ref) => git(repo, ["rev-parse", "--verify", "--quiet", ref]).code === 0)
  if (!known) throw new Refused({ text: `${branch} 브랜치가 이 저장소에 없다`, next: `이름을 확인한다. 원격에만 있으면 \`git fetch origin\` 뒤 다시 실행한다` })
  return branchTarget(branch)
}

const recordTarget = (repo: string, pr: number | null, branch: string): Target =>
  pr === null ? branchTarget(branch) : { branch: branchOfPull(repo, pr) ?? lookUpPull(repo, pr).branch, pr, arg: String(pr) }

// --branch 로 부른 결과와 취소가 볼 PR
const pullOf = (target: Target, events: readonly VerificationEvent[]): number | null => target.pr ?? lastPull(events)
// --branch 로 부른 조회가 볼 PR. 검증을 요청하지 않고 선택만 적은 PR 도 세고, 둘 다 없으면 머지 기록의 PR 이다
const shownPull = (target: Target, events: readonly VerificationEvent[]): number | null => target.pr ?? (events.findLast((event) => event.type !== "merge") ?? events.at(-1))?.pr ?? null

async function callerOf({ repo, target, again }: Call): Promise<VerificationCaller> {
  const read = await readCaller(repo, target.branch)
  if (read.ok) return read.caller
  throw new Refused({ text: read.error, next: read.rebind ? `이 세션이 메인일 때만 \`${read.rebind}\` 로 다시 묶고 \`${again}\`` : `이 저장소의 메인 코디네이터 터미널에서 \`${again}\`` })
}

// 한 터미널이 dispatch 여럿을 맡았으면 이 PR 의 담당으로 적힌 것을, 없으면 가장 최근 것을 적는다
function actorOf(caller: VerificationCaller, events: readonly VerificationEvent[] = []): VerificationActor {
  if (caller.kind === "coordinator") return { kind: "coordinator", run: caller.run }
  const assigned = events
    .flatMap((event) => (event.type === "assign" && event.assignee.kind === "worker" ? [event.assignee.dispatch] : []))
    .findLast((dispatch) => caller.dispatches.includes(dispatch))
  return { kind: "worker", dispatch: assigned ?? caller.dispatches[0] }
}

function assigneeOf({ repo, target, values }: Call, caller: VerificationCaller): Assignee | null {
  if (values["assign-self"]) {
    if (caller.kind === "coordinator") return { kind: "agent", run: caller.run }
    throw new Refused({ text: "--assign-self 는 하위 에이전트에게 검증을 맡긴 메인 코디네이터만 쓴다", next: `담당자 없이 \`${VERIFICATION_COMMANDS.request(target.arg)}\`` })
  }
  const dispatch = text(values, "assign")
  if (!dispatch) return null
  const read = readAssignee(repo, target.branch, dispatch)
  if (read.ok) return read.assignee
  throw new Refused({ text: read.error, next: `구현에 쓰지 않은 터미널과 워크트리에 검증 worker 를 띄우고 \`${VERIFICATION_COMMANDS.assign(target.arg)}\`` })
}

const newEvent = (caller: VerificationCaller, events: readonly VerificationEvent[]) => ({ id: randomUUID(), at: new Date().toISOString(), by: actorOf(caller, events) })
const say = (line: string, next: string | null = null): void => console.log(withNext(oneLine(line), next))

async function request(call: Call): Promise<number> {
  const { repo, target, values } = call
  const reason = text(values, "reason")
  const assigns = text(values, "assign") !== "" || values["assign-self"] === true
  const caller = await callerOf(call)
  // 권한이 없으면 담당자를 찾기 전에 거절한다. 아래 잠금 안에서 바뀐 기록으로 한 번 더 본다
  if (caller.kind === "worker" && caller.implementer) reject(refuseRequest("implementer", assigns, target.arg))
  const assignee = assigneeOf(call, caller)
  const by = actorOf(caller)
  let done = { pr: target.pr, state: verificationState([], null), opened: false }
  registerVerification(repo, target.branch, {
    pr: target.pr,
    prState: (pr) => pullState(repo, pr),
    add(events, pr) {
      reject(refuseRequest(callerRole(events, pr, caller), assigns, target.arg))
      const added = requestEvents(events, pr, {
        source: caller.kind,
        key: by.kind === "coordinator" ? by.run : by.dispatch,
        reason,
        by,
        assignee,
        at: new Date().toISOString(),
        newId: randomUUID,
      })
      const state = verificationState([...events, ...added], pr)
      done = { pr, state, opened: state.round !== verificationState(events, pr).round }
      return added
    },
  })
  say(
    `VERIFICATION-REQUESTED ${target.arg} ${done.opened ? "새 검증을 열었다" : "진행 중인 검증에 묶었다"}. 통과할 때까지 머지하지 않는다. ${describe(done.state)}`,
    verificationNext(done.state, target.arg),
  )
  for (const warning of oldQueueWarnings(repo, target.branch, done.pr)) say(warning.text, warning.next)
  return 0
}

// 결과와 취소가 함께 쓴다. 연결을 마친 기록을 잠그고, 거절하지 않았을 때만 사건을 붙인다
function amend({ repo, target }: Call, build: (events: readonly VerificationEvent[], pr: number | null) => VerificationEvent): VerificationState {
  const linked = linkVerification(repo, target.branch)
  if (!linked.ok) throw new Error(linked.error)
  return withVerificationLock(repo, target.branch, (record) => {
    const events = record.events ?? []
    const pr = pullOf(target, events)
    record.append(build(events, pr))
    return verificationState(record.events ?? [], pr)
  })
}

async function result(call: Call): Promise<number> {
  const { repo, target, values } = call
  const commit = text(values, "commit")
  const answers = { verdict: text(values, "verdict") as "pass" | "fail", required: text(values, "required") as "all" | "missing", blocking: text(values, "blocking") as "none" | "found" }
  const caller = await callerOf(call)
  if (git(repo, ["cat-file", "-e", `${commit}^{commit}`]).code !== 0) throw new Refused({ text: `커밋 ${commit} 이 이 저장소에 없다`, next: `\`git fetch origin\` 뒤 \`${call.again}\`` })
  const state = amend(call, (events, pr) => {
    reject(refuseResult(events, pr, caller, answers, target.arg))
    const round = verificationState(events, pr).round!
    return { ...newEvent(caller, events), type: "result", pr, round, commit, ...answers, evidence: text(values, "evidence") }
  })
  say(`VERIFICATION-RESULT ${target.arg} ${describe(state)}`, verificationNext(state, target.arg))
  return 0
}

async function cancel(call: Call): Promise<number> {
  const { target, values } = call
  const caller = await callerOf(call)
  amend(call, (events, pr) => {
    reject(refuseCancel(events, pr, caller, target.arg))
    const run = caller.kind === "coordinator" ? caller.run : ""
    return { ...newEvent(caller, events), type: "cancel", pr, round: verificationState(events, pr).round!, cause: text(values, "cause") as "wrong" | "unneeded", reason: text(values, "reason"), run }
  })
  say(`VERIFICATION-CANCELLED ${target.arg} 이 검증으로는 더 막지 않는다`)
  return 0
}

const LABELS: Record<VerificationState["status"], string> = { none: "없음", waiting: "대기", running: "진행", passed: "통과", failed: "실패", stopped: "중단", cancelled: "취소" }
const who = (assignee: Assignee): string => (assignee.kind === "worker" ? `worker ${assignee.dispatch}` : `코디네이터 ${assignee.run} 의 하위 에이전트`)

const describe = (state: VerificationState): string =>
  [`상태 ${LABELS[state.status]}`, ...(state.assignee ? [`담당 ${who(state.assignee)}`] : []), ...(state.commit ? [`검증한 커밋 ${state.commit}`] : [])].join(", ")

function eventLine(event: VerificationEvent): string | null {
  if (event.type === "choice") {
    const need = `독립 검증 ${event.choice === "needed" ? "필요" : "필요 없음"}`
    return event.spec ? `선택 (클라우드 작업 ${event.dispatch}): ${need}, 지시서의 이유: ${event.spec.reason}` : `선택 (worker ${event.dispatch}): ${need}`
  }
  const by = event.by ? ` (${event.by.kind === "worker" ? `worker ${event.by.dispatch}` : `코디네이터 ${event.by.run}`})` : ""
  if (event.type === "request") return `요청${by}: ${event.reason}`
  if (event.type === "assign") return `담당${by}: ${who(event.assignee)}`
  if (event.type === "result") return `결과${by}: ${event.verdict}, 필수 조건 ${event.required}, 막는 지적 ${event.blocking}, 커밋 ${event.commit}, 근거 ${event.evidence}`
  if (event.type === "stopped") return `중단: ${who(event.assignee)}, ${event.reason}`
  if (event.type === "merge" && event.carried) return `머지 ${event.step}: 앞 통과를 이어 씀, HEAD ${event.head}, ${event.carried}`
  if (event.type === "cancel") return `취소 (코디네이터 ${event.run}): ${event.cause}, ${event.reason}`
  return null
}

// events 는 그 PR 의 사건 전부, lines 는 그 가운데 보일 것이다
type Shown = { branch: string; pr: number | null; events: VerificationEvent[]; lines: VerificationEvent[] }

function pullEvents(branch: string, all: readonly VerificationEvent[], pr: number | null): Shown {
  const events = all.filter((event) => event.pr === pr)
  return { branch, pr, events, lines: events.filter((event) => eventLine(event) !== null) }
}

// 통과한 PR 이 지금 HEAD 와 기준 브랜치에서도 유효한지. 앞 통과를 이어 쓰는 설정(queue.verification_carry_over)을 켠 저장소에서만 GitHub 와 git 을 읽는다.
// 머지 큐와 같은 조건 표로 묻는다. 읽지 못해도 기록은 보여 준다
async function currentLine(repo: string, pr: number): Promise<{ text: string; next: string | null } | null> {
  const config = loadConfig(repo)
  if (verificationCarryOverOf(config) === null) return null
  const got = github().pulls.viewJson(pr, "state,headRefOid,headRefName,baseRefName,isDraft,isCrossRepository,url", { cwd: repo, cache: false })
  const seen = (got.ok ? got.value : {}) as Record<string, unknown>
  const [, host = "", slug = ""] = /^https?:\/\/([^/]+)\/([^/]+\/[^/]+)\/pull\//.exec(String(seen.url ?? "")) ?? []
  const [head, branch, base] = [seen.headRefOid, seen.headRefName, seen.baseRefName].map((value) => (typeof value === "string" ? value : ""))
  if (!got.ok || !(host && head && branch && base)) throw new Error("PR 을 읽지 못했다")
  if (seen.state !== "OPEN") return null
  const target = { repo, number: pr, head, base, branch, host, slug, draft: seen.isDraft === true, cross: seen.isCrossRepository === true }
  const required = requiredNames(repo, host, slug, base, config)
  if (!required.ok) throw new Error("필수 체크 규칙을 읽지 못했다")
  // 이어 쓰는 통과는 합친 커밋의 CI 가 통과해야 한다. ci 조건도 함께 물어 CI 가 끝나지 않은 PR 을 이어 쓴다고 답하지 않는다
  const { reasons, notes, snapshot } = await checkReadiness(target, { scope: "full", only: ["ci", "verification"] }, { required: required.names, allowNoChecks: allowNoChecksOf(config) })
  const reason = reasons.find((one) => one.kind === "verification")
  if (reason) return { text: reason.text, next: reason.next ?? null }
  const [ci] = reasons
  if (ci && carriedCommit(snapshot.facts)) return { text: `아직 이어 쓰지 않는다. 이 HEAD 의 CI 가 통과하면 앞 독립 검증을 이어 쓴다. ${ci.text}`, next: null }
  return { text: notes.find((note) => carriedNote(note) !== null) ?? "앞 통과가 지금 HEAD 와 기준 브랜치에서도 유효하다", next: null }
}

// GitHub 에서 닫히거나 머지된 PR 인가. 큐가 done 을 적지 못했거나 사람이 머지하면 기록만으로는 모른다. 읽지 못하면 열린 것으로 본다
function closedPull(repo: string, pr: number): boolean {
  try {
    return lookUpPull(repo, pr).state !== "OPEN"
  } catch {
    return false
  }
}

async function status(repo: string, target: Target | null, json: boolean): Promise<number> {
  let shown: Shown[]
  let errors: string[] = []
  if (target) {
    const read = linkVerification(repo, target.branch)
    if (!read.ok) throw new Error(read.error)
    const events = read.events ?? []
    shown = [pullEvents(target.branch, events, shownPull(target, events))]
  } else {
    const all = verificationRecords(repo)
    errors = all.errors
    shown = all.records.flatMap(({ branch, events }) => [...new Set(events.map((event) => event.pr))].map((pr) => pullEvents(branch, events, pr))).filter(({ lines }) => lines.length > 0)
  }
  const rows = shown.map((row) => ({ ...row, state: verificationState(row.events, row.pr) }))
  // events 칸에는 선택을 넣지 않는다. 이 칸을 읽던 쪽이 모르는 종류를 받지 않게 choice 칸에 따로 낸다
  if (json)
    console.log(
      JSON.stringify(rows.map(({ branch, pr, events, lines, state }) => ({ branch, pr, ...state, events: lines.filter((event) => event.type !== "choice"), choice: lastChoice(events, pr) }))),
    )
  else if (rows.length === 0 && errors.length === 0) console.log("독립 검증 기록이 없다")
  else {
    for (const { branch, pr, events, lines, state } of rows) {
      const arg = pr === null ? branchTarget(branch).arg : String(pr)
      const unasked = unrequested(events, pr, arg)
      // 할 일을 낼 때만 읽는다. 전체 조회는 PR 마다 읽게 돼 기록만 본다
      const closed = target !== null && pr !== null && unasked?.next ? closedPull(repo, pr) : false
      const next = state.status === "passed" ? `코드나 기준 브랜치가 바뀌어 다시 막히면 \`${VERIFICATION_COMMANDS.request(arg)}\`` : verificationNext(state, arg)
      say(`${pr === null ? "PR 없음" : `PR ${pr}`} ${branch} ${unasked ? `상태 ${unasked.text}` : describe(state)}`, unasked ? (closed ? null : unasked.next) : next)
      for (const event of lines) console.log(`  ${event.at} ${oneLine(eventLine(event)!)}`)
      const unread = (error: unknown) => ({ text: `앞 통과가 지금도 유효한지 확인하지 못했다: ${(error as Error).message}`, next: null })
      const now = target && pr !== null && state.status === "passed" ? await currentLine(repo, pr).catch(unread) : null
      if (now) console.log(withNext(`  지금 판정: ${oneLine(now.text)}`, now.next))
    }
  }
  for (const error of errors) console.error(`VERIFICATION-FAILED ${error}`)
  return errors.length > 0 ? 1 : 0
}

// 값이 빠졌거나 틀린 옵션. 무엇이 빠졌는지 한 번에 낸다
function checkValues(verb: Verb, values: Values): void {
  const missing = (names: string[]) => names.filter((name) => !text(values, name)).map((name) => `--${name}`)
  const needed = { request: ["reason"], status: [], result: ["commit", "verdict", "required", "blocking", "evidence"], cancel: ["cause", "reason"] }[verb]
  const empty = missing(needed)
  if (empty.length > 0) throw new Usage(`빠진 답: ${empty.join(", ")}`)
  const choices: Record<string, string[]> =
    verb === "result" ? { verdict: ["pass", "fail"], required: ["all", "missing"], blocking: ["none", "found"] } : verb === "cancel" ? { cause: ["wrong", "unneeded"] } : {}
  for (const [name, allowed] of Object.entries(choices)) if (!allowed.includes(text(values, name))) throw new Usage(`--${name} 는 ${allowed.join(", ")} 가운데 하나다: ${text(values, name)}`)
  if (verb === "result" && !isCommit(text(values, "commit"))) throw new Usage(`--commit 은 소문자 40자리 SHA 다: ${text(values, "commit")}`)
  if (verb === "result" && text(values, "verdict") === "pass" && (text(values, "required") !== "all" || text(values, "blocking") !== "none")) {
    throw new Usage("--verdict pass 는 --required all 과 --blocking none 이 함께 있어야 한다. 아니면 --verdict fail 로 적는다")
  }
  if (values["assign-self"] && values.assign !== undefined) throw new Usage("--assign 과 --assign-self 는 함께 주지 않는다")
  if (values.assign !== undefined && !text(values, "assign")) throw new Usage("--assign 에 검증 worker 의 dispatch 를 준다")
}

// 저장소가 거절한 등록. 다른 오류는 다시 실행하면 풀릴 수 있다
function failureNext(message: string, call: Call | null): string {
  const again = call ? `\`${call.again}\`` : "같은 명령을 다시 실행한다"
  if (message.includes("에 넘겼다")) return `받은 맥의 메인 코디네이터 터미널에서 ${again}`
  if (message.startsWith("이미 머지됨") && call) return `\`${VERIFICATION_COMMANDS.status(call.target.arg)}\` 로 남은 기록을 본다`
  if (message.includes("깨졌다")) return `적힌 파일을 고친 뒤 ${again}`
  return `원인을 확인하고 ${again}`
}

const isVerb = (word: string | undefined): word is Verb => word !== undefined && Object.hasOwn(OPTIONS, word)

export async function main(argv: string[]): Promise<number> {
  const [verb, ...rest] = argv
  if (!isVerb(verb)) {
    console.error("사용법: orch verification request|status|result|cancel\n다음: orch verification --help 로 동작을 확인한다")
    return 2
  }
  const doc: HelpDoc = VERIFICATION_HELP[`verification ${verb}`]
  let call: Call | null = null
  try {
    let values: Values
    let positionals: string[]
    try {
      const options: ParseArgsOptionsConfig = OPTIONS[verb]
      const parsed = parseArgs({ args: expandArgs(rest, options, JOINED), options, allowPositionals: true, strict: true })
      values = parsed.values as Values
      positionals = parsed.positionals
    } catch (error) {
      throw new Usage(oneLine((error as Error).message))
    }
    if (values.help) {
      console.log(renderHelp(doc))
      return 0
    }
    const branch = text(values, "branch")
    if (positionals.length > 1 || (positionals.length === 1 && values.branch !== undefined)) throw new Usage("대상은 PR 번호나 --branch 가운데 하나만 준다")
    if (positionals.length === 1 && !/^[1-9]\d*$/.test(positionals[0])) throw new Usage(`PR 번호가 아니다: ${positionals[0]}`)
    if (positionals.length === 0 && !branch && (verb !== "status" || values.branch !== undefined)) throw new Usage("PR 번호나 --branch 로 대상을 준다")
    checkValues(verb, values)
    const where = values.repo === undefined ? "." : text(values, "repo")
    const problem = repoArgProblem(where)
    if (problem) throw new Usage(problem)
    const repo = mainCheckout(where)
    const pr = positionals.length === 1 ? Number(positionals[0]) : null
    if (verb === "status") return await status(repo, pr === null && !branch ? null : recordTarget(repo, pr, branch), values.json === true)
    call = { repo, target: { branch, pr, arg: pr === null ? branchTarget(branch).arg : String(pr) }, values, again: ["orch", "verification", ...argv].map(shQuote).join(" ") }
    call.target = verb === "request" ? requestTarget(repo, pr, branch) : recordTarget(repo, pr, branch)
    return await { request, result, cancel }[verb](call)
  } catch (error) {
    if (error instanceof Usage) {
      console.error(usageError(doc, error.message))
      return 2
    }
    const message = oneLine((error as Error).message)
    if (error instanceof Refused) say(`VERIFICATION-REFUSED ${message}`, error.next)
    else say(`VERIFICATION-FAILED ${message}`, failureNext(message, call))
    return error instanceof Refused ? 3 : 1
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
