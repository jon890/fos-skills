// 실제 orca, claude, git 을 부르지 않는다. 명령마다 정해 둔 답을 준다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { cloudWorld, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import type { RunResult } from "../proc.ts"
import { cloudClone, jobFile, makeClone, readCloudScreen, refreshClone, startCloudSession, type CloudJob, type StartInput } from "./start.ts"

const URL_ROW = "View: https://claude.ai/code/session_fake01?from=cli&m=0"
const OK = ["\u001b]0;x Created cloud session: orch-a", URL_ROW, "Resume with: claude --teleport session_fake01", "__ORCH_CLOUD_EXIT__ 0"]
const answer = (stdout: string, code = 0, stderr = ""): RunResult => ({ code, stdout, stderr, timedOut: false })
const good = (result: unknown) => answer(JSON.stringify({ ok: true, result }))

let world: CloudWorld
let calls: string[][]
let create: () => RunResult
let screens: string[][]
let stillOpen: boolean
let handles: string[]
beforeEach(() => {
  world = cloudWorld()
  calls = []
  handles = []
  stillOpen = false
  screens = [OK]
  create = () => {
    renameSync(jobFile("a"), `${jobFile("a")}.taken`)
    return good({ terminal: { handle: "term-1" } })
  }
  world.extra = (argv) => {
    if (argv[0] !== "orca" || argv[1] !== "terminal") return null
    calls.push(argv.slice(1))
    if (argv[2] === "create") return create()
    if (argv[2] === "read") return good({ terminal: { tail: screens.length > 1 ? screens.shift() : screens[0] } })
    if (argv[2] === "list") return good({ terminals: stillOpen ? [{ handle: "term-1" }] : [] })
    return good({})
  }
})
afterEach(() => world.close())

function start(edit: Partial<StartInput> = {}) {
  let clock = 0
  const input: StartInput = {
    id: "a",
    repo: world.repo,
    dir: "/clone",
    account: { id: "acc", home: "/account", configDir: "/account" },
    model: "claude-opus-5-6",
    effort: "medium",
    prompt: "본문 `x` $HOME",
    onTerminal: (handle) => handles.push(handle),
    ...edit,
  }
  return world.run(() => startCloudSession(input, { ms: 5_000, now: () => (clock += 1_000), sleep: async () => {} }))
}

const verbs = () => calls.map((argv) => argv[1])

test("세션 주소를 읽으면 쿼리를 뺀 주소를 돌려주고 터미널을 닫는다", async () => {
  screens = [[], OK]
  assert.deepEqual(await start(), { kind: "started", url: "https://claude.ai/code/session_fake01" })
  assert.deepEqual(handles, ["term-1"])
  assert.equal(verbs().at(-1), "close")
})

test("모델, effort, 이름, 본문을 작업 파일로 넘기고 터미널 명령에는 계정 폴더와 본문을 적지 않는다", async () => {
  let job: CloudJob | undefined
  let mode = 0
  create = () => {
    job = JSON.parse(readFileSync(jobFile("a"), "utf8"))
    mode = statSync(jobFile("a")).mode & 0o777
    return good({ terminal: { handle: "term-1" } })
  }
  await start()
  assert.deepEqual(job, { cwd: "/clone", configDir: "/account", args: ["--model", "claude-opus-5-6", "--effort", "medium", "--name", "orch-a", "--cloud", "본문 `x` $HOME"] })
  assert.equal(mode, 0o600)
  assert.doesNotMatch(calls[0].join(" "), /\/account|본문/)
  await start({ effort: "기본" })
  assert.ok(!job?.args.includes("--effort"))
})

test("작업 파일을 쓰지 못하면 터미널을 열지 않고 세션이 없다고 본다", async () => {
  mkdirSync(dirname(dirname(jobFile("a"))), { recursive: true })
  writeFileSync(dirname(jobFile("a")), "폴더 자리를 차지한 파일")
  const done = await start()
  assert.equal(done.kind, "none")
  assert.match((done as { reason: string }).reason, /작업 파일을 쓰지 못했다/)
  assert.deepEqual(calls, [])
})

test("Orca 가 터미널 생성을 거절하면 세션이 없다고 보고 작업 파일을 지운다", async () => {
  create = () => answer(JSON.stringify({ ok: false, error: { code: "runtime_unavailable", message: "Orca is not running" } }), 1)
  assert.equal((await start()).kind, "none")
  assert.equal(existsSync(jobFile("a")), false)
  assert.deepEqual(handles, [])
})

test("거절 응답이어도 스크립트가 이미 작업을 가져갔으면 모름으로 둔다", async () => {
  create = () => {
    renameSync(jobFile("a"), `${jobFile("a")}.taken`)
    return answer(JSON.stringify({ ok: false, error: { code: "internal" } }), 1)
  }
  assert.equal((await start()).kind, "unknown")
})

test("터미널 생성 응답이 시간 초과거나 handle 이 없으면 모름이다", async () => {
  create = () => ({ code: 1, stdout: "", stderr: "", timedOut: true })
  assert.equal((await start()).kind, "unknown")
  create = () => good({})
  assert.equal((await start()).kind, "unknown")
})

test("신뢰 확인에서 멈추면 대신 누르지 않고 터미널을 닫은 뒤 세션이 없다고 본다", async () => {
  screens = [["Is this a project you created or one you trust?", "1. Yes, I trust this folder", "2. No, exit"]]
  const got = await start()
  assert.ok(got.kind === "none")
  assert.match(got.reason, /cloud-setup/)
  assert.ok(!verbs().includes("send"))
})

test("만들기 실패 문구를 내고 끝나면 세션이 없고, 문구만 있고 끝나지 않았으면 모름이다", async () => {
  screens = [["Error: Unable to create cloud session", "__ORCH_CLOUD_EXIT__ 1"]]
  assert.equal((await start()).kind, "none")
  screens = [["Error: Unable to create cloud session"]]
  assert.equal((await start()).kind, "unknown")
})

test("터미널이 닫힌 것을 확인하지 못하면 신뢰 확인이어도 모름이다", async () => {
  stillOpen = true
  screens = [["Yes, I trust this folder"]]
  assert.equal((await start()).kind, "unknown")
})

test("주소 없이 끝났거나 결과를 읽지 못하면 모름이고 터미널을 남겨 둔다", async () => {
  screens = [["__ORCH_CLOUD_EXIT__ 1"]]
  assert.equal((await start()).kind, "unknown")
  screens = [[]]
  assert.equal((await start()).kind, "unknown")
  assert.ok(!verbs().includes("close"))
})

test("터미널 너비에서 나뉜 주소도 끝까지 읽는다", () => {
  assert.equal(readCloudScreen(["View: https://claude.ai/code/session_ab", "cd12?from=cli&m=0", "Resume"]).url, "https://claude.ai/code/session_abcd12")
  assert.equal(readCloudScreen(["View: https://claude.ai/code/session_ab12", "Resume"]).url, "https://claude.ai/code/session_ab12")
})

test("복사본은 HTTPS 주소로 한 번만 만들고, 시작할 때마다 원격 기본 브랜치에 맞춘다", () => {
  const git: string[][] = []
  world.extra = (argv) => {
    if (argv[0] !== "git") return null
    git.push(argv.slice(3))
    if (argv[3] === "clone") mkdirSync(join(argv.at(-1)!, ".git"), { recursive: true })
    return answer("")
  }
  const missing = world.run(() => refreshClone("octo/app", "main"))
  assert.ok(!missing.ok && /cloud-setup/.test(missing.reason))
  assert.deepEqual(git, [])
  world.run(() => [makeClone("octo/app"), makeClone("octo/app")])
  assert.deepEqual(git, [["clone", "--quiet", "https://github.com/octo/app.git", cloudClone("octo/app")]])
  assert.ok(world.run(() => refreshClone("octo/app", "main")).ok)
  assert.deepEqual(
    git.slice(1).map((args) => args[0]),
    ["fetch", "checkout", "clean"],
  )
  world.extra = (argv) => (argv[0] === "git" ? answer("", 1, "network") : null)
  assert.equal(world.run(() => refreshClone("octo/app", "main")).ok, false)
})
