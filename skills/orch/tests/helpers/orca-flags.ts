// 가짜 orca 가 실제 Orca 처럼 모르는 옵션을 거절하게 한다. 가짜가 받아 주면 실제 Orca 가 거절하는 호출도 테스트를 통과한다.
// `--from` 을 받지 않는 orchestration 조회만 적는다. 값은 Orca 1.4.321 의 `orca agent-context --json` 에서 옮겼다.
import type { RunResult } from "../../scripts/lib/proc.ts"

const COMMON = ["help", "json", "pairing-code", "environment", "full"]
const FLAGS: Record<string, ReadonlySet<string>> = {
  "run-list": new Set([...COMMON, "limit", "cursor"]),
  "run-show": new Set([...COMMON, "id", "removed", "cursor"]),
  check: new Set([...COMMON, "terminal", "run", "ack", "unread", "peek", "all", "types", "format", "wait", "timeout-ms", "retry-request"]),
  inbox: new Set([...COMMON, "limit", "terminal", "run"]),
  "worker-list": new Set([...COMMON, "run", "terminal-state", "include-remote", "on", "cursor", "limit"]),
  "worker-show": new Set([...COMMON, "dispatch"]),
}

// `--from` 을 받지 않는 명령 이름. 규칙이나 문자열로 답하는 가짜가 쓴다
export const REFUSES_FROM: readonly string[] = Object.keys(FLAGS)

// args 는 실행 파일을 뺀 인자다. 받는 옵션뿐이거나 적지 않은 명령이면 null 이다
export function unknownFlag(args: string[]): RunResult | null {
  const known = args[0] === "orchestration" && Object.hasOwn(FLAGS, args[1]) ? FLAGS[args[1]] : null
  const bad = known && args.slice(2).find((arg) => arg.startsWith("--") && !known.has(arg.slice(2).split("=")[0]))
  if (!bad) return null
  const message = `Unknown flag ${bad.split("=")[0]} for command: orchestration ${args[1]}`
  return { code: 1, stdout: `${JSON.stringify({ ok: false, error: { code: "invalid_argument", message } })}\n`, stderr: `error: invalid_argument: ${message}\n`, timedOut: false }
}
