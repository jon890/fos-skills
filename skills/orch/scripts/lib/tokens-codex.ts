// Codex worker 의 토큰 판독. 각 Codex 홈의 sessions/<날짜>/rollout-*.jsonl 가운데 session_meta.cwd 가 워크트리이고 기간 안에 시작한
// rollout 마다 until 앞 마지막 누적값(total_token_usage)을 더한다. 입력은 캐시 읽기를 뺀 값으로 맞추고 캐시 쓰기는 0 이다.
// 홈은 CODEX_HOME, ~/.codex, Orca Codex 계정의 home 이다. 이 홈들의 sessions 가 같은 실제 폴더를 가리킬 수 있어
// rollout 은 실제 경로로 한 번만 센다(smart-routing 스펙 DECISION39. 고치기 전에는 홈 수만큼 같은 파일을 더했다).
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { TokenReader, Tokens, Window } from '../core/token-reader.ts'

const num = (v: unknown): number => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0
const names = (dir: string): string[] => { try { return readdirSync(dir) } catch { return [] } }

export function codexHomes(): string[] {
  const homes = [process.env.CODEX_HOME, join(homedir(), '.codex')]
  const accounts = process.env.ORCA_CODEX_ACCOUNTS || join(homedir(), 'Library/Application Support/Orca/codex-accounts')
  for (const id of names(accounts)) homes.push(join(accounts, id, 'home'))
  return [...new Set(homes.filter((h): h is string => !!h))]
}

export function codexTokens(w: Window): Tokens | null {
  const total = { input: 0, output: 0, cache_read: 0, cache_write: 0 }
  let found = false
  const read = new Set<string>()
  // 날짜 폴더 기준이 UTC 인지 로컬인지 알 수 없어 하루 앞뒤도 본다.
  const days = new Set<string>()
  for (let t = w.from - 86400_000; t <= Math.min(w.until, Date.now()) + 86400_000; t += 86400_000) {
    days.add(new Date(t).toISOString().slice(0, 10).split('-').join('/'))
  }
  for (const home of codexHomes()) for (const day of days) {
    const dir = join(home, 'sessions', day)
    for (const file of names(dir).filter(n => n.startsWith('rollout-') && n.endsWith('.jsonl'))) {
      let real: string
      try { real = realpathSync(join(dir, file)) } catch { continue }
      if (read.has(real)) continue
      read.add(real)
      let text: string
      try { text = readFileSync(real, 'utf8') } catch { continue }
      const nl = text.indexOf('\n')
      let meta: any
      try { meta = JSON.parse(nl < 0 ? text : text.slice(0, nl)) } catch { continue }
      const start = Date.parse(meta?.payload?.timestamp ?? meta?.timestamp)
      const cwd = meta?.payload?.cwd
      if (meta?.type !== 'session_meta' || typeof cwd !== 'string' || resolve(cwd) !== resolve(w.worktree) || !(start >= w.from && start < w.until)) continue
      // 집계를 끝낼 시각 뒤의 누적값은 다른 일의 토큰이라 until 앞의 마지막 token_count 를 쓴다.
      let usage: any
      for (const line of text.split('\n')) {
        if (!line.includes('"total_token_usage"')) continue
        try {
          const row = JSON.parse(line)
          if (Date.parse(row?.timestamp) < w.until && row?.payload?.info?.total_token_usage) usage = row.payload.info.total_token_usage
        } catch { continue }
      }
      if (!usage) continue
      const cached = num(usage.cached_input_tokens)
      total.input += Math.max(0, num(usage.input_tokens) - cached)
      total.output += num(usage.output_tokens)
      total.cache_read += cached
      found = true
    }
  }
  return found ? total : null
}

export const codexReader: TokenReader = { dispatch: codexTokens }
