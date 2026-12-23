// 설치된 Orca CLI(1.4.320 의 out/cli/arguments/args.js)가 옵션을 읽는 규칙을 옮긴 테스트 도구다.
// `--이름=값` 은 첫 `=` 뒤가 값이다. `--이름` 다음 인자가 `--` 로 시작하면 값으로 읽지 않고 다음 옵션으로 읽는다.
// `-` 하나로 시작하는 인자는 값으로 읽는다. send, reply, ask 에 없는 옵션이 생기면 Orca 처럼 거절한다.

const SWITCHES = new Set(["json", "full"])
const KNOWN = new Set([...SWITCHES, "to", "from", "subject", "body", "type", "priority", "thread-id", "payload", "task-id", "dispatch-id", "run", "on", "id", "question", "options", "timeout-ms"])

export type OrcaArgs = { flags: Map<string, string>; refusal: string | null }

export function readOrcaArgs(argv: string[]): OrcaArgs {
  const flags = new Map<string, string>()
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (!token.startsWith("--")) continue
    const eq = token.indexOf("=")
    if (eq >= 0) flags.set(token.slice(2, eq), token.slice(eq + 1))
    else if (SWITCHES.has(token.slice(2)) || i + 1 >= argv.length || argv[i + 1].startsWith("--")) flags.set(token.slice(2), "")
    else flags.set(token.slice(2), argv[++i])
  }
  const unknown = [...flags.keys()].find((name) => !KNOWN.has(name))
  if (unknown === undefined) return { flags, refusal: null }
  const error = { code: "invalid_argument", message: `Unknown flag --${unknown} for command: orchestration ${argv[1]}` }
  return { flags, refusal: JSON.stringify({ ok: false, error }, null, 2) }
}
