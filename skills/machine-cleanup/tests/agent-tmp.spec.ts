// survey_agent_tmp 와 delete_agent_tmp 의 명령 경계 테스트. CLAUDE_CODE_TMPDIR 로 옮긴 임시 폴더만 쓰고 ps, lsof 는 가짜다.
// 상태 변경 시각(ctime)은 과거로 되돌릴 수 없어, 폴더를 옛날로 만드는 대신 명령이 보는 지금을 이틀 뒤로 옮긴다.

import assert from "node:assert/strict"
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, mock, test } from "node:test"
import { numberOf, survey as surveyWith } from "../scripts/survey_agent_tmp.ts"
import { withHost, type Builtin } from "./host.ts"
import { Sandbox, withUndeletable, withUnreadable, withUnstatable, write } from "./helpers.ts"

const HOUR = 3600
const DAY = 24 * HOUR
const CURRENT = "11111111-1111-4111-8111-111111111111"
const DONE = "22222222-2222-4222-8222-222222222222"
const OTHER = "33333333-3333-4333-8333-333333333333"
const WORK = "-Users-me-projects-app"

const realNow = performance.now.bind(performance)

// 명령이 보는 지금을 seconds 만큼 뒤로 옮긴다
function later(seconds: number) {
  mock.restoreAll()
  mock.method(performance, "now", () => realNow() + seconds * 1000)
}

afterEach(() => mock.restoreAll())

type Open = { pid: number; name: string }
const STARTED = Date.parse("2026-01-05T00:00:00Z")

function setup() {
  later(2 * DAY)
  const box = new Sandbox()
  const uid = process.getuid!()
  const root = join(box.root, "tmp", `claude-${uid}`)
  mkdirSync(root, { recursive: true })
  const env = (extra: Record<string, string | undefined> = {}) => box.env({ CLAUDE_CODE_TMPDIR: join(box.root, "tmp"), CLAUDE_CODE_SESSION_ID: CURRENT, CLAUDECODE: "1", ...extra })
  // 세션 폴더 하나와 그 안의 파일
  const numbered = (id: string) => join(write(join(root, "s", numberOf(id), "scratchpad", "copy", "a.txt"), "x".repeat(5000)), "../../..")
  const named = (id: string) => join(write(join(root, WORK, id, "tasks", "a.output"), "x"), "../..")
  const ps = box.fake("ps", [])
  const lsof = box.fake("lsof", [])
  // `PID 명령` 줄을 ps 출력으로 바꾼다. 이 테스트 프로세스와 그것을 부른 셸(PID 40)은 실제처럼 언제나 있다
  const row = (pid: number, ppid: number, owner: number, command: string) => `${pid} ${ppid} ${owner} Mon Jan  5 00:00:00 2026 ${command}\n`
  const procs = (lines: string[], owner = uid, own = "node delete_agent_tmp.ts") =>
    ps.setRules([{ stdout: row(process.pid, 40, uid, own) + row(40, 1, uid, `/bin/zsh -c ${own}`) + lines.map((l) => row(Number(l.split(" ")[0]), 1, owner, l.slice(l.indexOf(" ") + 1))).join("") }])
  const opened = (files: Open[], code = 0) => lsof.setRules([{ code, stdout: [{ pid: process.pid, name: "/" }, ...files].map((f) => `p${f.pid}\nfcwd\nn${f.name}\n`).join("") }])
  // 가짜 실행 파일은 여러 테스트가 원본 하나를 하드 링크로 나눠 쓴다. 덮어쓰면 다른 테스트의 가짜도 바뀌어 링크를 먼저 지운다
  const lsofCall = (fn: Builtin) => {
    rmSync(join(box.fakes, "lsof"))
    box.builtin("lsof", fn)
  }
  procs([])
  opened([])
  const out = join(box.root, "agent-tmp.json")
  const survey = (extra: Record<string, string | undefined> = {}) => box.run("survey_agent_tmp", ["--json-out", out], { env: env(extra) })
  const picked = (): string[] => JSON.parse(readFileSync(out, "utf8")).items.map((i: any) => i.path)
  const del = (args: string[] = ["--apply"], extra: Record<string, string | undefined> = {}) => box.run("delete_agent_tmp", [out, ...args], { env: env(extra) })
  const record = (pid: number, sessionId: string, dir = ".claude", startedAt = STARTED + 3000) => write(join(box.home, dir, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId, startedAt }))
  // 지금 세션의 번호 폴더. 번호 규칙을 확인하는 데 쓰인다
  const current = numbered(CURRENT)
  return { box, root, env, numbered, named, ps, lsof, procs, opened, lsofCall, out, survey, picked, del, record, current }
}

type World = ReturnType<typeof setup>

// path 가 후보가 아니고 그 줄에 이유가 보인다
function kept(w: World, path: string, why: string, extra: Record<string, string | undefined> = {}, code = 0) {
  const done = w.survey(extra)
  assert.equal(done.code, code, done.stderr)
  const line = done.stdout.split("\n").find((l) => l.includes(`${path}  `)) ?? ""
  assert.ok(line.includes("[유지]") && line.includes(why), `${why}: ${done.stdout}`)
  assert.ok(!w.picked().includes(path))
}

test("번호는 세션 id 에서 나온다(Claude Code 2.1.358 에서 확인한 값)", () => {
  assert.equal(numberOf("b600a024-2172-581b-81a3-66f6f080fd4f"), "388893409294")
  assert.match(numberOf(DONE), /^\d{12}$/)
})

describe("후보", () => {
  test("끝난 세션의 번호 폴더와 세션 id 폴더를 크기, 시각과 함께 후보로 쓴다", () => {
    const w = setup()
    const paths = [w.numbered(DONE), w.named(DONE)]
    const done = w.survey()
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(w.picked().sort(), paths.sort())
    for (const path of paths) assert.match(done.stdout, new RegExp(`\\d+K  \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d  ${path}  \\[후보\\]`))
    assert.ok(done.stdout.includes("세션 폴더 3개 가운데 후보 2개"), done.stdout)
  })

  test("임시 폴더가 없으면 없음이고 빈 목록을 쓴다", () => {
    const w = setup()
    rmSync(w.root, { recursive: true })
    const done = w.survey()
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.endsWith("\n없음\n"))
    assert.deepEqual(w.picked(), [])
  })

  test("모르는 모양은 크기만 보이고 후보에 넣지 않는다", () => {
    const w = setup()
    const outside = write(join(w.box.root, "outside", "keep.txt"), "k")
    const odd = [
      join(w.root, "bash-edit-diff"),
      join(w.root, "state.json"),
      join(w.root, "s", "123"),
      join(w.root, "s", "123456789012"),
      join(w.root, "s", "123456789013"),
      join(w.root, WORK, "notes"),
      join(w.root, WORK, DONE),
      join(w.root, "-linked"),
    ]
    write(join(odd[0], "config"), "x")
    write(odd[1], "{}")
    write(join(odd[2], "scratchpad", "f"), "x")
    write(join(odd[3], "scratchpad", "f"), "x")
    write(join(odd[3], "new-thing"), "x")
    // 이름순으로 scratchpad 보다 뒤인 것도 있어야, 첫 항목만 보는 코드가 걸린다
    write(join(odd[4], "scratchpad", "f"), "x")
    write(join(odd[4], "z-new-thing"), "x")
    write(join(odd[5], "f"), "x")
    symlinkSync(join(outside, ".."), odd[6])
    mkdirSync(join(w.box.root, "elsewhere", OTHER), { recursive: true })
    symlinkSync(join(w.box.root, "elsewhere"), odd[7])
    const done = w.survey()
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(w.picked(), [])
    const unknown = done.stdout.slice(done.stdout.indexOf("## 모르는 모양"))
    for (const path of odd) assert.ok(unknown.includes(`  ${path}\n`), path)
    assert.ok(!done.stdout.includes("keep.txt"))
  })

  test("하드 링크는 크기를 한 번만 센다", () => {
    const w = setup()
    const path = w.numbered(DONE)
    const size = () => (w.survey(), JSON.parse(readFileSync(w.out, "utf8")).items[0].size_bytes)
    const before = size()
    linkSync(join(path, "scratchpad/copy/a.txt"), join(path, "scratchpad/copy/b.txt"))
    assert.equal(size(), before)
  })
})

describe("쓰는 프로세스", () => {
  test("명령줄, 작업 폴더, 열린 파일 가운데 하나라도 폴더를 가리키면 남기고 PID 를 보인다", () => {
    const uses: ((w: World, path: string) => void)[] = [
      (w, path) => w.procs([`77 node ${path}/scratchpad/server.js`]),
      // 맥에서는 /private 없이 적기도 한다. 앞부분이 달라도 알아본다
      (w, path) => w.procs([`77 tail -f /elsewhere${path.slice(path.lastIndexOf("/claude-"))}`]),
      (w, path) => w.opened([{ pid: 77, name: `${path}/scratchpad` }]),
      (w, path) => w.opened([{ pid: 77, name: `${path}/scratchpad/copy/a.txt` }], 1),
    ]
    for (const use of uses) {
      const w = setup()
      const path = w.numbered(DONE)
      use(w, path)
      kept(w, path, "쓰는 프로세스가 있다(PID 77)")
    }
  })

  test("번호 폴더와 세션 id 폴더 가운데 한쪽을 쓰는 프로세스가 있으면 짝도 남기고, 다른 세션의 폴더는 후보다", () => {
    const uses: ((w: World, path: string) => void)[] = [
      (w, path) => w.procs([`77 node ${path}/server.js`]),
      (w, path) => w.opened([{ pid: 77, name: path }]),
      (w, path) => w.opened([{ pid: 77, name: `${path}/a.txt` }]),
    ]
    for (const use of uses)
      for (const used of [0, 1]) {
        const w = setup()
        const pair = [w.numbered(DONE), w.named(DONE)]
        const others = [w.numbered(OTHER), w.named(OTHER)]
        use(w, pair[used])
        for (const path of pair) kept(w, path, "쓰는 프로세스가 있다(PID 77)")
        assert.deepEqual(w.picked().sort(), others.sort())
      }
    // 명령줄 하나에 두 세션의 폴더가 나온다
    const w = setup()
    const all = [w.numbered(DONE), w.named(DONE), w.numbered(OTHER), w.named(OTHER)]
    w.procs([`77 cp -r ${all[0]}/scratchpad/copy ${all[3]}/tasks`])
    for (const path of all) kept(w, path, "쓰는 프로세스가 있다(PID 77)")
  })

  test("번호 규칙을 확인하지 못했는데 주인을 모르는 번호 폴더를 쓰는 프로세스가 있으면 세션 id 폴더도 남긴다", () => {
    const why = "확인하지 못함: 어느 세션의 것인지 모르는 번호 폴더를 쓰는 프로세스가 있다(PID 77)"
    const outside = { CLAUDE_CODE_SESSION_ID: undefined, CLAUDECODE: undefined }
    const w = setup()
    const path = w.named(DONE)
    const used = [{ pid: 77, name: join(w.root, "s", "000000000002", "scratchpad") }]
    // 살아 있는 세션이 없어 번호를 맞춰 볼 수 없다
    w.opened(used)
    kept(w, path, why, outside)
    w.opened([])
    w.survey(outside)
    assert.ok(w.picked().includes(path))
    // 지금 세션의 번호 폴더가 계산한 자리에 없다
    renameSync(w.current, join(w.root, "s", "000000000001"))
    w.opened(used)
    kept(w, path, why)
  })

  test("이름이 앞부분만 같은 폴더를 쓰는 프로세스에는 걸리지 않는다", () => {
    const w = setup()
    const path = w.numbered(DONE)
    w.procs([`77 node ${path}9/x`, `78 node ${path}-old`])
    w.survey()
    assert.deepEqual(w.picked(), [path])
  })

  test("ps 나 lsof 를 읽지 못하면 크기만 보이고 후보를 만들지 않으며 종료 코드 1 이다", () => {
    const breaks: ((w: World) => void)[] = [
      (w) => w.ps.setRules([{ code: 1 }]),
      (w) => w.ps.setRules([{ stdout: "" }]), // 이 프로세스도 보이지 않는 목록
      (w) => rmSync(join(w.box.fakes, "lsof")),
      (w) => w.lsof.setRules([{ code: 0, stdout: "" }]), // 이 프로세스도 보이지 않는 목록
      (w) => w.opened([], 2),
      (w) => w.lsofCall(() => ({ timeout: true })),
    ]
    for (const broken of breaks) {
      const w = setup()
      const path = w.numbered(DONE)
      broken(w)
      kept(w, path, "확인하지 못함", {}, 1)
      assert.deepEqual(w.picked(), [])
    }
  })
})

describe("세션", () => {
  test("지금 세션의 두 폴더는 남긴다", () => {
    const w = setup()
    kept(w, w.current, "지금 세션이다")
    kept(w, w.named(CURRENT), "지금 세션이다")
  })

  test("Claude 안에서 돌았는데 세션 id 를 모르면 후보를 만들지 않는다", () => {
    const w = setup()
    kept(w, w.numbered(DONE), "확인하지 못함", { CLAUDE_CODE_SESSION_ID: undefined }, 1)
  })

  test("Claude 밖에서 돌리면 살아 있는 세션만 뺀다", () => {
    const w = setup()
    const path = w.numbered(DONE)
    w.procs(["50 claude"])
    w.record(50, CURRENT)
    kept(w, w.current, "살아 있는 세션이다", { CLAUDE_CODE_SESSION_ID: undefined, CLAUDECODE: undefined })
    assert.deepEqual(w.picked(), [path])
  })

  test("기록의 PID 가 살아 있는 세션은 하루 넘게 쉬어도 남기고, 끝난 PID 의 기록은 보지 않는다", () => {
    const w = setup()
    const live = [w.numbered(OTHER), w.named(OTHER)]
    const path = w.numbered(DONE)
    w.procs(["50 claude --resume"])
    w.record(50, OTHER)
    w.record(51, DONE)
    for (const p of live) kept(w, p, "살아 있는 세션이다")
    assert.deepEqual(w.picked(), [path])
  })

  test("같은 PID 의 기록이 설정 폴더 두 곳에 있으면 프로세스보다 먼저 쓴 기록만 버린다", () => {
    const w = setup()
    const live = w.numbered(OTHER)
    const path = w.numbered(DONE)
    const profile = "Library/Application Support/orca/claude-profiles/p/home"
    w.procs(["50 claude"])
    w.record(50, OTHER)
    w.record(50, DONE, profile, STARTED - DAY * 1000)
    kept(w, live, "살아 있는 세션이다")
    assert.deepEqual(w.picked(), [path])
    w.record(50, DONE, profile)
    kept(w, live, "살아 있는 세션이다")
    kept(w, path, "살아 있는 세션이다")
  })

  test("세션 기록을 찾지 못한 claude 가 있으면 PID 를 보이고 아무것도 후보로 내지 않는다", () => {
    const why = "확인하지 못함: 세션을 알 수 없는 claude 프로세스가 있다(PID 50)"
    for (const command of [
      "claude",
      "/Users/me/.local/share/claude/versions/2.1.3",
      "node /x/node_modules/@anthropic-ai/claude-agent-sdk/cli.js",
      "claude mcp serve",
      "claude -p see --chrome-native-host",
    ]) {
      const w = setup()
      const paths = [w.numbered(DONE), w.named(DONE)]
      w.procs([`50 ${command}`])
      for (const path of paths) kept(w, path, why)
      // PID 가 같은 옛 프로세스의 기록만 있어도 같다
      w.record(50, OTHER, ".claude", STARTED - DAY * 1000)
      for (const path of paths) kept(w, path, why)
      assert.deepEqual(w.picked(), [])
    }
  })

  test("다른 사용자의 claude, codex, Chrome 확장의 도우미는 보지 않는다", () => {
    const w = setup()
    const path = w.numbered(DONE)
    for (const exe of ["claude", "/Users/me/.local/share/claude/versions/2.1.3"]) {
      w.procs([`50 ${exe} --chrome-native-host chrome-extension://abc/`])
      w.survey()
      assert.deepEqual(w.picked(), [path])
    }
    w.procs(["50 claude"], process.getuid!() + 1)
    w.survey()
    assert.deepEqual(w.picked(), [path])
    w.procs(["50 codex --add-dir /Users/me/.claude"])
    w.survey()
    assert.deepEqual(w.picked(), [path])
  })

  test("지금 세션의 번호 폴더가 계산한 자리에 없으면 번호 폴더는 모두 남기고 세션 id 폴더만 후보다", () => {
    const w = setup()
    renameSync(w.current, join(w.root, "s", "000000000001"))
    const path = w.numbered(DONE)
    const named = w.named(DONE)
    kept(w, path, "번호가 어느 세션인지 알 수 없다")
    assert.deepEqual(w.picked(), [named])
  })
})

describe("살아 있는 세션에 번호 폴더가 없는 환경", () => {
  // 지금 세션과 살아 있는 세션(PID 50)은 세션 id 폴더만 있고, 그 폴더를 쓰는 프로세스가 있다
  function bare() {
    const w = setup()
    rmSync(w.current, { recursive: true })
    const live = [w.named(CURRENT), w.named(OTHER)]
    w.procs(["50 claude"])
    w.record(50, OTHER)
    const used = live.map((name, i) => ({ pid: 60 + i, name }))
    w.opened(used)
    return { w, live, used, pair: [w.numbered(DONE), w.named(DONE)] }
  }

  test("끝난 세션의 짝은 후보이고, 어느 쪽을 먼저 지워도 둘 다 지운다", () => {
    for (const bigger of [0, 1]) {
      const { w, live, pair } = bare()
      write(join(pair[bigger], bigger ? "tasks" : "scratchpad", "big"), "x".repeat(50000))
      w.survey()
      // 큰 것부터 지운다
      assert.deepEqual(w.picked(), [pair[bigger], pair[1 - bigger]])
      const done = w.del()
      assert.ok(done.stdout.includes("\n삭제 2개"), done.stdout)
      assert.ok(pair.every((p) => !existsSync(p)) && live.every((p) => existsSync(p)))
    }
  })

  test("짝을 --path 로 한쪽씩 지워도 같은 목록으로 나머지를 지운다", () => {
    const { w, pair } = bare()
    w.survey()
    assert.equal(w.del(["--apply", "--path", pair[1]]).code, 0)
    assert.ok(w.del(["--path", pair[0]]).stdout.includes("\n삭제 예정 1개"))
    w.del(["--apply", "--path", pair[0]])
    assert.ok(pair.every((p) => !existsSync(p)))
  })

  test("세션 id 폴더가 먼저 사라져도 대화 기록이 있으면 번호 폴더의 주인을 안다", () => {
    const { w, pair } = bare()
    rmSync(pair[1], { recursive: true })
    const third = "44444444-4444-4444-8444-444444444444"
    const others = [w.numbered(third), w.named(third)]
    w.survey()
    assert.deepEqual(w.picked(), [others[1]])
    write(join(w.box.home, ".claude/projects", WORK, `${DONE}.jsonl`), "{}")
    w.survey()
    assert.deepEqual(w.picked().sort(), [pair[0], ...others].sort())
  })

  test("주인을 아는 번호 폴더를 쓰는 프로세스가 있으면 그 세션만 남긴다", () => {
    const { w, used, pair } = bare()
    const third = w.named("44444444-4444-4444-8444-444444444444")
    w.opened([...used, { pid: 77, name: pair[0] }])
    for (const path of pair) kept(w, path, "이 세션의 폴더를 쓰는 프로세스가 있다(PID 77)")
    assert.deepEqual(w.picked(), [third])
  })

  test("살아 있는 세션의 번호 폴더가 엉뚱한 이름으로 있으면 번호 폴더를 모두 남기고, 쓰는 중이면 세션 id 폴더도 모두 남긴다", () => {
    for (const name of ["000000000001", "0000000000000001", "a1b2-c3"]) {
      const { w, used, pair } = bare()
      const moved = join(w.root, "s", name)
      renameSync(w.numbered(OTHER), moved)
      kept(w, pair[0], "번호가 어느 세션인지 알 수 없다")
      assert.deepEqual(w.picked(), [pair[1]])
      w.opened([...used, { pid: 77, name: join(moved, "scratchpad") }])
      for (const path of pair) kept(w, path, "확인하지 못함")
      assert.deepEqual(w.picked(), [])
    }
  })

  test("지금 세션의 번호 폴더가 맞아도 살아 있는 다른 세션의 것이 계산한 자리에 없으면 주인을 모르는 번호 폴더는 남긴다", () => {
    const { w, pair } = bare()
    w.numbered(CURRENT)
    const moved = join(w.root, "s", "000000000001")
    renameSync(w.numbered(OTHER), moved)
    kept(w, moved, "번호가 어느 세션인지 알 수 없다")
    assert.deepEqual(w.picked(), [pair[1]])
  })
})

describe("마지막으로 바뀐 시각", () => {
  test("안쪽 파일 하나라도 하루 안에 바뀌었으면 남긴다", () => {
    const w = setup()
    const path = w.numbered(DONE)
    const recent = Date.now() / 1000 + 2 * DAY - 23 * HOUR
    utimesSync(join(path, "scratchpad/copy/a.txt"), recent, recent)
    kept(w, path, "하루 안에 바뀌었다")
  })

  test("수정 시각이 옛날이어도 하루 안에 만든 사본이면 남긴다", () => {
    const w = setup()
    const path = w.numbered(DONE)
    for (const rel of ["scratchpad/copy/a.txt", "scratchpad/copy", "scratchpad", "."]) utimesSync(join(path, rel), 1000, 1000)
    later(23 * HOUR)
    kept(w, path, "하루 안에 바뀌었다")
  })

  test("읽지 못한 폴더가 있으면 확인하지 못한 것으로 남긴다", () => {
    const w = setup()
    const path = w.numbered(DONE)
    withUnreadable(join(path, "scratchpad/copy"), () => kept(w, path, "확인하지 못함: 읽지 못한 항목이 있다"))
  })

  test("시간 안에 다 훑지 못하면 확인하지 못한 것으로 남긴다", () => {
    const w = setup()
    const path = w.numbered(DONE)
    for (const limits of [
      { folderSec: -1, totalSec: 600 },
      { folderSec: 120, totalSec: -1 },
    ]) {
      const done = withHost(() => surveyWith(w.out, limits), { env: w.env() })
      assert.equal(done.value, 0, done.stderr)
      assert.ok(done.stdout.includes(`${path}  [유지] 확인하지 못함: 시간 안에 다 훑지 못했다`), done.stdout)
      assert.deepEqual(w.picked(), [])
    }
  })
})

describe("delete_agent_tmp", () => {
  test("dry-run 은 지우지 않고, --apply 는 목록의 폴더만 지우며 안의 링크는 링크만 지운다", () => {
    const w = setup()
    const path = w.numbered(DONE)
    const outside = write(join(w.box.root, "outside", "keep.txt"), "k")
    symlinkSync(join(outside, ".."), join(path, "scratchpad", "link"))
    w.survey()
    const late = w.numbered(OTHER)
    const dry = w.del([])
    assert.equal(dry.code, 0, dry.stderr)
    assert.ok(dry.stdout.startsWith("## dry-run") && dry.stdout.includes(`[삭제 예정]`), dry.stdout)
    assert.ok(existsSync(path))
    const done = w.del()
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.includes("\n삭제 1개"), done.stdout)
    assert.ok(!existsSync(path) && existsSync(outside) && existsSync(late) && existsSync(w.current))
  })

  test("조사 뒤 쓰기 시작했거나 바뀌었거나 살아났거나 다시 만든 폴더는 남긴다", () => {
    const cases: [string, (w: World, path: string) => void][] = [
      ["쓰는 프로세스가 있다(PID 77)", (w, path) => w.opened([{ pid: 77, name: path }])],
      ["조사 뒤 안의 항목이 바뀌었다", (_, path) => void write(join(path, "scratchpad/copy/a.txt"), "new")],
      [
        "살아 있는 세션이다",
        (w) => {
          w.procs(["50 claude"])
          w.record(50, DONE)
        },
      ],
      [
        "조사 때와 다른 폴더다",
        (w, path) => {
          renameSync(path, join(w.box.root, "moved"))
          w.numbered(DONE)
        },
      ],
      [
        "링크",
        (w, path) => {
          renameSync(path, join(w.box.root, "moved"))
          symlinkSync(join(w.box.root, "moved"), path)
        },
      ],
      [
        "링크를 거친 경로다",
        (w) => {
          renameSync(join(w.root, "s"), join(w.box.root, "moved"))
          symlinkSync(join(w.box.root, "moved"), join(w.root, "s"))
        },
      ],
    ]
    for (const [why, change] of cases) {
      const w = setup()
      const path = w.numbered(DONE)
      w.survey()
      assert.deepEqual(w.picked(), [path])
      change(w, path)
      const done = w.del()
      assert.equal(done.code, 0, done.stderr)
      assert.ok(done.stdout.includes("[유지]") && done.stdout.includes(why), `${why}: ${done.stdout}`)
      assert.ok(existsSync(join(path, "scratchpad/copy/a.txt")), why)
    }
  })

  test("조사 뒤 한쪽을 쓰기 시작하면 짝도 지우지 않는다", () => {
    for (const used of [0, 1]) {
      const w = setup()
      const pair = [w.numbered(DONE), w.named(DONE)]
      w.survey()
      assert.deepEqual(w.picked().sort(), [...pair].sort())
      w.opened([{ pid: 77, name: pair[used] }])
      for (const args of [[], ["--apply"], ["--apply", "--path", pair[1 - used]]]) {
        const done = w.del(args)
        assert.equal(done.code, 0, done.stderr)
        assert.ok(done.stdout.includes(`${pair[1 - used]}  이 세션의 폴더를 쓰는 프로세스가 있다(PID 77)`), done.stdout)
      }
      assert.ok(pair.every((p) => existsSync(p)))
    }
  })

  test("앞 폴더를 지우는 사이에 쓰기 시작한 폴더도 남긴다", () => {
    const w = setup()
    const paths = [w.numbered(DONE), w.numbered(OTHER)]
    w.survey()
    const second = w.picked()[1]
    let calls = 0
    w.lsofCall(() => ({ stdout: `p${process.pid}\nfcwd\nn/\n${++calls > 2 ? `p77\nfcwd\nn${second}\n` : ""}` }))
    const done = w.del()
    assert.ok(done.stdout.includes("쓰는 프로세스가 있다(PID 77)"), done.stdout)
    assert.deepEqual(
      paths.filter((p) => existsSync(p)),
      [second],
    )
  })

  test("프로세스를 확인하지 못하면 아무것도 지우지 않고 1 이다", () => {
    const w = setup()
    const path = w.numbered(DONE)
    w.survey()
    w.ps.setRules([{ code: 1 }])
    const done = w.del()
    assert.equal(done.code, 1)
    assert.ok(done.stderr.includes("아무것도 지우지 않았다"), done.stderr)
    assert.ok(existsSync(path))
  })

  test("--path 는 그 경로만 다루고, 목록에 없는 경로면 2 다", () => {
    const w = setup()
    const [a, b] = [w.numbered(DONE), w.numbered(OTHER)]
    w.survey()
    assert.equal(w.del(["--apply", "--path", w.current]).code, 2)
    // 자신과 부른 셸의 명령줄에 그 경로가 들어 있어도 쓰는 프로세스로 보지 않는다
    w.procs([], undefined, `node delete_agent_tmp.ts x.json --apply --path ${a}`)
    assert.equal(w.del(["--apply", "--path", a]).code, 0)
    assert.ok(!existsSync(a) && existsSync(b))
  })

  test("이미 없는 폴더는 유지로 0 이고, 권한이 없어 읽지 못한 폴더는 없다고 하지 않고 남기며 1 이다", () => {
    const w = setup()
    const path = w.numbered(DONE)
    w.survey()
    const locked = withUnstatable(path, () => w.del())
    assert.ok(locked.stdout.includes(`${path}  확인하지 못함: [Errno 13] Permission denied\n`), locked.stdout)
    assert.ok(locked.stdout.endsWith("유지 1개, 실패 0개\n"), locked.stdout)
    assert.equal(locked.code, 1)
    assert.ok(existsSync(path))
    renameSync(path, join(w.box.root, "moved"))
    const gone = w.del()
    assert.ok(gone.stdout.includes(`${path}  이미 없다\n`), gone.stdout)
    assert.equal(gone.code, 0)
  })

  test("지우지 못한 폴더는 실패로 세고 1 이다", () => {
    const w = setup()
    const path = w.numbered(DONE)
    w.survey()
    const done = withUndeletable(path, () => w.del())
    assert.equal(done.code, 1)
    assert.ok(done.stdout.includes("[실패]") && existsSync(path), done.stdout)
  })

  test("기준 폴더가 다르거나 형식이 틀리거나 목록이 임시 폴더 밖을 가리키면 지우지 않는다", () => {
    const w = setup()
    const path = w.numbered(DONE)
    w.survey()
    const data = JSON.parse(readFileSync(w.out, "utf8"))
    const other = join(w.box.root, "tmp2")
    mkdirSync(other)
    assert.equal(w.del(["--apply"], { CLAUDE_CODE_TMPDIR: other }).code, 2)
    write(w.out, JSON.stringify({ ...data, items: [...data.items, { path: 1 }] }))
    assert.equal(w.del().code, 2)
    const victim = write(join(w.box.root, "victim", "scratchpad", "f"), "v")
    for (const bad of [join(w.box.root, "victim"), `${w.root}/s/../../../victim`, w.root, join(w.root, "s")]) {
      write(w.out, JSON.stringify({ ...data, items: [{ ...data.items[0], path: bad }] }))
      const done = w.del()
      assert.ok(done.stdout.includes("[유지]"), `${bad}: ${done.stdout}`)
    }
    assert.ok(existsSync(path) && existsSync(victim))
  })
})
