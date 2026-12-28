// orch work on / off / status 와 저절로 꺼졌을 때의 알림을 같은 프로세스에서 본다. 메인 세션의 목록과 보내기는 가짜다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import { resolveNew } from "../lib/commands.ts"
import { FOLDER_RECORD } from "../lib/work-folder.ts"
import { tellListeners, WORK_OFF, WORK_ON, workListeners, type Listeners } from "../lib/coordinator/work-notice.ts"
import { noticeBody } from "../lib/help/notices.ts"
import { savedWorkMode, workMode, workModeFile } from "../lib/machine/work-mode.ts"
import { repoKind } from "../lib/machine/work-repo.ts"
import { withRun, type RunResult } from "../lib/proc.ts"
import { endWorkMode } from "../loop/steps/work-mode.ts"
import { main, type WorkDeps } from "./work-mode.ts"

const HOUR = 3_600_000
const MORNING = new Date(2026, 11, 28, 9, 30).getTime()
const answer = (stdout = "", code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false })

let root: string
let repo: string
let saved: NodeJS.ProcessEnv
let now: number
let lines: string[]
let sent: [string, string, string][]
let found: Listeners | { error: string }

beforeEach(() => {
  saved = { ...process.env }
  root = realpathSync(mkdtempSync(join(tmpdir(), "work-command-")))
  repo = join(root, "app")
  mkdirSync(join(repo, ".git"), { recursive: true })
  process.env.ORCH_MACHINE_DIR = join(root, "machine")
  process.env.ORCH_MACHINE_CONFIG = join(root, "machine.json")
  process.env.GIT_CEILING_DIRECTORIES = root
  delete process.env.ORCH_DIR
  now = MORNING
  lines = []
  sent = []
  found = {
    listeners: [
      { run: "run_me", places: [{ repo, kind: "personal", cloud: true }] },
      { run: "run_blog", places: [{ repo: join(root, "blog"), kind: "personal", cloud: false }] },
      { run: "run_company", places: [{ repo: join(root, "company"), kind: "work", cloud: false }] },
    ],
    failures: [],
  }
  machine({ hosts: ["git.example.com"] })
})

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
  rmSync(root, { recursive: true, force: true })
})

const machine = (work: unknown) => writeFileSync(join(root, "machine.json"), JSON.stringify({ work }))
const send: NonNullable<WorkDeps["send"]> = (run, kind, text) => (sent.push([run, kind, text]), { ok: true, id: "sent" })

function work(...args: string[]): number {
  lines = []
  sent = []
  const say = (line: string) => void lines.push(line)
  return withRun(
    repoGit(() => answer()),
    () => main([...args, "--repo", repo], { now: () => now, out: say, err: say, send, listeners: () => found, caller: () => ({ kind: "caller", run: "run_me" }) }),
  )
}

const step = (deps: Parameters<typeof endWorkMode>[2] = {}) => endWorkMode({ repo }, undefined, { now, send, listeners: () => found, ...deps })
const output = () => lines.join("\n")

test("켜면 머신 설정의 시각까지 켜지고, 부른 세션을 뺀 메인마다 달라진 것과 할 일을 한 줄로 알린다", () => {
  assert.equal(work("on"), 0)
  assert.deepEqual(workMode(now), { at: MORNING, until: new Date(2026, 11, 28, 19, 0).getTime(), repo })
  assert.match(output(), /^WORK-MODE on 출근 모드를 켰다\(19:00 까지\).*3개까지다/)
  assert.match(output(), /WORK-NOTICE 2개 메인 세션에 알렸다: blog, company/)
  assert.deepEqual(
    sent.map(([run, kind]) => [run, kind]),
    [
      ["run_blog", WORK_ON],
      ["run_company", WORK_ON],
    ],
  )
  assert.match(sent[1][2], /회사 저장소는 나머지 자리를 쓰고 클라우드로 보내지 않는다/)
  for (const [, kind, text] of sent) {
    assert.ok(!text.includes("\n"))
    assert.match(noticeBody(kind, text), /다음: /)
  }
})

test("부른 저장소의 작업 폴더를 정하지 못해도 켜고 메인마다 알린다", () => {
  mkdirSync(join(repo, ".orch/store-gate"), { recursive: true })
  writeFileSync(join(repo, ".orch", FOLDER_RECORD), "{}")
  assert.equal(work("on"), 0)
  assert.ok(workMode(now))
  assert.deepEqual(
    sent.map(([run]) => run),
    ["run_blog", "run_company"],
  )
})

test("클라우드를 켠 개인 저장소의 메인에는 cloud 칸이 없는 지시서의 기본값과 cloud: false 를 알린다", () => {
  found = { listeners: [{ run: "run_a", places: [{ repo, kind: "personal", cloud: true }] }], failures: [] }
  work("on")
  const [[, kind, text]] = sent
  assert.match(noticeBody(kind, text), /클라우드에서 먼저 시작한다.*다음: .*`cloud: false` 를 적는다/)
})

test("이미 같은 상태면 다시 알리지 않는다. 시각을 바꾸면 켠 시각은 두고 알린다", () => {
  work("on")
  now += HOUR
  assert.equal(work("on"), 0)
  assert.match(output(), /19:00 까지 이미 켜져 있다/)
  assert.deepEqual(sent, [])
  assert.equal(work("on", "--until", "19:00"), 0)
  assert.deepEqual(sent, [])
  assert.equal(work("on", "--until", "18:00"), 0)
  assert.deepEqual([workMode(now)?.at, sent.length], [MORNING, 2])
  now += HOUR
  work("on")
  assert.match(output(), /18:00 까지 이미 켜져 있다/, "시각을 주지 않으면 앞서 정한 시각을 지킨다")
  work("off")
  assert.equal(sent.length, 2)
  assert.equal(work("off"), 0)
  assert.match(output(), /이미 꺼져 있다/)
  assert.deepEqual(sent, [])
})

test("꺼질 시각이 지난 뒤에는 다음 날로 넘기지 않고 --until 을 받는다", () => {
  now = new Date(2026, 11, 28, 20, 0).getTime()
  assert.equal(work("on"), 1)
  assert.match(output(), /19:00 이 이미 지났다.*--until HH:MM/)
  assert.equal(work("on", "--until", "08:00"), 1)
  assert.deepEqual([savedWorkMode().kind, sent], ["none", []])
  assert.equal(work("on", "--until", "22:30"), 0)
  assert.equal(workMode(now)?.until, new Date(2026, 11, 28, 22, 30).getTime())
  assert.equal(work("on", "--until", "25:00"), 2)
})

test("저절로 꺼지는 시각은 머신 설정으로 바꾼다", () => {
  machine({ hosts: ["git.example.com"], off_at: "17:00" })
  work("on")
  assert.equal(workMode(now)?.until, new Date(2026, 11, 28, 17, 0).getTime())
})

test("회사 저장소의 목록이 비어 있으면 켜지만 달라지는 것이 없다고 말하고 알리지 않는다", () => {
  machine({})
  assert.equal(work("on"), 0)
  assert.match(output(), /달라지는 것이 없다[\s\S]*orch config set work\.hosts/)
  work("off")
  assert.deepEqual(sent, [])
})

test("머신 설정이 틀리면 켜지 않고, 끄는 일은 하고 알린다", () => {
  work("on")
  machine({ hosts: 3 })
  assert.equal(work("on"), 1)
  assert.match(output(), /work\.hosts/)
  assert.equal(work("status"), 1)
  assert.equal(work("off"), 0)
  assert.deepEqual([savedWorkMode().kind, sent.length], ["none", 2])
})

test("status 는 상태와 설정을 보이고, 깨진 파일은 꺼진 것으로 알린다. on 이 그 파일을 고친다", () => {
  work("status")
  assert.match(output(), /^WORK-MODE off\nWORK-SETTINGS 개인 저장소 worker 3개까지, .*git\.example\.com/)
  mkdirSync(join(root, "machine"), { recursive: true })
  writeFileSync(workModeFile(), "{")
  work("status")
  assert.match(output(), /상태 파일이 깨져/)
  work("on")
  work("status", "--json")
  const shown = JSON.parse(output())
  assert.deepEqual([shown.on, shown.broken, shown.mode.repo, shown.settings.personalMax], [true, false, repo, 3])
})

test("메인 세션을 찾지 못하거나 보내지 못해도 상태는 바뀌고, 무엇을 알리지 못했는지 낸다", () => {
  found = { error: "Orca 가 답하지 않는다" }
  assert.equal(work("on"), 0)
  assert.match(output(), /WORK-NOTICE-FAIL .*Orca 가 답하지 않는다/)
  assert.notEqual(workMode(now), null)
  const list: Listeners = { listeners: [{ run: "run_a", places: [{ repo, kind: "personal", cloud: false }] }], failures: [{ repo: "/r/b", error: "시간 초과" }] }
  const { told, failed } = tellListeners(list, WORK_OFF, () => "글", { send: () => ({ ok: false, error: "끊김" }) })
  assert.deepEqual(told, [])
  assert.match(failed.join("\n"), /^b 의 .*시간 초과\napp 의 .*run_a.*끊김$/)
})

test("틀린 동작과 옵션은 2 로 거절하고, 명령 표가 세 동작을 이 스크립트로 푼다", () => {
  assert.equal(work("stop"), 2)
  assert.equal(work("off", "--until", "19:00"), 2)
  for (const verb of ["on", "off", "status"]) {
    const row = resolveNew(["work", verb])
    assert.ok("command" in row && row.command.script === "work/work-mode.ts" && row.args[0] === verb, verb)
    assert.equal(work(verb, "--help"), 0)
    assert.match(output(), new RegExp(`사용법: orch work ${verb}`))
  }
})

test("꺼질 시각이 지나면 루프 하나가 파일을 지우고 모든 메인에 한 번 알린다", () => {
  work("on")
  sent = []
  step()
  assert.deepEqual([sent, existsSync(workModeFile())], [[], true], "아직 켜져 있다")
  now = new Date(2026, 11, 28, 19, 0).getTime()
  step({ listeners: () => ({ error: "Orca 가 답하지 않는다" }) })
  assert.deepEqual([sent, existsSync(workModeFile())], [[], true], "알릴 곳을 모르면 다음 틱에 다시 본다")
  // 다른 저장소의 루프가 메인을 찾는 사이 먼저 지우고 알렸다
  step({ listeners: () => (step(), found) })
  assert.deepEqual(
    sent.map(([run, kind]) => [run, kind]),
    [
      ["run_me", WORK_OFF],
      ["run_blog", WORK_OFF],
      ["run_company", WORK_OFF],
    ],
  )
  assert.match(sent[0][2], /19:00 이 지났다/)
  assert.equal(savedWorkMode().kind, "none")
  step()
  assert.equal(sent.length, 3)
})

test("저절로 꺼진 것을 일부에 알리지 못하면 다음 틱에 그 메인에만 다시 알리고, 한 시간이 지나면 그만둔다", () => {
  work("on")
  sent = []
  now = new Date(2026, 11, 28, 19, 0).getTime()
  const tried: string[] = []
  const failing: NonNullable<WorkDeps["send"]> = (run, kind, text) => (tried.push(run), run === "run_blog" ? { ok: false, error: "시간 초과" } : send(run, kind, text))
  const quiet = join(root, "quiet")
  const partly = { ...(found as Listeners), failures: [{ repo: quiet, error: "run-list 실패" }] }
  step({ send: failing, listeners: () => partly })
  assert.deepEqual(tried, ["run_me", "run_blog", "run_company"])
  assert.equal(workMode(now), null, "파일이 남아도 꺼진 것이다")
  tried.length = 0
  step({ send: failing, listeners: () => partly })
  assert.deepEqual(tried, ["run_blog"])
  // 앞서 확인하지 못한 저장소의 메인을 이제 찾았다
  step({ listeners: () => ({ listeners: [...(found as Listeners).listeners, { run: "run_quiet", places: [{ repo: quiet, kind: "personal", cloud: false }] }], failures: [] }) })
  assert.deepEqual(
    sent.map(([run]) => run),
    ["run_me", "run_company", "run_blog", "run_quiet"],
  )
  assert.equal(savedWorkMode().kind, "none")

  now = MORNING
  work("on")
  now = new Date(2026, 11, 28, 19, 0).getTime()
  step({ send: failing })
  now += HOUR
  step({ send: failing })
  assert.equal(savedWorkMode().kind, "none")
})

test("시간을 넘겨 이미 갔을 수 있는 알림은 한 번만 더 보낸다", () => {
  work("on")
  now = new Date(2026, 11, 28, 19, 0).getTime()
  let tries = 0
  const lost: NonNullable<WorkDeps["send"]> = () => (tries++, { ok: false, error: "시간 초과", unconfirmed: true })
  for (let i = 0; i < 4; i++) step({ send: lost })
  assert.deepEqual([tries, savedWorkMode().kind], [6, "none"], "메인 세 곳에 두 번씩이다")
})

test("켜져 있을 때 지난 시각을 주면 바꾸지 않고 언제까지 켜져 있는지 말한다", () => {
  work("on")
  now += HOUR
  assert.equal(work("on", "--until", "10:00"), 1)
  assert.match(output(), /바꾸지 않았다. 10:00 이 이미 지났고, 출근 모드는 19:00 까지 켜져 있다/)
  assert.ok(workMode(now))
})

test("저절로 꺼진 뒤 아무 루프도 알리지 않았으면 off 가 알린다", () => {
  work("on")
  now += 24 * HOUR
  work("off")
  assert.equal(sent.length, 2)
  assert.match(sent[0][2], /19:00 이 지났다/)
})

test("상주 루프가 돌지 않는 저장소의 메인은 찾지 않는다", () => {
  const other = join(root, "quiet")
  mkdirSync(join(other, ".git"), { recursive: true })
  const asked: string[][] = []
  const runner = (argv: string[], opts = {}) => {
    if (argv.includes("repo") && argv.includes("list")) return answer(JSON.stringify({ ok: true, result: { repos: [{ path: other, kind: "git" }] } }))
    asked.push(argv)
    return repoGit(() => answer("", 1))(argv, opts)
  }
  const settings = { offAt: "19:00", personalMax: 3, hosts: ["git.example.com"], paths: [], split: true }
  assert.deepEqual(
    withRun(runner, () => workListeners(repo, settings, now)),
    { listeners: [], failures: [] },
  )
  assert.ok(!asked.some((argv) => argv.includes("terminal")), "터미널을 조회하지 않는다")
})

test("작업 폴더를 정하지 못한 저장소가 있어도 멈추지 않고, 그 저장소만 확인하지 못했다고 남긴다", () => {
  const [stuck, quiet] = ["stuck", "quiet"].map((name) => join(root, name))
  for (const each of [stuck, quiet]) mkdirSync(join(each, ".git"), { recursive: true })
  mkdirSync(join(stuck, ".orch/store-gate"), { recursive: true })
  writeFileSync(join(stuck, ".orch", FOLDER_RECORD), "{}")
  const runner = (argv: string[], opts = {}) =>
    argv.includes("repo") && argv.includes("list")
      ? answer(JSON.stringify({ ok: true, result: { repos: [stuck, quiet].map((path) => ({ path, kind: "git" })) } }))
      : repoGit(() => answer("", 1))(argv, opts)
  const settings = { offAt: "19:00", personalMax: 3, hosts: ["git.example.com"], paths: [], split: true }
  const found = withRun(runner, () => workListeners(repo, settings, now))
  assert.ok("failures" in found)
  assert.deepEqual([found.listeners, found.failures.map((one) => one.repo)], [[], [stuck]])
  assert.match(found.failures[0].error, /이름을 바꾸는 중/)
})

test("켜는 명령은 자기 저장소의 원격을 한 번만 읽는다. 메인을 찾을 때 같은 저장소를 다시 묻는다", () => {
  let reads = 0
  const git = repoGit((argv) => {
    if (argv.at(-1) === "remote") reads++
    return answer()
  })
  const listeners: WorkDeps["listeners"] = (at, settings) => ({ listeners: [{ run: "run_app", places: [{ repo: at, kind: repoKind(at, settings), cloud: false }] }], failures: [] })
  const quiet = () => {}
  const code = withRun(git, () => main(["on", "--repo", repo], { now: () => now, out: quiet, err: quiet, send, listeners, caller: () => ({ kind: "caller", run: "run_me" }) }))
  assert.deepEqual([code, reads, sent.length], [0, 1, 1])
})
