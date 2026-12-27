// 저장소마다 코디네이터 세션의 턴 토큰(model-measurement 스펙 REQ9, DECISION20). 계약은 docs/features/routing/model-measurement/design.md 의 「코디네이터 세션」 이다.
//
// 코디네이터 세션: 주 checkout 경로에서 돈 에이전트 세션 가운데 `orca orchestration` 을 부른 도구 호출이 한 번이라도 있는 세션.
//     Claude  각 Claude 홈의 projects/<주 checkout 이름>/<세션>.jsonl. 하위 에이전트 파일 <세션>/subagents/agent-*.jsonl 은 부모 세션의 판정을 따른다.
//             assistant 줄의 message.id 마다 한 턴이다(스트리밍으로 같은 id 가 여러 줄이면 마지막 줄).
//     Codex   각 Codex 홈의 sessions/ 아래 rollout 가운데 session_meta.cwd 가 주 checkout 인 것. 판정은 명령 호출 줄만 본다. 출력 줄은 보지 않는다.
//             token_count 증분은 tokens-codex.ts 의 codexCountDelta 와 같다. 일부만 준 누적값은 음수 증분으로 남긴다.
//     Grok    sessions/<주 checkout 인코딩>/<세션>/usage.json 의 turns[]. 판정은 같은 폴더의 chat_history.jsonl 에서 찾는다.
// 중복: 파일은 실제 경로로 한 번만 읽고, 턴은 Claude message.id, Codex rollout 실제 경로와 사건 순번, Grok 세션 폴더 실제 경로와 턴 번호로 한 번 센다.
// 파일마다 크기, 수정 시각, 읽은 위치를 기억해 늘어난 끝만 읽는다. 같은 크기로 다시 쓰거나 줄이면 처음부터 읽는다.
// 열 수 없는 파일은 건너뛴다. 그 checkout 의 Claude 와 Grok 파일을 못 열면 unread 로 센다. Codex rollout 은 열기 전에 저장소를 모르므로 세지 않는다.
// 읽은 세션이 없으면 unread 가 있을 때만 "토큰 기록 없음" 이고, 아니면 "기록 없음" 이다. 지워진 파일은 세지 않는다.
// 읽기 시간 상한(deadline)을 넘기면 그때까지 읽은 위치를 남기고 "읽는 중" 을 낸다. 다음 부름이 이어 읽는다.
// worker 판독기의 결과는 바꾸지 않는다. Codex 증분만 그 판독기와 같은 함수로 계산한다.
import { closeSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { NO_TOKENS, type Tokens } from "../../core/task-cost.ts"
import { claudeHomes, claudeProjectName, claudeSessionFiles } from "./tokens-claude.ts"
import { codexCountDelta, codexHomes, codexRestarted } from "./tokens-codex.ts"
import { grokSessionDirs, grokTurns } from "./tokens-grok.ts"
import { createSessionFileReader } from "./session-files.ts"

export const NO_RECORD = "기록 없음"
export const READING = "읽는 중"
// session 은 Codex rollout 실제 경로다. 비용이 세션 안에서만 음수 증분을 상쇄할 때 쓴다. 화면 JSON 에는 나가지 않는다
export type Turn = { at: number; model: string | null; tokens: Tokens; session?: string }
export type CoordinatorTurns = { turns: Turn[]; sessions: number; unread?: number } | { reason: typeof NO_RECORD | typeof READING | typeof NO_TOKENS }

const MARK = "orca orchestration"
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0)

const names = (dir: string): string[] => {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

const realOr = (p: string): string => {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

type Tail = { size: number; offset: number; mtime?: number; inode?: number; exhausted?: boolean }
const CHUNK = 16 * 1024 * 1024

// 파일의 늘어난 끝에서 완성된 줄마다 each 를 부른다. 크기가 줄었으면 reset 을 부르고 처음부터 읽는다.
// 세션 파일은 수백 MB 일 수 있어 조각(CHUNK)으로 나눠 읽는다. 조각보다 긴 한 줄은 건너뛴다. 기록이 없으면 false.
// each 가 false 를 내면 그 줄 바로 뒤에서 멈춘다. 다음 부름이 거기서 이어 읽는다.
// 열기 실패는 false 다. 권한 거부는 denied 를 부르고 다음 부름이 다시 연다. 지워진 파일(stat 실패)은 denied 를 부르지 않는다
function readTail(file: string, tail: Tail, reset: () => void, each: (line: string) => boolean | void, denied?: () => void): boolean {
  let stat
  try {
    stat = statSync(file)
  } catch {
    return false
  }
  const { size, mtimeMs, ino } = stat
  if (tail.inode === ino && size === tail.size && mtimeMs === tail.mtime && tail.exhausted) return true
  if (tail.inode !== undefined && (tail.inode !== ino || size < tail.size || (size === tail.size && mtimeMs !== tail.mtime))) {
    tail.offset = 0
    reset()
  }
  Object.assign(tail, { size, mtime: mtimeMs, inode: ino, exhausted: false })
  if (size <= tail.offset) return true
  let fd: number
  try {
    fd = openSync(file, "r")
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "EACCES" || code === "EPERM") denied?.()
    return false
  }
  try {
    const buf = Buffer.alloc(Math.min(CHUNK, size - tail.offset))
    while (tail.offset < size) {
      const got = readSync(fd, buf, 0, Math.min(buf.length, size - tail.offset), tail.offset)
      if (got <= 0) break
      const end = buf.subarray(0, got).lastIndexOf(10)
      if (end < 0) {
        // 줄바꿈이 없는 꼬리는 쓰는 중이라 위치를 두고 다음에 읽는다. 한 조각(CHUNK)을 넘는 긴 줄만 건너뛴다
        if (got < CHUNK) break
        tail.offset += got
        continue
      }
      const base = tail.offset
      let at = 0
      for (const line of buf.subarray(0, end).toString("utf8").split("\n")) {
        at += Buffer.byteLength(line) + 1
        if (each(line) === false) {
          tail.offset = base + at
          return true
        }
      }
      tail.offset = base + end + 1
    }
    tail.exhausted = true
    return true
  } finally {
    closeSync(fd)
  }
}

const parse = (line: string): any => {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

const callsMark = (v: unknown): boolean => JSON.stringify(v ?? "").includes(MARK)

type ClaudeFile = Tail & { coordinator: boolean; turns: Map<string, Turn> }
// cwd 는 session_meta 의 실제 경로(아직 못 읽었으면 undefined). 다른 저장소의 rollout 은 첫 줄 뒤에서 멈추고, 그 저장소를 물을 때 이어 읽는다
type CodexFile = Tail & { cwd: string | null | undefined; coordinator: boolean; last: Tokens; model: string | null; turns: Turn[] }
type GrokDir = { coordinator: boolean; history: Tail }

// 홈 아래 rollout 목록을 다시 훑는 간격. 이 사이에 새로 생긴 Codex 세션은 다음 훑기에서 보인다
const LIST_TTL_MS = 30_000

export function createCoordinatorReader() {
  // 파일의 실제 경로는 바뀌지 않으므로 한 번 푼 값을 기억한다. 저장소마다 같은 파일 수천 개를 다시 풀지 않는다
  const reals = new Map<string, string>()
  const realOf = (p: string): string => {
    let r = reals.get(p)
    if (r === undefined) {
      r = realOr(p)
      reals.set(p, r)
    }
    return r
  }
  let listed: { at: number; files: string[] } | null = null
  const claude = new Map<string, ClaudeFile>()
  const codex = new Map<string, CodexFile>()
  const grok = new Map<string, GrokDir>()
  const readUsage = createSessionFileReader()
  // 한 번의 turns() 에서 그 checkout 파일을 두 번 세지 않는다. Codex rollout 은 저장소를 열기 전에 모르므로 넣지 않는다
  const denied = new Set<string>()
  const noteDenied = (real: string) => {
    denied.add(real)
  }

  function claudeFile(real: string): ClaudeFile {
    let f = claude.get(real)
    if (!f) {
      f = { size: 0, offset: 0, coordinator: false, turns: new Map() }
      claude.set(real, f)
    }
    readTail(
      real,
      f,
      () => {
        f!.coordinator = false
        f!.turns.clear()
      },
      (line) => {
        if (!line.includes('"assistant"')) return
        const row = parse(line)
        if (row?.type !== "assistant") return
        const content = row.message?.content
        if (!f.coordinator && Array.isArray(content) && content.some((c: any) => c?.type === "tool_use" && callsMark(c.input))) f.coordinator = true
        const usage = row.message?.usage
        const at = Date.parse(row.timestamp)
        // `<synthetic>` 은 Claude Code 가 지어낸 응답이라 턴이 아니다
        if (!usage || typeof row.message.id !== "string" || !Number.isFinite(at) || row.message.model === "<synthetic>") return
        f!.turns.set(row.message.id, {
          at,
          model: typeof row.message.model === "string" ? row.message.model : null,
          tokens: {
            input: num(usage.input_tokens),
            output: num(usage.output_tokens),
            cache_read: num(usage.cache_read_input_tokens),
            cache_write: num(usage.cache_creation_input_tokens),
          },
        })
      },
      () => noteDenied(real),
    )
    return f
  }

  function claudeTurns(checkout: string, deadline: number): { turns: Map<string, Turn>; sessions: number } | null {
    const turns = new Map<string, Turn>()
    let sessions = 0
    const projects = [...new Set([claudeProjectName(checkout), claudeProjectName(realOr(checkout))])]
    const seen = new Set<string>()
    for (const home of claudeHomes())
      for (const project of projects) {
        const dir = join(home, "projects", project)
        const files = claudeSessionFiles(dir)
          .map(realOf)
          .filter((f) => !seen.has(f))
        files.forEach((f) => seen.add(f))
        // 부모 판정을 먼저 정하려고 본문 파일을 하위 에이전트 파일보다 먼저 읽는다
        const bodies = files.filter((f) => !f.includes("/subagents/"))
        for (const file of [...bodies, ...files.filter((f) => f.includes("/subagents/"))]) {
          if (Date.now() > deadline) return null
          const f = claudeFile(file)
          const parent = file.includes("/subagents/") ? claude.get(`${file.slice(0, file.indexOf("/subagents/"))}.jsonl`) : f
          if (!parent?.coordinator) continue
          if (f === parent) sessions++
          for (const [id, turn] of f.turns) turns.set(id, turn)
        }
      }
    return { turns, sessions }
  }

  function rollouts(dir: string, depth = 0): string[] {
    if (depth === 3)
      return names(dir)
        .filter((n) => n.startsWith("rollout-") && n.endsWith(".jsonl"))
        .map((n) => join(dir, n))
    return names(dir)
      .filter((n) => /^\d+$/.test(n))
      .flatMap((n) => rollouts(join(dir, n), depth + 1))
  }

  function codexFile(real: string, checkouts: Set<string>): CodexFile {
    let f = codex.get(real)
    const fresh = (): CodexFile => ({ size: 0, offset: 0, cwd: undefined, coordinator: false, last: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, model: null, turns: [] })
    if (!f) {
      f = fresh()
      codex.set(real, f)
    }
    if (f.cwd !== undefined && (f.cwd === null || !checkouts.has(f.cwd))) return f
    const c = f
    readTail(
      real,
      c,
      () => Object.assign(c, fresh()),
      (line) => {
        const row = parse(line)
        if (!row) return
        if (c.cwd === undefined) {
          const cwd = row.type === "session_meta" ? row.payload?.cwd : null
          c.cwd = typeof cwd === "string" ? realOf(cwd) : null
          // 다른 곳의 rollout 은 여기서 멈춘다
          return c.cwd !== null && checkouts.has(c.cwd) ? undefined : false
        }
        if (row.type === "turn_context" && typeof row.payload?.model === "string") c.model = row.payload.model
        const kind = String(row.payload?.type)
        if (!c.coordinator && row.type === "response_item" && /call/.test(kind) && !kind.endsWith("_output") && callsMark(row.payload)) c.coordinator = true
        const total = row.payload?.info?.total_token_usage
        const at = Date.parse(row.timestamp)
        if (!total || !Number.isFinite(at)) return
        const cached = num(total.cached_input_tokens)
        const now = { input: Math.max(0, num(total.input_tokens) - cached), output: num(total.output_tokens), cache_read: cached }
        const delta = codexCountDelta({ input: c.last.input ?? 0, output: c.last.output ?? 0, cache_read: c.last.cache_read ?? 0 }, now)
        c.last = { ...(codexRestarted(now) ? { input: 0, output: 0, cache_read: 0 } : now), cache_write: 0 }
        // 같은 누적값을 다시 낸 사건과, 누적값을 전부 0 으로 되돌린 사건은 턴이 아니다
        if (!delta.input && !delta.output && !delta.cache_read) return
        c.turns.push({ at, model: c.model, session: real, tokens: { input: delta.input, output: delta.output, cache_read: delta.cache_read, cache_write: 0 } })
      },
    )
    return f
  }

  function codexTurns(checkout: string, deadline: number): { turns: Turn[]; sessions: number } | null {
    const checkouts = new Set([resolve(checkout), realOr(checkout)])
    if (!listed || Date.now() - listed.at > LIST_TTL_MS) {
      const seen = new Set<string>()
      const files: string[] = []
      for (const home of codexHomes())
        for (const file of rollouts(join(home, "sessions"))) {
          const real = realOf(file)
          if (!seen.has(real)) {
            seen.add(real)
            files.push(real)
          }
        }
      listed = { at: Date.now(), files }
    }
    const turns: Turn[] = []
    let sessions = 0
    for (const real of listed.files) {
      const known = codex.get(real)
      if (known && known.cwd !== undefined && (known.cwd === null || !checkouts.has(known.cwd))) continue
      if (Date.now() > deadline) return null
      const f = codexFile(real, checkouts)
      if (!f.cwd || !checkouts.has(f.cwd) || !f.coordinator) continue
      sessions++
      turns.push(...f.turns)
    }
    return { turns, sessions }
  }

  function grokTurnsOf(checkout: string): { turns: Turn[]; sessions: number } {
    const turns: Turn[] = []
    let sessions = 0
    const seen = new Set<string>()
    for (const dir of grokSessionDirs(checkout)) {
      const real = realOr(dir)
      if (seen.has(real)) continue
      seen.add(real)
      let g = grok.get(real)
      if (!g) {
        g = { coordinator: false, history: { size: 0, offset: 0 } }
        grok.set(real, g)
      }
      const gd = g
      const exists = readTail(
        join(real, "chat_history.jsonl"),
        g.history,
        () => {
          gd.coordinator = false
        },
        (line) => {
          if (!gd.coordinator && line.includes(MARK)) gd.coordinator = true
        },
        () => noteDenied(real),
      )
      if (!exists || !g.coordinator) continue
      sessions++
      turns.push(...grokTurns(real, readUsage))
    }
    return { turns, sessions }
  }

  return {
    // from 이상 until 미만의 턴. deadline(ms 시각)을 넘기면 "읽는 중" 이다
    turns(checkout: string, from: number, until: number, deadline = Infinity): CoordinatorTurns {
      denied.clear()
      const c = claudeTurns(checkout, deadline)
      if (!c) return { reason: READING }
      const x = codexTurns(checkout, deadline)
      if (!x) return { reason: READING }
      const g = grokTurnsOf(checkout)
      const sessions = c.sessions + x.sessions + g.sessions
      const unread = denied.size
      if (!sessions) return { reason: unread ? NO_TOKENS : NO_RECORD }
      const all = [...c.turns.values(), ...x.turns, ...g.turns].filter((t) => t.at >= from && t.at < until)
      return { turns: all.sort((a, b) => a.at - b.at), sessions, ...(unread ? { unread } : {}) }
    },
  }
}
