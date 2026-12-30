// Grok worker 의 토큰 판독. 계약은 docs/features/routing/model-measurement/design.md 의 「토큰 판독기」 다.
// 홈은 GROK_HOME, 없으면 ~/.grok 이다. sessions/ 아래 폴더 이름을 URL 디코딩한 경로가 워크트리 실제 경로와 같은 폴더에서
// 세션마다 usage.json 의 turns[] 가운데 endedAt 이 기간 안인 턴을 더한다.
//     inputTokens 는 캐시 읽기를 포함한 값이라 입력은 inputTokens - cachedReadTokens 다.
//     Grok 이 주지 않는 항목은 null 이다. 0 으로 적지 않는다.
//     턴은 모델 호출 수십 번을 묶은 굵은 단위라 기간을 걸치는 턴은 endedAt 이 든 쪽에 통째로 넣는다. 끝나지 않은 턴은 usage.json 에 없다.
// 맞는 턴이 하나도 없으면 null 이다(읽지 못함).
import { readdirSync, realpathSync } from "node:fs"
import { canonicalModel } from "../../core/model-names.ts"
import { includeActivity } from "./activity.ts"
import { grokActivity, grokRequests, type Inference } from "./grok-events.ts"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import type { SessionUsage, TokenReader, Tokens, Window } from "../../core/token-reader.ts"
import { usageOf } from "./session-usage.ts"
import { readSessionFile, type SessionFileReader } from "./session-files.ts"

const names = (dir: string): string[] => {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

const count = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null)

const realOr = (path: string): string => {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

const decoded = (name: string): string | null => {
  try {
    return decodeURIComponent(name)
  } catch {
    return null
  }
}

function timeOf(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return v
  return typeof v === "string" ? Date.parse(v) : NaN
}

export const grokHome = (): string => process.env.GROK_HOME || join(homedir(), ".grok")

// 워크트리에 맞는 세션 폴더들
export function grokSessionDirs(worktree: string, home = grokHome()): string[] {
  const root = join(home, "sessions")
  const want = new Set([resolve(worktree), realOr(worktree)])
  const dirs: string[] = []
  for (const name of names(root)) {
    const path = decoded(name)
    if (!path || !(want.has(resolve(path)) || want.has(realOr(path)))) continue
    for (const session of names(join(root, name))) dirs.push(join(root, name, session))
  }
  return dirs
}

export type GrokTurn = { calls: number | null; grokRequests?: Tokens[] | null; at: number; model: string | null; tokens: Tokens }

function parseTurns(text: string): GrokTurn[] {
  let data: any
  try {
    data = JSON.parse(text)
  } catch {
    return []
  }
  if (!Array.isArray(data?.turns)) return []
  return data.turns.flatMap((turn: any) => {
    const at = timeOf(turn?.endedAt)
    if (!Number.isFinite(at)) return []
    const input = count(turn.inputTokens),
      cached = count(turn.cachedReadTokens)
    const tokens: Tokens = {
      input: input === null ? null : Math.max(0, input - (cached ?? 0)),
      output: count(turn.outputTokens),
      cache_read: cached,
      cache_write: count(turn.cacheWriteTokens ?? turn.cachedWriteTokens ?? turn.cacheCreationTokens),
    }
    if (input === null && tokens.output === null && cached === null) return []
    const model = turn.model ?? turn.primaryModelId
    return [{ at, calls: count(turn.modelCalls), model: typeof model === "string" ? model : null, tokens }]
  })
}

export function grokTurns(dir: string, readFile: SessionFileReader = readSessionFile): GrokTurn[] {
  try {
    return readFile(join(dir, "usage.json"), parseTurns)
  } catch {
    return []
  }
}

// 하위 폴더는 세션 ID만 담고, 실제 세션은 부모와 같은 층에 있다.
// 부모에 남은 마지막 턴 이후의 하위 기록은 아직 상위 합계에 포함되지 않았다.
export function grokFamilies(dirs: string[]) {
  const parents = new Map<string, string>()
  const sessions = new Map<string, string>()
  for (const dir of dirs) {
    const real = realOr(dir)
    sessions.set(basename(real), real)
    for (const child of names(join(real, "subagents"))) parents.set(child, basename(real))
  }
  const ancestors = (id: string) => {
    const seen = new Set<string>([id])
    while (parents.has(id)) {
      id = parents.get(id)!
      if (seen.has(id)) break
      seen.add(id)
    }
    return [...seen]
  }
  return { sessions, ancestors }
}

export function familyTurns(family: ReturnType<typeof grokFamilies>, usage: Map<string, GrokTurn[]>, read: SessionFileReader, w?: Window) {
  if (!family.sessions.size) return { turns: [], incomplete: false }
  let incomplete = false
  const requests = grokRequests(grokHome(), read)
  const grouped = new Map<string, Inference[]>()
  for (const [id, dir] of family.sessions) {
    const calls = requests.get(id) ?? []
    if (w?.activity) {
      includeActivity(w, grokActivity(dir, calls, read))
      for (const c of calls) if (c.at >= w.from && c.at < w.until && (!Number.isFinite(c.duration) || c.duration <= 0)) w.activity.push([c.at, c.at, "unknown"])
    }
    for (const ancestor of family.ancestors(id)) {
      const list = grouped.get(ancestor) ?? []
      list.push(...calls)
      grouped.set(ancestor, list)
    }
  }
  const result: GrokTurn[] = []
  for (const [id, turns] of usage) {
    const parents = family.ancestors(id).slice(1)
    const covered = Math.max(-Infinity, ...parents.flatMap((p) => usage.get(p)?.map((t) => t.at) ?? []))
    const calls = grouped.get(id) ?? []
    let previous = -Infinity
    for (const turn of [...turns].sort((a, b) => a.at - b.at)) {
      const selected = calls.filter((c) => c.at > previous && c.at <= turn.at)
      if (w && turn.at >= w.until) break
      previous = turn.at
      if (turn.at <= covered) continue
      const parts = selected.map((c) => ({ input: c.input - c.cached, output: c.output, cache_read: c.cached, cache_write: 0 }))
      const complete =
        !parents.length &&
        selected.every((c) => Number.isSafeInteger(c.input) && Number.isSafeInteger(c.cached) && Number.isSafeInteger(c.output)) &&
        parts.length === turn.calls &&
        parts.length > 0 &&
        (["input", "output", "cache_read"] as const).every((k) => parts.every((x) => Number.isSafeInteger(x[k]) && x[k] >= 0) && parts.reduce((n, x) => n + x[k], 0) === turn.tokens[k])
      if (w?.activity && turn.at >= w.from && turn.at < w.until && (parents.length || !turn.calls || selected.length !== turn.calls)) w.activity.push([turn.at, turn.at, "unknown"])
      result.push({ ...turn, grokRequests: complete ? parts : null })
    }
    // 요청 완료 로그가 사용량 파일보다 먼저 기록될 수 있다.
    if (w && !parents.length && calls.some((c) => c.at >= w.from && c.at < w.until && c.at > previous)) incomplete = true
  }
  return { turns: result, incomplete }
}

export function grokUsage(w: Window, readFile: SessionFileReader = readSessionFile): SessionUsage | null {
  const family = grokFamilies(grokSessionDirs(w.worktree))
  const byId = new Map<string, GrokTurn[]>()
  for (const [id, dir] of family.sessions) byId.set(id, grokTurns(dir, readFile))
  const all = familyTurns(family, byId, readFile, w)
  const turns = all.turns.filter((t) => t.at >= w.from && t.at < w.until)
  const usage = usageOf(turns)
  if (!usage) return null
  if (all.incomplete || turns.some((t) => !t.grokRequests || canonicalModel(t.model) !== "grok-4.7") || usage.models.length !== 1) {
    return { ...usage, grokRequests: null }
  }
  return { ...usage, grokRequests: turns.flatMap((t) => t.grokRequests ?? []) }
}

export const grokTokens = (w: Window, readFile?: SessionFileReader): Tokens | null => grokUsage(w, readFile)?.tokens ?? null

export const grokReader = { dispatch: grokTokens, usage: grokUsage } satisfies TokenReader
