// 지식 후보 폴더(<orch 루트>/knowledge/)를 읽고, 잠금 안에서 후보를 적고 상태를 바꾼다.
// 파일 꼴은 core/knowledge.schema.ts, 판정은 core/knowledge.ts, 명령 인자와 출력 줄은 knowledge/knowledge-candidates.ts, 적는 기준은 lib/help/knowledge.ts 의 도움말이 소유한다.
//
// 자리: pathOf('knowledge') 다. 워크트리에서 불러도 주 checkout 의 orch 폴더라, worker 와 코디네이터가 적은 후보가 같은 자리에 같은 꼴로 남는다(스펙 REQ3).
// 잠금: 후보 파일을 고치는 모든 길은 <orch 루트>/knowledge/.lock 하나(modules/file-lock.ts) 안에서 읽고 판정하고 쓴다.
//       쓰기는 임시 파일 뒤 rename 이다. 여러 worker 가 같은 주제를 함께 적어도 사실 줄이 차례로 더해진다.
// 설정: knowledge.layers 가 있으면 층 값이 그 안에 있어야 한다. 설정이 없거나 설정 파일을 읽지 못하면 층 값을 보지 않는다(스펙 DECISION12, REQ12).

import { splitNext } from "../help/next.ts"
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { bundleKeyFromCard, parseBundleKey } from "../../core/knowledge-bundle-key.ts"
import { bundleCardId, ownCardKey } from "./knowledge-card.ts"
import { applyCancel, latest, stateReason } from "../../core/approvals.ts"
import { ConfigError } from "../../core/config.ts"
import { DEFAULT_KNOWLEDGE_SEARCH_TIMEOUT_SEC, DEFAULT_KNOWLEDGE_STALE_DAYS } from "../../core/config-keys.ts"
import { readKeys } from "../../core/config-zone.ts"
import {
  type Candidate,
  canSet,
  decideAdd,
  dropReasonOf,
  dropRepeatSlug,
  repeatedDropReason,
  sameDropReason,
  type Fact,
  factBlocks,
  FIELDS,
  fixBlocked,
  freeId,
  idBase,
  isStale,
  publicFixBlocked,
  type Kind,
  keepFacts,
  kindOf,
  MERGEABLE,
  OPEN,
  parse,
  parseReplySummary,
  parseSearchTsv,
  render,
  replyOutcome,
  type SearchHit,
  textProblem,
  statusAfterMerge,
  withFact,
  withField,
  withMemo,
} from "../../core/knowledge.ts"
import { previewSha, readApprovals, updateApprovals } from "../board/approvals.ts"
import { readKnowledgeState, reservedCandidates, started, usedBundleBinding } from "./knowledge-due.ts"
import type { BundleBinding, KnowledgeDay, KnowledgeState } from "./knowledge-state.schema.ts"
import { findReceivingMain, resolveReceiver, type MainResult } from "../coordinator/main-coordinator.ts"
import { clearOpenedMain, ensureMain, type OpenMainClock, type OpenMainOptions } from "../coordinator/open-main.ts"
import { nightDate } from "./night-log.ts"
import type { RunResult } from "../proc.ts"
import { orchRequest } from "../../request/orch-request.ts"
import { boardApproval } from "../../board/board-approval.ts"
import { parseRequestId } from "../coordinator/requests.ts"
import { loadConfig } from "../config.ts"
import { real } from "../fs.ts"
import { git, mainCheckout } from "../git.ts"
import { localDate, oneLine } from "./study.ts"
import { judgment, render as renderFeedback } from "./feedback.ts"
import { pathOf } from "../paths.ts"
import { findSecret } from "../../core/knowledge-secrets.ts"
import { knowledgeDeliveryId } from "../../core/knowledge-harvest.ts"
import { candidatesHash, matchesTopic, PAYLOAD_KIND, PAYLOAD_VERSION, type PayloadCandidate, payloadBody, PUBLIC_LAYER, publicDeliveryId, sha256 } from "../../core/knowledge-public.ts"
import { publicCacheDir, type PublicRead, readPublicDocs } from "./knowledge-public-read.ts"
import { previewDir, save, saveSnapshot, underLock, writeState } from "./knowledge-state.ts"
import { knowledgeDir, scan, sendCandidates } from "./knowledge-read.ts"
import { makeFolder } from "../folder-place.ts"

export { previewDir } from "./knowledge-state.ts"
export { bundleCardId } from "./knowledge-card.ts"
export { knowledgeDir, scan, type Scan } from "./knowledge-read.ts"

export function isOpen(candidate: Candidate): boolean {
  return candidate.status !== null && OPEN.has(candidate.status)
}

// 설정의 층 목록. 설정이 없으면 null 이다. 설정 파일을 읽지 못하면 warn 으로 알리고 null 이다(후보를 잃지 않는다)
export function configuredLayers(repo: string, warn: (line: string) => void): string[] | null {
  let body: { layers: unknown }
  try {
    body = readKeys(loadConfig(repo), "knowledge", ["layers"])
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    warn(`설정을 읽지 못해 층 값을 보지 않는다: ${e.message}`)
    return null
  }
  if (body.layers === undefined) return null
  if (!Array.isArray(body.layers) || !body.layers.every((x) => typeof x === "string")) {
    warn("knowledge.layers 가 문자열 목록이 아니라 층 값을 보지 않는다. orch doctor 로 설정을 확인한다")
    return null
  }
  return body.layers.map((x) => x.trim())
}

// 적은 곳 칸. 주 checkout 이 아닌 워크트리에서 부르면 `worker <워크트리 이름>`, 아니면 `코디네이터` 다
export function writerOf(repo: string): string {
  const top = git(repo, ["rev-parse", "--show-toplevel"])
  const dir = top.code === 0 ? top.stdout.trim() : ""
  if (dir === "" || real(dir) === mainCheckout(repo)) return "코디네이터"
  return `worker ${basename(dir)}`
}

export type AddInput = { layer: string; topic: string; fact: string; source: string; kind: Kind; repoDoc?: string; fix?: string; from: string; date?: string }

export type AddResult =
  | { action: "added"; id: string; status: string; file: string }
  | { action: "merged"; id: string; status: string; file: string }
  | { action: "dropped"; id: string; reason: string }

// inProcess 가 테스트에서 멈추는 시계는 Date.now 다. 인자 없는 new Date() 는 그 시계를 보지 않아 실제 오늘이 된다.
function clockNow(given?: Date): Date {
  return given ?? new Date(Date.now())
}

// 같은 후보를 찾아 사실을 더하거나 새 파일을 만든다. 판정은 core/knowledge.ts 의 decideAdd 다
export function addCandidate(repo: string, input: AddInput): AddResult {
  const date = input.date ?? localDate(clockNow())
  const fact: Fact = { date, fact: input.fact, source: input.source, from: input.from }
  return underLock(repo, (dir) => {
    const { candidates } = scan(dir)
    const state = readKnowledgeState(repo)
    const approvals = Object.values(state.days).some((day) => day.pending) ? readApprovals(repo) : { seq: 0, entries: [] }
    const started = reservedCandidates(repo, state, nightDate(clockNow()), new Map(candidates.map((c) => [c.id, c.status ?? ""])), approvals)
    const decision = decideAdd(
      candidates.map((c) => (c.status !== null && MERGEABLE.has(c.status) && started.has(c.id) ? { ...c, status: "보냄" } : c)),
      { layer: input.layer, topic: input.topic, kind: input.kind, repoDoc: input.repoDoc, fix: input.fix },
    )
    if (decision.action === "dropped") {
      const value = decision.target.values["상태"] ?? "뺌"
      return { action: "dropped", id: decision.target.id, reason: value.replace(/^뺌\s*[:：]?\s*/, "") || "이유 없음" }
    }
    if (decision.action === "merge") {
      const target = decision.target
      const before = target.status ?? "후보"
      const after = statusAfterMerge(before as "보류" | "후보", input.source)
      const file = join(dir, `${target.id}.md`)
      save(file, withFact(target, fact, after !== before ? after : undefined))
      return { action: "merged", id: target.id, status: after, file }
    }
    const status = input.source.trim() === "" ? "보류" : "후보"
    const taken = new Set(readdirSafe(dir))
    const id = freeId(idBase(date, input.layer, input.topic), (x) => taken.has(`${x}.md`))
    const file = join(dir, `${id}.md`)
    save(
      file,
      render(
        {
          종류: input.kind,
          층: input.layer,
          주제: input.topic,
          상태: status,
          "적은 날": date,
          "원본 문서": input.repoDoc ?? "",
          "고칠 쪽": input.fix ?? "",
          이전: decision.previous?.id ?? "",
        },
        [fact],
      ),
    )
    return { action: "added", id, status, file }
  })
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

export type SetResult = { ok: true; id: string; value: string; criteria?: string } | { ok: false; reason: string }

// 코디네이터가 사용자 결정이나 문서 PR 뒤에 상태를 바꾼다. 바꿀 수 있는 전이는 core/knowledge.ts 의 canSet 이다.
// 뺌의 이유가 이미 뺀 다른 후보와 같으면 스킬 개선 후보를 하나 만든다. 비교와 파일 이름은 core/knowledge.ts, 적는 기준은 lib/help/knowledge.ts 의 도움말이 소유한다.
export function setStatus(repo: string, id: string, next: "뺌" | "넘김", note: string): SetResult {
  return underLock(repo, (dir) => {
    let c = scan(dir).candidates.find((x) => x.id === id)
    if (!c) return { ok: false, reason: `${id} 후보가 없다. orch knowledge list 로 id 를 본다` }
    if (c.status === null) return { ok: false, reason: `${id} 의 상태를 모른다: ${c.values["상태"] ?? ""}` }
    const count = c.status === "후보" && kindOf(c) !== "저장소 문서" ? selfFactCount(repo, c) : null
    if (count === null && !canSet(c, next)) return { ok: false, reason: `${id} 는 ${c.values["상태"]} 에서 ${next} 로 바꿀 수 없다` }
    // 뺌 은 지금 카드에 보인 사실까지 모두 빼겠다는 결정이라 승인받거나 처리한 수로 나누지 않는다. 직접 처리할 본문이 있으면 카드에 보이지 않은 사실만 새 후보로 남긴다
    const dropped = next === "뺌" && count !== null ? Math.max(count, carriedCount(repo, c.id)) : count
    const shown = dropped ?? (next === "넘김" && c.status === "후보" && kindOf(c) === "저장소 문서" ? approvedDocCount(repo, c.id) : null)
    if (shown !== null) c = splitExtra(dir, c, shown)
    const value = `${next}: ${note}`
    save(join(dir, `${c.id}.md`), `${withField(c.lines, c, "상태", value).join("\n")}`)
    const criteria = next === "뺌" ? recordRepeatedDrop(repo, dir, note) : undefined
    return criteria ? { ok: true, id: c.id, value, criteria } : { ok: true, id: c.id, value }
  })
}

// 같은 뺀 이유가 둘 이상이면 feedback/<slug>.md 를 하나 만든다. 파일이 있으면 다시 만들지 않고, 상태 변경은 그대로 둔다.
function recordRepeatedDrop(repo: string, dir: string, note: string): string | undefined {
  const dropped = scan(dir).candidates.filter((candidate) => candidate.status === "뺌")
  const reasons = dropped.map((candidate) => dropReasonOf(candidate.values["상태"] ?? ""))
  if (!repeatedDropReason(reasons, note)) return undefined
  const slug = dropRepeatSlug(note)
  const folder = pathOf("feedback", repo)
  const file = join(folder, `${slug}.md`)
  if (existsSync(file)) return undefined
  const same = dropped.filter((candidate) => sameDropReason(dropReasonOf(candidate.values["상태"] ?? ""), note)).map((candidate) => candidate.id)
  const listed = same.sort().join(", ")
  const shown = oneLine(note)
  makeFolder(folder)
  try {
    writeFileSync(
      file,
      renderFeedback("지식 후보를 같은 이유로 다시 뺐다", {
        스킬: "orch (skills/orch/scripts/lib/help/knowledge.ts)",
        대상: "core 스킬",
        상황: "지식 후보를 뺌으로 바꾸면서 같은 이유를 다시 적었다",
        문제: `뺀 이유가 후보 ${listed} 에서 반복된다. 적는 기준이 그 경우를 지식 후보로 남겨 다음에도 같은 후보가 생긴다. 이유: ${shown}`,
        "바라는 기능": "그 이유를 지식 후보 경계에서 빼고, 읽어야 하는 쪽이 스킬이나 도구 하나면 그 문서 고침으로 보낸다",
        근거: `orch knowledge set --status 뺌 의 메모가 같은 후보 ${listed}`,
        판단: judgment({
          cause: "적는 기준이 그 이유를 지식 후보에서 빼지 않는다",
          times: same.length,
          unguarded: "orch knowledge add 는 앞서 뺀 이유와 비교하지 않는다",
        }),
        상태: "후보",
      }),
      { flag: "wx" },
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined
    throw error
  }
  return slug
}

// ── 아침 묶음, 보낸 결과 읽기, 보내기(설계 「묶음 단계와 진행 표시」, 「보내기」, 「보낸 결과 읽기」) ──
//
// 진행 표시(knowledge.json)의 형식은 knowledge-state.schema.ts 가 정의하고, 후보와 같은 잠금 안에서 읽고 쓴다.
// 오래 걸리는 일(겹침 검색, 요청 보내기, 회신 조회, 카드 확인)은 잠금 밖에서 하고, 결과를 쓸 때 잠금 안에서 후보 상태를 다시 읽는다.
// 겹침 검색은 맥락 문서 저장소 주 checkout 에서 `<knowledge.search> <주제>` 를 부르고 `<층>/<파일>\t<날짜 또는 ->` 줄을 읽는다(core 의 parseSearchTsv).

export type DayEntry = KnowledgeDay
export const SEARCH_BUDGET_MS = 120_000
export const DAY_KEEP = 30
export const NO_CONFIG_LINE = "맥락 문서 저장소 설정이 없다. orch config set knowledge.repo <맥락 문서 저장소 경로나 이름> 으로 설정하면 넘길 수 있다"

export type Settings = { repo: string | null; search: string[] | null; timeoutSec: number; staleDays: number }
export const STALE_DAYS = DEFAULT_KNOWLEDGE_STALE_DAYS

// 설정을 읽지 못하면 warn 으로 알리고 설정이 없는 것으로 본다(스펙 REQ12)
export function knowledgeSettings(repo: string, warn: (line: string) => void): Settings {
  // 키 정의 표의 꼴이 틀린 값을 없음으로 바꾸고 기본값을 채운다(core/config-keys.ts 의 KNOWLEDGE)
  try {
    const body = readKeys(loadConfig(repo), "knowledge", ["repo", "search", "search_timeout_sec", "stale_days"])
    return { repo: body.repo ?? null, search: body.search ?? null, timeoutSec: body.search_timeout_sec, staleDays: body.stale_days }
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    warn(`설정을 읽지 못해 맥락 문서 저장소 설정이 없는 것으로 본다: ${e.message}`)
    return { repo: null, search: null, timeoutSec: DEFAULT_KNOWLEDGE_SEARCH_TIMEOUT_SEC, staleDays: STALE_DAYS }
  }
}

// 공개 지식 설정(docs/features/knowledge/knowledge-public-repo/design.md). 받는 쪽 허용 목록과 검색 원격은 송신 목적지 repo 와 따로 읽는다.
// 설정을 읽지 못하거나 꼴이 틀리면 없는 것으로 본다. 허용 목록이 없으면 공개 수신을 막는다
export type PublicSettings = { sources: string[] | null; remote: string | null }

export function publicSettings(repo: string, warn: (line: string) => void): PublicSettings {
  try {
    const body = readKeys(loadConfig(repo), "knowledge", ["public_sources", "public_remote"])
    return { sources: body.public_sources ?? null, remote: body.public_remote ?? null }
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    warn(`설정을 읽지 못해 공개 지식 설정이 없는 것으로 본다: ${e.message}`)
    return { sources: null, remote: null }
  }
}

export type SearchRun = (argv: string[], cwd: string, timeoutMs: number) => { code: number | null; stdout: string; timedOut: boolean; error?: string }

const runSearch: SearchRun = (argv, cwd, timeoutMs) => {
  const done = spawnSync(argv[0], argv.slice(1), { cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 })
  const timedOut = (done.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || (done.signal !== null && done.status === null && done.error === undefined)
  return { code: done.status, stdout: done.stdout ?? "", timedOut, error: done.error && !timedOut ? done.error.message : undefined }
}

// 맥락 문서 저장소 주 checkout. 경로가 아니면 orch request send --to 와 같은 방법으로 이름을 푼다
export type ContextDir = (to: string) => string | { error: string }

function defaultContextDir(repo: string): ContextDir {
  return (to) => {
    try {
      const found = resolveReceiver(to, mainCheckout(repo))
      if (found.ok) return found.repo
      return { error: found.error ?? (found.candidates.length ? `같은 이름 저장소가 ${found.candidates.length}개다` : "저장소를 찾지 못했다") }
    } catch (e) {
      return { error: (e as Error).message }
    }
  }
}

export type ReplyQuery = (q: { to: string; repo: string; run: string; deliveryId: string }) => { ok: true; state: string; reason: string | null; summary: string | null } | { ok: false; error: string }

function lastJson(stdout: string): Record<string, unknown> | null {
  const lines = stdout.trim().split(/\r?\n/).reverse()
  for (const line of lines) {
    try {
      const value = JSON.parse(line)
      if (value && typeof value === "object") return value as Record<string, unknown>
    } catch {
      /* 다음 줄 */
    }
  }
  return null
}

// 예전 자식 프로세스 실행처럼 시간 한도를 넘긴 호출은 종료 코드 없음(null)과 빈 출력으로 본다
function asChild(done: RunResult): { status: number | null; stdout: string; stderr: string } {
  return done.timedOut ? { status: null, stdout: "", stderr: "" } : { status: done.code, stdout: done.stdout, stderr: done.stderr }
}

const queryReply: ReplyQuery = (q) => {
  const done = asChild(orchRequest(["get", "--to", q.to, "--repo", q.repo, "--run", q.run, "--delivery-id", q.deliveryId, "--json"], { timeoutMs: 60_000 }))
  const body = lastJson(done.stdout ?? "")
  if (done.status !== 0 || !body || typeof body.state !== "string") {
    const why = (body && typeof body.reason === "string" ? body.reason : "") || (done.stderr ?? "").trim().split("\n").pop() || `종료 코드 ${done.status}`
    return { ok: false, error: why.replace(/\s+/g, " ") }
  }
  const result = body.result as { summary?: unknown } | null
  return { ok: true, state: body.state, reason: typeof body.reason === "string" ? body.reason : null, summary: result && typeof result.summary === "string" ? result.summary : null }
}

export type SyncResult = { lines: string[]; mismatched: number; waiting: Map<number, string> }

function requestNumberOf(value: string): number | null {
  const m = /^보냄\s*[:：]\s*R(\d+)\b/.exec(value)
  return m ? Number(m[1]) : null
}

// 보낸 후보의 회신을 읽어 상태를 바꾼다(설계 「보낸 결과 읽기」). 회신을 기다리는 후보가 있으면 돈 날짜를 syncedOn 에 적는다
export function syncReplies(repo: string, opts: { now?: Date; to: string | null; query?: ReplyQuery }): SyncResult {
  const today = nightDate(clockNow(opts.now))
  const query = opts.query ?? queryReply
  const out: SyncResult = { lines: [], mismatched: 0, waiting: new Map() }
  type Job = { date: string; number: number; deliveryId: string; run: string; ids: string[]; to: string | null; extended: boolean }
  const jobs: Job[] = underLock(repo, (dir) => {
    const state = readKnowledgeState(repo)
    const byId = new Map(scan(dir).candidates.map((c) => [c.id, c]))
    const found: Job[] = []
    // 다시 열린 후보를 다른 묶음으로 보냈으면 그 묶음의 회신만 읽는다. 목적지가 바뀌면 요청 번호가 같을 수 있다
    const resent = (date: string, number: number, id: string) =>
      Object.entries(state.days).some(([other, day]) => other !== date && day.delivery?.number === number && id in day.candidates && !day.returned?.includes(id))
    for (const [date, day] of Object.entries(state.days)) {
      const number = day.delivery?.number
      if (!number || !day.run || !day.delivery) continue
      // returned 만 적고 후보 상태를 쓰기 전에 끊긴 후보는 아직 보냄이라 회신을 다시 읽는다
      const ids = Object.keys(day.candidates).filter((id) => requestNumberOf(byId.get(id)?.values["상태"] ?? "") === number && !(day.returned?.includes(id) && resent(date, number, id)))
      // 공개 전송은 처음 보낸 목적지에서 회신을 읽고 확장 결과(미반영)를 해석한다
      if (ids.length) found.push({ date, number, deliveryId: day.delivery.id, run: day.run, ids, to: day.public?.destination ?? day.plain?.destination ?? opts.to, extended: day.public !== undefined })
    }
    return found
  })
  const answers = new Map<Job, ReturnType<ReplyQuery>>()
  for (const job of jobs) if (job.to !== null) answers.set(job, query({ to: job.to, repo: mainCheckout(repo), run: job.run, deliveryId: job.deliveryId }))
  if (!jobs.length) return out
  underLock(repo, (dir) => {
    const byId = new Map(scan(dir).candidates.map((c) => [c.id, c]))
    const state = readKnowledgeState(repo)
    for (const job of jobs) {
      const day = state.days[job.date]
      if (day?.delivery?.id !== job.deliveryId || day.delivery.number !== job.number || day.run !== job.run) continue
      const answer = answers.get(job)
      if (!answer) continue
      if (!answer.ok) {
        out.lines.push(`KNOWLEDGE-REPLY-UNKNOWN R${job.number} ${answer.error}`)
        out.waiting.set(job.number, "조회 실패")
        continue
      }
      const replies = parseReplySummary(answer.summary, job.extended)
      let mismatch = 0
      for (const id of job.ids) {
        const c = byId.get(id)
        if (!c || requestNumberOf(c.values["상태"] ?? "") !== job.number) continue
        const outcome = replyOutcome(answer.state, answer.reason, replies.get(id))
        if (outcome.action === "mismatch") mismatch += 1
        if (outcome.action !== "set") continue
        if (outcome.value === "후보" && !day.returned?.includes(id)) {
          day.returned = [...(day.returned ?? []), id]
          writeState(repo, state)
        }
        let text = withField(c.lines, c, "상태", outcome.value).join("\n")
        if (outcome.memo) text = withMemo(text, outcome.memo)
        save(join(dir, `${id}.md`), text)
        out.lines.push(`KNOWLEDGE-REPLY ${id} ${outcome.value}`)
      }
      if (mismatch > 0) {
        out.mismatched += mismatch
        out.lines.push(`KNOWLEDGE-REPLY-MISMATCH R${job.number} ${mismatch}`)
      }
      if (["sent", "accepted", "held"].includes(answer.state) || mismatch > 0) out.waiting.set(job.number, answer.state)
    }
    state.syncedOn = today
    writeState(repo, state)
  })
  return out
}

// publicDocs 는 공개 지식 문서 읽기(knowledge.public_remote 의 기본 브랜치 고정 커밋). 테스트는 가짜를 넣는다
export type BundleDeps = { search?: SearchRun; contextDir?: ContextDir; query?: ReplyQuery; searchBudgetMs?: number; publicDocs?: (repo: string, remote: string) => PublicRead }
export type BundleOptions = { mode?: "morning" | "explicit"; now?: Date; rebuild?: boolean; out?: (line: string) => void; warn?: (line: string) => void; deps?: BundleDeps }

// hits 는 검색에 걸린 쪽과 마지막 확인 날짜다. 오래된 쪽 판정(PR 3)이 읽는다
// each 는 찾은 쪽마다 한 항목이다. text 는 그것을 한 줄로 붙인 글이다
type Overlap = { text: string; kind: "new" | "hit" | "unknown" | "off"; hits?: SearchHit[]; each?: string[] }

const overlapText = (each: string[]) => ({ text: each.join(", "), each })

function searchAll(topics: Array<{ id: string; topic: string }>, settings: Settings, deps: BundleDeps, repo: string): Map<string, Overlap> {
  const out = new Map<string, Overlap>()
  if (settings.repo === null) {
    for (const t of topics) out.set(t.id, { text: "확인 안 함(설정 없음)", kind: "off" })
    return out
  }
  const fail = (why: string) => {
    for (const t of topics) if (!out.has(t.id)) out.set(t.id, { text: `겹침 확인 못 함: ${why}`, kind: "unknown" })
  }
  if (settings.search === null) {
    fail("검색 명령 설정 없음")
    return out
  }
  const dir = (deps.contextDir ?? defaultContextDir(repo))(settings.repo)
  if (typeof dir !== "string") {
    fail(`맥락 문서 저장소를 찾지 못했다(${dir.error})`)
    return out
  }
  const run = deps.search ?? runSearch
  const deadline = Date.now() + (deps.searchBudgetMs ?? SEARCH_BUDGET_MS)
  for (const t of topics) {
    const left = deadline - Date.now()
    if (left <= 0) break
    const got = run([...settings.search, t.topic], dir, Math.min(settings.timeoutSec * 1000, left))
    if (got.timedOut) out.set(t.id, { text: "겹침 확인 못 함: 시간 한도를 넘겼다", kind: "unknown" })
    else if (got.error !== undefined) out.set(t.id, { text: `겹침 확인 못 함: ${got.error}`, kind: "unknown" })
    else if (got.code !== 0) out.set(t.id, { text: `겹침 확인 못 함: 종료 코드 ${got.code}`, kind: "unknown" })
    else {
      const hits = parseSearchTsv(got.stdout)
      if (hits === null) out.set(t.id, { text: "겹침 확인 못 함: 출력 형식이 다르다", kind: "unknown" })
      else if (hits.length === 0) out.set(t.id, { text: "새 쪽", kind: "new" })
      else out.set(t.id, { ...overlapText(hits.map((h) => h.path)), kind: "hit", hits })
    }
  }
  fail("검색 시간 한도")
  return out
}

function previousNote(c: Candidate, byId: Map<string, Candidate>): string {
  const prev = c.values["이전"]
  if (!prev) return ""
  const p = byId.get(prev)
  return `이전 후보 ${prev}${p ? ` ${p.values["상태"] ?? ""}` : ""}; `
}

function renderBundle(input: {
  date: string
  settings: Settings
  picked: Candidate[]
  overlaps: Map<string, Overlap>
  byId: Map<string, Candidate>
  waiting: Candidate[]
  waitingState: Map<number, string>
  summary: string
}): string {
  const lines = [`# 지식 묶음 ${input.date}`, ""]
  if (input.settings.repo === null) lines.push(NO_CONFIG_LINE, "")
  const block = (c: Candidate) => {
    lines.push(`#### ${c.id} ${c.values["주제"] ?? ""}`, "")
    const kind = kindOf(c)
    const overlap = input.overlaps.get(c.id)
    // 찾은 쪽이 여럿이면 한 줄에 붙이지 않는다. 이 글은 승인 카드로 게시되고, 긴 줄은 표기 검사가 경고한다
    const each = overlap?.each && overlap.each.length > 1 ? overlap.each : []
    if (kind !== "저장소 문서") lines.push(`- 겹침: ${previousNote(c, input.byId)}${each.length ? `${each.length}곳` : (overlap?.text ?? "확인 안 함")}`, ...each.map((one) => `  - ${one}`))
    if (kind === "저장소 문서") lines.push(`- 원본 문서: ${c.values["원본 문서"] ?? ""}`)
    if (kind === "기존 쪽 고침") lines.push(`- 고칠 쪽: ${c.values["고칠 쪽"] ?? ""}`)
    for (const b of factBlocks(c)) lines.push(...b.lines)
    lines.push("")
  }
  const fresh = input.picked.filter((c) => kindOf(c) === "새 사실")
  lines.push("## 새 사실", "")
  if (!fresh.length) lines.push("- 없음", "")
  for (const layer of [...new Set(fresh.map((c) => c.values["층"] ?? ""))].sort()) {
    lines.push(`### 층 ${layer}`, "")
    for (const c of fresh.filter((x) => (x.values["층"] ?? "") === layer)) block(c)
  }
  for (const [title, kind] of [
    ["기존 쪽 고침", "기존 쪽 고침"],
    ["이 저장소 문서 고침", "저장소 문서"],
  ] as const) {
    const list = input.picked.filter((c) => kindOf(c) === kind)
    lines.push(`## ${title}`, "")
    if (!list.length) lines.push("- 없음", "")
    for (const c of list) block(c)
  }
  lines.push("## 회신 기다림", "")
  if (!input.waiting.length) lines.push("- 없음")
  for (const c of input.waiting) {
    const n = requestNumberOf(c.values["상태"] ?? "")
    lines.push(`- ${c.id} ${c.values["주제"] ?? ""}: ${c.values["상태"] ?? ""}${n !== null && input.waitingState.has(n) ? ` (요청 상태 ${input.waitingState.get(n)})` : ""}`)
  }
  lines.push("", "## 개수", "", input.summary, "")
  return lines.join("\n")
}

// 지난 날짜의 열린 knowledge-* 카드를 닫는다. 그 카드의 후보는 아직 후보라 오늘 묶음에 들어 있다
function closePastCards(repo: string, today: string): void {
  const past = (id: string) => {
    const key = ownCardKey(repo, id)
    return key !== null && parseBundleKey(key)!.date < today
  }
  if (!readApprovals(repo).entries.some((entry) => entry.state === "open" && past(entry.id))) return
  updateApprovals(repo, (file, now) => {
    let next = file
    for (const entry of file.entries) {
      if (entry.state !== "open" || !past(entry.id)) continue
      const done = applyCancel(next, entry.id, "replaced", now)
      if ("file" in done) next = done.file
    }
    return { file: next, result: null }
  })
}

function dayBefore(date: string, days: number): string {
  const t = Date.parse(`${date}T00:00:00Z`) - days * 86_400_000
  return new Date(t).toISOString().slice(0, 10)
}

const defaultPublicDocs = (repo: string, remote: string): PublicRead => readPublicDocs({ remote, gitDir: publicCacheDir(repo), cwd: repo })

// 공개 층 후보의 겹침. 머지된 공개 문서의 경로와 마지막 확인 날짜를 보인다. 성공한 무결과, 조회 실패, 날짜 모름을 나눈다
function publicOverlap(read: PublicRead, topic: string): Overlap {
  if (!read.ok) return { text: `공개 문서 조회 실패(${read.error})`, kind: "unknown" }
  const hits = read.files.filter((f) => matchesTopic(f, topic))
  if (!hits.length) return { text: `공개 문서 없음(커밋 ${read.commit.slice(0, 12)})`, kind: "new" }
  return {
    ...overlapText(hits.map((h) => `${h.path} 확인 ${h.verified ?? "날짜 모름"}`)),
    kind: "hit",
    hits: hits.map((h) => ({ path: h.path, layer: PUBLIC_LAYER, verified: h.verified })),
  }
}

// 오래된 공개 문서를 다시 확인할 고침 후보로 만든다(스펙 REQ10). 오늘 후보가 없어도 만든다. 잠금 안에서 부른다.
// 주제는 문서의 주제, 고칠 쪽은 문서 경로다. 사용자가 공개 화면에서 다시 확인한 사실을 같은 주제와 --fix 로 더하면 이 후보에 합쳐진다.
// 열린 고침이 있거나 같은 확인 날짜로 만든 고침을 뺐으면(publicFixBlocked) 만들지 않는다
function makePublicStaleFixes(dir: string, all: Candidate[], read: PublicRead, input: { today: string; written: string; staleDays: number; layers: string[] | null }): Candidate[] {
  if (!read.ok) return []
  if (input.layers !== null && !input.layers.includes(PUBLIC_LAYER)) return []
  const made: Candidate[] = []
  const known = [...all]
  for (const f of read.files) {
    if (f.verified === null || !isStale(input.today, f.verified, input.staleDays)) continue
    if (publicFixBlocked(known, f.path, f.verified)) continue
    const topic = f.doc?.topic ?? f.key
    if (textProblem(topic) !== null || findSecret(topic) !== null) continue
    const taken = new Set(readdirSafe(dir))
    const id = freeId(idBase(input.written, PUBLIC_LAYER, topic), (x) => taken.has(`${x}.md`))
    const text = render({ 종류: "기존 쪽 고침", 층: PUBLIC_LAYER, 주제: topic, 상태: "후보", "적은 날": input.written, 겹침: f.path, "고칠 쪽": f.path }, [
      { date: input.written, fact: `마지막 확인 ${f.verified}, 기준 ${input.staleDays}일`, source: `실측 ${input.today}, ${f.path} 의 공개 문서`, from: "묶음 단계" },
    ])
    save(join(dir, `${id}.md`), text)
    const c = parse(text, id)
    if (!c) continue
    made.push(c)
    known.push(c)
  }
  return made
}

// 겹침 검색에 걸린 쪽 가운데 마지막 확인이 기준 날수보다 오래된 쪽을 고침 후보로 만든다(스펙 REQ11, 설계 「겹침 검색」). 잠금 안에서 부른다.
// 층은 경로의 첫 조각, 주제는 경로, 사실은 `마지막 확인 <날짜>, 기준 <날수>일`, 출처는 `실측 <날짜>, <경로> 의 검색 결과` 라 후보로 만들어진다.
// 같은 쪽의 고침이 열려 있거나 뺀 것이면(fixBlocked), 설정 knowledge.layers 밖의 층이면, 경로가 사실 줄에 들어갈 수 없거나 비밀값 꼴이면 만들지 않는다.
// 돌려주는 것은 만든 후보와 날짜 모름 쪽 수다
function makeStaleFixes(
  dir: string,
  all: Candidate[],
  overlaps: Map<string, Overlap>,
  input: { today: string; written: string; staleDays: number; layers: string[] | null },
): { made: Candidate[]; unknown: number } {
  const seen = new Map<string, SearchHit>()
  for (const o of overlaps.values()) for (const h of o.hits ?? []) if (!seen.has(h.path)) seen.set(h.path, h)
  const made: Candidate[] = []
  let unknown = 0
  const known = [...all]
  for (const hit of seen.values()) {
    if (hit.verified === null) {
      unknown += 1
      continue
    }
    if (!isStale(input.today, hit.verified, input.staleDays)) continue
    if (fixBlocked(known, hit.path)) continue
    if (input.layers !== null && !input.layers.includes(hit.layer)) continue
    if (textProblem(hit.path) !== null || findSecret(hit.path) !== null) continue
    const taken = new Set(readdirSafe(dir))
    const id = freeId(idBase(input.written, hit.layer, hit.path), (x) => taken.has(`${x}.md`))
    const text = render({ 종류: "기존 쪽 고침", 층: hit.layer, 주제: hit.path, 상태: "후보", "적은 날": input.written, 겹침: hit.path, "고칠 쪽": hit.path }, [
      { date: input.written, fact: `마지막 확인 ${hit.verified}, 기준 ${input.staleDays}일`, source: `실측 ${input.today}, ${hit.path} 의 검색 결과`, from: "묶음 단계" },
    ])
    save(join(dir, `${id}.md`), text)
    const c = parse(text, id)
    if (!c) continue
    made.push(c)
    known.push(c)
    overlaps.set(id, { text: hit.path, kind: "hit" })
  }
  return { made, unknown }
}

// 아침 묶음 단계(설계 「묶음 단계와 진행 표시」). 종료 코드를 돌려준다. 넘길 것이 없으면 아무것도 내지 않는다
export function bundleStep(repo: string, opts: BundleOptions = {}): number {
  const now = clockNow(opts.now)
  const out = opts.out ?? ((line: string) => console.log(line))
  const warn = opts.warn ?? ((line: string) => process.stderr.write(`knowledge: ${line}\n`))
  const deps = opts.deps ?? {}
  const date = nightDate(now)
  const settings = knowledgeSettings(repo, warn)

  // 1. 보낸 결과 읽기
  const explicit = opts.mode === "explicit"
  const synced: SyncResult = explicit ? { lines: [], mismatched: 0, waiting: new Map() } : syncReplies(repo, { now, to: settings.repo, query: deps.query })
  for (const line of synced.lines) out(line)

  const before = readKnowledgeState(repo)
  const existing = before.days[date]
  if (!explicit && !opts.rebuild && existing && (started(existing) || latest(readApprovals(repo), bundleCardId(repo, date)))) {
    out(`KNOWLEDGE-BUNDLED ${date}`)
    return 0
  }

  const first = scan(knowledgeDir(repo))
  const reserved = reservedCandidates(repo, before, date, new Map(first.candidates.map((c) => [c.id, c.status ?? ""])), readApprovals(repo))
  const picked = first.candidates.filter((c) => c.status === "후보" && kindOf(c) !== null && !reserved.has(c.id))
  const remote = picked.length || !explicit ? publicSettings(repo, warn).remote : null
  const publicRead = remote === null ? null : (deps.publicDocs ?? defaultPublicDocs)(repo, remote)
  const stalePublic = !explicit && publicRead?.ok ? publicRead.files.some((f) => f.verified !== null && isStale(date, f.verified, settings.staleDays)) : false
  if (!picked.length && !stalePublic && !opts.rebuild) return 0

  // 4. 겹침 검색(잠금 밖). 공개 층 후보는 공개 문서와 대조한다
  const isPublicCandidate = (c: Candidate) => publicRead !== null && (c.values["층"] ?? "").trim() === PUBLIC_LAYER
  const topics = picked.filter((c) => kindOf(c) !== "저장소 문서" && !isPublicCandidate(c)).map((c) => ({ id: c.id, topic: c.values["주제"] ?? "" }))
  const overlaps = searchAll(topics, settings, deps, repo)
  for (const c of picked) if (publicRead !== null && isPublicCandidate(c) && kindOf(c) !== "저장소 문서") overlaps.set(c.id, publicOverlap(publicRead, c.values["주제"] ?? ""))
  const allowedLayers = settings.repo === null ? null : configuredLayers(repo, warn)

  // 6. 잠금 안에서 다시 읽고 쓴다
  const result = underLock(repo, (dir) => {
    const all = scan(dir).candidates
    const byId = new Map(all.map((c) => [c.id, c]))
    const state = readKnowledgeState(repo)
    const approvals = readApprovals(repo)
    const days = Object.entries(state.days)
      .filter(([key]) => parseBundleKey(key)!.date === date)
      .sort(([a], [b]) => parseBundleKey(b)!.sequence - parseBundleKey(a)!.sequence)
    const sending = (key: string, day: KnowledgeDay) => started(day) || usedBundleBinding(day, latest(approvals, bundleCardId(repo, key))) !== null
    // 보내지 못한 채 승인만 쓰인 카드는 다시 승인받을 수 없다. 그 후보는 다음 순번의 새 카드에 담는다.
    // 승인됐어도 보낼 후보가 남지 않은 카드(직접 처리했거나 모두 뺐다)는 끝난 묶음이다. 보내라고 안내하면 보낼 후보가 없어 실패한다
    const finished = (key: string, day: KnowledgeDay): Record<string, number> | null => {
      const candidates = approvedCounts(repo, approvals, key, day)
      if (candidates === null || sendCandidates(dir, { candidates }).length) return null
      // 채팅으로 승인한 뒤 다시 묶은 카드에 승인받지 않은 것이 있으면 그 카드로 마저 승인받는다
      const chatOnly = day.approved === null && cardCounts(repo, approvals, key, day) === null
      const open = Object.entries(day.candidates).filter(([id]) => byId.get(id)?.status === "후보")
      return chatOnly && open.some(([id, count]) => count > (candidates[id] ?? 0)) ? null : candidates
    }
    const spent = (key: string, day: KnowledgeDay) => latest(approvals, bundleCardId(repo, key))?.state === "used" || finished(key, day) !== null
    const pending = explicit
      ? days.find(([key, day]) => !sending(key, day) && !spent(key, day))
      : state.days[date] && !sending(date, state.days[date])
        ? ([date, state.days[date]] as const)
        : undefined
    if (!explicit && state.days[date] && sending(date, state.days[date])) return opts.rebuild ? "refused" : "bundled"
    if (opts.rebuild && !pending && days.length) return "refused"
    const sequence = days.length ? parseBundleKey(days[0][0])!.sequence + 1 : 1
    if (!Number.isSafeInteger(sequence)) throw new Error("묶음 순번의 한도를 넘었다")
    const key = pending?.[0] ?? (sequence === 1 ? date : `${date}-${sequence}`)
    const card = latest(approvals, bundleCardId(repo, key))
    if (stateReason(card) === null || card?.state === "used") return explicit && card ? { approved: card } : "bundled"
    if (!explicit && !opts.rebuild && card) return "bundled"
    const blocked = reservedCandidates(repo, state, date, new Map(all.map((c) => [c.id, c.status ?? ""])), approvals)
    // 끝난 묶음에 남은 저장소 문서 후보는 이미 승인받았고 이 저장소가 고치는 중이다. 같은 날 다시 승인을 묻지 않는다.
    // 묶은 뒤 더해진 사실은 승인받지 않았으므로 새 후보로 떼어 다음 순번에 묶는다
    if (explicit) {
      for (const [key, day] of days) {
        for (const [id, count] of Object.entries(finished(key, day) ?? {})) {
          blocked.add(id)
          const c = byId.get(id)
          // 같은 후보를 뒤 묶음에서 사실을 더해 다시 승인받았으면 많은 쪽을 쓴다
          if (c?.status === "후보") byId.set(id, splitExtra(dir, c, approvedDocCount(repo, id) ?? count))
        }
      }
      for (const c of scan(dir).candidates) {
        if (byId.has(c.id)) continue
        all.push(c)
        byId.set(c.id, c)
      }
    }
    const still = all.filter((c) => c.status === "후보" && kindOf(c) !== null && !blocked.has(c.id))
    // 오래된 공개 문서의 다시 확인 고침. 다른 층 후보와 한 묶음이 되면 보낼 수 없으므로(MIXED_LAYERS) 그런 날은 만들지 않는다
    const mixed = still.some((c) => (c.values["층"] ?? "").trim() !== PUBLIC_LAYER)
    const publicFixes =
      !explicit && publicRead !== null && !mixed ? makePublicStaleFixes(dir, all, publicRead, { today: date, written: localDate(now), staleDays: settings.staleDays, layers: allowedLayers }) : []
    for (const c of publicFixes) {
      all.push(c)
      byId.set(c.id, c)
      still.push(c)
      const page = c.values["고칠 쪽"] ?? ""
      const verified = publicRead?.ok ? (publicRead.files.find((f) => f.path === page)?.verified ?? null) : null
      overlaps.set(c.id, { text: `${page} 확인 ${verified ?? "날짜 모름"}`, kind: "hit" })
    }
    if (!still.length) return null
    // 오래된 쪽 고침 후보(PR 3). 만든 후보도 오늘 묶음에 들어간다
    const activeOverlaps = new Map(
      still.flatMap((c) => {
        const overlap = overlaps.get(c.id)
        return overlap ? [[c.id, overlap] as const] : []
      }),
    )
    const stale = makeStaleFixes(dir, all, activeOverlaps, { today: date, written: localDate(now), staleDays: settings.staleDays, layers: allowedLayers })
    for (const c of stale.made) {
      all.push(c)
      byId.set(c.id, c)
      still.push(c)
    }
    for (const c of still) {
      const overlap = overlaps.get(c.id)
      if (overlap && overlap.kind !== "off") save(join(dir, `${c.id}.md`), withField(c.lines, c, "겹침", overlap.text).join("\n"))
    }
    const candidates = Object.fromEntries(still.map((c) => [c.id, factBlocks(c).length]))
    const previous = state.days[key]
    const same =
      previous?.snapshot &&
      Object.keys(candidates).length === Object.keys(previous.snapshot.candidates).length &&
      Object.entries(candidates).every(([id, count]) => previous.snapshot?.candidates[id] === count)
    const registered = card ? previous?.bindings?.[card.version] : undefined
    if (same && card?.state === "open" && registered?.snapshot.hash === previous.snapshot?.hash && registered?.sha256 === card.preview?.sha256) return null
    const day = previous ?? { candidates, approved: null, delivery: null, run: null }
    if (previous && !day.snapshot && card && parseBundleKey(key)!.sequence === 1) {
      day.legacy = { version: card.version, previewSha: card.preview?.sha256 ?? null, candidates: day.candidates }
    }
    day.candidates = candidates
    state.days[key] = day
    const cutoff = dayBefore(date, DAY_KEEP)
    for (const [d, day] of Object.entries(state.days)) {
      if (parseBundleKey(d)!.date >= cutoff) continue
      const number = day.delivery?.number
      const waiting = !!number && Object.keys(day.candidates).some((id) => requestNumberOf(byId.get(id)?.values["상태"] ?? "") === number)
      const applying = day.applied === false && Object.keys(day.candidates).some((id) => !day.returned?.includes(id) && byId.get(id)?.status === "후보")
      const incomplete = sending(d, day) && ((!number && !day.applied) || applying)
      if (!waiting && !incomplete) delete state.days[d]
    }
    const waiting = all.filter((c) => c.status === "보냄")
    const pass = still.filter((c) => kindOf(c) !== "저장소 문서")
    const layers = new Map<string, number>()
    for (const c of pass) layers.set(c.values["층"] ?? "", (layers.get(c.values["층"] ?? "") ?? 0) + 1)
    const count = (kind: Overlap["kind"]) => pass.filter((c) => overlaps.get(c.id)?.kind === kind).length
    const summary = [
      `층별 ${
        layers.size
          ? [...layers]
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([l, n]) => `${l}=${n}`)
              .join(",")
          : "-"
      }`,
      `새 쪽 ${count("new")}`,
      `겹침 ${count("hit")}`,
      `확인 못 함 ${count("unknown")}`,
      `고침 ${pass.filter((c) => kindOf(c) === "기존 쪽 고침").length}`,
      `보류 ${all.filter((c) => c.status === "보류").length}`,
      `저장소 문서 ${still.length - pass.length}`,
      `회신 기다림 ${waiting.length}`,
      `회신 형식 다름 ${synced.mismatched}`,
    ].join(" ")
    // 공개 문서의 날짜 모름도 센다. 날짜 모름 문서는 고침 후보로 만들지 않는다
    const publicUnknown = publicRead?.ok ? publicRead.files.filter((f) => f.verified === null).length : 0
    const unknownDates = stale.unknown + publicUnknown
    const counts = unknownDates > 0 ? `${summary} 날짜 모름 ${unknownDates}` : summary
    const file = join(previewDir(repo, key), "bundle.md")
    makeFolder(dirname(file))
    const markdown = renderBundle({ date: key, settings, picked: still, overlaps, byId, waiting, waitingState: synced.waiting, summary: counts })
    day.snapshot = saveSnapshot(repo, key, markdown, candidates)
    save(file, markdown)
    writeState(repo, state)
    return { key, file, summary }
  })
  if (result === null) return 0
  if (result === "bundled") {
    out(`KNOWLEDGE-BUNDLED ${date}`)
    return 0
  }
  if (result === "refused") {
    out(`KNOWLEDGE-REBUILD-REFUSED ${date}`)
    return 1
  }
  if (result.approved) {
    out(`KNOWLEDGE-APPROVED ${result.approved.id} ${result.approved.version}`)
    return 0
  }
  closePastCards(repo, date)
  // 카드 id 가 knowledge-<묶음 키> 와 다른 저장소(승인 파일이 다른 루트에 있다)는 줄 끝에 그 id 를 알린다
  const cardId = bundleCardId(repo, result.key)
  out(`KNOWLEDGE-BUNDLE ${result.key} ${result.file} ${result.summary}${settings.repo === null ? ` ${NO_CONFIG_LINE}` : ""}${cardId === `knowledge-${result.key}` ? "" : ` 카드 ${cardId}`}`)
  return 0
}

// ── 보내기 ──

export type CardVerdict = { ok: true } | { ok: false; reason: string }
export type CardCheck = (card: string, version: number, peek?: true) => CardVerdict | Promise<CardVerdict>
export type Deliver = (q: { to: string; repo: string; run: string; title: string; bodyFile: string; deliveryId: string }) => { number: number | null; error: string | null }
export type MainCheck = (dir: string) => MainResult
export type SendDeps = { checkCard?: CardCheck; deliver?: Deliver; findMain?: MainCheck; contextDir?: ContextDir; cancelCard?: (card: string) => void; openMainClock?: OpenMainClock }
export type SendOptions = {
  card: string
  version?: number
  chat?: boolean
  direct?: boolean
  run: string
  openMain?: OpenMainOptions
  notMain?: string
  now?: Date
  out?: (line: string) => void
  warn?: (line: string) => void
  deps?: SendDeps
}

const checkCardDefault =
  (repo: string): CardCheck =>
  async (card, version, peek) => {
    const done = asChild(await boardApproval(["check", card, "--version", String(version), "--repo", repo, ...(peek ? ["--peek"] : [])], { timeoutMs: 120_000 }))
    if (done.status === 0 && /APPROVAL-OK/.test(done.stdout ?? "")) return { ok: true }
    const text = `${done.stdout ?? ""}\n${done.stderr ?? ""}`
    const line = text.split("\n").find((l) => l.includes("APPROVAL-REJECT")) ?? text.trim().split("\n").pop() ?? `종료 코드 ${done.status}`
    return {
      ok: false,
      reason:
        splitNext(line)
          .head.replace(/^.*APPROVAL-REJECT\s*/, "")
          .trim() || `종료 코드 ${done.status}`,
    }
  }

const deliverDefault: Deliver = (q) => {
  const done = asChild(
    orchRequest(["send", "--to", q.to, "--repo", q.repo, "--run", q.run, "--title", q.title, "--body-file", q.bodyFile, "--delivery-id", q.deliveryId, "--json"], { timeoutMs: 120_000 }),
  )
  const body = lastJson(done.stdout ?? "")
  const number = body && typeof body.id === "string" ? parseRequestId(body.id) : null
  if (done.status === 0 && number !== null) return { number, error: null }
  const why =
    (body && typeof body.code === "string" ? `${body.code} ` : "") +
    ((body && typeof body.reason === "string" ? body.reason : "") || (done.stderr ?? "").trim().split("\n").pop() || `종료 코드 ${done.status}`)
  return { number, error: why.replace(/\s+/g, " ").trim() }
}

const findMainDefault =
  (repo: string): MainCheck =>
  (dir) =>
    findReceivingMain(dir, mainCheckout(repo)).main

function cancelCardDefault(repo: string): (card: string) => void {
  return (card) => {
    updateApprovals(repo, (file, now) => {
      const done = applyCancel(file, card, "chat", now)
      return { file: "file" in done ? done.file : file, result: null }
    })
  }
}

function sendSection(c: Candidate, count?: number): string {
  return [
    `### ${c.id}`,
    "",
    `종류: ${c.values["종류"] ?? ""}`,
    `제안 층: ${c.values["층"] ?? ""}`,
    `주제: ${c.values["주제"] ?? ""}`,
    `겹침: ${c.values["겹침"] ?? ""}`,
    `고칠 쪽: ${kindOf(c) === "기존 쪽 고침" ? (c.values["고칠 쪽"] ?? "") : ""}`,
    `고칠 이유: ${kindOf(c) === "기존 쪽 고침" ? "아래 사실 줄" : ""}`,
    "",
    ...factBlocks(c)
      .slice(0, count)
      .flatMap((b) => b.lines),
    "",
  ].join("\n")
}

function sendBody(date: string, sections: string[], self = false): string {
  const lines = [`# 지식 묶음 ${date}`, "", "후보마다 절 하나다. 제안 층은 적은 쪽의 제안이고 최종 층은 받는 쪽이 정한다.", "", ...sections]
  if (self) return [...lines, "처리가 끝나면 후보마다 orch knowledge set 으로 결과를 적는다.", ""].join("\n")
  lines.push(
    "## 회신 형식",
    "",
    "처리가 끝나면 orch request done <번호> --scope-version <버전> --result-file <JSON> 으로 닫는다.",
    "merged_prs 는 마무리가 기록한 PR 과 같게 두고, summary 에 후보마다 한 줄을 탭으로 나눠 쓴다.",
    "",
    "```text",
    "<후보 id>\t넘김\t<PR 주소>",
    "<후보 id>\t뺌\t<이유>",
    "```",
    "",
  )
  return lines.join("\n")
}

// 후보의 사실 묶음이 count 개보다 많으면 넘는 묶음을 이전 칸을 단 새 파일로 떼어 내고, 남긴 후보를 돌려준다. 잠금 안에서 부른다
function splitExtra(dir: string, c: Candidate, count: number): Candidate {
  const extra = factBlocks(c).slice(count)
  if (!extra.length) return c
  const taken = new Set(readdirSafe(dir))
  const written = localDate(clockNow())
  const newId = freeId(idBase(written, c.values["층"] ?? "", c.values["주제"] ?? ""), (x) => taken.has(`${x}.md`))
  const head = FIELDS.map((f) =>
    `${f}: ${f === "상태" ? (extra.some((b) => b.sourced) ? "후보" : "보류") : f === "적은 날" ? written : f === "이전" ? c.id : f === "겹침" ? "" : (c.values[f] ?? "")}`.trimEnd(),
  )
  save(join(dir, `${newId}.md`), ["---", ...head, "---", ...extra.flatMap((b) => b.lines), ""].join("\n"))
  const kept = keepFacts(c, count)
  save(join(dir, `${c.id}.md`), kept)
  return parse(kept, c.id) ?? c
}

function selfBodyFile(repo: string, date: string): string {
  return join(previewDir(repo, date), "self.md")
}

// 카드로 승인받은 후보마다 사실 수. 저장소 문서 후보뿐인 카드는 승인 확인이 승인을 쓰므로(board/board-approval.ts) 쓴 카드도 센다
function cardCounts(repo: string, approvals: ReturnType<typeof readApprovals>, key: string, day: KnowledgeDay): Record<string, number> | null {
  const card = latest(approvals, bundleCardId(repo, key))
  if (!card || (card.state !== "used" && stateReason(card) !== null)) return null
  return day.bindings?.[card.version]?.snapshot.candidates ?? day.candidates
}

function mostCounts(a: Record<string, number>, b: Record<string, number>): Record<string, number> {
  const merged = { ...a }
  for (const [id, count] of Object.entries(b)) merged[id] = Math.max(merged[id] ?? 0, count)
  return merged
}

// 이 묶음에서 승인받은 후보마다 사실 수. 채팅으로 승인하고 직접 처리한 뒤 새 카드를 승인받았으면 둘을 합친다. 승인이 없으면 null 이다
function approvedCounts(repo: string, approvals: ReturnType<typeof readApprovals>, key: string, day: KnowledgeDay): Record<string, number> | null {
  if (day.approved !== null) return day.candidates
  const card = cardCounts(repo, approvals, key, day)
  return day.selfApproved && card ? mostCounts(day.selfApproved, card) : (day.selfApproved ?? card)
}

// 승인받은 카드에 보였던 저장소 문서 후보의 사실 수. 그 뒤 더해진 사실까지 함께 닫지 않게 한다. 승인받은 카드가 없거나 기록을 읽지 못하면 null 이다.
// 보낸 묶음은 채팅 승인으로 카드가 cancelled 가 됐거나 승인 기록이 정리됐어도 day.approved 로 안다. 저장소 문서 후보만 든 카드는 보낸 기록이 없어 승인 기록이 정리되면 모른다
function approvedDocCount(repo: string, id: string): number | null {
  try {
    const approvals = readApprovals(repo)
    const counts = Object.entries(readKnowledgeState(repo).days).flatMap(([key, day]) => approvedCounts(repo, approvals, key, day)?.[id] ?? [])
    return counts.length ? Math.max(...counts) : null
  } catch {
    return null
  }
}

// 보드에 올린 카드에 보인 그 후보의 사실 수 가운데 가장 많은 것. 다시 묶기만 하고 올리지 않은 카드의 사실은 사용자가 보지 못했으므로 세지 않는다
function carriedCount(repo: string, id: string): number {
  const shown = Object.values(readKnowledgeState(repo).days).flatMap((day) => [day.legacy?.candidates, ...Object.values(day.bindings ?? {}).map((binding) => binding.snapshot.candidates)])
  return Math.max(0, ...shown.map((candidates) => candidates?.[id] ?? 0))
}

// 겹침 칸은 묶을 때마다 검색 결과로 다시 쓴다. 본문을 만든 뒤 바뀌어도 같은 후보로 보게 비교에서 뺀다
function withoutOverlap(text: string): string {
  return text.replace(/^겹침: .*$/gm, "겹침:")
}

// 직접 처리 결과를 적을 때 본문에 포함됐던 사실만 닫을 수 있게 한다.
function selfFactCount(repo: string, c: Candidate): number | null {
  let state: KnowledgeState
  try {
    state = readKnowledgeState(repo)
  } catch {
    // 깨진 묶음 기록에 기대어 직접 처리 결과를 적을 수는 없다. 기존 set 전이는 계속 쓸 수 있다.
    return null
  }
  for (const [date, day] of Object.entries(state.days).sort(([a], [b]) => b.localeCompare(a))) {
    // 본문은 승인받은 카드의 사실 수로 만든다. 그 뒤 사실을 더해 다시 묶었으면 지금 묶음의 수와 다르다
    const shown = [day.candidates, day.selfApproved, day.legacy?.candidates, ...Object.values(day.bindings ?? {}).map((binding) => binding.snapshot.candidates)]
    const counts = [...new Set(shown.flatMap((candidates) => candidates?.[c.id] ?? []))].sort((a, b) => b - a)
    if (!counts.length) continue
    try {
      const body = withoutOverlap(readFileSync(selfBodyFile(repo, date), "utf8"))
      const count = counts.find((n) => body.includes(withoutOverlap(`\n${sendSection(c, n)}\n`)))
      if (count !== undefined) return count
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
    }
  }
  return null
}

const NO_SEND_CANDIDATES = "KNOWLEDGE-SEND-FAIL 보낼 후보가 없다. 묶은 후보가 모두 닫혔거나 보냈거나 저장소 문서 후보뿐이다"
const MIXED_LAYERS = "KNOWLEDGE-SEND-FAIL 공개 층과 다른 층 후보를 한 묶음으로 보내지 않는다. 한쪽을 set --status 뺌 으로 빼고 bundle --rebuild 로 다시 묶는다"

// 보낼 후보가 모두 공개 층이면 공개 전송이다(설계 「수신과 최종 승인」). 첫 승인 고정본이 있으면 그대로 공개 전송이다
function sendMode(dir: string, day: KnowledgeDay): "public" | "plain" | "mixed" {
  if (day.public) return "public"
  if (day.plain) return "plain"
  const list = sendCandidates(dir, day)
  const pub = list.filter(({ candidate }) => (candidate.values["층"] ?? "").trim() === PUBLIC_LAYER).length
  if (pub === 0) return "plain"
  return pub === list.length ? "public" : "mixed"
}

const FACT_LINE = /^- (\d{4}-\d{2}-\d{2}) (.*?) \| 출처: (.*?) \| 적은 곳: .*$/

// 공개 전송 데이터의 후보. 메모 줄은 옮기지 않는다
function payloadCandidate(c: Candidate): PayloadCandidate {
  const facts = factBlocks(c).flatMap((b) => {
    const m = FACT_LINE.exec(b.lines[0])
    return m ? [{ date: m[1], fact: m[2].trim(), source: m[3].trim() === "없음" ? "" : m[3].trim() }] : []
  })
  return { id: c.id, layer: (c.values["층"] ?? "").trim(), topic: c.values["주제"] ?? "", kind: c.values["종류"] ?? "", fix: kindOf(c) === "기존 쪽 고침" ? (c.values["고칠 쪽"] ?? "") : "", facts }
}

// approved 는 승인 범위(approvalScope)의 후보다. 묶음을 다시 만들었어도 승인받은 카드에 보인 것만 처리하게 한다
function prepareSelfBody(repo: string, date: string, chat: boolean, approved: Record<string, number> | null, out: (line: string) => void): number {
  return underLock(repo, (dir) => {
    const state = readKnowledgeState(repo)
    const day = state.days[date]
    if (day?.delivery?.number) {
      out(`KNOWLEDGE-ALREADY-SENT R${day.delivery.number}`)
      return 0
    }
    const candidates = approved ?? day?.candidates ?? {}
    const list = sendCandidates(dir, { candidates })
    if (!day || !list.length) {
      out(NO_SEND_CANDIDATES)
      return 1
    }
    const file = selfBodyFile(repo, date)
    makeFolder(dirname(file))
    save(
      file,
      sendBody(
        date,
        list.map(({ candidate, count }) => sendSection(candidate, count)),
        true,
      ),
    )
    if (chat) {
      day.selfApproved = mostCounts(day.selfApproved ?? {}, candidates)
      writeState(repo, state)
    }
    out(`KNOWLEDGE-SELF ${file}`)
    return 0
  })
}

// 다른 묶음이 보내기를 시작하고 아직 끝내지 못한 후보. 그 묶음을 다시 보낼 때 고정한 본문에 들어가므로 이 묶음에서도 보내면 두 번 간다
function heldByOthers(repo: string, dir: string, state: KnowledgeState, key: string): Set<string> {
  const days = Object.fromEntries(Object.entries(state.days).filter(([other]) => other !== key))
  return reservedCandidates(repo, { ...state, days }, "", new Map(scan(dir).candidates.map((c) => [c.id, c.status ?? ""])), readApprovals(repo))
}

type ApprovalScope = { candidates: Record<string, number>; binding?: BundleBinding; used: boolean }

function approvalScope(repo: string, key: string, day: KnowledgeDay, opts: SendOptions): ApprovalScope | string {
  const entry = latest(readApprovals(repo), opts.card)
  const binding = entry ? day.bindings?.[entry.version] : undefined
  const legacy = parseBundleKey(key)!.sequence === 1
  if (legacy && !day.snapshot && !binding && !entry?.preview) {
    return { candidates: day.candidates, used: false }
  }
  if (legacy && opts.chat && opts.version === undefined && !day.snapshot && !binding && entry?.state !== "used") {
    return { candidates: day.candidates, used: false }
  }
  if (!entry || entry.version !== opts.version) return "지금 등록된 카드 버전과 다르다. 미리보기를 다시 확인한다"
  if (entry.state === "used") {
    const recovery = usedBundleBinding(day, entry)
    if (!opts.chat && recovery) return { candidates: recovery.snapshot.candidates, binding: recovery, used: true }
    return "이미 사용한 승인이다"
  }
  if (opts.chat && (entry.state !== "open" || day.pending?.version === entry.version)) return "채팅 승인으로 확인할 수 없는 카드 상태다"
  if (opts.chat && entry.preview && previewSha(entry.preview.path) !== entry.preview.sha256) return "미리보기가 바뀌었다"
  if (binding && binding.sha256 === entry.preview?.sha256) return { candidates: binding.snapshot.candidates, binding, used: false }

  const old = day.legacy
  const unaffiliated = binding === undefined && legacy && (old ? old.version === entry.version && old.previewSha === (entry.preview?.sha256 ?? null) : !day.snapshot)
  if (unaffiliated) {
    const candidates = old?.candidates ?? day.candidates
    const sha = entry.preview?.sha256
    return { candidates, binding: sha ? { sha256: sha, snapshot: { hash: sha256(JSON.stringify(candidates)), candidates } } : undefined, used: false }
  }
  return "승인 버전의 확인본을 찾지 못했다. 최신 묶음을 다시 렌더링한다"
}

function applyDelivery(repo: string, dir: string, state: KnowledgeState, day: KnowledgeDay, number: number, today: string): void {
  if (day.applied !== false) return
  const byId = new Map(scan(dir).candidates.map((candidate) => [candidate.id, candidate]))
  const ids = day.plain?.ids ?? day.public?.candidates.map((candidate) => candidate.id) ?? Object.keys(day.candidates)
  for (const id of ids) {
    const candidate = byId.get(id)
    if (day.returned?.includes(id) || candidate?.status !== "후보" || kindOf(candidate) === "저장소 문서" || kindOf(candidate) === null) continue
    const kept = splitExtra(dir, candidate, day.candidates[id])
    save(join(dir, `${id}.md`), withField(kept.lines, kept, "상태", `보냄: R${number} ${today}`).join("\n"))
  }
  day.applied = true
  writeState(repo, state)
}

// 승인된 확인 범위를 먼저 기록하고, 요청 전송은 지식 잠금 밖에서 한다.
export async function sendBundle(repo: string, opts: SendOptions): Promise<number> {
  const out = opts.out ?? ((line: string) => console.log(line))
  const warn = opts.warn ?? ((line: string) => process.stderr.write(`knowledge: ${line}\n`))
  const deps = opts.deps ?? {}
  const today = localDate(clockNow(opts.now))
  const key = bundleKeyFromCard(opts.card)
  const reject = (reason: string) => {
    out(`APPROVAL-REJECT ${reason}`)
    return 1
  }
  if (!key) {
    warn(`카드 id 는 knowledge-<묶음 키> 다: ${opts.card}`)
    return 2
  }
  if (ownCardKey(repo, opts.card) === null) {
    warn(`이 저장소의 카드 id 는 ${bundleCardId(repo, key)} 다: ${opts.card}`)
    return 2
  }
  const settings = knowledgeSettings(repo, warn)
  const before = underLock(repo, (dir) => {
    const state = readKnowledgeState(repo)
    const day = state.days[key]
    if (day?.delivery?.number) applyDelivery(repo, dir, state, day, day.delivery.number, today)
    return day
  })
  if (before?.delivery?.number) {
    out(`KNOWLEDGE-ALREADY-SENT R${before.delivery.number}`)
    return 0
  }
  const destination = before?.public?.destination ?? before?.plain?.destination ?? settings.repo
  if (destination === null) {
    out("KNOWLEDGE-NO-CONFIG orch config set knowledge.repo <맥락 문서 저장소 경로나 이름>")
    return 0
  }
  if (!before) {
    warn(`${key} 묶음이 없다. orch knowledge bundle 로 만든다`)
    return 1
  }
  if (before.chatVersion !== undefined && opts.version !== undefined && before.chatVersion !== opts.version) return reject("기록한 채팅 승인과 다른 버전이다")
  if (before.approved && (before.approved.card !== opts.card || (opts.version !== undefined && before.approved.version !== (opts.chat ? "chat" : opts.version))))
    return reject("기록한 승인과 다른 버전이다")
  const scope = before.approved ? null : approvalScope(repo, key, before, opts)
  const { mode, held } = underLock(repo, (dir) => {
    const day = scope && typeof scope !== "string" ? { ...before, candidates: scope.candidates } : before
    const others = before.approved ? new Set<string>() : heldByOthers(repo, dir, readKnowledgeState(repo), key)
    const list = sendCandidates(dir, day).map(({ candidate }) => candidate.id)
    return { mode: sendMode(dir, day), held: list.length > 0 && list.every((id) => others.has(id)) ? list : [] }
  })
  if (held.length) {
    out(`KNOWLEDGE-SEND-FAIL 보낼 후보가 모두 다시 보내기를 기다리는 다른 묶음에 있다. 그 묶음을 먼저 보낸다(${held.join(", ")})`)
    return 1
  }
  if (mode === "mixed") {
    out(MIXED_LAYERS)
    return 1
  }
  if (!opts.direct) {
    const dir = (deps.contextDir ?? defaultContextDir(repo))(destination)
    if (typeof dir !== "string") {
      out(`KNOWLEDGE-SEND-FAIL 맥락 문서 저장소를 찾지 못했다(${dir.error})`)
      return 1
    }
    const initial = (deps.findMain ?? findMainDefault(repo))(dir)
    if (initial.kind === "unknown") {
      out(`KNOWLEDGE-SEND-FAIL 받는 메인을 판정하지 못했다(${initial.error})`)
      return 1
    }
    let main: Extract<MainResult, { kind: "main" }>
    if (initial.kind === "main") {
      main = initial
    } else {
      const fromRepo = mainCheckout(repo)
      const toRepo = mainCheckout(dir)
      if (toRepo === fromRepo) {
        out(`KNOWLEDGE-NO-MAIN ${dir}`)
        warn("받는 메인 세션이 없다. 그 저장소 메인을 열고 다시 보내거나, --direct 로 보낼 본문만 만들어 그 저장소 워크트리에서 처리한다")
        return 0
      }
      if (!opts.chat && opts.version === undefined) {
        warn("--version 이나 --chat 을 준다")
        return 2
      }
      if (typeof scope === "string") return reject(scope)
      if (!before.approved && !opts.chat && !scope?.used) {
        const checked = await (deps.checkCard ?? checkCardDefault(repo))(opts.card, opts.version!, true)
        if (!checked.ok) return reject(checked.reason)
      }
      const received = ensureMain(
        {
          repo: toRepo,
          fromRepo,
          title: `지식 묶음 ${key}`,
          kind: "지식 묶음",
          args: [
            "knowledge",
            "send",
            "--repo",
            fromRepo,
            "--run",
            opts.run,
            "--card",
            opts.card,
            ...(opts.version === undefined ? [] : ["--version", String(opts.version)]),
            ...(opts.chat ? ["--chat"] : []),
            ...(opts.notMain === undefined ? [] : ["--not-main", opts.notMain]),
          ],
          options: opts.openMain ?? {},
          out,
        },
        deps.openMainClock,
      )
      if (!("main" in received)) {
        if (received.noMain) out(`KNOWLEDGE-NO-MAIN ${dir}`)
        for (const line of received.lines) out(line)
        return received.other ? 1 : (received.code ?? 0)
      }
      main = received.main
    }
    if (main.terminal !== "loop") clearOpenedMain(dir, main.terminal, warn, true)
    if (mode !== "public" && (main.run === opts.run || main.run === before.run)) {
      if (opts.chat && typeof scope === "string") return reject(scope)
      return prepareSelfBody(repo, key, opts.chat === true, scope && typeof scope !== "string" ? scope.candidates : null, out)
    }
  }
  if (!before.approved && !opts.chat && opts.version === undefined) {
    warn("--version 이나 --chat 을 준다")
    return 2
  }
  if (typeof scope === "string") return reject(scope)

  if (!before.approved && !opts.chat && !scope?.used) {
    const version = opts.version!
    const pinned = underLock(repo, () => {
      const state = readKnowledgeState(repo)
      const day = state.days[key]
      if (!day || day.approved) return day?.approved?.version === version ? "confirmed" : "묶음 상태가 바뀌었다"
      const current = approvalScope(repo, key, day, opts)
      if (typeof current === "string") return current
      if (current.used) return "confirmed"
      if (current.binding) {
        day.pending = { version, binding: current.binding }
        writeState(repo, state)
      }
      return null
    })
    if (pinned !== null && pinned !== "confirmed") return reject(pinned)
    if (pinned === null) {
      const checked = await (deps.checkCard ?? checkCardDefault(repo))(opts.card, version)
      if (!checked.ok) {
        const recovered = underLock(repo, () => {
          const state = readKnowledgeState(repo)
          const day = state.days[key]
          if (!day || day.approved) return day?.approved?.version === version
          const current = approvalScope(repo, key, day, opts)
          if (typeof current !== "string" && current.used) return true
          if (day.pending?.version === version) {
            delete day.pending
            writeState(repo, state)
          }
          return false
        })
        if (!recovered) return reject(checked.reason)
      }
    }
  }

  const prepared = underLock(repo, (dir) => {
    const state = readKnowledgeState(repo)
    const day = state.days[key]
    if (!day) return { error: "묶음이 없다" }
    if (day.delivery?.number) return { number: day.delivery.number }
    const version = opts.chat ? ("chat" as const) : opts.version
    if (day.approved && ((version !== undefined && day.approved.version !== version) || (day.chatVersion !== undefined && opts.version !== undefined && day.chatVersion !== opts.version)))
      return { error: "기록한 승인과 다른 버전이다" }
    if (!day.approved) {
      const current = approvalScope(repo, key, day, opts)
      if (typeof current === "string") return { error: current }
      if (current.binding && !opts.chat && !current.used) return { error: "카드 사용 기록을 확인하지 못했다" }
      day.candidates = current.candidates
      day.approved = { card: opts.card, version: version! }
      if (opts.chat && opts.version !== undefined) day.chatVersion = opts.version
      delete day.pending
    }
    const sendKind = sendMode(dir, day)
    if (sendKind === "mixed") return { error: MIXED_LAYERS }
    const isPublic = sendKind === "public"
    const deliveryId = day.delivery?.id ?? (isPublic ? publicDeliveryId(key, day.approved.version) : knowledgeDeliveryId(key, day.approved.version))
    day.delivery = { id: deliveryId, number: null }
    const run = (day.run ??= opts.run)
    const file = join(previewDir(repo, key), "send.md")
    const to = day.public?.destination ?? day.plain?.destination ?? destination
    const others = day.public || day.plain ? new Set<string>() : heldByOthers(repo, dir, state, key)
    const fresh = sendCandidates(dir, day).filter(({ candidate }) => !others.has(candidate.id))
    let body: string
    let ids: string[]
    if (isPublic) {
      if (!day.public) {
        const candidates = fresh.map(({ candidate, count }) => payloadCandidate(parse(keepFacts(candidate, count), candidate.id)!))
        day.public = { deliveryId, destination: to, hash: candidatesHash(candidates), candidates }
      }
      ids = day.public.candidates.map((candidate) => candidate.id)
      body = payloadBody({ kind: PAYLOAD_KIND, version: PAYLOAD_VERSION, bundle: key, deliveryId, source: { repo: mainCheckout(repo), run }, candidates: day.public.candidates, hash: day.public.hash })
    } else {
      day.plain ??= {
        destination: to,
        body: sendBody(
          key,
          fresh.map(({ candidate, count }) => sendSection(candidate, count)),
        ),
        ids: fresh.map(({ candidate }) => candidate.id),
      }
      ids = day.plain.ids
      body = day.plain.body
    }
    if (day.applied) return { empty: true }
    writeState(repo, state)
    if (!ids.length) return { empty: true }
    makeFolder(dirname(file))
    save(file, body)
    for (const { candidate, count } of fresh) {
      const kept = splitExtra(dir, candidate, count)
      if (opts.direct && ids.includes(candidate.id)) save(join(dir, `${candidate.id}.md`), withField(kept.lines, kept, "상태", `보냄: 직접 ${today}`).join("\n"))
    }
    if (opts.direct) {
      day.applied = true
      writeState(repo, state)
    }
    return { file, ids, deliveryId, run, to, chat: day.approved.version === "chat" }
  })
  if ("error" in prepared) return reject(prepared.error!)
  if ("number" in prepared) {
    out(`KNOWLEDGE-ALREADY-SENT R${prepared.number}`)
    return 0
  }
  if ("empty" in prepared) {
    out(NO_SEND_CANDIDATES)
    return 1
  }
  if (prepared.chat) (deps.cancelCard ?? cancelCardDefault(repo))(opts.card)
  if (opts.direct) {
    out(`KNOWLEDGE-DIRECT ${prepared.file}`)
    return 0
  }
  const sent = (deps.deliver ?? deliverDefault)({ to: prepared.to, repo: mainCheckout(repo), run: prepared.run, title: `지식 묶음 ${key}`, bodyFile: prepared.file, deliveryId: prepared.deliveryId })
  if (sent.number === null) {
    // 확인 생략 문장의 거절은 아무것도 기록하지 않는다. 고정한 본문을 두면 후보를 고쳐도 같은 본문으로 계속 거절되므로 다음에 후보에서 다시 만든다
    if (sent.error?.startsWith("REQUEST-CONSENT-UNQUOTED ")) {
      underLock(repo, () => {
        const state = readKnowledgeState(repo)
        const day = state.days[key]
        if (day?.delivery?.id !== prepared.deliveryId || day.delivery.number) return
        delete day.plain
        writeState(repo, state)
      })
      warn("후보 파일에서 걸린 문장을 고치거나 orch knowledge set --id <id> --status 뺌 --note <이유> 로 빼고 다시 send 한다")
    }
    out(`KNOWLEDGE-SEND-FAIL ${sent.error ?? "요청 번호를 받지 못했다"}`)
    return 1
  }
  const number = sent.number
  underLock(repo, (dir) => {
    const state = readKnowledgeState(repo)
    const day = state.days[key]
    if (day?.delivery?.id !== prepared.deliveryId) return
    day.delivery.number = number
    day.applied ??= false
    writeState(repo, state)
    applyDelivery(repo, dir, state, day, number, today)
  })
  if (sent.error) warn(`요청 R${number} 은 기록됐지만 알림이 확인되지 않았다(${sent.error}). 받는 쪽 루프가 다시 전한다`)
  out(`KNOWLEDGE-SENT R${number} ${prepared.ids.length}`)
  return 0
}
