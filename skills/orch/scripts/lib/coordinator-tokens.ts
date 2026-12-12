// 저장소마다 코디네이터 세션의 턴 토큰(smart-routing 스펙 REQ21, DECISION38). 계약은 docs/features/smart-routing/design.md 의 「코디네이터 세션」 이다.
//
// 코디네이터 세션: 주 checkout 경로에서 돈 에이전트 세션 가운데 `orca orchestration` 을 부른 도구 호출이 한 번이라도 있는 세션.
//     Claude  각 Claude 홈의 projects/<주 checkout 이름>/<세션>.jsonl. 하위 에이전트 파일 <세션>/subagents/agent-*.jsonl 은 부모 세션의 판정을 따른다.
//             assistant 줄의 message.id 마다 한 턴이다(스트리밍으로 같은 id 가 여러 줄이면 마지막 줄).
//     Codex   각 Codex 홈의 sessions/ 아래 rollout 가운데 session_meta.cwd 가 주 checkout 인 것. token_count 누적값이 앞 사건보다 늘어난 만큼이 그 시각의 턴이다.
//     Grok    sessions/<주 checkout 인코딩>/<세션>/usage.json 의 turns[]. 판정은 같은 폴더의 chat_history.jsonl 에서 찾는다.
// 중복: 파일은 실제 경로로 한 번만 읽고, 턴은 Claude message.id, Codex rollout 실제 경로와 사건 순번, Grok 세션 폴더 실제 경로와 턴 번호로 한 번 센다.
// 서버가 오래 돌므로 파일마다 크기와 읽은 위치를 기억해 늘어난 끝만 읽는다. 크기가 줄면 처음부터 다시 읽는다. 쓰는 중인 마지막 줄(줄바꿈 없음)은 다음에 읽는다.
// 읽기 시간 상한(deadline)을 넘기면 그때까지 읽은 위치를 남기고 "읽는 중" 을 낸다. 다음 부름이 이어 읽는다.
// worker 판독기(lib/tokens-*.ts)는 바꾸지 않고 내보낸 홈과 경로 함수만 쓴다. 설계 표의 판독기별 coordinatorTurns 를 여기 모은 이유는 파일별 읽기 상태가 필요해서다.
import { closeSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Tokens } from '../core/task-cost.ts'
import { claudeHomes, claudeProjectName, claudeSessionFiles } from './tokens-claude.ts'
import { codexHomes } from './tokens-codex.ts'
import { grokSessionDirs, grokTurns } from './tokens-grok.ts'

export const NO_RECORD = '기록 없음'
export const READING = '읽는 중'
export type Turn = { at: number; model: string | null; tokens: Tokens }
export type CoordinatorTurns = { turns: Turn[]; sessions: number } | { reason: typeof NO_RECORD | typeof READING }

const MARK = 'orca orchestration'
const num = (v: unknown): number => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0
const names = (dir: string): string[] => { try { return readdirSync(dir) } catch { return [] } }
const realOr = (p: string): string => { try { return realpathSync(p) } catch { return resolve(p) } }

type Tail = { size: number; offset: number }
// 파일의 늘어난 끝에서 완성된 줄만 낸다. 크기가 줄었으면 reset 을 부르고 처음부터 읽는다
function readTail(file: string, tail: Tail, reset: () => void): string[] | null {
  let size: number
  try { size = statSync(file).size } catch { return null }
  if (size < tail.size) { tail.size = 0; tail.offset = 0; reset() }
  tail.size = size
  if (size <= tail.offset) return []
  const fd = openSync(file, 'r')
  try {
    const buf = Buffer.alloc(size - tail.offset)
    readSync(fd, buf, 0, buf.length, tail.offset)
    const end = buf.lastIndexOf(10)
    if (end < 0) return []
    tail.offset += end + 1
    return buf.subarray(0, end).toString('utf8').split('\n')
  } finally { closeSync(fd) }
}

const parse = (line: string): any => { try { return JSON.parse(line) } catch { return null } }
const callsMark = (v: unknown): boolean => JSON.stringify(v ?? '').includes(MARK)

type ClaudeFile = Tail & { coordinator: boolean; turns: Map<string, Turn> }
type CodexFile = Tail & { skip: boolean | null; coordinator: boolean; last: Tokens; model: string | null; turns: Turn[] }
type GrokDir = { coordinator: boolean; historySize: number; usageMtime: number; turns: Turn[] }

export function createCoordinatorReader() {
  const claude = new Map<string, ClaudeFile>()
  const codex = new Map<string, CodexFile>()
  const grok = new Map<string, GrokDir>()

  function claudeFile(real: string): ClaudeFile {
    let f = claude.get(real)
    if (!f) { f = { size: 0, offset: 0, coordinator: false, turns: new Map() }; claude.set(real, f) }
    const lines = readTail(real, f, () => { f!.coordinator = false; f!.turns.clear() }) ?? []
    for (const line of lines) {
      if (!line.includes('"assistant"')) continue
      const row = parse(line)
      if (row?.type !== 'assistant') continue
      const content = row.message?.content
      if (!f.coordinator && Array.isArray(content) && content.some((c: any) => c?.type === 'tool_use' && callsMark(c.input))) f.coordinator = true
      const usage = row.message?.usage
      const at = Date.parse(row.timestamp)
      if (!usage || typeof row.message.id !== 'string' || !Number.isFinite(at)) continue
      f.turns.set(row.message.id, { at, model: typeof row.message.model === 'string' ? row.message.model : null, tokens: {
        input: num(usage.input_tokens), output: num(usage.output_tokens), cache_read: num(usage.cache_read_input_tokens), cache_write: num(usage.cache_creation_input_tokens) } })
    }
    return f
  }

  function claudeTurns(checkout: string, deadline: number): { turns: Map<string, Turn>; sessions: number } | null {
    const turns = new Map<string, Turn>()
    let sessions = 0
    const projects = [...new Set([claudeProjectName(checkout), claudeProjectName(realOr(checkout))])]
    const seen = new Set<string>()
    for (const home of claudeHomes()) for (const project of projects) {
      const dir = join(home, 'projects', project)
      const files = claudeSessionFiles(dir).map(realOr).filter(f => !seen.has(f))
      files.forEach(f => seen.add(f))
      // 부모 판정을 먼저 정하려고 본문 파일을 하위 에이전트 파일보다 먼저 읽는다
      const bodies = files.filter(f => !f.includes('/subagents/'))
      for (const file of [...bodies, ...files.filter(f => f.includes('/subagents/'))]) {
        if (Date.now() > deadline) return null
        const f = claudeFile(file)
        const parent = file.includes('/subagents/') ? claude.get(`${file.slice(0, file.indexOf('/subagents/'))}.jsonl`) : f
        if (!parent?.coordinator) continue
        if (f === parent) sessions++
        for (const [id, turn] of f.turns) turns.set(id, turn)
      }
    }
    return { turns, sessions }
  }

  function rollouts(dir: string, depth = 0): string[] {
    if (depth === 3) return names(dir).filter(n => n.startsWith('rollout-') && n.endsWith('.jsonl')).map(n => join(dir, n))
    return names(dir).filter(n => /^\d+$/.test(n)).flatMap(n => rollouts(join(dir, n), depth + 1))
  }

  function codexFile(real: string, checkouts: Set<string>): CodexFile {
    let f = codex.get(real)
    const fresh = (): CodexFile => ({ size: 0, offset: 0, skip: null, coordinator: false, last: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, model: null, turns: [] })
    if (!f) { f = fresh(); codex.set(real, f) }
    if (f.skip) return f
    const lines = readTail(real, f, () => Object.assign(f!, fresh())) ?? []
    for (const line of lines) {
      const row = parse(line)
      if (!row) continue
      if (f.skip === null) {
        const cwd = row.type === 'session_meta' ? row.payload?.cwd : null
        f.skip = typeof cwd !== 'string' || !checkouts.has(realOr(cwd))
        if (f.skip) return f
        continue
      }
      if (row.type === 'turn_context' && typeof row.payload?.model === 'string') f.model = row.payload.model
      if (!f.coordinator && row.type === 'response_item' && /call/.test(String(row.payload?.type)) && callsMark(row.payload)) f.coordinator = true
      const total = row.payload?.info?.total_token_usage
      const at = Date.parse(row.timestamp)
      if (!total || !Number.isFinite(at)) continue
      const cached = num(total.cached_input_tokens)
      const now: Tokens = { input: Math.max(0, num(total.input_tokens) - cached), output: num(total.output_tokens), cache_read: cached, cache_write: 0 }
      const delta: Tokens = { input: now.input! - f.last.input!, output: now.output! - f.last.output!, cache_read: now.cache_read! - f.last.cache_read!, cache_write: 0 }
      // 같은 누적값을 다시 낸 사건은 턴이 아니다
      if (delta.input! <= 0 && delta.output! <= 0 && delta.cache_read! <= 0) continue
      f.last = now
      f.turns.push({ at, model: f.model, tokens: { input: Math.max(0, delta.input!), output: Math.max(0, delta.output!), cache_read: Math.max(0, delta.cache_read!), cache_write: 0 } })
    }
    return f
  }

  function codexTurns(checkout: string, deadline: number): { turns: Turn[]; sessions: number } | null {
    const checkouts = new Set([resolve(checkout), realOr(checkout)])
    const seen = new Set<string>()
    const turns: Turn[] = []
    let sessions = 0
    for (const home of codexHomes()) for (const file of rollouts(join(home, 'sessions'))) {
      const real = realOr(file)
      if (seen.has(real)) continue
      seen.add(real)
      if (Date.now() > deadline) return null
      const f = codexFile(real, checkouts)
      if (f.skip || !f.coordinator) continue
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
      if (!g) { g = { coordinator: false, historySize: -1, usageMtime: -1, turns: [] }; grok.set(real, g) }
      try {
        const history = join(real, 'chat_history.jsonl')
        const size = statSync(history).size
        if (size !== g.historySize) { g.historySize = size; g.coordinator = readFileSync(history, 'utf8').includes(MARK) }
      } catch { g.coordinator = false }
      try {
        const mtime = statSync(join(real, 'usage.json')).mtimeMs
        if (mtime !== g.usageMtime) { g.usageMtime = mtime; g.turns = grokTurns(real) }
      } catch { g.turns = [] }
      if (!g.coordinator) continue
      sessions++
      turns.push(...g.turns)
    }
    return { turns, sessions }
  }

  return {
    // from 이상 until 미만의 턴. deadline(ms 시각)을 넘기면 "읽는 중" 이다
    turns(checkout: string, from: number, until: number, deadline = Infinity): CoordinatorTurns {
      const c = claudeTurns(checkout, deadline)
      if (!c) return { reason: READING }
      const x = codexTurns(checkout, deadline)
      if (!x) return { reason: READING }
      const g = grokTurnsOf(checkout)
      const sessions = c.sessions + x.sessions + g.sessions
      if (!sessions) return { reason: NO_RECORD }
      const all = [...c.turns.values(), ...x.turns, ...g.turns].filter(t => t.at >= from && t.at < until)
      return { turns: all.sort((a, b) => a.at - b.at), sessions }
    },
  }
}
