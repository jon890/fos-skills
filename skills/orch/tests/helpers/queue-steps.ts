// 머지 큐의 단계(scripts/queue/steps/)를 큐 하나로 돌려 보는 작은 세계.
// git 은 상태 파일로 답하는 가짜(fixtures/queue-fake-git.ts), GitHub 는 메모리 모델이다. 프로세스를 띄우지 않고 임시 폴더만 쓴다.
// 상태 파일의 칸은 fixtures/github-memory.ts 와 queue-fake-git.ts 의 머리 주석에 있다.
// queue-world.ts 의 queueIn 과 달리 GitHub 호출에 맞춰 상태를 바꾸거나(before) 호출을 골라 실패시키고(fails) git 호출의 답을 바꿀 수 있다(git).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import type { RunResult } from "../../scripts/lib/proc.ts"
import { main } from "../../scripts/queue/merge_queue.ts"
import type { MemoryMethod } from "../fixtures/github-memory-model.ts"
import { portRunner, withFakeState } from "../fixtures/merge-queue-run.ts"
import { runBody } from "../fixtures/node-body.ts"
import { FAKE_GIT } from "../fixtures/queue-fake-git.ts"
import { callIn, shell } from "./queue-world.ts"
import type { Bin, Done, HookFake } from "./queue-world.ts"

export type Json = Record<string, unknown>
export const ok: RunResult = { code: 0, stdout: "", stderr: "", timedOut: false }
export const both = (r: Done) => `종료 코드 ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`
const LONG_AGO = "2026-01-01T00:00:00Z"
// 오래전에 통과한 체크
export const CI = [{ name: "CI", status: "COMPLETED", conclusion: "SUCCESS", startedAt: LONG_AGO, completedAt: LONG_AGO }]

export const pr = (n: number, over: Json = {}): Json => ({
  state: "OPEN",
  headRefOid: "abc",
  headRefName: `feat-${n}`,
  baseRefName: "main",
  url: `https://git.example.com/owner/repo/pull/${n}`,
  isCrossRepository: false,
  mergeable: "MERGEABLE",
  statusCheckRollup: CI,
  after_update: CI,
  ...over,
})

// 상태 파일로 답하는 가짜 git 과 GitHub 로 큐를 돌린다. before 는 GitHub 호출마다 부르고, 거기서 바꾼 상태는 다음 호출부터 보인다(pulls.updateBranch 는 뒤에 상태를 다시 써 그 앞에서 바꾼 것이 사라진다). fails 가 참인 GitHub 호출은 실패하고, git 이 값을 낸 호출은 가짜 git 으로 가지 않는다
export function stepsWorld(t: TestContext, config: Json = {}) {
  const dir = tempDir("queue-steps-", t)
  mkdirSync(join(dir, ".orch", "hooks"), { recursive: true })
  writeFileSync(join(dir, ".orch", "config.json"), JSON.stringify(config))
  const stateFile = join(dir, "state.json")
  const logFile = join(dir, "calls.txt")
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FAKE_STATE: stateFile,
    FAKE_LOG: logFile,
    FAKE_REMOTE_HEAD: "abc",
    TMPDIR: dir,
    MERGE_QUEUE_FAKE_GIT: "",
    MERGE_QUEUE_SLEEP_SCALE: "0",
    ORCH_GH_CACHE: "0",
  }
  for (const name of ["GH", "ORCH_DIR"]) delete env[name]
  const state = () => JSON.parse(readFileSync(stateFile, "utf8")) as Json
  const hooks: Record<string, HookFake> = {}
  const w = {
    dir,
    // 큐가 볼 환경 변수. run 앞에서 더하거나 바꾼다
    env,
    // 거짓이면 머지한 PR 의 원격 브랜치를 정리한다
    keepBranch: true,
    before: (_method: MemoryMethod, _args: unknown[]): void => {},
    fails: (_method: MemoryMethod, _args: unknown[]): boolean => false,
    git: (_args: string[]): RunResult | undefined => undefined,
    calls: () => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n") : []),
    count: (method: string) => w.calls().filter((line) => line.startsWith(`${method} `)).length,
    // 머지 요청을 받아 실제로 MERGED 가 된 PR 과 그 요청의 HEAD. 요청한 차례대로다. 요청만 셀 때는 count("pulls.merge") 를 쓴다
    merged: () =>
      w
        .calls()
        .flatMap((line) => /^pulls\.merge (\d+) .*"matchHead":"(\w+)"/.exec(line)?.slice(1).join(" ") ?? [])
        .filter((one) => (state()[one.split(" ")[0]] as Json).state === "MERGED"),
    set: (over: Json) => writeFileSync(stateFile, JSON.stringify({ ...state(), ...over })),
    change: (n: number, over: Json) => writeFileSync(stateFile, JSON.stringify({ ...state(), [n]: { ...(state()[n] as Json), ...over } })),
    hook(event: string, fake: HookFake): void {
      writeFileSync(join(dir, ".orch", "hooks", `${event}.ts`), "")
      hooks[`${event}.ts`] = fake
    },
    run: (given: Json, ...args: string[]): Promise<Done> =>
      w.within(given, () => main(["--repo", dir, "--threads-cmd", "echo 0", "--no-sweep", ...(w.keepBranch ? ["--keep-branch"] : []), ...args], portRunner(false))),
    // 이 세계의 git 과 GitHub 로 work 를 돌린다
    within(given: Json, work: () => Promise<number>): Promise<Done> {
      writeFileSync(stateFile, JSON.stringify(given))
      const queue = () =>
        withFakeState("0", (memory) => {
          memory.onEveryCall((method, call) => {
            w.before(method, call)
            if (w.fails(method, call)) memory.failNext(method, { kind: "exit", code: 1, stderr: "" })
          })
          return work()
        })
      // PR 브랜치의 원격 끝은 그 PR 의 HEAD 다
      const tip = (ref = "") => {
        const n = /^origin\/feat-(\d+)$/.exec(ref)?.[1]
        return n ? { ...ok, stdout: `${(state()[n] as Json).headRefOid}\n` } : undefined
      }
      const git: Bin = (argv, opts) => w.git(argv.slice(1)) ?? tip(argv.at(-1)) ?? runBody(FAKE_GIT, argv, opts)
      return callIn(queue, env, { bash: shell(), git }, { hooks })
    },
  }
  return w
}
