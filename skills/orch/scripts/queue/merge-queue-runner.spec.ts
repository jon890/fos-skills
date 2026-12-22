import assert from "node:assert/strict"
import { test } from "node:test"
import { fakeRun } from "../../../../modules/testkit/fake-run.ts"
import { currentRunner, run, withRun } from "../lib/proc.ts"
import { directRun, main } from "./merge_queue.ts"
import { ConfigError } from "../lib/config.ts"
import { Conflict, Deferred, HeadChanged, NotReady, StepState, WorkerFix } from "./steps/model.ts"
import { parseArgs } from "./steps/options.ts"
import { setup } from "./steps/setup.ts"
import { afterQueue } from "./steps/finish.ts"
import { attempt } from "./steps/select.ts"
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { FAKE_GIT } from "../../tests/fixtures/queue-fake-git.ts"
import { statefulRun } from "../../tests/fixtures/merge-queue-run.ts"
import { callIn, queueIn, shell } from "../../tests/helpers/queue-world.ts"

test("주입은 비동기 호출 범위에만 남고 바깥 실행 함수로 넘길 수 있다", async () => {
  const left = fakeRun({ probe: [{ stdout: "left" }] })
  const right = fakeRun({ probe: [{ stdout: "right" }] })
  const invoke = (runner: typeof run) =>
    withRun(runner, async () => {
      await new Promise((resolve) => setImmediate(resolve))
      return run(["probe"]).stdout
    })
  assert.deepEqual(await Promise.all([invoke(left.run), invoke(right.run)]), ["left", "right"])
  // 안쪽 주입이 모르는 명령은 들어가기 전에 받아 둔 바깥 실행 함수로 넘긴다(merge-queue-run.ts 의 statefulRun 이 쓰는 꼴)
  const passed = withRun(left.run, () => {
    const outer = currentRunner()
    return withRun(
      (argv) => (argv[0] === "inner" ? right.run(["probe"]) : outer(argv)),
      () => [run(["inner"]).stdout, run(["probe"]).stdout],
    )
  })
  assert.deepEqual(passed, ["right", "left"])
  // 주입이 없으면 실제 실행(proc.ts 의 runProcess)이다. 부르지 않고 이름만 본다
  assert.equal(currentRunner().name, "runProcess")
})

test("큐를 import 하면 CLI 와 신호 처리기를 실행하지 않는다", () => {
  assert.equal(typeof main, "function")
  assert.equal(
    process.listeners("SIGTERM").some((listener) => listener.name === "onSignal"),
    false,
  )
  assert.equal(
    process.listeners("SIGINT").some((listener) => listener.name === "onSignal"),
    false,
  )
})

const script = fileURLToPath(new URL("./merge_queue.ts", import.meta.url))
const open = {
  state: "OPEN",
  headRefOid: "abc",
  headRefName: "feat",
  baseRefName: "main",
  url: "https://git.example.com/owner/repo/pull/1",
  isCrossRepository: false,
  mergeable: "MERGEABLE",
  statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
}

// 함수 가짜(statefulRun)는 가짜 git 본문을 이 프로세스에서 돌린다. 실행 파일로 돌릴 때와 같은 응답과 상태 변화를 낸다
for (const example of [
  {
    args: ["diff", "--name-only", "base"],
    state: { _diff_sequence: [["a.txt"]] },
    expect: { code: 0, stdout: "a.txt\n", stderr: "" },
    after: { _diff_sequence: [["a.txt"]], _diff_index: 1 },
  },
  { args: ["rev-parse", "--git-dir"], state: {}, expect: { code: 128, stdout: "", stderr: "" }, after: {} },
  { args: ["ls-remote", "origin", "main"], state: { _ls_remote_fails: true }, expect: { code: 2, stdout: "", stderr: "" }, after: { _ls_remote_fails: true } },
]) {
  test(`함수 가짜가 실행 파일과 같은 응답과 상태를 낸다: git ${example.args.join(" ")}`, (t) => {
    const dir = tempDir("queue-parity-", t)
    const state = join(dir, "state.json")
    const log = join(dir, "calls.txt")
    const env = { ...process.env, FAKE_STATE: state, FAKE_LOG: log }
    writeFileSync(state, JSON.stringify(example.state))
    writeFileSync(log, "")
    const result = statefulRun(true)(["git", ...example.args], { env })
    assert.deepEqual({ code: result.code, stdout: result.stdout, stderr: result.stderr }, example.expect)
    assert.deepEqual(JSON.parse(readFileSync(state, "utf8")), example.after)
    assert.equal(readFileSync(log, "utf8"), `git ${example.args.join(" ")}\n`)
  })
}

for (const [label, fields, args, code, output] of [
  ["성공", {}, ["--no-sweep", "1"], 0, /QUEUE-DONE/],
  ["보류", { mergeable: "CONFLICTING" }, ["--no-sweep", "1"], 1, /QUEUE-CONFLICT 1/],
  ["후처리 실패", {}, ["--no-sweep", "1"], 3, /AFTER-MERGED-FAILED 1/],
  ["사용법 오류", {}, ["--unknown"], 2, /모르는 옵션: --unknown/],
] as const) {
  // 머지 큐 실행기(tests/fixtures/merge-queue-run.ts)를 테스트 프로세스 안에서 메모리 모델과 가짜 git 으로 돌린다
  test(`실행기의 ${label} 종료 코드와 출력`, async (t) => {
    const dir = tempDir("queue-cli-", t)
    const state = join(dir, "state.json")
    writeFileSync(state, JSON.stringify({ "1": { ...open, ...fields } }))
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      FAKE_STATE: state,
      FAKE_LOG: join(dir, "calls.txt"),
      FAKE_REMOTE_HEAD: "abc",
      MERGE_QUEUE_SLEEP_SCALE: "0",
      MERGE_QUEUE_FAKE_GIT: "1",
    }
    const hooks: Record<string, () => { code: number }> = {}
    if (code === 3) {
      mkdirSync(join(dir, ".orch", "hooks"), { recursive: true })
      writeFileSync(join(dir, ".orch", "hooks", "after-queue.ts"), "process.exit(1)\n")
      hooks["after-queue.ts"] = () => ({ code: 1 })
    }
    delete env.GH
    delete env.ORCH_DIR
    const result = await queueIn(["--repo", dir, "--threads-cmd", "echo 0", ...args], env, { git: FAKE_GIT }, { hooks })
    assert.equal(result.code, code, result.stdout + result.stderr)
    assert.match(result.stdout + result.stderr, output)
    if (code === 0) assert.equal(JSON.parse(readFileSync(state, "utf8"))["1"].state, "MERGED")
    assert.equal(existsSync(join(dir, ".git")), false)
  })
}

// 링크 경로로 실행해도 직접 실행으로 보고 사용법 오류를 낸다. 경로를 실체로 바꾸는 것은 운영체제가 맡고, 여기서는 그 판단만 본다
test("링크 경로로 직접 실행해도 진입으로 보고 사용법 오류를 반환한다", async (t) => {
  const dir = tempDir("queue-link-", t)
  const linked = join(dir, "queue.ts")
  symlinkSync(script, linked)
  for (const entry of new Set([linked, join(tmpdir(), basename(dir), "queue.ts")])) assert.equal(directRun(entry, undefined), true, entry)
  assert.equal(directRun(join(dir, "other.ts"), undefined), false)
  assert.equal(directRun(undefined, undefined), false)
  const result = await callIn(() => main(["--unknown"]), process.env)
  assert.equal(result.code, 2, result.stdout + result.stderr)
  assert.equal(result.stderr, "모르는 옵션: --unknown. 다음: `orch queue run --help` 로 옵션을 확인한다\n")
})

test("가짜 본문의 예외도 실행 파일처럼 종료 코드와 stderr로 반환한다", (t) => {
  const dir = tempDir("queue-exception-", t)
  const state = join(dir, "state.json")
  writeFileSync(state, "JSON 이 아니다")
  const env = { ...process.env, FAKE_STATE: state, FAKE_LOG: join(dir, "calls.txt") }
  const result = statefulRun(true)(["git", "ls-tree", "HEAD"], { env })
  assert.equal(result.code, 1)
  assert.equal(result.stdout, "")
  assert.match(result.stderr, /SyntaxError:.*JSON/)
})

// 단계 파일을 새로 평가한다(주소에 쿼리를 붙이면 그 파일을 새 모듈로 다시 읽는다). 맨 위 코드가 작업 폴더와 신호 처리기를 바꾸면 여기서 드러난다
test("단계 파일을 각각 import 해도 실행 환경과 신호 처리기를 바꾸지 않는다", async () => {
  const folder = new URL("./steps/", import.meta.url)
  const urls = readdirSync(folder)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".spec.ts"))
    .map((name) => new URL(name, folder).href)
  const snapshot = () => ({ cwd: process.cwd(), term: process.listenerCount("SIGTERM"), int: process.listenerCount("SIGINT") })
  const before = snapshot()
  for (const url of urls) await import(`${url}?fresh=${Date.now()}`)
  assert.deepEqual(snapshot(), before)
})

for (const [error, kind, conflict, retryable] of [
  [new Conflict("base 충돌"), "held", true, undefined],
  [new WorkerFix("고침 필요", "리뷰 스레드", true), "held", false, true],
  [new HeadChanged("HEAD 변경"), "held", false, true],
  [new Deferred("1", ["changed.ts"]), "deferred", false, undefined],
  [new NotReady("CI 대기"), "not-ready", false, undefined],
  [new ConfigError("설정 오류"), "config", false, undefined],
] as const) {
  test(`단계를 나눠도 ${error.constructor.name} 분류와 정리 상태를 유지한다`, async () => {
    const state = new StepState(parseArgs(["--no-sweep", "1"]))
    state.copy = "fake-queue-copy"
    const calls: string[][] = []
    const runner: typeof run = (argv) => {
      calls.push(argv)
      if (basename(argv[0]) !== "git") throw error
      return { code: 0, stdout: "", stderr: "", timedOut: false }
    }
    const context = { script, here: new URL("./", import.meta.url).pathname, sleepScale: 0 }
    const result = await withRun(runner, () => attempt(context, state, "1", "quick"))
    assert.equal(result.kind, kind)
    assert.equal(state.mode, "normal")
    assert.equal(state.copy, "")
    assert.deepEqual(state.conflicted, [])
    Object.assign(state, result.changes)
    assert.deepEqual(state.conflicted, conflict ? ["1"] : [])
    if (result.kind === "held") assert.equal(result.retryable, retryable)
    if (result.kind === "config") assert.equal(result.error, error)
    if (result.kind === "deferred") assert.equal(result.deferred, error)
    assert.ok(calls.some((argv) => argv.join(" ") === "git worktree remove --force fake-queue-copy"))
    assert.ok(calls.some((argv) => argv.join(" ") === "git worktree prune"))
  })
}

test("준비 단계의 사용법 오류를 결과로 받고 작업 폴더는 유지한다", async (t) => {
  const missing = join(tempDir("queue-missing-repo-", t), "missing")
  const before = process.cwd()
  const state = new StepState(parseArgs(["--repo", missing, "1"]))
  const result = await setup({ script, here: "", sleepScale: 0 }, state)
  assert.equal(result.kind, "error")
  if (result.kind === "error") assert.match(result.error.message, /로 이동하지 못했다/)
  assert.equal(process.cwd(), before)
  Object.assign(state, result.changes)
  assert.equal(state.repoDir, "")
})

test("머지 뒤 핸들러가 없으면 결과를 합쳐도 머지 기록을 유지한다", async () => {
  const state = new StepState(parseArgs(["--no-sweep", "1"]))
  state.merged = [["1", "code"]]
  const result = await afterQueue({ script, here: "", sleepScale: 0 }, state)
  assert.equal(result.kind, "done")
  Object.assign(state, result.changes)
  assert.deepEqual(state.merged, [["1", "code"]])
  assert.equal(state.afterFailed, false)
})

test("앞지르려던 PR의 머지 전 명령이 실패하면 그 PR만 보류하고 원래 차례로 돌아간다", async (t) => {
  const repo = tempDir("queue-overtake-", t)
  const stateFile = join(repo, "state.json")
  const callLog = join(repo, "calls.txt")
  const check = { name: "backend", status: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-01-01T00:00:00Z" }
  writeFileSync(
    stateFile,
    JSON.stringify({
      "1": { ...open, statusCheckRollup: [check], after_update: [check] },
      "2": { ...open, headRefName: "next", headRefOid: "new", statusCheckRollup: [check] },
      _behind: 2,
      _diff_files: { abc: ["modules/api/A.java"], "origin/main": ["modules/api/B.java"] },
    }),
  )
  const result = await queueIn(
    ["--repo", repo, "--threads-cmd", "echo 0", "--no-sweep", "--required", "backend", "--require-up-to-date", "--up-to-date-when", "overlap", "1", "2:exit 1"],
    { FAKE_STATE: stateFile, FAKE_LOG: callLog, FAKE_REMOTE_HEAD: "abc", MERGE_QUEUE_SLEEP_SCALE: "0", MERGE_QUEUE_FAKE_GIT: "1" },
    { git: FAKE_GIT, bash: shell() },
  )

  assert.equal(result.code, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /2 보류\. 다음 PR 로 간다[\s\S]*1 차례로 돌아와 체크를 기다린다/)
  assert.match(result.stdout, /^QUEUE-HELD 2$/m)
  const calls = readFileSync(callLog, "utf8").split("\n")
  assert.deepEqual(
    calls.filter((line) => line.startsWith("pulls.merge ")),
    ['pulls.merge 1 {"method":"merge","matchHead":"new"}'],
  )
})
