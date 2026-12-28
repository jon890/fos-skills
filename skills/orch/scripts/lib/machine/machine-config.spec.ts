// 머신 설정(lib/machine/machine-config.ts)과 `orch config --machine` 을 진입점과 임시 파일로 확인한다. 프로세스를 띄우지 않는다.
// 진입점(bin/orch.ts)의 main 을 함수로 불러, 진입점이 고른 config/orch-config.ts 의 main 까지 이 프로세스에서 돈다(entry-start.ts 의 startScript).
// 저장소 위치를 묻는 git 은 repo-git.ts 가 답한다. git 저장소는 `.git` 폴더 하나로 만든다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { main as orch } from "../../../bin/orch.ts"
import { SCRIPTS, startScript, throughEntry } from "../../../tests/helpers/entry-start.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { withInprocReference } from "../../../tests/helpers/reference-inproc.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import type { RunOptions, RunResult, Runner } from "../proc.ts"
import { MACHINE_SECTIONS, machineProblems } from "../../core/machine-config.ts"
import { cloudSettings, diskFreeGb, distributeSettings, loadMachineConfig, sessionKeepDays, unattended, workerMax } from "./machine-config.ts"

let dir: string, repo: string, file: string, env: Record<string, string | undefined>
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "machine-config-")))
  repo = join(dir, "repo")
  mkdirSync(repo)
  file = join(dir, "conf", "config.json")
  env = {
    ORCH_SCRIPTS_DIR: SCRIPTS,
    ORCH_MACHINE_CONFIG: file,
    CLAUDE_CONFIG_DIR: join(dir, "claude"),
    ORCA: join(dir, "no-orca"),
    ORCH_DIR: undefined,
    ORCH_CONTEXT: undefined,
    ORCH_ENTRY_HOP: undefined,
    ORCH_OUTPUT: undefined,
    GH_HOST: undefined,
  }
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

// 참고 파일 생성기가 묻는 ls-files 는 추적하지 않는다(1)로 답한다. 나머지는 저장소 위치를 묻는 git 만 답한다
const runner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
  if (argv[0] === "git" && argv.includes("ls-files")) return { code: 1, stdout: "", stderr: "", timedOut: false }
  return repoGit(refuse)(argv, opts)
}

async function run(args: string[]) {
  const result = await withInprocReference(() => inProcess(() => orch(["config", ...args], startScript), { cwd: repo, env, runner }))
  assert.deepEqual(result.spawned, [], "자식 프로세스를 띄우지 않는다")
  return { status: result.code, stdout: result.stdout, stderr: result.stderr }
}

// git init 대신 `.git` 폴더 하나로 저장소를 만든다
const gitInit = () => mkdirSync(join(repo, ".git"))

test("--machine set 과 get 은 머신 설정 파일을 쓰고 읽고, 저장소 설정은 만들지 않는다", async () => {
  const set = await run(["set", "capacity.slot_max", "2", "--machine"])
  assert.equal(set.status, 0, set.stderr)
  assert.match(set.stdout, /^CONFIG-SET capacity\.slot_max 2 \(이전: 없음\)$/m)
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { capacity: { slot_max: 2 } })
  assert.equal(existsSync(join(repo, ".orch")), false)
  const get = await run(["get", "capacity.slot_max", "--machine"])
  assert.equal(get.status, 0, get.stderr)
  assert.equal(get.stdout.trim(), "2")
  const unset = await run(["unset", "capacity.slot_max", "--machine"])
  assert.equal(unset.status, 0, unset.stderr)
  assert.match(unset.stdout, /CONFIG-UNSET capacity\.slot_max \(이전: 2\)/)
})

test("--machine 은 범위를 벗어난 값과 모르는 키를 거절하고 파일을 바꾸지 않는다", async () => {
  for (const [args, reason] of [
    [["set", "capacity.slot_max", "0", "--machine"], /양의 정수/],
    [["set", "capacity.worker_max", "many", "--machine"], /양의 정수/],
    [["set", "capacity.min_mem", "0", "--machine"], /capacity\.min_mem: 5 이상 100 이하의 수/],
    [["set", "capacity.min_mem", "101", "--machine"], /capacity\.min_mem: 5 이상 100 이하의 수/],
    [["set", "capacity.nope", "1", "--machine"], /모르는 키: capacity\.nope/],
    [["set", "heavy.slots", "1", "--machine"], /모르는 키: heavy\.slots/],
  ] as const) {
    const result = await run([...args])
    assert.equal(result.status, 1, `${args.join(" ")}\n${result.stderr}`)
    assert.match(result.stderr, reason)
    assert.equal(existsSync(file), false)
  }
})

test("--machine unset 은 저장소 설정처럼 모르는 키와 절도 지운다", async () => {
  mkdirSync(join(dir, "conf"), { recursive: true })
  writeFileSync(file, JSON.stringify({ capacity: { slot_max: 2, nope: 1 }, heavy: {} }))
  const unset = await run(["unset", "capacity.nope", "heavy", "--machine"])
  assert.equal(unset.status, 0, unset.stderr)
  assert.match(unset.stdout, /^CONFIG-UNSET capacity\.nope \(이전: 1\)$/m)
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { capacity: { slot_max: 2 } })

  // 다른 문제가 남아 있어도 하나씩 지울 수 있다. set 은 틀린 값이 남으면 거절한다
  writeFileSync(file, JSON.stringify({ capacity: { nope: 1 }, heavy: {} }))
  assert.equal((await run(["set", "capacity.slot_max", "2", "--machine"])).status, 1)
  const one = await run(["unset", "capacity.nope", "--machine"])
  assert.equal(one.status, 0, one.stderr)
  assert.match(one.stderr, /heavy: 모르는 절이다/)
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { heavy: {} })
})

test("--machine set 은 범위 안의 capacity.min_mem 을 파일에 적는다", async () => {
  const set = await run(["set", "capacity.min_mem", "20", "--machine"])
  assert.equal(set.status, 0, set.stderr)
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { capacity: { min_mem: 20 } })
})

test("--machine 과 --repo 를 함께 주면 사용법 오류다", async () => {
  const result = await run(["show", "--machine", "--repo", repo])
  assert.equal(result.status, 2)
  assert.match(result.stderr, /--machine 과 --repo 는 함께 쓰지 않는다/)
})

test("git 저장소 안에서 진입점을 거친 --machine 의 get, set, unset, show 는 진입점이 붙인 --repo 를 무시한다", async () => {
  // 진입점은 작업 폴더가 git 저장소면 문맥으로 --repo 를 붙인다. 사람이 주지 않은 그 값 때문에 --machine 을 거절하면 안 된다
  gitInit()
  const entry = await throughEntry((start) => orch(["config", "show", "--machine"], start), repo, runner)
  assert.deepEqual(
    entry.started.map((s) => [s.script, s.args.includes("--repo")]),
    [["config/orch-config.ts", true]],
    "진입점이 문맥으로 --repo 를 붙인다",
  )
  const set = await run(["set", "capacity.slot_max", "3", "--machine"])
  assert.equal(set.status, 0, set.stderr)
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { capacity: { slot_max: 3 } })
  const get = await run(["get", "capacity.slot_max", "--machine"])
  assert.equal(get.status, 0, get.stderr)
  assert.equal(get.stdout.trim(), "3")
  const show = await run(["show", "--machine"])
  assert.equal(show.status, 0, show.stderr)
  assert.deepEqual(JSON.parse(show.stdout), { capacity: { slot_max: 3 } })
  const unset = await run(["unset", "capacity.slot_max", "--machine"])
  assert.equal(unset.status, 0, unset.stderr)
  assert.match(unset.stdout, /CONFIG-UNSET capacity\.slot_max \(이전: 3\)/)
  assert.equal(existsSync(join(repo, ".orch")), false)
})

test("git 저장소 안에서도 사람이 --repo 를 직접 주면 --machine 과 함께 쓸 수 없다", async () => {
  gitInit()
  const result = await run(["show", "--machine", "--repo", repo])
  assert.equal(result.status, 2)
  assert.match(result.stderr, /--machine 과 --repo 는 함께 쓰지 않는다/)
})

test("loadMachineConfig 는 없는 파일을 빈 설정으로, 틀린 값을 오류로 본다", () => {
  assert.deepEqual(loadMachineConfig(file), {})
  mkdirSync(join(dir, "conf"), { recursive: true })
  writeFileSync(file, JSON.stringify({ capacity: { slot_max: -1 } }))
  assert.throws(() => loadMachineConfig(file), /capacity\.slot_max: 양의 정수여야 한다/)
  assert.deepEqual(machineProblems({ other: {} }), [`other: 모르는 절이다. ${MACHINE_SECTIONS.join(", ")} 중 하나다`])
})

test("머신 설정의 distribute 절이 틀려도 worker 상한은 그대로 읽고, 분배 설정을 읽는 쪽만 오류를 받는다", (t) => {
  mkdirSync(join(dir, "conf"), { recursive: true })
  writeFileSync(file, JSON.stringify({ capacity: { worker_max: 5 }, distribute: { instances: "env-b" } }))
  const saved = process.env.ORCH_MACHINE_CONFIG
  process.env.ORCH_MACHINE_CONFIG = file
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_CONFIG
    else process.env.ORCH_MACHINE_CONFIG = saved
  })
  assert.equal(workerMax(), 5)
  assert.throws(() => distributeSettings(), /distribute\.instances: 배열이어야 한다/)
  assert.throws(() => loadMachineConfig(file), /distribute\.instances/, "파일 전체 검사(orch config --machine)는 지금처럼 알린다")
  writeFileSync(file, JSON.stringify({ capacity: { worker_max: 5 }, distribute: { instances: [{ id: "env-b" }], wait_min: 3 } }))
  assert.deepEqual(distributeSettings(), { instances: [{ id: "env-b", max: 2 }], waitMin: 3 })
})

test("--machine set 은 distribute 절의 인스턴스 목록을 JSON 으로 받고 틀린 값은 거절한다", async () => {
  const set = await run(["set", "distribute.instances", '[{"id":"env-b","max":1}]', "--json", "--machine"])
  assert.equal(set.status, 0, set.stderr)
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { distribute: { instances: [{ id: "env-b", max: 1 }] } })
  const wait = await run(["set", "distribute.wait_min", "15", "--machine"])
  assert.equal(wait.status, 0, wait.stderr)
  const bad = await run(["set", "distribute.instances", '[{"id":"env-b","max":0}]', "--json", "--machine"])
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /distribute\.instances\[0\]\.max: 양의 정수여야 한다/)
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).distribute, { instances: [{ id: "env-b", max: 1 }], wait_min: 15 })
})

test("사람 없는 인스턴스로 적은 머신은 worker 상한 기본값이 3 이고, 설정에 적은 값이 있으면 그 값을 쓴다", (t) => {
  mkdirSync(join(dir, "conf"), { recursive: true })
  const saved = process.env.ORCH_MACHINE_CONFIG
  process.env.ORCH_MACHINE_CONFIG = file
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_CONFIG
    else process.env.ORCH_MACHINE_CONFIG = saved
  })
  writeFileSync(file, JSON.stringify({}))
  assert.equal(unattended(), false)
  assert.equal(workerMax(), 10, "기본은 사람이 있는 맥이다")
  writeFileSync(file, JSON.stringify({ machine: { unattended: true } }))
  assert.equal(unattended(), true)
  assert.equal(workerMax(), 3)
  writeFileSync(file, JSON.stringify({ machine: { unattended: true }, capacity: { worker_max: 6 } }))
  assert.equal(workerMax(), 6)
  writeFileSync(file, JSON.stringify({ machine: { unattended: "yes" }, capacity: { worker_max: 6 } }))
  assert.equal(unattended(), false, "참, 거짓이 아닌 값은 참으로 읽지 않는다")
  assert.equal(workerMax(), 6, "machine 절이 틀려도 capacity 는 그대로 읽는다")
  for (const wrong of [{ machine: { unattended: true, other: 1 } }, { machine: { unattended: true, disk_free_gb: "x" } }, { machine: { unattended: true }, unknown: {} }]) {
    writeFileSync(file, JSON.stringify(wrong))
    assert.equal(unattended(), true, `다른 값이 틀려도 참으로 적혀 있으면 참이다: ${JSON.stringify(wrong)}`)
    assert.equal(workerMax(), 3)
    assert.ok(machineProblems(wrong).length > 0, "틀린 값은 지금처럼 INVALID-CONFIG 로 알린다")
  }
  writeFileSync(file, "{")
  assert.equal(unattended(), false, "JSON 이 깨졌으면 읽을 값이 없다")
  assert.deepEqual(machineProblems({ machine: { unattended: "yes", other: 1 } }), [
    "machine.unattended: true 나 false 여야 한다",
    "machine.other: 모르는 키다. unattended, session_keep_days, disk_free_gb 중 하나다",
  ])
})

function useMachineFile(t: { after: (fn: () => void) => void }) {
  const saved = process.env.ORCH_MACHINE_CONFIG
  process.env.ORCH_MACHINE_CONFIG = file
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_CONFIG
    else process.env.ORCH_MACHINE_CONFIG = saved
  })
}

test("설정 파일이 없으면 보관 일수는 14일이고 디스크 기준은 50GB 다", (t) => {
  useMachineFile(t)
  assert.equal(sessionKeepDays(), 14)
  assert.equal(diskFreeGb(), 50)
})

test("보관을 끄면 false 를 돌려주고, 디스크 기준 0 은 그대로 읽는다", (t) => {
  useMachineFile(t)
  mkdirSync(join(dir, "conf"), { recursive: true })
  writeFileSync(file, JSON.stringify({ machine: { session_keep_days: false, disk_free_gb: 0 } }))
  assert.equal(sessionKeepDays(), false)
  assert.equal(diskFreeGb(), 0)
})

test("보관 일수 0 과 true, 디스크 기준 음수와 false 는 거절하고 허용 값은 문제를 내지 않는다", () => {
  assert.deepEqual(machineProblems({ machine: { session_keep_days: 0 } }), ["machine.session_keep_days: 양의 정수이거나 false 여야 한다"])
  assert.deepEqual(machineProblems({ machine: { session_keep_days: true } }), ["machine.session_keep_days: 양의 정수이거나 false 여야 한다"])
  assert.deepEqual(machineProblems({ machine: { disk_free_gb: -1 } }), ["machine.disk_free_gb: 0 이상의 수여야 한다"])
  assert.deepEqual(machineProblems({ machine: { disk_free_gb: false } }), ["machine.disk_free_gb: 0 이상의 수여야 한다"])
  assert.deepEqual(machineProblems({ machine: { session_keep_days: 14 } }), [])
  assert.deepEqual(machineProblems({ machine: { session_keep_days: false } }), [])
  assert.deepEqual(machineProblems({ machine: { disk_free_gb: 0 } }), [])
  assert.deepEqual(machineProblems({ machine: { disk_free_gb: 50.5 } }), [])
})

test("보관 일수는 수와 false 로 저장하고 0 은 거절한다", async () => {
  const days = await run(["set", "machine.session_keep_days", "14", "--machine"])
  assert.equal(days.status, 0, days.stderr)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).machine.session_keep_days, 14)
  const off = await run(["set", "machine.session_keep_days", "false", "--machine"])
  assert.equal(off.status, 0, off.stderr)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).machine.session_keep_days, false)
  const zero = await run(["set", "machine.session_keep_days", "0", "--machine"])
  assert.equal(zero.status, 1)
  assert.match(zero.stderr, /양의 정수이거나 false/)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).machine.session_keep_days, false)
})

test("디스크 기준의 소수는 --json 으로만 저장하고 음수는 거절한다", async () => {
  const plain = await run(["set", "machine.disk_free_gb", "50.5", "--machine"])
  assert.equal(plain.status, 1, plain.stderr)
  assert.equal(existsSync(file), false)
  const json = await run(["set", "machine.disk_free_gb", "50.5", "--json", "--machine"])
  assert.equal(json.status, 0, json.stderr)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).machine.disk_free_gb, 50.5)
  const negative = await run(["set", "machine.disk_free_gb", "-1", "--machine"])
  assert.equal(negative.status, 1)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).machine.disk_free_gb, 50.5)
})

test("--machine set 은 machine.unattended 를 참, 거짓으로 받고 다른 값은 거절한다", async () => {
  const set = await run(["set", "machine.unattended", "true", "--machine"])
  assert.equal(set.status, 0, set.stderr)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).machine.unattended, true)
  const bad = await run(["set", "machine.unattended", "maybe", "--machine"])
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /machine\.unattended: true 나 false 여야 한다/)
})

test("클라우드 절은 계정이 없으면 비워 두고 상한은 기본값을 쓴다", async () => {
  const read = () => {
    let got: ReturnType<typeof cloudSettings> | undefined
    return inProcess(() => ((got = cloudSettings()), 0), { env }).then(() => got)
  }
  assert.deepEqual(await read(), { account: null, max: 2, waitingMax: 12, weeklyLimit: 80, deadlineMin: 60 })
  for (const args of [
    ["cloud.account", "acc-1"],
    ["cloud.max", "3"],
    ["cloud.waiting_max", "20"],
    ["cloud.weekly_limit", "0"],
    ["cloud.deadline_min", "90"],
  ])
    assert.equal((await run(["set", "--machine", ...args])).status, 0, args[0])
  assert.deepEqual(await read(), { account: "acc-1", max: 3, waitingMax: 20, weeklyLimit: 0, deadlineMin: 90 })
})

test("클라우드 절의 틀린 값과 모르는 키를 거절한다", () => {
  assert.deepEqual(machineProblems({ cloud: { account: "acc-1", max: 1, weekly_limit: 100, deadline_min: 1 } }), [])
  for (const cloud of [{ account: "a b" }, { account: 1 }, { max: 0 }, { max: 1.5 }, { waiting_max: 0 }, { weekly_limit: 101 }, { weekly_limit: "80" }, { deadline_min: 0 }, { unknown: 1 }])
    assert.equal(machineProblems({ cloud }).length, 1, JSON.stringify(cloud))
})

test("머신 설정에서 Codex 주간 상한을 저장하고 조회한다", async () => {
  for (const value of ["0", "70.5", "100"]) {
    const set = await run(["set", "limits.codex_weekly", value, "--json", "--machine"])
    assert.equal(set.status, 0, set.stderr)
    const show = await run(["show", "limits", "--machine"])
    assert.equal(show.status, 0, show.stderr)
    assert.deepEqual(JSON.parse(show.stdout), { codex_weekly: Number(value) })
  }
})

test("Codex 주간 상한이 0부터 100 사이의 수가 아니면 거절한다", async () => {
  for (const value of ["-1", "100.1", '"70"', "null"]) {
    const set = await run(["set", "limits.codex_weekly", value, "--json", "--machine"])
    assert.equal(set.status, 1, value)
    assert.match(set.stderr, /limits\.codex_weekly: 0 이상 100 이하의 수여야 한다/)
  }
})

test("머신 설정에서 승인이 있어야 도는 명령을 저장하고, 틀린 꼴과 모르는 키는 거절한다", async () => {
  const set = await run(["set", "approval.commands", '["chat send","cloud deploy run"]', "--json", "--machine"])
  assert.equal(set.status, 0, set.stderr)
  assert.deepEqual(JSON.parse((await run(["show", "approval", "--machine"])).stdout), { commands: ["chat send", "cloud deploy run"] })
  const bad = await run(["set", "approval.commands", '["chat --room send"]', "--json", "--machine"])
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /approval\.commands\[0\]: 명령과 하위 명령을/)
  assert.equal(machineProblems({ approval: { command: ["chat send"] } }).length, 1)
})

test("다른 서비스에 남길 GitHub 몫은 양의 정수만 받고, 100 보다 커도 된다", async () => {
  for (const key of ["github_rest_reserve", "github_graphql_reserve"]) {
    const set = await run(["set", `limits.${key}`, "1000", "--json", "--machine"])
    assert.equal(set.status, 0, set.stderr)
    for (const value of ["0", "-1", "1.5", '"1000"']) assert.equal((await run(["set", `limits.${key}`, value, "--json", "--machine"])).status, 1, `${key} ${value}`)
  }
  assert.deepEqual(JSON.parse((await run(["show", "limits", "--machine"])).stdout), { github_rest_reserve: 1000, github_graphql_reserve: 1000 })
})

test("머신 설정에서 이슈 자동 닫기를 켜고 끄며, 틀린 값은 거절하고 다른 절은 그대로 읽는다", async () => {
  for (const value of ["true", "false"]) {
    const set = await run(["set", "issues.auto_close", value, "--machine"])
    assert.equal(set.status, 0, set.stderr)
    assert.deepEqual(JSON.parse((await run(["show", "issues", "--machine"])).stdout), { auto_close: value === "true" })
  }
  const bad = await run(["set", "issues.auto_close", '"yes"', "--json", "--machine"])
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /issues\.auto_close: true 나 false 여야 한다/)
  assert.deepEqual(machineProblems({ issues: { other: true } }), ["issues.other: 모르는 키다. auto_close 중 하나다"])
})
