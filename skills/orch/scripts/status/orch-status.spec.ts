// orch-status.ts(사람용 요약 orch status)를 가짜 orca 와 임시 저장소로 본다. 읽기만 하는지도 본다. Orca 에는 닿지 않는다.
// 가짜 orca 는 orca.json 의 workers_by_run(Run 마다의 worker-list 행)으로 답하고, 없는 Run 은 실패로 답한다.
// 프로세스를 띄우지 않는다. main 을 in-process.ts 의 inProcess 로 부르고, 가짜 orca 와 가짜 ps 는 inproc-bin.ts 의 evalNodeBin 으로
// 이 프로세스에서 평가한다. 저장소는 `.git` 폴더 하나이고 위치를 묻는 git 은 repo-git.ts 의 가짜가 답한다(보드 위치는 withGitTop).
// 진입점(bin/orch.ts)이 `orch status` 를 이 스크립트로 풀며 저장소를 채우고 Run 은 채우지 않는지 함수로 본다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { evalNodeBin } from "../../../../modules/testkit/inproc-bin.ts"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { repoGit, repoRunner, repoTop } from "../../tests/helpers/repo-git.ts"
import { withGitTop } from "../../../../modules/work-board/path.ts"
import { cloudRow } from "../../tests/helpers/cloud-world.ts"
import type { CloudRecord } from "../lib/cloud/records.ts"
import type { RunOptions, Runner } from "../lib/proc.ts"
import { createHash } from "node:crypto"
import { main } from "./orch-status.ts"
import { splitNext } from "../lib/help/next.ts"

// 확장자 없는 실행 파일이라 타입 문법을 쓰지 않는다
const FAKE_ORCA = `#!/usr/bin/env node
const fs = require('node:fs')
const argv = process.argv.slice(2)
const st = JSON.parse(fs.readFileSync(process.env.FAKE_DIR + '/orca.json', 'utf8'))
const run = argv.includes('--run') ? argv[argv.indexOf('--run') + 1] : null
const rows = (st.workers_by_run || {})[run]
if (argv[1] === 'worker-list' && rows) process.stdout.write(JSON.stringify({ ok: true, result: { workers: rows, page: {} } }) + '\\n')
else if (argv[1] === 'inbox' && st.inboxes) process.stdout.write(JSON.stringify({ ok: true, result: { messages: st.inboxes[argv[argv.indexOf('--terminal') + 1]] || [] } }) + '\\n')
else if (argv[1] === 'run-list' && st.runs) process.stdout.write(JSON.stringify({ ok: true, result: { runs: st.runs } }) + '\\n')
else if (argv[1] === 'run-show' && st.runs && !st.lookup_error) {
  const shown = st.runs.find(row => row.id === argv[argv.indexOf('--id') + 1])
  if (shown) process.stdout.write(JSON.stringify({ ok: true, result: { run: shown } }))
  else {
    process.stdout.write(JSON.stringify({ ok: false, error: { code: 'run_not_found' } }))
    process.exitCode = 1
  }
}
else if (argv[0] === 'terminal' && argv[1] === 'list' && st.terminals) process.stdout.write(JSON.stringify({ ok: true, result: { terminals: st.terminals } }) + '\\n')
else { process.stdout.write(JSON.stringify({ ok: false, error: { code: 'runtime_unavailable', message: 'offline' } }) + '\\n'); process.exitCode = 1 }
`

type Json = Record<string, unknown>

let tmp: string
let repo: string
let env: Record<string, string | undefined>

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "orch-status-")))
  repo = join(tmp, "repo")
  mkdirSync(join(repo, ".git"), { recursive: true })
  writeFileSync(join(tmp, "orca"), FAKE_ORCA)
  // 넘김 장부는 머신 폴더에 있다. 이 맥의 실제 장부를 읽지 않게 임시 폴더로 돌린다
  env = { ORCA: join(tmp, "orca"), FAKE_DIR: tmp, ORCH_MACHINE_DIR: join(tmp, "machine"), ORCA_TERMINAL_HANDLE: undefined, PS: undefined, CLAUDE_CONFIG_DIR: undefined }
  for (const key of ["ORCH_DIR", "NODE_OPTIONS", "ORCH_OUTPUT", "ORCH_SCRIPTS_DIR"]) env[key] = undefined
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function write(rel: string, body: unknown): void {
  const target = join(repo, rel)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, typeof body === "string" ? body : JSON.stringify(body))
}

// 수정 시각이 minutes 분 전인 파일 하나를 둔 워크트리 폴더. 기본은 이 저장소 아래(<repo>/worktrees/<name>)다
function worktree(name: string, minutes: number, root = join(repo, "worktrees")): string {
  const path = join(root, name)
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, "a.txt"), "x")
  const sec = (Date.now() - minutes * 60_000) / 1000
  utimesSync(join(path, "a.txt"), sec, sec)
  return path
}

function row(dispatch: string, path: string): Json {
  return {
    dispatchId: dispatch,
    taskId: `task_${dispatch}`,
    dispatchStatus: "running",
    workerState: "working",
    agentTerminalHandle: `term_${dispatch}`,
    resource: { worktreeId: `repo::${path}`, ownershipState: "owned" },
  }
}

// 살아 있는 루프(pid 는 이 테스트 프로세스)와 등록 Run 둘, 보드(doing 둘, decide 하나)
function scene(): void {
  const now = new Date().toISOString()
  write(".orch/state/loop.json", { pid: process.pid, run: "r1", repo, tick_sec: 300, started_at: now, alive_at: now, last_tick: now, ticks: 1, errors: {}, runs: ["r1", "r2"] })
  for (const run of ["r1", "r2"]) write(`.orch/state/loop-runs/${run}.json`, { run, specs_dir: null, registered_at: now, coordinator_terminal: null })
  write(".orch/board.json", {
    items: [
      { id: "a", status: "doing" },
      { id: "b", status: "doing" },
      { id: "c", status: "decide" },
      { id: "d", status: "done" },
    ],
  })
  writeFileSync(
    join(tmp, "orca.json"),
    JSON.stringify({
      workers_by_run: { r1: [row("d1", worktree("wt-old", 45)), row("d2", worktree("wt-new", 2))], r2: [] },
      runs: [
        { id: "r1", coordinator_handle: "term_c1" },
        { id: "r2", coordinator_handle: "term_c2" },
      ],
      terminals: [
        { handle: "term_c1", agentIdentity: "claude", connected: true },
        { handle: "term_c2", connected: true },
      ],
    }),
  )
}

// 가짜 orca 와 가짜 ps(env.PS)는 평가하고, 저장소 위치를 묻는 git 은 가짜가 답한다. 다른 명령은 거절한다
function runner(argv: string[], opts: RunOptions, refuse: Runner) {
  if (argv[0] === env.ORCA || (env.PS && argv[0] === env.PS)) return evalNodeBin(argv, { cwd: opts.cwd, input: opts.input })
  return repoGit(refuse)(argv, opts)
}

async function status(args: string[] = [], extra: Record<string, string | undefined> = {}) {
  // 보드 기본 위치를 찾는 git(modules/work-board/path.ts)도 같은 저장소로 답해 사용자의 홈 보드를 읽지 않게 한다
  const done = await inProcess(
    () =>
      withGitTop(
        (cwd) => repoTop(cwd) ?? "",
        () => main(["--repo", repo, ...args]),
      ),
    { env: { ...env, ...extra }, cwd: tmp, runner },
  )
  // lines 는 `다음:` 안내를 뗀 앞부분이다. 판정 낱말과 자리가 전과 같은지 본다
  return {
    code: done.code,
    lines: done.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => splitNext(line).head),
    stdout: done.stdout,
    stderr: done.stderr,
  }
}

// 저장소 안 파일의 경로와 수정 시각. 읽기만 하는지 본다
function snapshot(): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === ".git") continue
      const full = join(dir, name)
      const st = statSync(full)
      if (st.isDirectory()) walk(full)
      else out.push(`${relative(repo, full)} ${st.mtimeMs} ${readFileSync(full, "utf8").length}`)
    }
  }
  walk(repo)
  return out.sort()
}

describe("orch status", () => {
  test("루프, 등록된 Run 마다의 worker, 보드, 멈춘 worker 를 한 번에 내고 아무것도 쓰지 않는다", async () => {
    scene()
    const before = snapshot()
    const r = await status()
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.lines[0], new RegExp(`^LOOP-ALIVE ${process.pid} runs=r1,r2 last_tick=\\S+ bundle=-$`))
    assert.deepEqual(r.lines.slice(1), ["MAIN r1 terminal=term_c1", "RUN r1 workers=2 stalled=1", "RUN r2 workers=0 stalled=0", "BOARD doing=2 decide=1", "STALLED\td1\tidle\t45\twt-old\tr1"])
    assert.deepEqual(snapshot(), before)
  })

  test("살아 있는 루프의 등록 터미널이 메인 터미널과 다르면 다시 띄울 명령을 한 줄로 낸다", async () => {
    scene()
    const file = ".orch/state/loop-runs/r1.json"
    const entry = JSON.parse(readFileSync(join(repo, file), "utf8"))
    write(file, { ...entry, coordinator_terminal: "term_old" })
    const r = await status()
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.lines[1], "MAIN r1 terminal=term_c1")
    assert.match(r.lines[2], /^LOOP-TERMINAL-MISMATCH r1 registered=term_old MAIN=term_c1 .*\borch(?:\.ts)? loop start --repo .* --run r1$/)

    write(file, { ...entry, coordinator_terminal: "term_c1" })
    assert.doesNotMatch((await status()).stdout, /LOOP-TERMINAL-MISMATCH/)
  })

  test("다른 인스턴스로 넘겨 두고 끝나지 않은 기능이 있으면 DISTRIBUTE 줄에 인스턴스마다의 수를 낸다. 끝난 줄은 세지 않는다", async () => {
    scene()
    const at = new Date().toISOString()
    mkdirSync(join(tmp, "machine", "distribute"), { recursive: true })
    writeFileSync(
      join(tmp, "machine", "distribute", "ledger.json"),
      JSON.stringify({
        id: "g1",
        rows: [
          { instance: "env-b", repo: "/r1", item: "a", issue: "u1", handoff: "h1", recordedAt: at },
          { instance: "env-b", repo: "/r2", item: "b", issue: "u2", handoff: "h2", recordedAt: at },
          { instance: "env-b", repo: "/r2", item: "c", issue: "u3", handoff: "h3", recordedAt: at, endedAt: at, endReason: "issue-closed" },
        ],
      }),
    )
    const r = await status()
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const line = r.lines.find((l) => l.startsWith("DISTRIBUTE "))
    assert.match(String(line), /^DISTRIBUTE env-b 2\/(\d+|\?)$/)
  })

  test("끝나지 않은 배포 뒤 할 일이 있으면 개수와 항목마다 한 줄을 낸다. 끝난 항목은 내지 않는다", async () => {
    scene()
    const item = (pr: number, extra: Json = {}) => ({
      pr,
      title: `t${pr}`,
      text: `smoke ${pr}`,
      merge_commit: "a".repeat(40),
      deploy: "success",
      added_at: "2026-11-20T00:00:00Z",
      notified_at: null,
      done_at: null,
      note: null,
      ...extra,
    })
    write(".orch/state/followups.json", { items: [item(787), item(789, { deploy: "timeout" }), item(793, { done_at: "2026-11-20T01:00:00Z" })] })
    const r = await status()
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const at = r.lines.indexOf("FOLLOWUPS open=2")
    assert.ok(at > 0, r.stdout)
    assert.deepEqual(r.lines.slice(at + 1, at + 3), ["FOLLOWUP #787 배포 확인 smoke 787", "FOLLOWUP #789 배포 확인 전(timeout) smoke 789"])
    assert.doesNotMatch(r.stdout, /#793/)
  })

  test("상태에 기록된 번들 버전을 줄 끝에 보인다", async () => {
    scene()
    const file = join(repo, ".orch/state/loop.json")
    const state = JSON.parse(readFileSync(file, "utf8"))
    writeFileSync(file, JSON.stringify({ ...state, bundle_version: "test-version" }))
    assert.match((await status()).lines[0], / bundle=test-version$/)
  })

  for (const [name, bundle, scope, expectStale] of [
    ["옛 user 번들", "5.12.0", "user", true],
    ["문자열 pid 의 옛 번들", "5.12.0", "user", true],
    ["현재 user 번들", "5.13.0", "user", false],
    ["project 행과 같은 옛 번들", "5.12.0", "project", true],
    ["개발 checkout", "checkout", "user", false],
  ] as const) {
    test(`${name}: 살아 있는 루프의 번들도 판정한다`, async () => {
      scene()
      if (name.startsWith("문자열")) {
        const state = JSON.parse(readFileSync(join(repo, ".orch", "state", "loop.json"), "utf8"))
        write(".orch/state/loop.json", { ...state, pid: String(state.pid) })
      }
      const profile = join(tmp, "Application Support", "profile")
      const bundleOf = (version: string) => join(profile, "plugins", "cache", "fos-skills", "fos-skills", version)
      const record = join(profile, "plugins", "installed_plugins.json")
      mkdirSync(dirname(record), { recursive: true })
      writeFileSync(
        record,
        JSON.stringify({ plugins: { "fos-skills@fos-skills": [{ scope: "user", installPath: bundleOf("5.13.0") }, ...(scope === "project" ? [{ scope, installPath: bundleOf(bundle) }] : [])] } }),
      )
      const script = bundle === "checkout" ? join(tmp, "repo", "skills", "orch", "scripts", "loop", "orch-loop.ts") : join(bundleOf(bundle), "skills", "orch", "scripts", "loop", "orch-loop.ts")
      const ps = join(tmp, "ps")
      writeFileSync(ps, `#!${process.execPath}\nconsole.log(${JSON.stringify(` ${process.pid} node ${script} --repo ${repo} --foreground`)})\n`)
      env.PS = ps
      env.CLAUDE_CONFIG_DIR = profile
      const r = await status()
      assert.equal(r.code, 0, r.stdout + r.stderr)
      assert.match(r.stdout, /^LOOP-ALIVE /m)
      assert.equal(r.lines.includes(`LOOP-STALE ${repo} ${process.pid} ${bundle}`), expectStale, r.stdout)
    })
  }

  test("같은 Run 이 다른 저장소의 worker 도 맡아도 이 저장소의 worker 만 센다", async () => {
    scene()
    const other = join(tmp, "other")
    mkdirSync(join(other, ".git"), { recursive: true })
    const rows = JSON.parse(readFileSync(join(tmp, "orca.json"), "utf8")) as { workers_by_run: Record<string, Json[]> }
    rows.workers_by_run.r1.push(row("d9", worktree("wt-b", 50, join(other, "worktrees"))))
    writeFileSync(join(tmp, "orca.json"), JSON.stringify(rows))
    const r = await status(["--run", "r1"])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.ok(r.lines.includes("RUN r1 workers=2 stalled=1"), r.stdout)
    assert.ok(!r.stdout.includes("d9"), r.stdout)
  })

  test("일시 중지한 worker 는 멈춤으로 세지 않고 이유와 함께 PAUSED 로 보인다", async () => {
    scene()
    const marks = join(tmp, "machine", "worker-pauses")
    mkdirSync(marks, { recursive: true })
    const mark = { dispatch: "d1", run: "r1", reason: "취약점 대응에만 집중", at: "2026-12-18T00:00:00Z" }
    writeFileSync(join(marks, `${createHash("sha256").update("d1").digest("hex")}.json`), JSON.stringify(mark))
    const r = await status()
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.ok(r.lines.includes("RUN r1 workers=2 stalled=0"), r.stdout)
    assert.ok(r.lines.includes("PAUSED\td1\t45\twt-old\tr1\t취약점 대응에만 집중"), r.stdout)
    assert.ok(!r.stdout.includes("STALLED"), r.stdout)
  })

  test("--run 을 주면 그 Run 만 본다", async () => {
    scene()
    const r = await status(["--run", "r2"])
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(
      r.lines.filter((l) => l.startsWith("RUN ")),
      ["RUN r2 workers=0 stalled=0"],
    )
    assert.ok(!r.stdout.includes("STALLED"), r.stdout)
  })

  test("루프가 없으면 LOOP-DEAD, Run 이 없으면 Run 줄 없이 보드만 낸다", async () => {
    const r = await status()
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(r.lines, [`LOOP-DEAD ${repo} 없음`, "MAIN-NONE stale=-", "BOARD doing=0 decide=0"])
  })

  test("계정 전환으로 메인 터미널이 바뀌어 MAIN-NONE 이면 이 터미널을 그 Run 에 다시 묶고 루프를 띄우는 명령을 낸다", async () => {
    scene()
    // 두 Run 의 코디네이터 터미널이 모두 사라졌다(옛 식별값)
    const file = join(tmp, "orca.json")
    const state = JSON.parse(readFileSync(file, "utf8"))
    state.terminals = []
    writeFileSync(file, JSON.stringify(state))
    const lines = (await status([], { ORCA_TERMINAL_HANDLE: "term_new" })).lines
    const at = lines.indexOf("MAIN-NONE stale=r1,r2")
    assert.ok(at >= 0, lines.join("\n"))
    assert.match(lines[at + 1], new RegExp(`^MAIN-REBIND r1 orca orchestration run-use --id r1 --from term_new && \\S+ loop start --repo ${repo}$`))
    // 터미널 식별값을 모르면 --from 없이 낸다
    const unknown = await status([], { ORCA_TERMINAL_HANDLE: undefined })
    assert.match(unknown.stdout, new RegExp(`^MAIN-REBIND r1 orca orchestration run-use --id r1 && \\S+ loop start --repo ${repo}$`, "m"))
  })

  test("등록된 Run 이 없는 MAIN-NONE 에는 다시 묶을 Run 이 없어 MAIN-REBIND 를 내지 않는다", async () => {
    const done = await status([], { ORCA_TERMINAL_HANDLE: "term_new" })
    assert.match(done.stdout, /^MAIN-NONE stale=-\. 다음: .*orch loop start/m)
    assert.doesNotMatch(done.stdout, /MAIN-REBIND/)
  })

  test("메인 Run 이 사라지면 새 Run 안내를 내고 Orca 조회가 실패하면 기존 안내에 확인 실패를 덧붙인다", async () => {
    scene()
    const file = join(tmp, "orca.json")
    const state = JSON.parse(readFileSync(file, "utf8"))
    state.terminals = []
    state.runs = []
    writeFileSync(file, JSON.stringify(state))
    const missing = await status([])
    assert.match(missing.lines.join("\n"), /^MAIN-REBIND r1 orca orchestration run-create --objective .* 메인.* && .* loop start --repo /m)
    assert.doesNotMatch(missing.lines.join("\n"), /run-use/)
    state.lookup_error = true
    writeFileSync(file, JSON.stringify(state))
    const offline = await status([])
    assert.match(offline.lines.join("\n"), /^MAIN-REBIND r1 orca orchestration run-use --id r1 .*loop start --repo /m)
    assert.ok(offline.lines.includes("RUN-LOOKUP-UNKNOWN Orca 에서 Run 이 있는지 확인하지 못했다."))
  })

  test("worker 목록을 읽지 못한 Run 은 SKIP-WORKERS 이고 1 이다", async () => {
    scene()
    const r = await status(["--run", "gone"])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /^SKIP-WORKERS gone /m)
  })

  test("살아 있는 행에 필수 키가 없으면 worker 0 으로 내지 않고 SKIP-WORKERS 와 1 이다", async () => {
    scene()
    const file = join(tmp, "orca.json")
    const state = JSON.parse(readFileSync(file, "utf8"))
    delete state.workers_by_run.r1[0].resource
    writeFileSync(file, JSON.stringify(state))
    const r = await status()
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /^SKIP-WORKERS r1 /m)
    assert.doesNotMatch(r.stdout, /^RUN r1 /m)
  })

  test("깨진 배포 뒤 할 일 파일은 옮기지 않고, 부를 때마다 SKIP-FOLLOWUPS 와 1 이다", async () => {
    scene()
    write(".orch/state/followups.json", '{ "items": [ {"pr": 787,')
    const before = snapshot()
    for (let i = 0; i < 2; i++) {
      const r = await status()
      assert.equal(r.code, 1, r.stdout)
      assert.match(r.stdout, /^SKIP-FOLLOWUPS /m)
    }
    assert.deepEqual(snapshot(), before)
  })

  test("옮겨 둔 깨진 파일이 남아 있어도 지금 읽을 수 있는 배포 뒤 할 일은 낸다", async () => {
    scene()
    const item = { pr: 787, title: "t", text: "smoke", merge_commit: "a".repeat(40), deploy: "success", added_at: "2026-11-20T00:00:00Z", notified_at: null, done_at: null, note: null }
    write(".orch/state/followups.json", { items: [item] })
    write(".orch/state/followups.json.broken-1", "{")
    const r = await status()
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /^SKIP-FOLLOWUPS .*broken-1/m)
    assert.ok(r.lines.includes("FOLLOWUPS open=1"), r.stdout)
    assert.match(r.stdout, /^FOLLOWUP #787 /m)
  })

  test("받은 요청 기록을 읽지 못하면 이유를 stderr 에 내고 1 이다", async () => {
    scene()
    write(".orch/state/requests/R7.json", "{")
    const r = await status()
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stderr, /orch-status: 받은 요청을 읽지 못했다: .*R7\.json/)
    assert.match(r.stdout, /^BOARD /m)
  })

  test("들고 있는 알림 기록이 깨져도 나머지 줄을 내고 1 이다", async () => {
    scene()
    write(".orch/state/notice-digest/r1.json", { sent_at: new Date().toISOString(), items: [{ kind: "LOOP-UPDATED", text: "x" }], streaks: {} })
    const r = await status()
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stderr, /orch-status: r1 의 들고 있는 알림을 읽지 못했다: /)
    assert.match(r.stdout, /^BOARD doing=2 decide=1$/m)
    assert.match(r.stdout, /^STALLED\td1/m)
  })

  test("없는 폴더인 --repo 는 일 없는 저장소로 내지 않고 2 다", async () => {
    for (const given of [join(tmp, "nope"), "acme/app"]) {
      const r = await status(["--repo", given])
      assert.equal(r.code, 2, r.stdout)
      assert.equal(r.stdout, "")
      assert.match(r.stderr, /--repo 가 디렉터리가 아니다/)
    }
  })

  test("맡은 worker 가 다른 Run 에 살아 있으면 멈춘 단계로 내지 않고, 그 Run 을 읽지 못하면 SKIP-STAGES 다", async () => {
    scene()
    const path = worktree("wt-a", 60)
    write(".orch/board.json", { items: [{ id: "a", status: "doing", worktree: "wt-a", details: [{ text: "1. 구현", done: false }] }] })
    const file = join(tmp, "orca.json")
    const state = JSON.parse(readFileSync(file, "utf8"))
    state.workers_by_run = { r1: [], r2: [] }
    writeFileSync(file, JSON.stringify(state))
    assert.match((await status()).stdout, /^STAGE\ta/m)
    state.workers_by_run.r2 = [row("d5", path)]
    writeFileSync(file, JSON.stringify(state))
    const other = await status(["--run", "r1"])
    assert.equal(other.code, 0, other.stdout + other.stderr)
    assert.doesNotMatch(other.stdout, /^(STAGE|RUN r2)\b/m)
    delete state.workers_by_run.r2
    writeFileSync(file, JSON.stringify(state))
    for (const args of [[], ["--run", "r1"]]) {
      const unread = await status(args)
      assert.equal(unread.code, 1, unread.stdout)
      assert.doesNotMatch(unread.stdout, /^STAGE\b/m)
      assert.match(unread.stdout, /^SKIP-STAGES r2 /m)
    }
  })

  test("등록 파일을 읽지 못한 Run 이 있으면 멈춘 단계를 단정하지 않고 SKIP-STAGES 다", async () => {
    scene()
    worktree("wt-a", 60)
    write(".orch/board.json", { items: [{ id: "a", status: "doing", worktree: "wt-a", details: [{ text: "1. 구현", done: false }] }] })
    write(".orch/state/loop-runs/r2.json", "{")
    const r = await status()
    assert.equal(r.code, 1, r.stdout)
    assert.doesNotMatch(r.stdout, /^STAGE\b/m)
    assert.match(r.stdout, /^SKIP-STAGES .*r2\.json/m)
  })

  test("등록 파일이 깨졌으면 멈춘 단계가 없어도 이유를 stderr 에 내고 1 이다", async () => {
    scene()
    write(".orch/state/loop-runs/r2.json", "{")
    const r = await status()
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stderr, /orch-status: Run 등록 파일을 읽지 못했다: .*r2\.json/)
    assert.match(r.stdout, /^RUN r1 /m)
  })

  test("진입점의 orch status 는 작업 폴더 저장소를 채우고 Run 은 채우지 않는다", async () => {
    // 채운 --repo 로 Run 마다의 줄을 내는 것은 위의 테스트들이 main 으로 본다
    const r = await throughEntry((start) => orch(["status"], start), repo, repoRunner)
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.started.length, 1, r.stderr)
    assert.equal(r.started[0].script, "status/orch-status.ts")
    assert.deepEqual(r.started[0].args, ["--repo", repo])
  })
})

test("status 는 옛 Run 에 남은 worker 의 마지막 보고를 읽기만 한다", async () => {
  scene()
  const path = join(repo, "worktrees", "old-run")
  write(".orch/state/takeover.json", { from: ["r_old"], workers: { r_old: [{ dispatch: "d_old", worktree: path }] } })
  const file = join(tmp, "orca.json")
  const state = JSON.parse(readFileSync(file, "utf8"))
  state.workers_by_run.r_old = []
  state.inboxes = { "run:r_old": [{ type: "status", dispatch_id: "d_old", body: "준비됨 #42" }] }
  writeFileSync(file, JSON.stringify(state))
  const before = snapshot()
  const result = await status()
  assert.equal(result.code, 0, result.stderr)
  assert.ok(result.lines.includes(`OLD-RUN-WORKER run=r_old dispatch=d_old worktree=${JSON.stringify(path)} 마지막 보고=status 준비됨 #42`), result.stdout)
  assert.deepEqual(snapshot(), before)
})

test("클라우드에서 끝나지 않은 작업의 시작 시각과 세션 주소를 보이고, 끝난 작업은 보이지 않는다", async () => {
  scene()
  const before = await status()
  const put = (...rows: CloudRecord[]) => write(".orch/state/cloud-sessions.json", rows)
  put(cloudRow("a", repo, { state: "running", url: "https://claude.ai/code/session_TEST" }), cloudRow("b", repo, { state: "ended" }))
  const got = await status()
  assert.deepEqual(
    got.lines.filter((line) => line.startsWith("CLOUD")),
    ["CLOUD a running 시작 2027-01-15T08:00:00.000Z 주소 https://claude.ai/code/session_TEST PR - 실제 모델 모름 a 작업"],
  )
  assert.equal(before.lines.filter((line) => line.includes("CLOUD")).length, 0, "기록이 없으면 줄도 없다")
  write(".orch/state/cloud-sessions.json", "[{")
  const broken = await status()
  assert.equal(broken.code, 1)
  assert.ok(broken.lines.some((line) => line.startsWith("SKIP-CLOUD ")))
})
