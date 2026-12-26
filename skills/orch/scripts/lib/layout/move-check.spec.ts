// lib/layout/move-check.ts 의 옮길 조건과 잠금을 임시 저장소에서 본다. 프로세스를 띄우지 않는다.
// 프로세스 목록은 손으로 만든 표를 주고, 살아 있는 다른 프로세스는 이 테스트의 부모 pid 로 흉내 낸다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { fakePs } from "../../../tests/helpers/fake-ps.ts"
import { repoRunner } from "../../../tests/helpers/repo-git.ts"
import { childEnv, withRun, type RunResult } from "../proc.ts"
import { identity } from "../process.ts"
import { loopRuns, moveWhenIdle, olderThan, oldSessions, processTable, whyNotMove, type Process } from "./move-check.ts"
import { withMoveProbe } from "../state-move.ts"

let top: string
let repo: string
let root: string
const saved = { ...process.env }
beforeEach(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), "state-move-check-")))
  repo = join(top, "repo")
  root = join(repo, ".orch")
  mkdirSync(join(repo, ".git"), { recursive: true })
  put("state/loop.json", "{}")
  process.env.ORCH_MACHINE_DIR = join(top, "machine")
  delete process.env.ORCH_DIR
})
afterEach(() => {
  rmSync(top, { recursive: true, force: true })
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
})

const OTHER = process.ppid
const DEAD = 99_999_999

function put(name: string, text: string): void {
  mkdirSync(dirname(join(root, name)), { recursive: true })
  writeFileSync(join(root, name), text)
}

const refuse = () => ({ code: 1, stdout: "", stderr: "", timedOut: false })
const local = <T>(work: () => T): T => withRun((argv, opts) => repoRunner(argv, opts ?? {}, fakePs(refuse)), work)

const MARKED = "2026-12-24T01:00:00.000Z"
const BEFORE = Date.parse("2026-12-24T00:00:00Z")
const proc = (pid: number, command: string, more: Partial<Process> = {}): Process => ({ pid, ppid: 1, started: BEFORE, command, ...more })

function mark(pid: number, hook = "0.677.0", orch: string | null = "0.678.1"): void {
  const dir = join(top, "machine/session-versions")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${pid}.json`), JSON.stringify({ marked_at: MARKED, hook, orch }))
}

const move = (table: Process[] | null = [], to: "new" | "old" = "new") => local(() => moveWhenIdle({ repo }, { to, trash: join(top, "trash") }, () => table))
const why = (table: Process[] | null = []) => local(() => whyNotMove({ repo }, table))

function moved(answer = move()): void {
  assert.equal(answer.kind, "done", JSON.stringify(answer))
}

function deferred(reason: RegExp, answer = move()): void {
  assert.equal(answer.kind, "deferred", JSON.stringify(answer))
  assert.match((answer as { reason: string }).reason, reason)
}

test("버전은 자리마다 숫자로 비교하고 읽지 못하면 옛 버전으로 본다", () => {
  assert.deepEqual(
    ["0.676.9", "0.677.0", "0.1000.0", "1.0.0", "", "알 수 없음"].map((version) => olderThan(version, "0.677.0")),
    [true, false, false, false, true, true],
  )
  assert.equal(olderThan(null, "0.677.0"), true)
})

test("맥의 모든 세션이 새 버전의 표시를 가졌을 때만 옮기고, 하나라도 없거나 옛 버전이면 미룬다", () => {
  const [a, b] = [proc(101, "claude --resume"), proc(102, "/opt/homebrew/bin/codex exec 'x'")]
  mark(101)
  deferred(/옛 버전을 쓰는 세션이 있다\(pid 102\)/, move([a, b]))
  mark(102, "0.676.0")
  deferred(/pid 102/, move([a, b]))
  mark(102)
  assert.equal(existsSync(join(root, "store")), false)
  moved(move([a, b]))
})

test("훅은 새 버전인데 orch 가 옛 번들을 고르거나 고르지 못하는 세션은 옛 버전으로 본다", () => {
  for (const orch of ["0.676.1", null]) {
    mark(101, "0.677.0", orch)
    assert.equal(oldSessions([proc(101, "claude")]).length, 1)
  }
})

test("표시를 쓴 뒤에 시작한 프로세스는 pid 를 물려받은 다른 세션이라 표시가 없는 것으로 본다", () => {
  mark(101)
  assert.match(oldSessions([proc(101, "claude", { started: Date.parse(MARKED) + 1_000 })])[0].why, /이 프로세스의 것이 아니다/)
  assert.equal(oldSessions([proc(101, "claude", { started: null })]).length, 1)
  assert.equal(oldSessions([proc(101, "claude")]).length, 0)
})

test("세션은 실행 파일로 고른다. 감싼 node 는 직접 띄운 세션이 있을 때만 빼고, 글에 이름만 든 명령은 세지 않는다", () => {
  const pids = (table: Process[]) => oldSessions(table).map((one) => one.pid)
  const wrapper = proc(10, "node /opt/homebrew/bin/codex --model x")
  assert.deepEqual(pids([wrapper]), [10])
  assert.deepEqual(pids([wrapper, proc(11, "/opt/lib/codex/codex --model x", { ppid: 10 })]), [11])
  assert.deepEqual(pids([proc(12, "claude"), proc(13, "codex exec", { ppid: 12 })]), [12, 13])
  assert.deepEqual(pids([proc(14, "/Users/a b/bin/claude --resume"), proc(15, "/bin/zsh -c codex exec")]), [14, 15])
  assert.deepEqual(pids([proc(16, "grep claude"), proc(17, "/Applications/Claude.app/Contents/MacOS/Claude"), proc(18, "vim /x/claude/a.md"), proc(19, "node server.js claude")]), [])
})

test("orch 가 훅 신뢰를 조회하려고 띄운 codex app-server 만 세션에서 빼고, 다른 app-server 는 센다", () => {
  const asked = [proc(20, "node /x/scripts/lib/accounts/codex-hook-trust.ts"), proc(21, "node /bin/codex app-server", { ppid: 20 }), proc(22, "/lib/codex app-server", { ppid: 21 })]
  assert.deepEqual(oldSessions(asked), [])
  assert.deepEqual(
    oldSessions([proc(23, "codex app-server")]).map((one) => one.pid),
    [23],
  )
})

test("두 배치를 모르는 플러그인 폴더로 도는 프로세스가 있거나 프로세스 목록을 읽지 못하면 미룬다", () => {
  deferred(/옛 플러그인으로 도는 프로세스가 있다\(pid 30\)/, move([proc(30, "node /p/fos-skills/0.676.1/skills/orch/scripts/loop/orch-loop.ts")]))
  deferred(/프로세스 목록을 읽지 못했다/, move(null))
  moved(move([proc(30, "node /p/fos-skills/0.677.0/skills/orch/scripts/loop/orch-loop.ts")]))
})

test("COLUMNS 를 내보낸 셸에서 불러도 옛 플러그인으로 도는 프로세스의 명령줄을 자르지 않고 읽는다", () => {
  process.env.COLUMNS = "80"
  const line = `  102     1 Thu Dec 24 00:00:00 2026 node ${"/long".repeat(20)}/fos-skills/0.600.0/skills/orch/scripts/loop/orch-loop.ts`
  // ps 는 받은 환경의 COLUMNS 너비로 줄을 자른다(procps 4.0.4 실측)
  const table = withRun((_argv, opts) => {
    const columns = childEnv(opts?.env)?.COLUMNS
    const rows = [`  ${process.pid}     1 Thu Dec 24 00:00:00 2026 node`, line]
    return { code: 0, stdout: `${rows.map((row) => (columns ? row.slice(0, Number(columns)) : row)).join("\n")}\n`, stderr: "", timedOut: false }
  }, processTable)
  assert.match(why(table) ?? "", /옛 플러그인으로 도는 프로세스가 있다\(pid 102\)/)
})

test("프로세스 목록은 ps 의 한 줄에서 pid, 부모, 시작 시각, 명령줄을 읽고, 자기 프로세스가 없으면 읽지 못한 것으로 본다", () => {
  const table = (stdout: string) => withRun(() => ({ code: 0, stdout, stderr: "", timedOut: false }), processTable)
  const own = `${process.pid} 1 Thu Dec 24 00:00:00 2026     node x`
  assert.deepEqual(table(`  7     1 Thu Dec  3 09:05:01 2026     claude --a  b\n${own}\n`)?.[0], { pid: 7, ppid: 1, started: Date.parse("2026-12-03T09:05:01Z"), command: "claude --a  b" })
  assert.equal(table("7 1 Thu Dec  3 09:05:01 2026 claude\n"), null)
})

test("정리할 데이터 확장자에 상태 파일의 확장자를 넣은 저장소는 옮기지 않고 이유를 낸다", () => {
  put("config.json", JSON.stringify({ cleanup: { data_ext: "csv,.JSON" } }))
  assert.match(why()!, /data_ext.*json/)
  put("config.json", JSON.stringify({ cleanup: { data_ext: "csv,parquet" } }))
  assert.equal(why(), null)
})

test("이 저장소의 머지 큐와 저장소를 알 수 없는 큐, 마무리가 돌면 옮기기와 되돌리기를 모두 미루고 다른 저장소의 큐는 기다리지 않는다", () => {
  const other = join(top, "other")
  mkdirSync(join(other, ".git"), { recursive: true })
  const elsewhere = proc(43, `node /x/merge-with-finish.ts 1 --repo ${other}`)
  for (const to of ["new", "old"] as const) {
    for (const command of [`node /x/merge-with-finish.ts 1 --repo ${repo}`, "node /x/merge-with-finish.ts 1", "node /x/merge_queue.ts 1 --repo ."]) {
      deferred(/머지 큐나 마무리가 돈다\(pid 41\)/, move([proc(41, command)], to))
    }
    put("queue/finish-7.pid", String(OTHER))
    deferred(/PR 7 의 마무리가 돈다/, move([], to))
    put("queue/finish-7.pid", String(DEAD))
    moved(move([elsewhere], to))
    rmSync(join(root, "store-gate/hold.json"), { force: true })
  }
})

// 구간보다 오래 쥐는 잠금의 종류. 이름과, 쥔 pid 로 만든 내용이다
const identityOf = (pid: number) => (pid === DEAD ? "없음" : local(() => identity(pid)))
const LOCKS: [string, string, (pid: number) => string][] = [
  ["큐와 마무리의 PR 실행권", "pr-claims/queue-7/owner", (pid) => JSON.stringify({ pid, identity: identityOf(pid), token: "t" })],
  ["요청 종결 실행권", "requests/closing/R1/owner", (pid) => JSON.stringify({ pid, identity: identityOf(pid), token: "t" })],
  ["이벤트 핸들러", "hooks/merged.lock", String],
  ["다시 띄우기", "relaunch-lock/ctx_1.lock", String],
  ["worker 이어 띄우기", "resume/ctx_1/lock", (pid) => JSON.stringify({ pid, startedAt: 1 })],
  ["이어 띄우기의 회수", "resume/ctx_1/reclaim", (pid) => JSON.stringify({ pid, startedAt: 1 })],
  ["메인 열기", "main-open.lock/owner", (pid) => `${pid} abc`],
  ["Run 다시 묶기", "run-rebind.lock/owner", (pid) => `${pid} abc`],
  ["아침 보드 정리", "board-tidy.json.lock/owner", (pid) => `${pid} abc`],
  ["보드 미연결 알림", "board-unmatched.json.notify.lock", (pid) => `${pid}-abc`],
]
for (const [name, file, text] of LOCKS) {
  test(`${name} 잠금을 살아 있는 프로세스가 쥐었으면 옮기기와 되돌리기를 미루고, 죽었으면 옮긴다`, () => {
    put(`state/${file}`, text(OTHER))
    deferred(/잠금을 쥔 프로세스가 있다/)
    put(`state/${file}`, text(DEAD))
    moved()
    const place = ["workers", "merge", "board", "loop"].map((folder) => `store/${folder}/${file}`).find((one) => existsSync(join(root, one)))!
    put(place, text(OTHER))
    deferred(/잠금을 쥔 프로세스가 있다/, move([], "old"))
    put(place, text(DEAD))
    moved(move([], "old"))
  })

  test(`조건을 본 뒤에 ${name} 잠금이 생기면 진행 기록을 지우고 물러난다`, () => {
    let looks = 0
    const answer = local(() =>
      moveWhenIdle({ repo }, { to: "new", trash: join(top, "trash") }, () => {
        if (++looks === 2) put(`state/${file}`, text(OTHER))
        return []
      }),
    )
    deferred(/잠금을 쥔 프로세스가 있다/, answer)
    assert.equal(looks, 2)
    assert.deepEqual([existsSync(join(root, "store-gate/move.json")), existsSync(join(root, "store")), existsSync(join(root, "state/loop.lock"))], [false, false, false])
  })
}

test("조건을 본 뒤에 머지 큐가 뜨면 진행 기록을 지우고 물러난다", () => {
  const tables = [[], [proc(41, "node /x/merge-with-finish.ts 1")]]
  deferred(
    /머지 큐/,
    local(() => moveWhenIdle({ repo }, { to: "new", trash: top }, () => tables.shift()!)),
  )
  assert.equal(existsSync(join(root, "store-gate/move.json")), false)
})

test("루프, 넘겨받기, 등록, 머지 큐의 잠금을 다른 프로세스가 쥐었으면 잡은 것을 모두 놓고 물러난다", () => {
  for (const [name, text] of [
    ["takeover.lock", String(OTHER)],
    ["loop-runs.lock", String(OTHER)],
    ["merge-queue.lock", JSON.stringify({ pid: OTHER, identity: identityOf(OTHER), token: "t" })],
  ]) {
    put(`state/${name}`, text)
    assert.equal(move().kind, "deferred", name)
    assert.equal(readFileSync(join(root, "state", name), "utf8"), text)
    rmSync(join(root, "state", name))
    for (const lock of ["takeover.lock", "loop-runs.lock", "loop.lock", "merge-queue.lock"]) assert.equal(existsSync(join(root, "state", lock)), false, `${name} ${lock}`)
  }
})

test("상주 루프가 스스로 옮길 때는 이미 쥔 루프 잠금을 새 위치에 그대로 두고, 죽은 잠금은 회수한다", () => {
  put("state/loop.lock", String(process.pid))
  put("state/takeover.lock", String(DEAD))
  moved()
  assert.equal(readFileSync(join(root, "store/loop/loop.lock"), "utf8"), String(process.pid))
  for (const lock of ["loop/takeover.lock", "loop/loop-runs.lock", "merge/merge-queue.lock"]) assert.equal(existsSync(join(root, "store", lock)), false, lock)
})

// pid 를 다시 받은 다른 프로세스. 가짜 ps 의 시작 시각은 2026-12-14 이고, 명령줄은 loop 로 준다
const psOf =
  (command: string) =>
  (argv: string[]): RunResult => ({ code: 0, stdout: `${argv.includes("lstart=") ? "Mon Dec 14 00:00:00 2026 " : ""}${argv.includes("command=") ? command : ""}\n`, stderr: "", timedOut: false })

const withPs = <T>(command: string, work: () => T): T => withRun((argv, opts) => repoRunner(argv, opts ?? {}, psOf(command)), work)

function lockAt(name: string, at: string): void {
  put(name, String(OTHER))
  utimesSync(join(root, name), new Date(at), new Date(at))
}

const moveWith = (command: string) => withPs(command, () => moveWhenIdle({ repo }, { to: "new", trash: join(top, "trash") }, () => []))

for (const name of ["takeover.lock", "loop-runs.lock"])
  test(`${name} 의 pid 를 잠금보다 늦게 시작한 프로세스가 받았으면 회수하고 옮긴다`, () => {
    lockAt(`state/${name}`, "2026-12-01T00:00:00Z")
    moved(moveWith("node other.ts"))
  })

test("loop.lock 의 pid 를 다른 저장소의 루프나 잠금보다 늦게 시작한 루프가 받았으면 회수하고 옮기며, 이 저장소의 루프면 미룬다", () => {
  const other = join(top, "other")
  mkdirSync(join(other, ".git"), { recursive: true })
  const mine = `node orch-loop.ts --repo ${repo} --foreground`
  lockAt("state/loop.lock", "2026-12-15T00:00:00Z")
  deferred(/상주 루프가 돈다/, moveWith(mine))
  moved(moveWith(`node orch-loop.ts --repo ${other} --foreground`))
  moved(move([], "old"))
  rmSync(join(root, "store-gate/hold.json"), { force: true })
  lockAt("state/loop.lock", "2026-12-01T00:00:00Z")
  moved(moveWith(mine))
})

test("되돌리기 전에 루프가 도는지 볼 때도 다른 저장소의 루프와 잠금보다 늦게 시작한 루프는 세지 않는다", () => {
  const other = join(top, "other")
  mkdirSync(join(other, ".git"), { recursive: true })
  const runs = (of: string) => withPs(`node orch-loop.ts --repo ${of} --foreground`, () => loopRuns({ repo }))
  lockAt("state/loop.lock", "2026-12-15T00:00:00Z")
  assert.deepEqual([runs(repo), runs(other)], [true, false])
  lockAt("state/loop.lock", "2026-12-01T00:00:00Z")
  assert.equal(runs(repo), false)
})

test("상주 루프가 돌면 되돌리기를 거절하고, 되돌린 뒤 잠금을 남기지 않는다", () => {
  moved()
  put("store/loop/loop.lock", String(OTHER))
  const loopPs = psOf("node orch-loop.ts")
  const answer = withRun(
    (argv, opts) => repoRunner(argv, opts ?? {}, loopPs),
    () => moveWhenIdle({ repo }, { to: "old", trash: top }, () => []),
  )
  deferred(/상주 루프가 돈다/, answer)
  rmSync(join(root, "store/loop/loop.lock"))
  moved(move([], "old"))
  assert.equal(existsSync(join(root, "state/loop.lock")), false)
})

test("잠금을 잡은 뒤 다른 프로세스가 루프 잠금을 가져가면 물러나고 그 잠금을 지우지 않는다", () => {
  const answer = withMoveProbe(
    (step) => {
      if (step === "진행 기록") put("state/loop.lock", String(OTHER))
    },
    () => move(),
  )
  deferred(/loop\.lock 을 다른 프로세스가 가져갔다/, answer)
  assert.equal(readFileSync(join(root, "state/loop.lock"), "utf8"), String(OTHER))
})

test("되돌린 저장소는 다시 켤 때까지 조건이 맞아도 옮기지 않는다", () => {
  moved()
  moved(move([], "old"))
  assert.match(why()!, /되돌린 저장소/)
  deferred(/되돌린 저장소/)
})
