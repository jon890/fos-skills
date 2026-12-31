// worker 세션 기록에서 dispatch 의 토큰을 센다. 제공자마다 판독기(TokenReader) 하나를 READERS 등록표에 둔다.
// 계약은 docs/features/routing/model-measurement/design.md 의 「토큰 판독기」 다.
//     claude  lib/usage/tokens-claude.ts  세션 본문과 하위 에이전트 파일
//     codex   lib/usage/tokens-codex.ts   rollout 을 실제 경로로 한 번만 센다
//     grok    lib/usage/tokens-grok.ts    usage.json 의 턴
// 새 제공자는 판독기 파일 하나와 등록표 한 줄로 더한다. 다른 제공자의 판독은 바뀌지 않는다.
// 항목이 null 이면 그 제공자가 주지 않은 값이다. 판독기가 null 을 내면 그 dispatch 의 토큰을 읽지 못한 것이다.
// Orca 사용량 파일은 늦게 갱신되므로 세션 기록이 있으면 이쪽을 먼저 쓴다(lib/usage/routing-log.ts 의 collectTokens).
import type { SessionUsage, Tokens, Window } from "../../core/token-reader.ts"
import { claudeReader } from "./tokens-claude.ts"
import { codexReader } from "./tokens-codex.ts"
import { grokReader } from "./tokens-grok.ts"
import type { SessionFileReader } from "./session-files.ts"
import { Evidence } from "./session-evidence.ts"
import { claudeTurns } from "./session-claude.ts"
import { codexTurns } from "./session-codex.ts"
import { usageOf } from "./session-usage.ts"

export type { ModelTokens, SessionUsage, TokenReader, Tokens, Window } from "../../core/token-reader.ts"
// 실행 이력의 at 은 worker 를 띄운 뒤에 적히므로 세션은 그보다 조금 먼저 시작할 수 있다. 호출하는 쪽이 SLACK_MS 만큼 앞당긴 기간을 준다.
export const SLACK_MS = 5 * 60_000

type SessionTokenReader = {
  dispatch(w: Window, readFile?: SessionFileReader): Tokens | null
  usage(w: Window, readFile?: SessionFileReader): SessionUsage | null
}
export const READERS: Readonly<Record<string, SessionTokenReader>> = { claude: claudeReader, codex: codexReader, grok: grokReader }

// 판독 버전. 실측 기록의 tokens_reader 로 남는다. 이 칸이 없는 옛 기록의 Codex 토큰은 읽을 때 보정한다(core/task-cost.ts)
export const TOKENS_READER = 2

export const sessionTokens = (agent: string, w: Window, readFile?: SessionFileReader): Tokens | null => (Object.hasOwn(READERS, agent) ? READERS[agent].dispatch(w, readFile) : null)
export const sessionUsage = (agent: string, w: Window, readFile?: SessionFileReader): SessionUsage | null => (Object.hasOwn(READERS, agent) ? READERS[agent].usage(w, readFile) : null)

// 종료된 단일 배정의 전체 사용량이 원본에서 확인될 때만 보호 기간 안에 기록한다.
export function earlySessionUsage(agent: string, w: Window, dispatch: string): (SessionUsage & { verify(): void; tokensUntil(until: number): Tokens | null }) | null {
  try {
    if (!Number.isFinite(w.from) || !Number.isFinite(w.until) || w.from >= w.until || !dispatch) return null
    const files = new Evidence()
    const all = agent === "claude" ? claudeTurns(files, w, dispatch) : agent === "codex" ? codexTurns(files, w, dispatch) : null
    const turns = all?.filter((turn) => turn.at < w.until)
    if (!turns?.some((turn) => !turn.sub) || turns.some((turn) => turn.model && Object.hasOwn(Object.prototype, turn.model))) return null
    const usage = usageOf(turns)
    if (!usage || Object.values(usage.tokens).some((n) => n == null || !Number.isSafeInteger(n) || n < 0)) return null
    files.verify()
    return { ...usage, verify: () => files.verify(), tokensUntil: (until) => usageOf(turns.filter((turn) => turn.at < until))?.tokens ?? null }
  } catch {
    return null
  }
}
