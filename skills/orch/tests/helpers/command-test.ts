import { join, resolve } from "node:path"
import type { TestContext } from "node:test"
import { matchRule, type FakeRule, type FakeCall, type FakeBin } from "../../../../modules/testkit/fake-bin.ts"
import { childEnv, currentRunner, runAsync, withRun, withRunAsync, type RunOptions, type Runner, type RunResult } from "../../scripts/lib/proc.ts"
import { test as repoTest } from "./repo-path-test.ts"
import { runBody } from "../fixtures/node-body.ts"
import { unknownFlag } from "./orca-flags.ts"

const commands = new Map<string, Runner>()

// 가짜 경로에 실행 파일을 만들지 않고, 명령을 받은 함수가 종료 코드와 출력을 돌려준다.
export function fakeCommand(file: string, answer: (args: string[], opts?: RunOptions) => Partial<RunResult>): string {
  commands.set(file, ([, ...args], opts) => ({ code: 0, stdout: "", stderr: "", timedOut: false, ...answer(args, opts) }))
  return file
}

export function fakeNodeCommand(file: string, body: string): string {
  return fakeCommand(file, (args, opts) => runBody(body, [file, ...args], opts))
}

// orca 는 규칙을 보기 전에 실제 Orca 가 받지 않는 옵션을 거절한다
export function fakeCommandRules(dir: string, name: string, rules: FakeRule[], { recordEnv = [] }: { recordEnv?: string[] } = {}): FakeBin {
  const calls: FakeCall[] = []
  let current = rules
  const path = fakeCommand(join(dir, name), (argv, opts) => {
    const env = childEnv(opts?.env) ?? process.env
    calls.push({ argv, env: Object.fromEntries(recordEnv.map((key) => [key, env[key] ?? null])), cwd: resolve(opts?.cwd ?? process.cwd()) })
    const { code = 0, stdout = "", stderr = "" } = (name === "orca" ? unknownFlag(argv) : null) ?? matchRule(current, argv) ?? {}
    return { code, stdout, stderr }
  })
  return {
    path,
    calls: () => calls.slice(),
    setRules: (next) => {
      current = next
    },
  }
}

// 테스트가 더 안쪽에서 withRun 으로 준 실행이 우선한다. 등록하지 않은 명령은 바깥 실행기로 간다.
export function test(name: string, body: (context: TestContext) => unknown): Promise<void> {
  return repoTest(name, (context) => {
    const fallback = currentRunner()
    return withRun(
      (argv, opts) => (commands.get(argv[0]) ?? fallback)(argv, opts),
      () =>
        withRunAsync(
          async (argv, opts) => {
            const answer = commands.get(argv[0])
            return answer ? answer(argv, opts) : runAsync(argv, opts)
          },
          () => body(context),
        ),
    )
  })
}
