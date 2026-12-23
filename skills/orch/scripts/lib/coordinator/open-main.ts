// 받는 메인이 없을 때 요청과 지식 묶음이 함께 쓰는 열기 절차다.
// code 1 은 조회·열기·대기 실패, 2 는 에이전트 누락이다. code 가 없으면 호출자의 메인 없음 코드를 쓴다.
import { readFileSync, rmSync } from "node:fs"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { orchWord } from "../commands.ts"
import { nextAction, withNext } from "../help/next.ts"
import { OPEN_MAIN_NEXT } from "../help/request.ts"
import { allLaunches } from "../launch/launched.ts"
import { agentPaneTerminal, orcaJson, repoRegistered } from "../orca.ts"
import { withOwnerLock } from "../owner-lock.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { RunDeadline, runDeadlineLeft, withRunDeadline } from "../proc.ts"
import { shQuote } from "../py.ts"
import { registeredRuns } from "./loop.ts"
import { findReceivingMain, runCoordinators, terminalFacts, type ReceivingMain } from "./main-coordinator.ts"

export const OPEN_MAIN_OPTIONS = {
  "open-main": { type: "string" },
  agent: { type: "string" },
  model: { type: "string" },
  "after-unknown": { type: "string" },
} as const

export type OpenMainOptions = Partial<Record<keyof typeof OPEN_MAIN_OPTIONS, string>>
type Agent = "claude" | "codex"
type OpenRecord = { terminal: string | null; agent: Agent; model: string | null; opened_at: string; agent_seen: boolean }
export type FoundMain = { main: Extract<ReceivingMain["main"], { kind: "main" }>; via: string | null }
type Stop = { code?: 1 | 2; lines: string[]; noMain?: true; other?: true }
type Choice = FoundMain | Stop | { record: OpenRecord & { terminal: string } }
type Input = {
  repo: string
  fromRepo: string
  title: string
  kind: "요청" | "알림" | "지식 묶음"
  args: string[]
  options: OpenMainOptions
  out: (line: string) => void
}

export type OpenMainClock = { now: () => number; sleep: (ms: number) => void }
const pause = new Int32Array(new SharedArrayBuffer(4))
const clock: OpenMainClock = {
  now: Date.now,
  sleep: (ms) => {
    Atomics.wait(pause, 0, 0, ms)
  },
}
const LOCK_WAIT = { waitMs: 90_000 }
const MAIN_WAIT_MS = 300_000
const POLL_MS = 5_000
const PROBE_TIMEOUT_MS = 15_000
const START_PROMPT = [
  "이 저장소의 메인 코디네이터를 맡고 orch 스킬을 읽는다.",
  "orca orchestration run-current 로 이 세션의 Run 을 확인한다. 세션 시작 훅이 이전 Run 에 묶었으면 그 Run 을 쓰고, 비었으면 orca orchestration run-create 로 만든다.",
  "그 Run 으로 orch loop start --run <Run> 을 부른다. MAIN-EXISTS 가 나오면 넘겨받지 않고 멈춘다.",
  "이어받은 worker 와 열린 요청을 처리한다. 할 일이 없으면 턴을 끝내고 다음 요청을 기다린다.",
].join("\n")

function agentOf(value: unknown): Agent | null {
  return value === "claude" || value === "codex" ? value : null
}

export function openMainUsage(options: OpenMainOptions, allowed: boolean): string | null {
  const given = (Object.keys(OPEN_MAIN_OPTIONS) as (keyof OpenMainOptions)[]).filter((key) => options[key] !== undefined)
  if (!given.length) return null
  if (!allowed) return "메인 열기 옵션은 대화 중에 보내는 send 에만 준다"
  if (!options["open-main"]?.trim() || options["open-main"].trim().startsWith("--")) return "--open-main 에 세션을 열어도 된다는 사용자 답을 준다"
  if (options.agent !== undefined && !agentOf(options.agent)) return "--agent 는 claude 또는 codex 다"
  if (options.model !== undefined && !options.model.trim()) return "--model 에 모델 이름을 준다"
  if (options["after-unknown"] !== undefined && !isoTime(options["after-unknown"])) return "--after-unknown 은 탭 확인 안내에 나온 시각을 그대로 준다"
  return null
}

function isoTime(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

const recordFile = (repo: string): StateFile => stateFile(repo, "main-open.json")
const openLock = (repo: string): StateFile => stateFile(repo, "main-open.lock")

function readRecord(file: StateFile): OpenRecord | null {
  return file.read(parseRecord)
}

function parseRecord(file: string): OpenRecord | null {
  let v: OpenRecord
  try {
    v = JSON.parse(readFileSync(file, "utf8")) as OpenRecord
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null
    throw new BadRecord(file)
  }
  if (
    !v ||
    (v.terminal !== null && (typeof v.terminal !== "string" || !v.terminal.trim())) ||
    !agentOf(v.agent) ||
    (v.model !== null && (typeof v.model !== "string" || !v.model.trim())) ||
    !isoTime(v.opened_at) ||
    typeof v.agent_seen !== "boolean" ||
    (v.terminal === null && v.agent_seen)
  )
    throw new BadRecord(file)
  return v
}

class BadRecord extends Error {}

function writeRecord(file: StateFile, record: OpenRecord): void {
  file.write((path) => writeFileAtomic(path, JSON.stringify(record) + "\n"))
}

// 기록된 터미널만 정리한다. 시작한 루프나 이미 찾은 메인의 성공에는 정리 오류를 전파하지 않는다.
export function clearOpenedMain(repo: string, terminal: string, warn: (line: string) => void, mainFound = false): void {
  try {
    const file = recordFile(repo)
    const record = readRecord(file)
    if (!record || (record.terminal !== null && record.terminal !== terminal)) return
    withOwnerLock(openLock(repo), () => {
      const current = readRecord(file)
      if (current?.terminal === terminal || (mainFound && current?.terminal === null && current.opened_at === record.opened_at)) file.read((path) => rmSync(path))
    })
  } catch (error) {
    warn(`MAIN-OPEN-CLEANUP ${(error as Error).message}`)
  }
}

function retry(input: Input, extra: string[] = []): string {
  return [orchWord(), ...[...input.args, ...extra].map(shQuote)].join(" ")
}

function question(input: Input, agent: Agent | null, unknown?: string): Stop {
  const args = ["--open-main", "", ...(!agent ? ["--agent", ""] : []), ...(unknown ? ["--after-unknown", unknown] : [])]
  const lines = [`MAIN-OPEN-ASK repo=${input.repo} kind=${input.kind} agent=${agent ?? "?"} 「${input.title.replace(/\s+/g, " ").trim()}」`, `MAIN-OPEN-WITH ${retry(input, args)}`]
  if (!agent) lines.push("열 에이전트도 사용자에게 묻고 --agent 에 claude 또는 codex 를 적는다.")
  if (unknown) {
    lines.unshift("MAIN-OPEN-UNKNOWN 앞서 열려고 한 탭이 있는지 먼저 확인한다. 탭이 있으면 그 세션에서 메인을 시작한다.")
    return { code: 1, lines }
  }
  return { noMain: true, lines }
}

function found(result: ReceivingMain): result is FoundMain {
  return result.main.kind === "main"
}

function fail(reason: string): Stop {
  return { code: 1, lines: [`MAIN-OPEN-FAIL ${reason.replace(/\s+/g, " ").trim()}`] }
}

function observe(record: OpenRecord | null, options: OpenMainOptions, now: number): Choice | null {
  if (!record?.terminal) return null
  const terminals = terminalFacts()
  if (typeof terminals === "string") return fail(terminals)
  const fact = terminals.get(record.terminal)
  // 시작 직후에는 Orca 목록에 늦게 나타날 수 있다. 정상 시작 대기 동안 같은 세션을 이어 기다린다.
  const starting = !fact && !record.agent_seen && now - Date.parse(record.opened_at) < MAIN_WAIT_MS
  if (!starting && (!fact?.connected || (record.agent_seen && !fact.agent))) return null
  if ((options.agent !== undefined && options.agent !== record.agent) || (options.model !== undefined && options.model !== record.model)) {
    return { other: true, lines: [`MAIN-OPEN-OTHER ${record.terminal} agent=${record.agent}`, "남은 세션을 닫은 뒤 다시 보낸다."] }
  }
  return { record: { ...record, terminal: record.terminal } }
}

function startApproved(input: Input, file: StateFile, record: OpenRecord | null, agent: Agent | null, timing: OpenMainClock): Choice {
  const options = input.options
  if (record?.terminal === null && record.opened_at !== options["after-unknown"]) return question(input, agent, record.opened_at)
  const chosen = agentOf(options.agent) ?? agent
  if (!chosen) return { code: 2, lines: ["MAIN-OPEN-FAIL --agent 에 claude 또는 codex 를 준다"] }
  const model = options.model ?? null
  const openedAt = Math.max(timing.now(), record ? Date.parse(record.opened_at) + 1 : 0)
  const pending: OpenRecord = { terminal: null, agent: chosen, model, opened_at: new Date(openedAt).toISOString(), agent_seen: false }
  const args = ["agent", "launch", "--agent", chosen, ...(model === null ? [] : ["--model", model]), "--worktree", `path:${input.repo}`, "--surface", "terminal", "--prompt", START_PROMPT]
  writeRecord(file, pending)
  const launched = orcaJson<{ outcome?: { kind?: unknown; handle?: unknown } }>(args, { timeoutMs: 60_000 })
  if (!launched.ok && launched.rejected) {
    file.read((path) => rmSync(path))
    return fail(launched.error)
  }
  const outcome = launched.ok ? launched.data?.outcome : undefined
  const terminal = outcome?.kind === "terminal" ? outcome.handle : null
  if (typeof terminal !== "string" || !terminal.trim()) {
    return { code: 1, lines: [`MAIN-OPEN-UNKNOWN ${launched.ok ? "응답에서 터미널 핸들을 찾지 못했다" : launched.error.replace(/\s+/g, " ").trim()}`] }
  }
  const opened = { ...pending, terminal }
  writeRecord(file, opened)
  return { record: opened }
}

function waitForMain(input: Input, record: OpenRecord & { terminal: string }, timing: OpenMainClock): FoundMain | Stop {
  const { repo, fromRepo, out } = input
  out(guided(`MAIN-OPEN-WAIT ${record.terminal} agent=${record.agent}`))
  const deadline = timing.now() + MAIN_WAIT_MS
  let step = record.agent_seen ? 1 : 0
  let seen = record.agent_seen
  while (timing.now() < deadline) {
    const next = Math.min(timing.now() + POLL_MS, deadline)
    const budget = Math.min(PROBE_TIMEOUT_MS, deadline - timing.now(), runDeadlineLeft() ?? Infinity)
    if (budget <= 0) break
    try {
      const result = withRunDeadline(performance.now() + budget, () => {
        const result = findReceivingMain(repo, fromRepo)
        if (found(result)) return result
        const terminals = terminalFacts()
        const fact = typeof terminals === "string" ? null : terminals.get(record.terminal)
        if (fact?.connected && fact.agent) {
          step = Math.max(step, 1)
          if (!seen) {
            const file = recordFile(repo)
            try {
              withOwnerLock(
                openLock(repo),
                () => {
                  const current = readRecord(file)
                  if (current?.terminal === record.terminal && current.opened_at === record.opened_at && !current.agent_seen) writeRecord(file, { ...current, agent_seen: true })
                },
                { waitMs: runDeadlineLeft() },
              )
              seen = true
            } catch (error) {
              out(`MAIN-OPEN-RECORD ${(error as Error).message}`)
            }
          }
        }
        if (step >= 1) {
          const runs = runCoordinators()
          if (typeof runs !== "string") {
            const owned = [...runs].filter(([, handle]) => handle === record.terminal).map(([run]) => run)
            if (owned.length) step = Math.max(step, 2)
            if (registeredRuns(repo).some((entry) => owned.includes(entry.run))) step = 3
          }
        }
      })
      if (result) return result
    } catch (error) {
      if (!(error instanceof RunDeadline)) throw error
    }
    const left = Math.min(next - timing.now(), runDeadlineLeft() ?? Infinity)
    if (left > 0) timing.sleep(left)
  }
  return {
    code: 1,
    lines: [`MAIN-OPEN-TIMEOUT ${record.terminal} step=${["opened", "agent", "run", "registered"][step]}`, `다시 보내기 ${retry(input)}`, "이 탭을 닫은 뒤 다시 보내면 세션을 새로 열지 묻는다."],
  }
}

// 판정 줄 끝에 할 일을 붙인다(lib/help/request.ts)
function guided(line: string): string {
  return withNext(line, nextAction(line, OPEN_MAIN_NEXT))
}

export function ensureMain(input: Input, timing: OpenMainClock = clock): FoundMain | Stop {
  const result = openOrWait(input, timing)
  return "main" in result ? result : { ...result, lines: result.lines.map(guided) }
}

// 처음 확인에서 메인이 없을 때만 부른다. 발신 작업이 잠그는 동안 메인이 시작할 수 있어 잠금 안에서 재확인한다.
function openOrWait(input: Input, timing: OpenMainClock): FoundMain | Stop {
  const { repo, fromRepo, options } = input
  const usage = openMainUsage(options, true)
  if (usage) return { code: 2, lines: [usage] }
  try {
    const pane = agentPaneTerminal()
    const handle = pane?.handle ?? process.env.ORCA_TERMINAL_HANDLE
    if (handle && allLaunches(fromRepo).some((entry) => entry.terminal === handle)) {
      return { noMain: true, lines: ["worker 는 받는 메인 세션을 열지 않는다. 지금 상황을 코디네이터에게 알린다."] }
    }
    const agent = agentOf(pane?.agentIdentity)
    const file = recordFile(repo)
    const choose = (locked: boolean): Choice => {
      const checked = findReceivingMain(repo, fromRepo)
      if (found(checked)) return checked
      if (checked.main.kind === "unknown") return fail(checked.main.error)
      const current = readRecord(file)
      if (current?.terminal === null && !locked) return withOwnerLock(openLock(repo), () => choose(true), LOCK_WAIT)
      const existing = observe(current, options, timing.now())
      if (existing) return existing
      const registered = repoRegistered(repo)
      if (registered === null) return fail(`${repo} 의 Orca 등록 여부를 읽지 못했다`)
      if (!registered) return { noMain: true, lines: [`MAIN-OPEN-UNREGISTERED ${repo}`, "받는 저장소를 Orca 에 등록한 뒤 다시 보낸다."] }
      if (!options["open-main"]) return question(input, agent, current?.terminal === null ? current.opened_at : undefined)
      if (!locked) return withOwnerLock(openLock(repo), () => choose(true), LOCK_WAIT)
      return startApproved(input, file, current, agent, timing)
    }
    // 승인 없이 처음 묻는 경우 잠금 파일조차 만들지 않는다. terminal=null 이면 열기를 끝낼 때까지 기다린다.
    const choice = choose(false)
    return "record" in choice ? waitForMain(input, choice.record, timing) : choice
  } catch (error) {
    if (error instanceof BadRecord) return { code: 1, lines: [`MAIN-OPEN-UNKNOWN 연 세션 기록을 확인한다 ${error.message}`] }
    return fail((error as Error).message)
  }
}
