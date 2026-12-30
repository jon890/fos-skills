// Grok worker 의 토큰 판독. 계약은 docs/features/routing/model-measurement/design.md 의 「토큰 판독기」 다.
// 홈은 GROK_HOME, 없으면 ~/.grok 이다. sessions/ 아래 폴더 이름을 URL 디코딩한 경로가 워크트리 실제 경로와 같은 폴더에서
// 세션마다 usage.json 의 turns[] 가운데 endedAt 이 기간 안인 턴을 더한다.
//     inputTokens 는 캐시 읽기를 포함한 값이라 입력은 inputTokens - cachedReadTokens 다.
//     Grok 이 주지 않는 항목은 null 이다. 0 으로 적지 않는다.
//     턴은 모델 호출 수십 번을 묶은 굵은 단위라 기간을 걸치는 턴은 endedAt 이 든 쪽에 통째로 넣는다. 끝나지 않은 턴은 usage.json 에 없다.
// 맞는 턴이 하나도 없으면 null 이다(읽지 못함).
import { readdirSync, realpathSync } from "node:fs"
import { basename } from "node:path"
import { includeActivity } from "./activity.ts"
import { grokActivity, grokRequests } from "./grok-events.ts"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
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

export type GrokTurn = { at: number; model: string | null; tokens: Tokens }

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
    return [{ at, model: typeof turn.model === "string" ? turn.model : null, tokens }]
  })
}

export function grokTurns(dir: string, readFile: SessionFileReader = readSessionFile): GrokTurn[] {
  try {
    return readFile(join(dir, "usage.json"), parseTurns)
  } catch {
    return []
  }
}

export function grokUsage(w: Window, readFile: SessionFileReader = readSessionFile): SessionUsage | null {
  const turns: GrokTurn[] = []
  const seen = new Set<string>()
  const requests = w.activity ? grokRequests(grokHome(), readFile) : null
  for (const dir of grokSessionDirs(w.worktree)) {
    const real = realOr(dir)
    if (seen.has(real)) continue
    seen.add(real)
    if (requests) includeActivity(w, grokActivity(real, requests.get(basename(real)) ?? [], readFile))
    for (const turn of grokTurns(real, readFile)) if (turn.at >= w.from && turn.at < w.until) turns.push(turn)
  }
  return usageOf(turns)
}

export const grokTokens = (w: Window, readFile?: SessionFileReader): Tokens | null => grokUsage(w, readFile)?.tokens ?? null

export const grokReader = { dispatch: grokTokens, usage: grokUsage } satisfies TokenReader
