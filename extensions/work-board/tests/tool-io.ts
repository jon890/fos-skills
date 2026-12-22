// 창 도구(bin/*.ts)의 main 을 프로세스 안에서 부르는 도우미. git 은 저장소가 없는 것으로 답하는 가짜로 바꾸고,
// 도구가 process.env 에서 읽는 값(ORCH_DIR, ORCA 같은 것)은 부르는 동안만 바꿨다가 되돌린다. 프로세스를 띄우지 않는다
import { withRun, type RunResult } from "../../../skills/orch/scripts/lib/proc.ts"

export type ToolResult = { code: number; stdout: string; stderr: string }
export type ToolIo = { stdout(text: string): void; stderr(text: string): void }
export type ToolMain = (argv: string[], io: ToolIo) => number

// 저장소 밖 폴더에서 부른 git 처럼 128 로 끝난다. 다른 명령은 others 가 답한다
export function noRepoGit(
  others: (argv: string[]) => RunResult = (argv) => {
    throw new Error(`가짜가 모르는 명령: ${argv.join(" ")}`)
  },
) {
  return (argv: string[]): RunResult => (argv[0] === "git" ? { code: 128, stdout: "", stderr: "fatal: not a git repository\n", timedOut: false } : others(argv))
}

// env 의 값이 undefined 인 키는 부르는 동안 지운다
export function withEnv<T>(env: Record<string, string | undefined>, action: () => T): T {
  const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]))
  const apply = (values: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  apply(env)
  try {
    return action()
  } finally {
    apply(before)
  }
}

export function callTool(main: ToolMain, argv: string[], opts: { env?: Record<string, string | undefined>; run?: (argv: string[]) => RunResult } = {}): ToolResult {
  let stdout = "",
    stderr = ""
  const io: ToolIo = {
    stdout: (text) => {
      stdout += text
    },
    stderr: (text) => {
      stderr += text
    },
  }
  const code = withEnv(opts.env ?? {}, () => withRun(opts.run ?? noRepoGit(), () => main(argv, io)))
  return { code, stdout, stderr }
}
