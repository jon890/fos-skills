// 클라우드 작업의 목록, 끝내기, 준비 명령을 가짜 환경에서 본다. claude 와 실제 git, orca 를 부르지 않는다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { main as orch } from "../../bin/orch.ts"
import { accountList, CLOUD_ACCOUNT } from "../../tests/fixtures/cloud-accounts.ts"
import { cloudRow, cloudSpec, cloudWorld, PUBLIC_REPO, type CloudWorld } from "../../tests/helpers/cloud-world.ts"
import { freshReference, throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { both, env, gitCommand, gitRepo, launch, lines, spec, state, tmp, useLaunchWorld, withWorldGit } from "../../tests/helpers/launch-worker-world.ts"
import { test as lockTest } from "../../tests/helpers/lock-test.ts"
import { codexDir } from "../lib/cloud/gate.ts"
import { cloudRefusal, cloudRecords, editCloudRecords, type CloudRecord } from "../lib/cloud/records.ts"
import { cloudClone } from "../lib/cloud/start.ts"
import { launchWaits } from "../lib/launch/launch-queue.ts"
import { machineDir } from "../lib/machine/machine.ts"
import { main } from "./cloud.ts"

const URL = "https://claude.ai/code/session_TEST"
let world: CloudWorld
beforeEach(() => {
  world = cloudWorld()
})
afterEach(() => world.close())

const edit = (change: (rows: CloudRecord[]) => void) => world.run(() => editCloudRecords(world.repo, change))
const put = (...rows: CloudRecord[]) => edit((all) => void all.push(...rows))
const records = () => world.run(() => cloudRecords(world.repo))
const refusal = (spec: string) => world.run(() => cloudRefusal(world.repo, spec))

const call = async (...args: string[]) => {
  const write = args[0] === "list" ? [] : ["--not-main", "테스트"]
  // inProcess 는 자식 실행을 거절하므로 가짜 환경의 실행기를 그 안에서 다시 건다
  return inProcess(async () => world.run(() => main([...args, "--repo", world.repo, ...write])), { cwd: world.repo })
}

test("세 명령이 진입점에서 이 스크립트로 풀리고 저장소를 채운다", async () => {
  freshReference(join(world.repo, ".orch"))
  for (const [verb, first] of [
    ["cloud-list", "list"],
    ["cloud-done", "done"],
    ["cloud-setup", "setup"],
  ]) {
    const done = await throughEntry((start) => orch(["worker", verb, "--repo", world.repo], start), world.repo)
    assert.equal(done.started[0]?.script, "worker/cloud.ts", done.stderr)
    assert.equal(done.started[0].args[0], first)
  }
})

test("목록은 시작 시각, 세션 주소, PR, 실제 모델을 보이고 모르는 값은 모름으로 쓴다", async () => {
  put(cloudRow("a", world.repo, { state: "pr-open", url: URL, pr: 7, actual: { model: "claude-opus-5-6", effort: null } }), cloudRow("b", world.repo, { state: "running" }))
  const done = await call("list")
  assert.equal(done.code, 0, done.stderr)
  assert.deepEqual(done.stdout.trim().split("\n"), [
    `CLOUD a pr-open 시작 2027-01-15T08:00:00.000Z 주소 ${URL} PR #7 실제 모델 claude-opus-5-6/모름 a 작업`,
    "CLOUD b running 시작 2027-01-15T08:00:00.000Z 주소 모름 PR - 실제 모델 모름 b 작업",
  ])
  const json = JSON.parse((await call("list", "--json")).stdout)
  assert.deepEqual(
    json.map((row: { id: string }) => row.id),
    ["a", "b"],
  )
})

test("메인이 끝낸 작업의 지시서는 다시 띄울 수 있고, 두 번 끝내거나 없는 작업을 끝내면 거절한다", async () => {
  const row = cloudRow("a", world.repo, { state: "overdue" })
  writeFileSync(row.spec, "# 작업\n")
  put(row)
  assert.match(refusal(row.spec) ?? "", /cloud-done --id a/)
  const done = await call("done", "--id", "a")
  assert.equal(done.code, 0, done.stderr)
  assert.match(done.stdout, /^CLOUD-DONE a /)
  assert.equal(records()[0].state, "ended")
  assert.equal(refusal(row.spec), null)
  assert.match((await call("done", "--id", "a")).stderr, /이미 끝난 작업/)
  assert.match((await call("done", "--id", "x")).stderr, /찾지 못했다: x/)
})

test("시작하는 중이거나 대기 목록으로 되돌리는 중인 작업은 끝내지 않는다", async () => {
  put(cloudRow("a", world.repo), cloudRow("b", world.repo, { state: "ended", returning: true }))
  for (const id of ["a", "b"]) {
    const done = await call("done", "--id", id)
    assert.equal(done.code, 1)
    assert.match(done.stderr, /다음 틱 뒤에 다시/)
  }
  assert.deepEqual(
    records().map((row) => row.state),
    ["starting", "ended"],
  )
})

test("준비 명령은 복사본을 만들고 정해 둔 계정으로 여는 명령만 내며 claude 를 부르지 않는다", async () => {
  const ran: string[][] = []
  world.extra = (argv) => {
    if (basename(argv[0]) !== "git" || !argv.includes("clone")) return null
    ran.push(argv)
    mkdirSync(join(argv.at(-1)!, ".git"), { recursive: true })
    return { code: 0, stdout: "", stderr: "", timedOut: false }
  }
  const done = await call("setup")
  assert.equal(done.code, 0, done.stderr)
  const dir = cloudClone("octo/app")
  assert.ok(existsSync(join(dir, ".git")))
  assert.match(done.stdout, /^CLOUD-SETUP octo\/app /m)
  assert.ok(done.stdout.includes(`cd ${dir} && CLAUDE_CONFIG_DIR=`), done.stdout)
  assert.match(done.stdout, / claude$/m)
  assert.doesNotMatch(done.stdout, /--cloud/)
  assert.equal(world.refused.filter((argv) => basename(argv[0]) === "claude").length, 0)
  // 두 번째는 있는 복사본을 그대로 쓴다
  assert.equal((await call("setup")).code, 0)
  assert.equal(ran.length, 1)
})

for (const [name, change, reason] of [
  ["계정을 정하지 않았으면", () => world.machine({}), /cloud\.account 가 없다/],
  ["회사 저장소면", () => void (world.facts = { visibility: "private", private: true, owner: { login: "corp", type: "Organization" }, default_branch: "main" }), /클라우드 세션을 쓸 수 없다/],
  ["GitHub 가 답하지 않으면", () => void (world.facts = null), /준비하지 못했다/],
] as const) {
  test(`${name} 준비 명령은 복사본을 만들지 않고 이유를 알린다`, async () => {
    change()
    const done = await call("setup")
    assert.equal(done.code, 1)
    assert.match(done.stderr, reason)
    assert.equal(existsSync(cloudClone("octo/app")), false)
  })
}

test("기록이 깨졌으면 목록은 빈 목록 대신 오류를 낸다", () => {
  put(cloudRow("a", world.repo))
  edit((rows) => void ((rows[0] as { state: string }).state = "이상한 값"))
  assert.throws(() => world.run(() => main(["list", "--repo", world.repo])), /형식이 틀렸다/)
})

test("목록은 시작을 확인하지 못한 작업에 시도 횟수와 다음 시각이나 마지막 결과를 보인다", async () => {
  const at = Date.parse("2026-01-01T00:00:00Z")
  const base = { state: "running", startSignal: true, launchedAt: at } as const
  put(
    cloudRow("first", world.repo, base),
    cloudRow("again", world.repo, { ...base, retry: { count: 2, at, result: "글을 보냈다" } }),
    cloudRow("used", world.repo, { ...base, retry: { count: 3, at, result: "글을 보냈다" } }),
    cloudRow("seen", world.repo, { ...base, startSeenAt: at }),
    cloudRow("fresh", world.repo, { ...base, launchedAt: Date.now() }),
  )
  const lines = (await call("list")).stdout.trim().split("\n")
  assert.match(lines[0], /^CLOUD first running 시작 확인 안 됨\(시도 0\/3, 다음 2026-01-01T00:10:00\.000Z\) 시작 /)
  assert.match(lines[1], /^CLOUD again running 시작 확인 안 됨\(시도 2\/3, 다음 2026-01-01T00:10:00\.000Z\) /)
  assert.match(lines[2], /^CLOUD used running 시작 확인 안 됨\(시도 3\/3, 마지막 결과: 글을 보냈다\) /)
  for (const line of lines.slice(3)) assert.match(line, /^CLOUD (?:seen|fresh) running 시작 2027/)
})

// ---- 다른 저장소를 대상으로 준 띄우기 ----

describe("ORCH_DIR 로 코디네이터 저장소(tmp)의 대기 목록을 쓰는 띄우기", () => {
  useLaunchWorld()
  let other: string
  beforeEach(() => {
    other = join(tmp, "other")
    gitRepo(other)
    mkdirSync(join(tmp, ".orch/state"), { recursive: true })
    writeFileSync(join(tmp, ".orch/config.json"), JSON.stringify({ cloud: { enabled: true } }))
    writeFileSync(join(tmp, ".orch/state/loop.json"), JSON.stringify({ pid: process.pid, run: "run_a", repo: tmp, tick_sec: 300, alive_at: new Date().toISOString() }))
    writeFileSync(env.ORCH_MACHINE_CONFIG!, JSON.stringify({ cloud: { account: CLOUD_ACCOUNT } }))
    writeFileSync(join(tmp, "github.json"), JSON.stringify({ state: { repo: { api: PUBLIC_REPO } } }))
    for (const repo of [tmp, other]) gitCommand(["-C", repo, "remote", "add", "origin", "https://github.com/octo/app.git"])
    env.ORCH_DIR = join(tmp, ".orch")
    env.GITHUB_MEMORY = join(tmp, "github.json")
    state({ account_list: accountList(join(tmp, "account"), { now: Date.now(), weekly: 10 }) })
  })
  afterEach(() => rmSync(env.ORCH_MACHINE_CONFIG!, { force: true }))
  const start = (repo: string, cloud: string) => {
    cloudSpec(tmp, "spec", { lines: ["branch: feat/a", cloud] })
    return launch(["--repo", repo, "--name", "a", "--"], false)
  }
  const waits = () => withWorldGit(() => launchWaits(tmp))
  const macStarts = () => lines("orca orchestration worker-start").length

  lockTest("같은 저장소면 클라우드에서 먼저 시작한다", async () => {
    const done = await start(tmp, "cloud: true")
    assert.match(done.stdout, /^LAUNCH-QUEUED \S+ 클라우드에서 먼저 시작한다/m, both(done))
    assert.deepEqual([macStarts(), waits().map((row) => [row.spec, row.cloudFirst])], [0, [[spec, true]]])
  })

  lockTest("대상이 다른 저장소면 클라우드에서 먼저 시작한다고 알리지 않고 이유를 알린 뒤 맥에서 띄운다", async () => {
    const done = await start(other, "cloud: true")
    assert.match(done.stderr, /클라우드에서 시작하지 않는다\. 작업의 대상 저장소\(.*other\)가 .*달라 맥에서만 띄운다/, both(done))
    assert.doesNotMatch(done.stdout, /클라우드에서 먼저 시작한다/)
    assert.deepEqual([macStarts(), waits()], [1, []], both(done))
  })

  lockTest("클라우드에서만 시작하는 지시서의 대상이 다른 저장소면 아무것도 만들지 않고 거절한다", async () => {
    const done = await start(other, "cloud: only")
    assert.equal(done.code, 1, both(done))
    assert.match(done.stderr, /거부: 클라우드에서만 시작하는 지시서\(cloud: only\)인데 작업의 대상 저장소.*`cloud` 줄을 지운다/)
    assert.deepEqual([macStarts(), lines("make "), waits()], [0, [], []])
  })
})

test("목록은 Codex 작업의 중단 이유를 한 줄로 보인다", async () => {
  const { repo } = world
  put(cloudRow("c", repo, { provider: "codex", base: "main", state: "running", codex: { slug: "octo/app", start: "a".repeat(40), result: "stopped", finishedAt: 2, hasDiagnostic: true } }))
  const file = world.run(() => join(machineDir(), "cloud", "codex-result-reasons", basename(codexDir(repo)), "c.log"))
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, "의존성을 설치하지 못했다\n", { mode: 0o600 })
  const done = await call("list")
  assert.match(done.stdout, /CLOUD c Codex running .* 이유: 의존성을 설치하지 못했다/)
})
