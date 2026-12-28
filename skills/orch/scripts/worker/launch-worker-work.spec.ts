// 출근한 동안 띄우기 명령이 cloud 칸이 없는 지시서를 어디로 보내고 무엇이라고 알리는지 본다. 가짜 orca 와 메모리 git 을 쓴다.
import assert from "node:assert/strict"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { accountList, CLOUD_ACCOUNT } from "../../tests/fixtures/cloud-accounts.ts"
import { cloudSpec, PUBLIC_REPO } from "../../tests/helpers/cloud-world.ts"
import { test } from "../../tests/helpers/lock-test.ts"
import { both, command, env, gitCommand, launch, lines, shown, state, tmp, useLaunchWorld, withWorldGit } from "../../tests/helpers/launch-worker-world.ts"
import { launchWaits } from "../lib/launch/launch-queue.ts"

useLaunchWorld()

const HOUR = 3_600_000
const loopFile = () => join(tmp, ".orch/state/loop.json")
const modeFile = () => join(env.ORCH_MACHINE_DIR!, "work-mode.json")
const mark = (lines: string[] = [], body = "") => void cloudSpec(tmp, "spec", { lines: ["branch: feat/a", ...lines], body })
const start = (...args: string[]) => launch(["--repo", tmp, "--name", "a", ...args, "--"], false)
const waits = () => withWorldGit(() => launchWaits(tmp))
const macStarts = () => lines("orca orchestration worker-start").length
const placeOf = (stdout: string) => stdout.split("\n").filter((line) => line.startsWith("WORK-PLACE "))

const accounts = (weekly = 10) =>
  state({
    next_ids: ["d1", "d2", "d3", "d4"],
    dispatches: Object.fromEntries(["d1", "d2", "d3", "d4"].map((id) => [id, shown("input_accepted")])),
    account_list: accountList(join(tmp, "account"), { now: Date.now(), weekly }),
  })

const turnOn = (until = Date.now() + HOUR) => {
  mkdirSync(env.ORCH_MACHINE_DIR!, { recursive: true })
  writeFileSync(modeFile(), JSON.stringify({ at: until - 2 * HOUR, until, repo: tmp }))
}

const remote = (url: string) => void gitCommand(["-C", tmp, "remote", "set-url", "origin", url])

// 지금 클라우드에서 시작할 수 있는 개인 저장소다
beforeEach(() => {
  mark()
  mkdirSync(join(tmp, ".orch/state"), { recursive: true })
  writeFileSync(join(tmp, ".orch/config.json"), JSON.stringify({ cloud: { enabled: true } }))
  writeFileSync(loopFile(), JSON.stringify({ pid: process.pid, run: "run_a", tick_sec: 300, alive_at: new Date().toISOString() }))
  env.ORCH_CAPACITY_FORCE = "open"
  writeFileSync(env.ORCH_MACHINE_CONFIG!, JSON.stringify({ cloud: { account: CLOUD_ACCOUNT }, work: { hosts: ["git.example.com"] } }))
  gitCommand(["-C", tmp, "remote", "add", "origin", "https://github.com/octo/app.git"])
  remote("https://github.com/octo/app.git")
  env.GITHUB_MEMORY = join(tmp, "github.json")
  writeFileSync(env.GITHUB_MEMORY, JSON.stringify({ state: { repo: { api: PUBLIC_REPO } } }))
  accounts()
})
afterEach(() => {
  delete env.GITHUB_MEMORY
  rmSync(env.ORCH_MACHINE_CONFIG!, { force: true })
  rmSync(modeFile(), { force: true })
  rmSync(loopFile(), { force: true })
})

test("켜지 않았거나 꺼질 시각이 지났으면 cloud 칸이 없는 지시서는 지금처럼 맥에서 뜨고 WORK-PLACE 줄이 없다", async () => {
  const off = await start()
  assert.deepEqual([macStarts(), placeOf(off.stdout), waits()], [1, [], []], both(off))
  turnOn(Date.now() - 1000)
  const over = await start()
  assert.deepEqual([macStarts(), placeOf(over.stdout)], [2, []], both(over))
})

test("켜져 있으면 cloud 칸이 없는 지시서를 클라우드에서 먼저 시작하고, 어디로 왜 보냈는지 한 줄로 알린다", async () => {
  turnOn()
  const done = await start()
  assert.equal(done.code, 0, both(done))
  assert.match(placeOf(done.stdout).join("\n"), /^WORK-PLACE 클라우드 출근 모드\(\d\d:\d\d 까지\)라 .*$/)
  assert.match(done.stdout, /^LAUNCH-QUEUED \S+ 클라우드에서 먼저 시작한다/m)
  const [row] = waits()
  assert.deepEqual([macStarts(), row.cloudFirst, Number.isFinite(row.workAt)], [0, true, true])
})

test("맥에서만 되는 일은 맥에서 뜨고 이유를 알린다", async () => {
  turnOn()
  mark(["cloud: false"])
  const marked = await start()
  assert.deepEqual([macStarts(), placeOf(marked.stdout)], [1, ["WORK-PLACE 맥 지시서에 cloud: false 가 있다"]], both(marked))
  mark([], "- `/Users/me/data.json` 과 견준다.\n")
  const local = await start()
  assert.match(placeOf(local.stdout).join("\n"), /^WORK-PLACE 맥 보낼 글에 클라우드 세션에 없는 경로 \/Users\/me\/data\.json 가 있어/)
  assert.equal(macStarts(), 2, both(local))
})

test("맥에서만 쓰는 인자가 있거나 클라우드의 한도에 걸리면 띄우기를 실패시키지 않고 맥에서 띄운다", async () => {
  turnOn()
  const based = await start("--base", "main")
  assert.match(placeOf(based.stdout).join("\n"), /^WORK-PLACE 맥 --base 이\(가\) 있어/, both(based))
  assert.doesNotMatch(based.stderr, /지시서에 cloud 표시가 있지만/)
  accounts(95)
  const full = await start()
  assert.match(placeOf(full.stdout).join("\n"), /^WORK-PLACE 맥 .*95%/)
  assert.equal(macStarts(), 2, both(full))
})

test("회사 저장소는 켜져 있든 아니든, 지시서에 cloud: true 가 있어도 맥에서 뜨고 cloud: only 는 거절한다", async () => {
  remote("https://git.example.com/team/app.git")
  mark(["cloud: true"])
  const off = await start()
  assert.deepEqual([macStarts(), waits(), placeOf(off.stdout)], [1, [], []], both(off))
  turnOn()
  for (const given of [[], ["cloud: true"]]) {
    mark(given)
    const done = await start()
    assert.match(placeOf(done.stdout).join("\n"), /^WORK-PLACE 맥 회사 저장소라 클라우드로 보내지 않는다/, both(done))
  }
  assert.deepEqual([macStarts(), waits()], [3, []])
  mark(["cloud: only"])
  const only = await start()
  assert.equal(only.code, 1)
  assert.match(only.stderr, /cloud: only.*회사 저장소라 클라우드로 보내지 않는다/)
  assert.deepEqual([macStarts(), waits()], [3, []])
})

test("Codex 클라우드를 켜지 않은 저장소의 Codex 지시서는 그 이유로 맥에 보낸다", async () => {
  turnOn()
  mark(["cloud: true", "worker: { agent: codex, model: gpt-6.1-sol, effort: medium, row: small-fix, reason: 작은 변경, outside: 시험 }"])
  const done = await start()
  assert.deepEqual(placeOf(done.stdout), ["WORK-PLACE 맥 이 저장소의 cloud.codex.enabled 가 꺼져 있다"], both(done))
})

test("띄우기 한 번은 저장소의 원격을 한 번만 읽고, 다음 띄우기는 바뀐 원격을 본다", async () => {
  turnOn()
  let reads = 0
  command("git", (argv, opts) => {
    if (argv.at(-1) === "remote") reads++
    return gitCommand(argv.slice(1), opts)
  })
  const first = await start()
  assert.deepEqual([reads, waits().length], [1, 1], both(first))
  remote("https://git.example.com/team/app.git")
  const second = await start()
  assert.equal(reads, 2, both(second))
  assert.match(placeOf(second.stdout).join("\n"), /^WORK-PLACE 맥 회사 저장소라 클라우드로 보내지 않는다/, both(second))
})

const TABLE_CODEX = "worker: { agent: codex, model: gpt-6.2-sol, effort: low, row: small-fix, reason: 작은 변경 }"

test("cloud 칸이 없는 Codex 지시서는 Claude 로 바꿔 클라우드에서 먼저 시작하고, 바꾼 모델과 이유를 시작 줄과 대기 항목에 남긴다", async () => {
  turnOn()
  mark([TABLE_CODEX])
  const done = await start()
  assert.equal(done.code, 0, both(done))
  assert.match(
    placeOf(done.stdout).join("\n"),
    /^WORK-PLACE 클라우드 .*모델을 바꾼다: codex gpt-6\.2-sol low 대신 claude claude-sonnet-5-6 high\(이 저장소의 cloud\.codex\.enabled 가 꺼져 있다\. 할 일이 1개다\)$/,
  )
  const [row] = waits()
  assert.deepEqual([macStarts(), row.cloudFirst, row.cloud?.provider, row.cloudSwap?.to.model], [0, true, undefined, "claude-sonnet-5-6"])
})

test("후보 밖 이유로 정한 Codex 지시서는 바꾸지 않고 맥에 보낸다", async () => {
  turnOn()
  mark([TABLE_CODEX.replace(" }", ", outside: 사용자가 정했다 }")])
  const done = await start()
  assert.match(placeOf(done.stdout).join("\n"), /^WORK-PLACE 맥 이 저장소의 cloud\.codex\.enabled 가 꺼져 있다\. 지시서가 worker\.outside 로 정한/, both(done))
  assert.deepEqual(waits(), [])
})

test("Claude 지시서는 적은 모델로 시작하고, 기준과 다르면 권장 모델을 시작 줄에 한 번 적는다", async () => {
  turnOn()
  mark()
  const done = await start()
  assert.equal(done.stdout.match(/권장 모델은 claude-sonnet-5-6 high/g)?.length, 1, both(done))
  assert.equal(waits()[0].cloudSwap, undefined)
})
