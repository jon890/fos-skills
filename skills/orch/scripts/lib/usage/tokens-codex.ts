// Codex worker 의 토큰 판독. 각 Codex 홈의 sessions/<날짜>/rollout-*.jsonl 가운데 session_meta.cwd 가 워크트리이고 기간 안에 시작한
// rollout 마다 until 앞 마지막 누적값(total_token_usage)을 더한다. 입력은 캐시 읽기를 뺀 값으로 맞추고 캐시 쓰기는 0 이다.
// Codex 는 context window 를 넘기면 누적값을 0 으로 되돌리고 다시 쌓는다. 그때는 되돌리기 전 값에 그 뒤 값을 더한다.
// 모델별 토큰은 turn_context 의 model 을 따라 누적값의 늘어난 몫을 나눈다. 하위 에이전트 rollout(session_meta.source 가 객체)의 모델은
// models 에 넣지 않는다.
// 홈은 CODEX_HOME, ~/.codex, Orca Codex 계정의 home 이다. 이 홈들의 sessions 가 같은 실제 폴더를 가리킬 수 있어
// rollout 은 실제 경로로 한 번만 센다(model-measurement 스펙 DECISION6. 고치기 전에는 홈 수만큼 같은 파일을 더했다).
import { readdirSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import type { SessionUsage, TokenReader, Tokens, Window } from "../../core/token-reader.ts"
import { usageOf, type UsageTurn } from "./session-usage.ts"
import { readSessionFile, type SessionFileReader } from "./session-files.ts"

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0)

const names = (dir: string): string[] => {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

export function codexHomes(): string[] {
  const homes = [process.env.CODEX_HOME, join(homedir(), ".codex")]
  const accounts = process.env.ORCA_CODEX_ACCOUNTS || join(homedir(), "Library/Application Support/Orca/codex-accounts")
  for (const id of names(accounts)) homes.push(join(accounts, id, "home"))
  return [...new Set(homes.filter((h): h is string => !!h))]
}

function parseRollout(text: string) {
  const lines = text.split("\n")
  let meta: any
  try {
    meta = JSON.parse(lines[0])
  } catch {
    return null
  }
  const cwd = meta?.payload?.cwd
  const start = Date.parse(meta?.payload?.timestamp ?? meta?.timestamp)
  if (meta?.type !== "session_meta" || typeof cwd !== "string" || !Number.isFinite(start)) return null
  const turns: Array<{ at: number; model: string | null; tokens: Tokens }> = []
  let model: string | null = null
  for (const line of lines) {
    const context = line.includes('"turn_context"')
    if (!context && !line.includes('"total_token_usage"')) continue
    try {
      const row = JSON.parse(line)
      if (context && row?.type === "turn_context") {
        if (typeof row.payload?.model === "string") model = row.payload.model
        continue
      }
      const usage = row?.payload?.info?.total_token_usage
      if (!usage) continue
      const cached = num(usage.cached_input_tokens)
      turns.push({ at: Date.parse(row.timestamp), model, tokens: { input: Math.max(0, num(usage.input_tokens) - cached), output: num(usage.output_tokens), cache_read: cached, cache_write: 0 } })
    } catch {
      continue
    }
  }
  return { cwd: resolve(cwd), start, sub: typeof meta.payload.source === "object" && meta.payload.source !== null, turns }
}

type Counts = { input: number; output: number; cache_read: number }
// Codex 가 누적값을 되돌린 사건인가. 되돌린 값은 늘 0 이다. 0 이 아닌 값으로 준 것은 두 프로세스가 한 rollout 에 번갈아 쓴 것일 수 있어 되돌린 것으로 보지 않는다
export const codexRestarted = (now: Counts): boolean => !now.input && !now.output && !now.cache_read

// 누적값의 증분. 전부 0 으로 되돌린 사건이면 기준도 0 이다. 일부만 준 값은 음수일 수 있다. 코디네이터 판독도 이 함수를 쓴다
export function codexCountDelta(before: Counts, now: Counts): Counts {
  const base = codexRestarted(now) ? { input: 0, output: 0, cache_read: 0 } : before
  return { input: now.input - base.input, output: now.output - base.output, cache_read: now.cache_read - base.cache_read }
}

export function codexUsage(w: Window, readFile: SessionFileReader = readSessionFile): SessionUsage | null {
  const spent: UsageTurn[] = []
  const read = new Set<string>()
  const worktree = resolve(w.worktree)
  // 날짜 폴더 기준이 UTC 인지 로컬인지 알 수 없어 하루 앞뒤도 본다.
  const days = new Set<string>()
  const addDay = (t: number) => days.add(new Date(t).toISOString().slice(0, 10).split("-").join("/"))
  for (let t = w.from - 86400_000; t <= Math.min(w.until, Date.now()) + 86400_000; t += 86400_000) {
    addDay(t)
  }
  // 하루씩 더하면 시각에 따라 끝 날짜의 다음 날에 닿지 못한다
  addDay(Math.min(w.until, Date.now()) + 86400_000)
  for (const home of codexHomes())
    for (const day of days) {
      const dir = join(home, "sessions", day)
      for (const file of names(dir).filter((n) => n.startsWith("rollout-") && n.endsWith(".jsonl"))) {
        let real: string
        try {
          real = realpathSync(join(dir, file))
        } catch {
          continue
        }
        if (read.has(real)) continue
        read.add(real)
        let rollout
        try {
          rollout = readFile(real, parseRollout)
        } catch {
          continue
        }
        if (!rollout || rollout.cwd !== worktree || !(rollout.start >= w.from && rollout.start < w.until)) continue
        // 집계를 끝낼 시각 뒤의 누적값은 다른 일의 토큰이라 until 앞의 token_count 까지만 센다.
        let before = { input: 0, output: 0, cache_read: 0 }
        for (const turn of rollout.turns) {
          if (!(turn.at < w.until)) continue
          const now = { input: turn.tokens.input ?? 0, output: turn.tokens.output ?? 0, cache_read: turn.tokens.cache_read ?? 0 }
          const delta = codexCountDelta(before, now)
          spent.push({ model: turn.model, sub: rollout.sub, tokens: { ...delta, cache_write: 0 } })
          before = codexRestarted(now) ? { input: 0, output: 0, cache_read: 0 } : now
        }
      }
    }
  return usageOf(spent)
}

export const codexTokens = (w: Window, readFile?: SessionFileReader): Tokens | null => codexUsage(w, readFile)?.tokens ?? null

export const codexReader = { dispatch: codexTokens, usage: codexUsage } satisfies TokenReader
