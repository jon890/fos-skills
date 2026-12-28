// gh 실행 결과만 캐시한다. 인자와 응답은 호출 기록에 남기지 않는다.
// 캐시의 형식은 gh-cache.schema.ts 와 gh-cache-scope.schema.ts, gh-generation.schema.ts 가, 호출 기록의 형식은 gh-log.schema.ts 가 정의한다. caller 는 lib/github/gh-caller.ts, 한도 초과 공유 표시는 lib/github/gh-rate-limit.ts 가 정한다.

import { alive } from "../process.ts"
import { createHash, randomUUID } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { git, mainCheckout } from "../git.ts"
import { expandUser, orchDir } from "../paths.ts"
import { stateFile, StateUnavailable, type StateFile } from "../state-layout.ts"
import type { RunResult } from "../proc.ts"
import { runDeadlineLeft } from "../proc.ts"
import { isObject } from "../../core/json.ts"
import { type Entry, parseEntry, type Scopes } from "./gh-cache.schema.ts"
import { ghCaller } from "./gh-caller.ts"
import { apart, counterHeaders, counterOf, readCounters, reservedResult, reserveHold } from "./gh-counters.ts"
import { type EtagStore, isEtagFile, pruneEtags, readEtag, splitHeaders, writeEtag } from "./gh-etag.ts"
import type { GhCall, GhLookup } from "./gh-log.schema.ts"
import { activeMark, exemptFromMark, headerResetAt, headerResource, machineGhDir, markUntil, rateLimitedLine, rateLimitedResult, rateLimitOutput, readMarks, recordMark } from "./gh-rate-limit.ts"
import type { RateLimitedResult } from "./gh-rate-limit.ts"
import { readScopes, writeScopes } from "./gh-scope.ts"

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

function option(args: string[], ...names: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    for (const name of names) {
      if (args[i] === name) return args[i + 1]
      if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1)
      if (name.length === 2 && args[i].startsWith(name) && args[i].length > 2) return args[i].slice(2)
    }
  }
}

const READ_COMMANDS = new Set(["pr view", "pr list", "pr checks", "run list", "run view", "repo view"])
// GitHub 의 상태를 바꾸지 않지만 결과를 캐시하지 않는 명령. 쓰기로 세지 않아 저장소 gh 캐시를 비우지 않는다(lib/records/test-times.ts 의 artifact 내려받기)
const UNCACHED_READS = new Set(["run download"])

// GraphQL 의 주석, 여러 줄 문자열, 문자열. 여러 줄 문자열은 `\"""` 만 탈출로 보고, 문자열은 줄을 넘지 못한다
const GRAPHQL_TOKENS = /#[^\n\r]*|"""(?:\\"""|(?!\\?""")[\s\S])*"""|"(?!"")(?:\\.|[^"\\\n\r])*"/g

// 질의 글에 mutation 이 들었을 수 있는가. 브랜치 이름처럼 문자열 값 안에 있는 낱말은 세지 않는다.
// 확실하지 않으면 쓰기로 본다. 주석의 낱말은 그대로 세고, 닫히지 않은 따옴표가 남으면 어디까지가 문자열인지 몰라 쓰기로 본다
function mayMutate(query: string): boolean {
  const rest = query.replace(GRAPHQL_TOKENS, (token) => (token.startsWith("#") ? token.replaceAll('"', " ") : " "))
  return /"|\bmutation\b/.test(rest)
}

// 기본 TTL(초). 다른 도구가 바꾼 값은 이 시간이 지난 뒤 보인다. 머지 판정에 쓰는 조회는 이 캐시를 쓰지 않거나 짧게만 쓴다(lib/github/gh.ts).
//   60      표시와 목록 조회(pr view, pr list, pr checks, run list, run view), REST GET, GraphQL query, 종료 PR 이 없는 기록 조회
//   300     repo view, 브랜치 규칙 GET. 드물게 바뀐다
//   86400   url 만 읽는 repo view. gh 가 고르는 기준 저장소가 바뀌면 캐시 키가 달라진다(gh-call.ts 의 baseRemotes). 공개 여부처럼 바뀔 수 있는 필드는 300 이다
//   86400   종료 PR 을 찾은 pr list --state merged, closed. 지난 결과는 바뀌지 않는다
// 호출 수를 실측으로 비교할 때는 같은 PR, 같은 시간, 같은 동시 프로세스 조건을 쓴다. 재현하지 못하면 테스트에서 센 수임을 밝힌다.
function defaultTtl(args: string[], result?: RunResult, prHistory = true): number {
  let seconds = 60
  const command = args.slice(0, 2).join(" ")
  if (READ_COMMANDS.has(command)) {
    if (args.includes("--watch") || args.includes("--web")) return 0
    if (args[0] === "repo") seconds = repoUrlOnly(args) ? 86_400 : 300
    if (
      command === "pr list" &&
      prHistory &&
      result &&
      option(args, "--json") &&
      ["merged", "closed"].includes(option(args, "--state", "-s") ?? "") &&
      option(args, "--jq", "-q", "--template", "-t") === undefined
    ) {
      try {
        const rows: unknown = JSON.parse(result.stdout)
        if (!Array.isArray(rows) || !rows.every(isObject)) return 0
        if (rows.length > 0) seconds = 86_400
      } catch {
        return 0
      }
    }
  } else if (args[0] === "api") {
    const method = option(args, "-X", "--method")?.toUpperCase()
    const query = option(args, "-f", "-F", "--field", "--raw-field")
    const graphql = args.includes("graphql")
    if (args.some((arg) => arg === "--input" || arg.startsWith("--input="))) return 0
    if (graphql) {
      // query 파일, stdin, 축약 query, mutation 여부를 확신할 수 없으면 실행한다.
      const fields = args.filter((arg) => arg.startsWith("query="))
      if (fields.length !== 1 || !/^query=\s*(query\b|\{)/.test(fields[0]) || mayMutate(fields[0])) return 0
      if (method && method !== "POST" && method !== "GET") return 0
    } else if ((method && method !== "GET") || (!method && query !== undefined) || args.includes("--input")) return 0
    if (args.some((arg) => arg.includes("/rules/branches/"))) seconds = 300
  } else return 0
  return seconds
}

// 저장소 주소만 읽는 repo view 인가. 필드가 하나라도 더 있으면 아니다
export function repoUrlOnly(args: string[]): boolean {
  return args[0] === "repo" && args[1] === "view" && option(args, "--json") === "url"
}

function readOnly(args: string[]): boolean {
  if (READ_COMMANDS.has(args.slice(0, 2).join(" ")) || UNCACHED_READS.has(args.slice(0, 2).join(" "))) return true
  if (args[0] !== "api") return false
  if (args.includes("graphql")) return defaultTtl(args) > 0
  const method = option(args, "-X", "--method")?.toUpperCase()
  const hasBody = option(args, "-f", "-F", "--field", "--raw-field", "--input") !== undefined
  return (method ?? (hasBody ? "POST" : "GET")) === "GET"
}

export function readTtl(args: string[], result?: RunResult, prHistory = true): number {
  const seconds = defaultTtl(args, result, prHistory)
  if (seconds === 0 || process.env.ORCH_GH_CACHE === "0") return 0
  const override = Number(process.env.ORCH_GH_CACHE_TTL_SECONDS)
  return process.env.ORCH_GH_CACHE_TTL_SECONDS !== undefined && Number.isFinite(override) && override >= 0 ? override : seconds
}

export function pollSeconds(attempt: number, base = 60): number {
  const minimum = Math.min(300, Math.max(60, base))
  return Math.min(300, minimum * 2 ** Math.min(attempt, 10))
}

// 머지 큐의 체크 확인 간격. min 에서 시작해 두 배씩 늘리고 max 에서 멈춘다. 기본(60, 300)은 pollSeconds(attempt) 와 같다.
// expectedLeft 를 주면(저장소의 보통 CI 시간에서 지금 도는 체크의 경과를 뺀 초) 그 시각을 넘겨 자지 않는다.
// 보통 시간이 지난 뒤에는 min 간격으로 본다. CI 가 끝난 뒤 max 만큼 늦게 알아채지 않게 하려는 것이다
export function queuePollSeconds(attempt: number, min = 60, max = 300, expectedLeft: number | null = null): number {
  const backoff = Math.min(max, min * 2 ** Math.min(attempt, 10))
  if (expectedLeft === null) return backoff
  return Math.min(backoff, Math.max(min, expectedLeft))
}

// 날짜(YYYY-MM-DD)마다 하나인 호출 기록
export const ghLogFile = (repo: string, date: string): StateFile => stateFile(repo, "gh", "logs", `${date}.jsonl`)

// 상태를 둘 수 있는 자리인가. git 저장소가 아닌 폴더에는 orch 루트를 새로 만들지 않는다. 그런 폴더에서 부른 진단이나 조회가 `.orch` 를 남기지 않게 한다.
// 이미 있는 루트와, ORCH_DIR 의 절대경로로 따로 정한 루트는 그대로 쓴다. 상대경로는 그 폴더 안에 생기므로 기본 자리와 같게 본다.
// 소유자가 다른 폴더처럼 git 이 실패하는 저장소도 있어, 루트를 둘 폴더에 .git 이 보이면 저장소로 본다.
// 조상의 .git 은 보지 않는다. git 이 그것을 쓰지 못하면 루트를 둘 자리는 조회한 폴더 자신이라 그 폴더에 `.orch` 가 생긴다. 보이지 않으면(bare 저장소, GIT_DIR) git 에 묻는다.
// 머신 폴더의 한도 초과 표시는 이 판정과 상관없이 읽고 쓴다
function mayKeepState(repo: string): boolean {
  if (isAbsolute(expandUser(process.env.ORCH_DIR ?? "")) || existsSync(orchDir(repo))) return true
  return existsSync(join(mainCheckout(repo), ".git")) || git(repo, ["rev-parse", "--git-dir"]).code === 0
}

// 저장소의 gh 상태 폴더. 캐시와 기록을 둔다. 배치가 바뀔 수 있어 구간마다 지금 경로를 받는다. gh 는 구간 밖에서 실행한다.
// 상태를 둘 자리가 아니거나(mayKeepState), 폴더를 쓸 수 없거나 상태를 옮기는 중이라 구간을 열지 못하면 캐시와 표시 없이 gh 를 부른다. 캐시가 없다고 GitHub 조회를 실패로 만들지 않는다
type GhState = { <T>(work: (root: string) => T, otherwise: T): T; release(work: (root: string) => void): void }

function ghState(repo: string): GhState {
  const dir = stateFile(repo, "gh")
  let open = mayKeepState(repo)
  const state: GhState = (work, otherwise) => {
    if (!open) return otherwise
    try {
      return dir.write(work)
    } catch (error) {
      // 한 번 기다렸으면 이 호출에서는 다시 기다리지 않는다
      if (error instanceof StateUnavailable) open = false
      return otherwise
    }
  }
  state.release = (work) => {
    try {
      dir.release(work, open ? {} : { waitMs: 0 })
    } catch {
      /* 호출 결과를 유지한다. */
    }
  }
  return state
}

// 조건부 요청의 기록(gh-etag.ts)을 저장소 gh 캐시 폴더에서 읽고 쓴다
export function etagStore(repo: string): EtagStore {
  const state = ghState(repo)
  return { read: (key) => state((root) => readEtag(root, key), null), write: (key, record) => state((root) => writeEtag(root, key, record), undefined) }
}

function generation(root: string): string {
  try {
    return readFileSync(join(root, "generation"), "utf8")
  } catch {
    return ""
  }
}

// 세대를 바꿔 저장한 응답을 모두 무효로 한다. 디스크가 가득 차 세대를 적지 못하면 응답을 지운다. 지우기는 디스크가 가득 차도 된다.
// 지우면서 자리가 났을 수 있어 세대를 한 번 더 적는다. 지우지도 못하면 옛 응답이 남은 유지 시간까지 쓰일 수 있다
function invalidate(root: string): void {
  const renew = () => writeFileAtomic(join(root, "generation"), randomUUID(), { mode: 0o600 })
  try {
    renew()
  } catch {
    try {
      clearCache(root)
      renew()
    } catch {
      /* 캐시 폴더를 쓸 수 없어도 호출 결과를 유지한다. */
    }
  }
}

const scopeFile = (root: string, name: string) => join(root, "cache", `scope-${name}`)

// 범위마다 지금 표시. 좁은 쓰기가 없었으면 빈 글이다
function scopeStamps(root: string, names: readonly string[]): Scopes {
  return Object.fromEntries(
    names.map((name) => {
      try {
        return [name, readFileSync(scopeFile(root, name), "utf8")]
      } catch {
        return [name, ""]
      }
    }),
  )
}

// 쓰기가 바꾸는 범위의 표시를 바꾼다. 하나라도 못 바꾸면 모두 비운다
function invalidateScopes(root: string, names: readonly string[]): void {
  try {
    for (const name of names) writeFileAtomic(scopeFile(root, name), randomUUID(), { mode: 0o600 })
  } catch {
    invalidate(root)
  }
  removeStaleEntries(root)
}

// 표시가 달라졌거나 만료돼 쓸 수 없게 된 캐시 파일을 지운다. 표시를 모르는 옛 버전이 읽지 않게 하려는 것이다.
// scopes 가 없는 파일은 옛 버전이 적은 것이라 무엇의 응답인지 알 수 없어 함께 지운다
function removeStaleEntries(root: string): void {
  const dir = join(root, "cache")
  try {
    // 조건부 요청의 기록은 쓰기 뒤에도 맞고 클 수 있어 내용을 읽지 않고 제 상한으로만 지운다
    pruneEtags(dir)
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json") || isEtagFile(name)) continue
      try {
        const { scopes, expires } = parseEntry(JSON.parse(readFileSync(join(dir, name), "utf8")))
        if (scopes && Number(expires) > Date.now() && sameStamps(scopes, scopeStamps(root, Object.keys(scopes)))) continue
      } catch {
        /* 깨진 파일도 지운다. */
      }
      rmSync(join(dir, name), { force: true })
    }
  } catch {
    /* 캐시 폴더를 읽을 수 없으면 남긴다. 이 버전은 표시로 알아본다. */
  }
}

// 무엇을 바꾸는지 모르는 쓰기 앞에서 캐시 폴더를 비운다. 조건부 요청의 기록만 남긴다. 기록은 GitHub 가 바뀌지 않았다고 답했을 때만 쓰므로 어떤 쓰기 뒤에도 맞다.
// 범위 표시, 임시 파일, 깨진 파일은 함께 지운다. 하나씩 지우지 못하면 기록까지 통째로 비워 옛 응답을 남기지 않는다
function clearCache(root: string): void {
  const dir = join(root, "cache")
  try {
    pruneEtags(dir)
    for (const name of readdirSync(dir)) if (!isEtagFile(name)) rmSync(join(dir, name), { recursive: true, force: true })
  } catch {
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { mode: 0o700 })
  }
}

const sameStamps = (entry: Scopes | undefined, now: Scopes) => Object.entries(now).every(([name, stamp]) => (entry?.[name] ?? "") === stamp)

export type BudgetOptions = {
  lookup?: GhLookup
  lockWaitMs?: number
  passthrough?: boolean
  cacheKey?: string
  ttlSeconds?: (result: RunResult) => number
  refresh?: boolean
  // 지금 막 끝난 PR 을 찾는 목록은 과거 이력 TTL 을 쓰지 않는다.
  prHistory?: boolean
  // 이 시각(ms) 뒤에 받은 응답만 캐시로 쓴다. 틱 안의 캐시를 끈 열린 PR 조회가 그 틱에 받은 공유 목록만 쓰게 한다(lib/github/gh-open-prs.ts)
  freshSince?: number
  // 한도 초과 공유 표시(lib/github/gh-rate-limit.ts)의 키. account 는 accountKey(저장소 파일), machineAccount 는 machineAccountKey(머신 폴더), host 는 API 호스트 이름이다.
  // resetLookup 은 오류에 초기화 시각이 없을 때 자원의 초기화 시각을 읽는다(`gh api rate_limit`). 주지 않으면 표시를 읽지도 쓰지도 않는다
  // kind 와 showsHead 는 카운터를 구분한다(gh-counters.ts). kind 는 queryKind 이고, showsHead 는 이 호출이 응답 헤더를 함께 받는지다. kind 가 없으면 카운터를 모르는 것으로 본다
  limit?: {
    account: string
    machineAccount: string
    host: string
    resource: string
    kind?: string
    showsHead?: boolean
    resetLookup?: (resource: string, secondary: boolean) => number | undefined
  }
}

// pid 가 없는 잠금과 회수 표시는 이 시간이 지난 뒤에만 지운다. 잠금을 막 만든 프로세스가 pid 를 쓰기 전의 짧은 순간을 지킨다
const ABANDONED_MS = 30_000

const longUntouched = (dir: string) => Date.now() - statSync(dir).mtimeMs > ABANDONED_MS

// 쥔 프로세스가 죽은 잠금인가. pid 파일이 없거나 비었거나 깨졌으면 폴더의 고친 시각으로 판단한다. 파일이 있는데 읽지 못하면 던진다
function abandoned(lock: string): boolean {
  let pid = NaN
  try {
    pid = Number(readFileSync(join(lock, "pid"), "utf8"))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  if (Number.isInteger(pid) && pid > 0) return !alive(pid, { keepOnUnknownError: true })
  return longUntouched(lock)
}

// 죽은 잠금을 지운다. 여럿이 함께 지우면 늦은 쪽이 그사이 새로 잡힌 잠금을 지우므로, 회수 표시를 만든 하나만 다시 확인하고 지운다
function reclaim(lock: string): void {
  if (!abandoned(lock)) return
  const claim = `${lock}-reclaim`
  try {
    mkdirSync(claim)
  } catch {
    // 회수하다 꺼진 프로세스가 남긴 표시다. 치우기만 하고 회수는 다음 시도가 한다
    if (longUntouched(claim)) rmdirSync(claim)
    return
  }
  try {
    if (abandoned(lock)) rmSync(lock, { recursive: true, force: true })
  } finally {
    rmdirSync(claim)
  }
}

// 잠금을 한 번 시도한다. 쥔 프로세스가 죽었으면 지우고, 다음 시도가 잡는다
function tryLock(root: string): boolean {
  const lock = join(root, "lock")
  try {
    mkdirSync(lock)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    try {
      reclaim(lock)
    } catch {
      /* 확인하는 사이 풀렸거나 읽을 수 없는 잠금이다. 다음 시도가 다시 본다. */
    }
    return false
  }
  try {
    writeFileSync(join(lock, "pid"), String(process.pid), { flag: "wx" })
  } catch (error) {
    // pid 를 적기 전에 오래 멈춰 잠금이 회수됐다. 지금 폴더는 다른 프로세스의 것일 수 있어 건드리지 않는다
    if (["ENOENT", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) return false
    // pid 가 없는 잠금을 남기면 다른 조회가 회수할 때까지 기다린다
    rmSync(lock, { recursive: true, force: true })
    throw error
  }
  return true
}

// 자기 잠금만 놓는다. 놓지 못한 채 늦게 부르면 그사이 다른 프로세스가 회수하고 새로 잡았을 수 있다
function unlock(root: string): void {
  const lock = join(root, "lock")
  if (Number(readFileSync(join(lock, "pid"), "utf8")) === process.pid) rmSync(lock, { recursive: true, force: true })
}

// 캐시 파일 한 개를 응답으로 쓸 수 있는가. 세대와 범위 표시(scopes)가 같고 만료 전이며, freshSince 를 주면 그 시각 뒤에 실행을 시작한 응답이어야 한다.
// fetched 가 없는 옛 파일은 freshSince 를 채우지 못한다
export function entryUsable(entry: Partial<Entry>, epoch: string, now: number, freshSince?: number, scopes: Scopes = {}): entry is Entry {
  if (entry.generation !== epoch || typeof entry.expires !== "number" || entry.expires <= now) return false
  if (!sameStamps(entry.scopes, scopes)) return false
  if (!entry.result || typeof entry.result.stdout !== "string" || typeof entry.result.code !== "number") return false
  return freshSince === undefined || (typeof entry.fetched === "number" && entry.fetched >= freshSince)
}

// REST 호출의 종류. 저장소 이름, 번호, SHA, 질의 값은 남기지 않는다. 목록에 없는 낱말은 모두 `*` 다(브랜치 이름, 로그인 이름이 섞이지 않게)
const ENDPOINT_WORDS = new Set(
  "repos pulls commits issues comments reviews files merge actions runs jobs attempts logs rules branches check-runs check-suites statuses status collaborators permission contents git ref refs compare user rate_limit search releases tags labels assignees update-branch rerun-failed-jobs".split(
    " ",
  ),
)

export function apiEndpoint(args: string[]): string | null {
  const path = args.slice(1).find((arg) => arg === "user" || arg === "rate_limit" || /^\/?(repos|search)\//.test(arg))
  if (!path) return null
  const parts = path.split("?")[0].split("/").filter(Boolean)
  // 이름이 오는 자리는 허용 낱말과 같아도 가린다. 저장소 주인과 이름, 로그인 이름 한 조각, 브랜치와 파일 경로의 나머지 전부다
  const rest = parts.findIndex((part) => ["branches", "contents", "compare", "ref", "refs"].includes(part))
  return parts
    .map((part, i) => {
      const named = (parts[0] === "repos" && (i === 1 || i === 2)) || parts[i - 1] === "collaborators" || (rest >= 0 && i > rest)
      return !named && ENDPOINT_WORDS.has(part) ? part : "*"
    })
    .join("/")
}

// 카운터를 구분하는 조회 종류. 호출 기록의 명령과 REST 종류(endpoint)를 합친 이름이라 기록에서도 같은 값을 만든다
export function queryKind(args: string[]): string {
  return callKind({ command: commandOf(args), endpoint: apiEndpoint(args) ?? undefined })
}

export const callKind = (call: { command: string; endpoint?: string }): string => (call.command === "api" && call.endpoint ? call.endpoint : call.command)

const commandOf = (args: string[]): string => (args[0] === "api" ? (args.includes("graphql") ? "api graphql" : "api") : args.slice(0, 2).join(" "))

// 응답 헤더를 함께 받을 수 있는 조회인가. 여러 쪽을 잇는 조회는 쪽마다 머리말이 끼어 본문을 나눌 수 없고, gh pr 같은 명령에는 머리말을 내는 옵션이 없다
export function showsHead(args: string[]): boolean {
  return args[0] === "api" && readOnly(args) && !args.some((arg) => ["--paginate", "--slurp", "--silent", "--verbose", "--include"].includes(arg))
}

export function budgetGh(args: string[], repo: string, identity: unknown, execute: () => RunResult & { notModified?: true }, options: BudgetOptions = {}): RateLimitedResult {
  const start = Date.now()
  const state = ghState(repo)
  const limit = options.limit && process.env.ORCH_GH_CACHE !== "0" && !exemptFromMark(args) ? options.limit : undefined
  let limited = false
  let reserved = false
  let refused = false
  let notModified: true | undefined
  const writable = !readOnly(args)
  // 쓰기가 바꾸는 범위. null 이면 저장소 캐시를 모두 비운다
  const touched = writable ? writeScopes(args) : null
  const configuredTtl = process.env.ORCH_GH_CACHE_TTL_SECONDS
  const disabled = options.passthrough || process.env.ORCH_GH_CACHE === "0" || (configuredTtl !== undefined && Number(configuredTtl) === 0)
  const ttl = disabled || writable ? 0 : options.cacheKey && options.ttlSeconds ? 60 : readTtl(args)
  const key = digest(options.prHistory === false ? [identity, args, options.cacheKey, "recent-pr"] : options.cacheKey ? [identity, args, options.cacheKey] : [identity, args])
  // 같은 저장소의 읽기를 묶는다. 쓰기는 세대 번호로 진행 중 읽기와 옛 응답을 무효화한다.
  let locked = false
  let hit = false
  let result: RateLimitedResult
  let epoch = ""
  let scopes: Scopes = {}
  try {
    let usable = state((root) => {
      mkdirSync(join(root, "cache"), { recursive: true, mode: 0o700 })
      return true
    }, false)
    const deadline = Date.now() + Math.min(options.lockWaitMs ?? 65_000, runDeadlineLeft() ?? Infinity)
    while (ttl > 0 && usable) {
      const got = state<boolean | null>(tryLock, null)
      locked = got === true
      if (locked) break
      usable = got !== null
      if (Date.now() >= deadline) throw new Error("gh cache lock timeout")
      if (usable) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  } catch {
    // 캐시 폴더를 쓸 수 없어도 gh 호출은 계속한다.
  }
  try {
    const cached = state((root) => {
      epoch = generation(root)
      if (ttl > 0) scopes = scopeStamps(root, readScopes(args))
      if (!locked || ttl <= 0 || options.refresh) return null
      try {
        const entry = parseEntry(JSON.parse(readFileSync(join(root, "cache", `${key}.json`), "utf8")))
        return entryUsable(entry, epoch, Date.now(), options.freshSince, scopes) ? entry.result : null
      } catch {
        // 없거나 깨진 캐시는 새로 읽는다.
        return null
      }
    }, null)
    if (cached) {
      hit = true
      return (result = cached)
    }
    // 실행하지 않을 쓰기는 캐시를 비우지 않는다. 비우면 표시가 풀릴 때까지 캐시로 답하던 조회까지 실패한다
    const mark = limit ? sharedMark(state, limit) : null
    if (mark) {
      limited = true
      return (result = rateLimitedResult(mark))
    }
    // 다른 서비스의 몫이 남았는지는 읽기만 본다. 쓰기는 이미 시작한 일을 끝내는 것이라 보낸다
    const hold =
      limit?.kind && !writable
        ? reserveHold(machineGhDir(), { account: limit.machineAccount, host: limit.host, resource: limit.resource, kind: limit.kind, showsHead: limit.showsHead === true })
        : null
    if (hold) {
      reserved = true
      return (result = reservedResult(hold))
    }
    // 쓰기 실패도 서버에서 반영됐을 수 있어 실행하기 전에 비운다. 무엇을 바꾸는지 모르면 저장소 전체를 비운다.
    if (writable)
      state((root) => {
        if (touched) return invalidateScopes(root, touched)
        invalidate(root)
        try {
          clearCache(root)
        } catch {
          /* 저장소 쓰기 권한이 바뀌어도 gh 는 실행한다. */
        }
      }, undefined)
    const fetched = Date.now()
    ;({ notModified, ...result } = execute())
    if (limit && result.code !== 0) {
      result = markRateLimit(state, limit, result)
      refused = result.rateLimitedUntil !== undefined
    }
    if (locked && ttl > 0 && (result.code === 0 || (args[0] === "pr" && args[1] === "checks" && result.code === 8))) {
      try {
        const seconds = options.ttlSeconds?.(result) ?? readTtl(args, result, options.prHistory)
        if (seconds <= 0) return result
        const entry: Entry = { expires: Date.now() + seconds * 1000, fetched, generation: epoch, scopes, result }
        const text = JSON.stringify(entry)
        state((root) => {
          // 읽는 동안 이 조회가 기대는 범위가 바뀌었으면 옛 응답일 수 있어 남기지 않는다
          if (sameStamps(scopes, scopeStamps(root, Object.keys(scopes)))) writeFileAtomic(join(root, "cache", `${key}.json`), text, { mode: 0o600 })
        }, undefined)
      } catch {
        /* 캐시 저장 실패는 호출 성공을 바꾸지 않는다. */
      }
    }
    return result
  } finally {
    // 쓰기가 끝나기 전에 시작한 읽기도 다음 호출에서 다시 조회하게 한다.
    // 잠금은 놓을 때의 자리에서 푼다. gh 가 도는 사이 상태가 옮겨졌으면 잠금도 함께 옮겨졌다
    if (!hit && !limited && writable)
      state((root) => {
        if (touched) invalidateScopes(root, touched)
        else invalidate(root)
      }, undefined)
    if (locked) state.release(unlock)
    try {
      const now = new Date()
      const command = commandOf(args)
      const endpoint = command === "api" ? apiEndpoint(args) : null
      const lookup = options.lookup ?? (repoUrlOnly(args) ? "repo-url" : undefined)
      const call: GhCall = {
        time: now.toISOString(),
        command,
        ...(endpoint ? { endpoint } : {}),
        ...(lookup ? { lookup } : {}),
        durationMs: Date.now() - start,
        cacheHit: hit,
        caller: ghCaller(),
        ...(options.limit ? { host: options.limit.host.toLowerCase() } : {}),
        ...(notModified ? { notModified } : {}),
        ...(refused ? { refused: true } : {}),
        ...(limited ? { rateLimited: true } : {}),
        ...(reserved ? { reserved: true } : {}),
      }
      const line = JSON.stringify(call)
      state((root) => {
        mkdirSync(join(root, "logs"), { recursive: true, mode: 0o700 })
        appendFileSync(join(root, "logs", `${now.toISOString().slice(0, 10)}.jsonl`), `${line}\n`, { mode: 0o600 })
      }, undefined)
    } catch {
      /* 기록 오류로 gh 결과를 바꾸지 않는다. */
    }
  }
}

// 이 머신과 이 저장소의 표시 가운데 걸리는 것. 거절된 조회와 다른 카운터인 것이 확실하면 걸리지 않는다. 저장소 표시에 machineAccount 가 있으면 그 값도 같아야 한다(gh auth switch 뒤의 다른 계정을 막지 않는다)
function sharedMark(state: GhState, limit: NonNullable<BudgetOptions["limit"]>) {
  const now = Date.now()
  const { kind } = limit
  const share = kind ? readCounters(machineGhDir(), limit.machineAccount, limit.host, now) : null
  // 창이 새로 시작해 제 카운터를 모르는 조회는 한 번 보내 본다. 같은 카운터면 거절된 응답의 헤더로 알게 되어 다음부터 막힌다. 보내 봐도 알 수 없는 조회는 막는다
  const unknown = (refused: string) => limit.showsHead === true && share !== null && kind !== undefined && !counterOf(share, kind) && counterOf(share, refused) !== undefined
  const passes = (refused: string) => share !== null && kind !== undefined && (apart(share, kind, refused) || unknown(refused))
  const local = state(readMarks, []).filter((mark) => mark.machineAccount === undefined || mark.machineAccount === limit.machineAccount)
  return activeMark(readMarks(machineGhDir()), limit.machineAccount, limit.host, limit.resource, now, passes) ?? activeMark(local, limit.account, limit.host, limit.resource, now, passes)
}

// stdout 이 GitHub 의 오류 응답이면 그 응답이 적은 오류 글, 아니면 빈 글이다.
// REST 는 documentation_url 과 함께 온 message 를, GraphQL 은 errors 의 type 과 message 를 읽는다
function errorResponseText(stdout: string): string {
  try {
    const body: unknown = JSON.parse(splitHeaders(stdout).body)
    if (!isObject(body)) return ""
    const rest = typeof body.documentation_url === "string" ? [body.message] : []
    const graphql = Array.isArray(body.errors) ? body.errors.filter(isObject).flatMap((error) => [error.type, error.message]) : []
    return [...rest, ...graphql].filter((part) => typeof part === "string").join("\n")
  } catch {
    return ""
  }
}

// 실패한 gh 호출에서 한도 초과인지 볼 글. stdout 은 오류 응답일 때만 본다.
// 여러 쪽을 읽다 실패하면 stdout 에 앞쪽 본문이 남고, 그 안의 댓글에 한도 문구가 있으면 다른 실패가 한도로 읽힌다
export function limitText(result: Pick<RunResult, "stdout" | "stderr">): string {
  return `${result.stderr}\n${errorResponseText(result.stdout)}`
}

// 한도 초과로 끝난 호출이면 초기화 시각을 표시에 적고, 결과 첫 줄에 `RATE-LIMITED <시각>` 을 붙여 부른 쪽이 다시 시도할 시각을 알게 한다
function markRateLimit(state: GhState, limit: NonNullable<BudgetOptions["limit"]>, result: RunResult): RateLimitedResult {
  const found = rateLimitOutput(limitText(result))
  if (!found) return result
  const text = `${result.stderr}\n${result.stdout}`
  const now = Date.now()
  const resource = headerResource(text) ?? limit.resource
  // 부르는 사이 다른 프로세스가 더 늦은 시각을 적었으면 그 시각을 지킨다
  const until = Math.max(markUntil(headerResetAt(text, now) ?? limit.resetLookup?.(resource, found.secondary), now), sharedMark(state, { ...limit, resource })?.until ?? 0)
  // 헤더가 없는 거절과, 카운터와 상관없이 걸리는 두 번째 한도(secondary)는 자원 전체를 막는다
  const counted = !found.secondary && limit.kind !== undefined && counterHeaders(result.stdout)?.remaining === 0
  const mark = { account: limit.account, host: limit.host, resource, ...(counted ? { kind: limit.kind } : {}), until, at: now }
  recordMark(machineGhDir(), { ...mark, account: limit.machineAccount }, now)
  // 저장소 파일만 읽는 옛 버전의 프로세스도 같은 시각까지 쉬게 한다
  state((root) => recordMark(root, { ...mark, machineAccount: limit.machineAccount }, now), undefined)
  return { ...result, stderr: `${rateLimitedLine(until)}\n${result.stderr}`, rateLimitedUntil: until }
}
