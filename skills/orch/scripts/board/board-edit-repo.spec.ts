// orch board 의 보드 위치(워크트리, 설정), 읽기와 삭제, 업무 칸, undo, worker-dismiss, check, pr-row 를 진입점(bin/orch.ts)의 main 으로 본다. 준비 도구는 board-edit-world.ts 에 있다.
// 프로세스를 띄우지 않는다. 워크트리는 git 대신 repo-git.ts 의 linkedWorktree 로 만들고, 저장소 위치를 묻는 git 은 그 가짜가 답한다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { main as markBoard } from "../../../../extensions/work-board/bin/board.ts"
import { main as entry } from "../../bin/orch.ts"
import { repo, file, save, item, config, inEntry } from "../../tests/helpers/board-edit-world.ts"
import { boardWriteSeam } from "../lib/board/board-file.ts"
import { peekFollowState } from "../lib/board/board-follow-state.ts"
import { recordUnpicked, unmatchedRecords } from "../lib/board/board-unmatched.ts"
import { nightDate } from "../lib/records/night-log.ts"
import { linkedWorktree } from "../../tests/helpers/repo-git.ts"

// 진입점을 부르는 도우미는 파일마다 둔다. scripts/test-runner/check-subcommand-tests.ts 가 같은 파일 안의 호출만 하위 명령 확인으로 센다
async function orch(args: string[], cwd = repo) {
  const result = await inEntry((start) => entry(["board", ...args], start), cwd)
  assert.deepEqual(result.spawned, [])
  return result
}

async function ok(args: string[], output: string, cwd = repo) {
  const result = await orch(args, cwd)
  assert.equal(result.code, 0, result.err)
  assert.equal(result.out, output + "\n")
  return result
}

async function refused(args: string[], reason: RegExp, code = 1) {
  const before = readFileSync(file, "utf8")
  const result = await orch(args)
  assert.equal(result.code, code, JSON.stringify(result))
  assert.equal(result.out, "")
  assert.match(result.err, reason)
  assert.equal(readFileSync(file, "utf8"), before)
}

test("보드 파일이 없거나 숫자 id 항목이어도 없는 문자열 id 는 만들지 않는다", async () => {
  const result = await orch(["set", "99", "wait"])
  assert.equal(result.code, 1, result.err)
  assert.match(result.err, /항목이 없다/)
  assert.equal(existsSync(file), false)
  save([item({ id: 99 })])
  await refused(["show", "99"], /항목이 없다/)
})
test("워크트리 기본은 주 checkout, 명시 repo 는 그 작업 트리, 상대 board 는 주 checkout 이다", async () => {
  const wt = join(repo, "worktree")
  linkedWorktree(repo, wt)
  save([item()])
  await ok(["set", "x", "wait"], "BOARD-SET x wait", wt)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "wait")
  assert.equal(existsSync(join(wt, ".orch/board.json")), false)
  save([item()], join(wt, ".orch/board.json"))
  await ok(["set", "x", "done", "--repo", wt], "BOARD-SET x done", wt)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "wait")
  save([item()], join(repo, "explicit.json"))
  await ok(["set", "x", "wait", "--board", "explicit.json"], "BOARD-SET x wait", wt)
  assert.equal(JSON.parse(readFileSync(join(repo, "explicit.json"), "utf8")).items[0].status, "wait")
  config("chosen.json")
  save([item()], join(repo, "chosen.json"))
  await ok(["set", "x", "decide"], "BOARD-SET x decide", wt)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "wait")
  assert.equal(JSON.parse(readFileSync(join(repo, "chosen.json"), "utf8")).items[0].status, "decide")
})
test("이 세션의 보드 창이 다른 저장소를 보면 쓰기 뒤 BOARD-OTHER 로 알리고, 읽기와 --board 로 고른 쓰기는 알리지 않는다", async (t) => {
  const start = join(repo, "start")
  mkdirSync(join(start, ".git"), { recursive: true })
  const keys: Record<string, string> = { ORCH_SESSION_ROOT: start, ORCH_SESSION_ROOT_ID: "s1", CLAUDE_CODE_SESSION_ID: "s1" }
  const before = Object.keys(keys).map((key) => [key, process.env[key]] as const)
  Object.assign(process.env, keys)
  t.after(() => {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  save([item()])
  const written = await ok(["set", "x", "wait"], "BOARD-SET x wait")
  assert.ok(written.err.includes(`BOARD-OTHER ${file}: 이 세션의 /board 창은 ${join(start, ".orch/board.json")} 를 봐서`), written.err)
  assert.doesNotMatch((await orch(["list"])).err, /BOARD-OTHER/)
  assert.doesNotMatch((await orch(["set", "none", "wait"])).err, /BOARD-OTHER/)
  assert.doesNotMatch((await ok(["set", "x", "doing", "--board", file], "BOARD-SET x doing")).err, /BOARD-OTHER/)
})
test("깨진 설정은 기본 보드를 쓰지 않고 명시 보드는 설정보다 앞선다", async () => {
  save([item()])
  config(42)
  await refused(["set", "x", "wait"], /finish.board/, 2)
  await ok(["set", "x", "wait", "--board", file], "BOARD-SET x wait")
  writeFileSync(join(repo, ".orch/config.json"), "{broken")
  await refused(["set", "x", "done"], /config|설정|JSON/, 2)
})

test("보드 읽기 명령은 값과 목록 및 JSON 을 출력한다", async () => {
  save([item({ branch: "feat/test", pr: 555 }), { id: "blank", status: "done", title: "" }])
  const before = readFileSync(file, "utf8")
  await ok(["get", "x", "branch"], "feat/test")
  await ok(["get", "x", "progress"], "1/2")
  assert.equal((await orch(["get", "blank", "title"])).code, 4)
  assert.equal(JSON.parse((await orch(["get", "blank", "title", "--json"])).out).value, null)
  assert.equal(JSON.parse((await orch(["get", "x", "step", "9", "--json"])).out).number, 9)
  await ok(["list", "--status", "done"], "BOARD blank done 진행률 없음")
  assert.equal(JSON.parse((await orch(["list", "--json"])).out).length, 2)
  assert.deepEqual(JSON.parse((await orch(["show", "x", "--json"])).out).unmatched, [])
  for (const args of [
    ["get", "x", "foo"],
    ["get", "x", "step"],
    ["list", "extra"],
    ["set", "x", "done", "--json"],
  ])
    await refused(args, /사용법/, 2)
  assert.equal(readFileSync(file, "utf8"), before)
})

test("보드 삭제는 끝난 항목만 지우고 강제 삭제와 사본을 지원한다", async () => {
  save([item(), { id: "done", status: "done" }, { id: 99, status: "done" }])
  const before = readFileSync(file, "utf8")
  await refused(["del", "x"], /지금 doing.*--force/)
  await refused(["del", ""], /id 가 필요하다/)
  await ok(["del", "--done"], "BOARD-DEL done\nBOARD-DEL 99")
  assert.equal(readFileSync(`${file}.bak`, "utf8"), before)
  await ok(["del", "--done"], "BOARD-NONE")
  await ok(["del", "x", "--force"], "BOARD-DEL x")
  for (const args of [["del"], ["del", "x", "--done"], ["del", "--done", "--force"], ["del", "x", "--json"]]) await refused(args, /사용법/, 2)
})

test("끝난 항목 비우기는 오늘 아침 정리가 닫은 항목을 남기고 알리며, 어제 닫은 항목과 되돌린 항목은 지운다", async () => {
  const done = (id: string) => ({ id, title: id, status: "done" })
  const group = (id: string, state = "done") => ({ kind: "close", state, reason: "단계를 모두 끝냈다", before: [], after: done(id) })
  const state = (date: string) => {
    mkdirSync(join(repo, ".orch/state"), { recursive: true })
    writeFileSync(join(repo, ".orch/state/board-tidy.json"), JSON.stringify({ date, finished: true, groups: [group("closed"), group("undone", "undone")] }))
  }
  const ids = () => (JSON.parse(readFileSync(file, "utf8")).items as { id: string }[]).map((row) => row.id)
  save([done("closed"), done("undone"), done("old")])
  state(nightDate(new Date()))
  const result = await orch(["del", "--done"])
  assert.equal(result.code, 0, result.err)
  assert.match(result.err, /내일까지 남긴다: closed/)
  assert.deepEqual(ids(), ["closed"])
  writeFileSync(join(repo, ".orch/state/board-tidy.json"), "{")
  await refused(["del", "--done"], /확인하지 못해 지우지 않았다/)
  state("2026-01-01")
  assert.equal((await orch(["del", "--done"])).code, 0)
  assert.deepEqual(ids(), [])
})

test("board tidy 와 tidy undo 는 진입점에서 정리 스크립트로 간다", async () => {
  const run = (args: string[]) => inEntry((start) => entry(["board", ...args], start))
  const tidy = await run(["tidy"])
  assert.equal(tidy.code, 0, tidy.err)
  assert.match(tidy.out, /보드가 없어 건너뛴다/)
  save([item()])
  const undo = await run(["tidy", "undo"])
  assert.equal(undo.code, 0, undo.err)
  assert.match(undo.out, /되돌릴 것이 없다/)
  assert.equal((await run(["tidy", "pick"])).code, 2)
})

test("board audit 은 진입점에서 조사 스크립트로 가고, 읽기만 하면 메인을 묻지 않는다", async () => {
  const run = (args: string[]) => inEntry((start) => entry(["board", ...args], start))
  save([item()])
  const before = readFileSync(file, "utf8")
  const audit = await run(["audit"])
  assert.equal(audit.code, 0, audit.err)
  assert.match(audit.out, /^BOARD-AUDIT /)
  assert.equal(readFileSync(file, "utf8"), before)
  assert.equal((await run(["audit", "extra"])).code, 2)
})

test("상태 없이 업무 칸을 넣고 고치고 지운다", async () => {
  save([item({ status: "wait" })])
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ board: { task: { adapter: "dooray", web_url: "https://x.dooray.com", project: "P" } } }))
  const row = () => JSON.parse(readFileSync(file, "utf8")).items[0]
  await ok(["set", "x", "--task-ref", "458"], "BOARD-SET x wait")
  assert.equal(row()["task-ref"], "P/458")
  await ok(["set", "x", "--task", "https://x/1"], "BOARD-SET x wait")
  assert.equal(row().task, "https://x/1")
  await ok(["set", "x", "--task", ""], "BOARD-SET x wait")
  assert.equal(row().task, undefined)
  assert.equal(row()["task-ref"], "P/458")
  await ok(["set", "x", "done", "--task", "https://x/2", "--task-ref", "X/2"], "BOARD-SET x done")
  await refused(["set", "missing", "--task", "https://x/1"], /항목이 없다/)
  await refused(["set", "x", "--task", "ftp://x"], /http/)
  await refused(["show", "x", "--task-ref", "1"], /사용법/, 2)
  writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ board: { task: {} } }))
  await refused(["set", "x", "--task-ref", "1"], /board.task/, 2)
})

test("orch board undo 는 마지막 자동 반영을 되돌리고, 되돌릴 것이 없으면 이유와 함께 1 로 끝낸다", async () => {
  save([
    {
      id: "x",
      status: "doing",
      title: "작업",
      pr: 5,
      details: [
        { text: "1. 구현", done: false },
        { text: "2. 확인", done: false },
      ],
    },
  ])
  // 자동 반영은 보드 확장(work-board)의 board.ts 가 쓴다. 그 main 을 함수로 불러 기록을 남긴다
  const errors: string[] = []
  const marked = markBoard(["step", "x", "1", "--auto", "merge:5", "--file", file], { stdout: () => {}, stderr: (text) => errors.push(text), env: {}, cwd: repo })
  assert.equal(marked, 0, errors.join(""))
  await ok(["undo", "x"], "BOARD-UNDO x merge PR #5")
  const saved = JSON.parse(readFileSync(file, "utf8")).items[0]
  assert.equal(saved.details[0].done, false)
  assert.deepEqual(saved["auto-undone"], ["5"])
  const refused = await orch(["undo", "x"])
  assert.equal(refused.code, 1)
  assert.match(refused.out, /^BOARD-UNDO-REFUSED x: 되돌릴 자동 반영이 없다/)

  // 줄을 고쳐 끝난 뒤 새로 적은 칸은 지금 값으로 두고 줄 끝에 적는다
  const line = (number: number, prs: unknown[]) => ({ id: `r${number}`, number, name: `줄 ${number}`, requirements: [], after: [], prs, status: "계획 전" })
  save([{ id: "y", status: "doing", title: "작업", worktree: "w", pr: 5, "merged-pr": 6, "pr-rows": [line(1, [{ repo: "", number: 5 }]), line(2, [])] }])
  const mark = (...args: string[]) => assert.equal(markBoard([...args, "--file", file], { stdout: () => {}, stderr: (text) => errors.push(text), env: {}, cwd: repo }), 0, errors.join(""))
  mark("pr-row-merge", "y", "--pr", "5", "--auto", "merge:5")
  mark("pr-row", "y", "2", "--move", "6")
  mark("set", "y", "--worktree", "w2")
  await ok(["undo", "y"], "BOARD-UNDO y merge PR #5 (지금 값으로 둔 칸: worktree)")
})
test("orch board worker-dismiss 는 끊김 줄만 끝남으로 접고, 끊김이 아닌 줄과 없는 줄, dispatch 없는 줄, 보고로 세어지는 줄은 거절한다", async () => {
  const row = (worktree: string, dispatch: string | null, status: string) => ({
    role: "impl",
    dispatch,
    worktree,
    branch: "feat/a",
    pr: null,
    status,
    at: "2026-11-23T10:00:00+09:00",
    endedAt: status === "working" ? null : "2026-11-23T11:00:00+09:00",
  })
  save([
    item({
      worktree: "w-live",
      workers: [
        row("w-lost", "d-lost", "lost"),
        row("w-nodispatch", null, "lost"),
        row("w-live", "d-live", "working"),
        row("w-done", "d-done", "done"),
        { ...row("w-feature", "d-feature", "lost"), "feature-report": "pending" },
        { ...row("w-review", "d-review", "lost"), role: "review" },
      ],
    }),
    { id: "report", status: "doing", title: "보고", details: [{ text: "1. 보고 받기(worker_done)", done: false }], workers: [row("w-report", "d-report", "lost")] },
  ])
  // dispatch 로 고르면 그 줄만 끝남이 되고, 대표 칸은 다른 작업 중 줄의 워크트리로 남는다
  await ok(["worker-dismiss", "x", "d-lost"], "BOARD-DISMISS x w-lost d-lost")
  const saved = JSON.parse(readFileSync(file, "utf8")).items[0]
  assert.deepEqual(
    saved.workers.map((r: { worktree: string; status: string }) => [r.worktree, r.status]),
    [
      ["w-lost", "done"],
      ["w-nodispatch", "lost"],
      ["w-live", "working"],
      ["w-done", "done"],
      ["w-feature", "lost"],
      ["w-review", "lost"],
    ],
  )
  assert.equal(saved.worktree, "w-live")
  assert.equal(saved.status, "doing")
  const before = readFileSync(file, "utf8")
  for (const [args, reason] of [
    [["worker-dismiss", "x", "d-live"], /^BOARD-DISMISS-REFUSED x: w-live 줄은 끊김이 아니다\(working\)/],
    [["worker-dismiss", "x", "w-done"], /^BOARD-DISMISS-REFUSED x: w-done 줄은 끊김이 아니다\(done\)/],
    // dispatch 가 없는 줄은 접으면 보드 명령이 배정 시각을 덮어 최신 담당 줄로 보이므로 거절한다
    [["worker-dismiss", "x", "w-nodispatch"], /^BOARD-DISMISS-REFUSED x: w-nodispatch 줄에 dispatch 가 없어/],
    [["worker-dismiss", "x", "nothing"], /^BOARD-DISMISS-REFUSED x: nothing 의 worker 줄이 없다/],
    [["worker-dismiss", "none", "d-lost"], /^BOARD-DISMISS-REFUSED none: 항목이 없다/],
    [["worker-dismiss", "report", "d-report"], /^BOARD-DISMISS-REFUSED report: 접으면 보고나 리뷰 완료로 세어지는 줄이다/],
    [["worker-dismiss", "x", "w-feature"], /^BOARD-DISMISS-REFUSED x: 접으면 보고나 리뷰 완료로 세어지는 줄이다/],
    [["worker-dismiss", "x", "w-review"], /^BOARD-DISMISS-REFUSED x: 접으면 보고나 리뷰 완료로 세어지는 줄이다/],
  ] as const) {
    const result = await orch([...args])
    assert.equal(result.code, 1, JSON.stringify(result))
    assert.match(result.out, reason)
  }
  assert.equal(readFileSync(file, "utf8"), before)
  for (const args of [
    ["worker-dismiss", "x"],
    ["worker-dismiss", "x", "d-lost", "extra"],
    ["worker-dismiss", "x", "d-lost", "--json"],
  ])
    await refused(args, /사용법/, 2)
})

test("orch board worker-dismiss 는 작업 중 줄이 없어도 항목의 대표 워크트리와 브랜치를 옛 줄로 바꾸지 않는다", async () => {
  save([
    item({
      worktree: "current",
      branch: "feat/current",
      workers: [
        { role: "impl", dispatch: "d-old", worktree: "old", branch: "feat/old", pr: null, status: "lost", at: "2026-11-23T10:00:00+09:00", endedAt: "2026-11-23T11:00:00+09:00" },
        { role: "impl", dispatch: "d-current", worktree: "current", branch: "feat/current", pr: null, status: "done", at: "2026-12-01T10:00:00+09:00", endedAt: "2026-12-01T11:00:00+09:00" },
      ],
    }),
  ])
  await ok(["worker-dismiss", "x", "d-old"], "BOARD-DISMISS x old d-old")
  const saved = JSON.parse(readFileSync(file, "utf8")).items[0]
  assert.equal(saved.worktree, "current")
  assert.equal(saved.branch, "feat/current")
  assert.equal(saved.workers[0].status, "done")
  assert.equal(saved.workers[0].at, "2026-11-23T10:00:00+09:00")
})

test("orch board check 는 배포 뒤 확인을 붙이고 show 와 list --full 에 보이며, 루프가 돌리지 않을 명령은 경고하고 저장한다", async () => {
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ worker: { readonly_tools: ["curl"] } }))
  save([
    item({
      details: [
        { text: "1. 구현", done: true },
        { text: "2. [wait] 배포 뒤 확인", done: false },
      ],
    }),
  ])
  const attached = await orch(["check", "x", "2", "--command", "gh pr view 12 --json state", "--expect", "MERGED", "--pr", "12"])
  assert.equal(attached.code, 0, attached.err)
  assert.equal(attached.out, "BOARD-CHECK x 2 PR #12\n")
  assert.doesNotMatch(attached.err, /CHECK-WARN/)
  await ok(["show", "x"], "BOARD x doing 1/2\n2. [wait] 배포 뒤 확인  [확인: gh pr view 12 --json state → MERGED]")
  const listed = await orch(["list", "--full"])
  assert.match(listed.out, /^2\. \[wait\] 배포 뒤 확인 {2}\[확인: gh pr view 12 --json state → MERGED\]$/m)
  const warned = await orch(["check", "x", "2", "--command", "gh pr view 12 | grep MERGED", "--expect", "MERGED", "--pr", "12"])
  assert.equal(warned.code, 0, warned.err)
  assert.match(warned.err, /^CHECK-WARN x 2: 셸 연결\(파이프\)/m)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].checks[0].run, "gh pr view 12 | grep MERGED")
  const tool = await orch(["check", "x", "2", "--command", "curl -s https://example.test", "--expect", "ok", "--pr", "12"])
  assert.doesNotMatch(tool.err, /CHECK-WARN/)
  await ok(["check", "x", "2", "--clear"], "BOARD-CHECK-CLEAR x 2")
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].checks, undefined)
  for (const args of [
    ["check", "x", "2"],
    ["check", "x", "2", "--command", "gh pr view 1", "--expect", "x"],
    ["check", "x", "2", "--clear", "--pr", "1"],
    ["show", "x", "--command", "x"],
  ]) {
    assert.equal((await orch(args)).code, 2, args.join(" "))
  }
})

test("orch board pr-row 는 PR 줄의 진행 문구와 기다림을 따로 고치고 빈 글로 지우며, worker 를 그 줄에 배정한다", async () => {
  const row = (id: string, number: number | null, name: string, extra: Record<string, unknown> = {}) => ({ id, number, name, requirements: [], after: [], status: "계획 전", prs: [], ...extra })
  save([
    item({
      workers: [{ worktree: "w1", status: "working", dispatch: "d1", pr: "#31", "pr-row-lost": true }],
      "pr-rows": [
        row("r1", 1, "저장"),
        row("r2", 2, "화면", { after: ["r1"], status: "차례 전", wait: "PR1 머지" }),
        row("r9", null, "옛 줄", { was: 3, status: "리뷰 대기", open: { status: "리뷰 대기" }, prs: [{ repo: "", number: 102 }] }),
      ],
    }),
  ])
  await ok(["pr-row", "x", "1", "--progress", "토큰 저장 구현 끝"], "BOARD-PR-ROW x PR1 저장 · 토큰 저장 구현 끝")
  await ok(["pr-row", "x", "1", "--wait", "배포 뒤 확인"], "BOARD-PR-ROW x PR1 저장 · 토큰 저장 구현 끝 · 기다림: 배포 뒤 확인")
  // 한 칸만 지우면 다른 칸은 남는다
  await ok(["pr-row", "x", "1", "--progress", ""], "BOARD-PR-ROW x PR1 저장 · 계획 전 · 기다림: 배포 뒤 확인")
  await ok(["pr-row", "x", "--row-id", "r9", "--wait", "닫을지 확인"], "BOARD-PR-ROW x 옛 줄 #102 · 리뷰 대기 · 기다림: 닫을지 확인")
  // 배정하면 worker 의 PR 이 줄에 걸리고 배정이 풀렸다는 표시가 지워진다
  await ok(["pr-row", "x", "1", "--wait", "", "--assign", "w1"], "BOARD-PR-ROW x PR1 저장 #31 · 작업 중")
  const saved = JSON.parse(readFileSync(file, "utf8")).items[0]
  assert.deepEqual([saved.workers[0]["pr-row"], saved.workers[0]["pr-row-lost"]], ["r1", undefined])
  await refused(["pr-row", "x", "7", "--wait", "없는 줄"], /PR 줄/)
  // 표에서 빠진 줄의 PR 을 닫은 뒤에는 그 줄을 치운다. 표에 있는 줄은 치우지 않는다
  await refused(["pr-row", "x", "1", "--drop"], /사용법|row-id/, 2)
  await ok(["pr-row", "x", "--row-id", "r9", "--drop"], "BOARD-PR-ROW x dropped 옛 줄 #102 · 리뷰 대기 · 기다림: 닫을지 확인")
  assert.deepEqual(
    JSON.parse(readFileSync(file, "utf8")).items[0]["pr-rows"].map((one: { id: string }) => one.id),
    ["r1", "r2"],
  )
  await refused(["pr-row", "x", "1"], /사용법/, 2)
  await refused(["step", "x", "9", "done", "--wait", "다른 명령"], /사용법/, 2)
})

test("orch board pr-row --detach, --move 는 잘못 붙어 머지됨이 된 줄에서 PR 을 떼거나 다른 줄로 옮긴다", async () => {
  const row = (id: string, number: number, name: string, extra: Record<string, unknown> = {}) => ({ id, number, name, requirements: [], after: [], status: "계획 전", prs: [], ...extra })
  save([item({ "pr-rows": [row("r1", 1, "저장", { status: "머지됨", prs: [{ repo: "", number: 1682, merged: true }] }), row("r2", 2, "화면")] })])
  await ok(["pr-row", "x", "2", "--move", "1682"], "BOARD-PR-ROW x moved #1682 PR2 화면 #1682 · 머지됨")
  await ok(["pr-row", "x", "2", "--detach", "1682"], "BOARD-PR-ROW x detached #1682 PR2 화면 · 계획 전")
  await refused(["pr-row", "x", "2", "--detach", "1682"], /걸려 있지 않다/)
  await refused(["pr-row", "x", "2", "--detach", "1", "--move", "2"], /사용법|--detach/, 2)
})

test("orch board pr-row --move --merged 는 머지 반영을 놓친 PR 을 빈 줄에 머지로 걸고 항목의 pr 칸에서 merged-pr 로 옮긴다", async () => {
  // 재현: arch-config-zone 의 PR1 #1109 는 머지됐지만 반영을 놓쳐 pr 칸에 남았고 1번 줄은 PR 없이 계획 전이었다.
  // --move 만으로는 merged-pr 에 없는 PR 을 열린 PR 로 걸어 줄이 머지됨이 되지 않는다
  const row = (id: string, number: number, name: string, after: string[] = []) => ({ id, number, name, requirements: [], after, status: "계획 전", prs: [] })
  save([item({ pr: "1109, 1134", "merged-pr": "1114", "pr-rows": [row("r1", 1, "틀"), row("r2", 2, "화면", ["r1"])] })])
  // 줄을 고를 근거가 없다고 알린 기록은 show 에 보이고, 줄에 걸면 지워진다
  await inEntry(async () => (recordUnpicked(repo, "x", "1109"), 0))
  assert.match((await orch(["show", "x"])).out, /^BOARD-UNMATCHED x PR #1109: .*orch board pr-row x <번호> --move 1109 --merged/m)
  await refused(["pr-row", "x", "1", "--merged"], /사용법|--merged/, 2)
  await refused(["pr-row", "x", "1", "--detach", "1109", "--merged"], /사용법|--merged/, 2)
  await ok(["pr-row", "x", "1", "--move", "1109", "--merged"], "BOARD-PR-ROW x moved #1109 PR1 틀 #1109 · 머지됨")
  const saved = JSON.parse(readFileSync(file, "utf8")).items[0]
  assert.equal(saved.pr, 1134)
  assert.equal(saved["merged-pr"], "1114, 1109")
  assert.equal(saved["pr-rows"][1].status, "계획 전", "앞 줄이 머지돼 2번 줄의 기다림이 풀린다")
  let left: unknown = null
  await inEntry(async () => ((left = unmatchedRecords(repo)), 0))
  assert.deepEqual(left, {})
})

test("제외한 PR 은 사람이 PR 줄에 걸면 제외가 풀리고, 다른 고침으로는 풀리지 않는다", async () => {
  const row = (id: string, number: number, name: string, prs: unknown[] = []) => ({ id, number, name, requirements: [], after: [], status: "계획 전", prs })
  const workers = [{ role: "impl", worktree: "w1", status: "working", dispatch: "d1", pr: 33 }]
  save([item({ pr: "31, 32, 33", workers, "pr-rows": [row("r1", 1, "저장", [{ repo: "", number: 32 }]), row("r2", 2, "화면")] })])
  const ignored = async (): Promise<string[]> => {
    let prs: string[] = []
    await inEntry(async () => ((prs = Object.keys(peekFollowState(repo).prs.x ?? {})), 0))
    return prs
  }
  for (const pr of ["31", "32", "33"]) await ok(["ignore", "x", pr], `BOARD-IGNORE x PR #${pr}`)
  await ok(["pr-row", "x", "1", "--progress", "구현 중"], "BOARD-PR-ROW x PR1 저장 #32 · 구현 중")
  assert.deepEqual(await ignored(), ["31", "32", "33"])
  await ok(["pr-row", "x", "2", "--move", "31"], "BOARD-PR-ROW x moved #31 PR2 화면 #31 · 계획 전. PR #31 의 제외를 풀었다")
  assert.deepEqual(await ignored(), ["32", "33"])
  // 이미 그 줄에 걸린 PR 을 같은 줄에 다시 걸어도 풀린다. 제외하지 않은 PR 이면 전처럼 거절한다
  await ok(["pr-row", "x", "1", "--move", "32"], "BOARD-PR-ROW x moved #32 PR1 저장 #32 · 구현 중. PR #32 의 제외를 풀었다")
  await refused(["pr-row", "x", "1", "--move", "32"], /이미 이 줄에만 걸려 있다/)
  assert.deepEqual(await ignored(), ["33"])
  assert.match((await orch(["pr-row", "x", "2", "--assign", "w1"])).out, /PR #33 의 제외를 풀었다/)
  assert.deepEqual(await ignored(), [])
})

const ignoredOf = async (): Promise<string[]> => {
  let prs: string[] = []
  await inEntry(async () => ((prs = Object.keys(peekFollowState(repo).prs.x ?? {})), 0))
  return prs
}

test("--on 으로 단계에 직접 건 PR 은 제외가 풀리고, --on 없이 고치거나 거절된 명령으로는 풀리지 않는다", async () => {
  save([item({ details: [{ text: "1. 화면 반영", done: false }] })])
  for (const pr of ["5", "6"]) await ok(["ignore", "x", pr], `BOARD-IGNORE x PR #${pr}`)
  await ok(["step", "x", "1", "text", "1. 화면 고침"], "BOARD-STEP x 1 text")
  assert.equal((await orch(["step", "x", "9", "text", "9. 없는 단계", "--on", "5 merge"])).code, 1)
  assert.deepEqual(await ignoredOf(), ["5", "6"])
  await ok(["step", "x", "1", "text", "1. 화면 반영", "--on", "5 merge"], "BOARD-STEP x 1 text status=wait. PR #5 의 제외를 풀었다")
  assert.deepEqual(await ignoredOf(), ["6"])
  await ok(["add-step", "x", "배포 확인", "--on", "6 deploy"], "BOARD-STEP-ADD x 2. PR #6 의 제외를 풀었다")
  assert.deepEqual(await ignoredOf(), [])
})

test("제외한 PR 에 배포 뒤 확인을 붙이면 제외가 풀리고, --clear 나 거절된 명령으로는 풀리지 않는다", async () => {
  save([item({ details: ["1. 구현", "2. 배포 확인"] })])
  const check = (step: string) => ["check", "x", step, "--command", "gh pr view 12 --json state", "--expect", "MERGED", "--pr", "#12"]
  await ok(check("2"), "BOARD-CHECK x 2 PR #12")
  await ok(["ignore", "x", "12"], "BOARD-IGNORE x PR #12")
  await refused(check("9"), /단계/)
  await ok(["check", "x", "2", "--clear"], "BOARD-CHECK-CLEAR x 2")
  assert.deepEqual(await ignoredOf(), ["12"])
  await ok(check("2"), "BOARD-CHECK x 2 PR #12. PR #12 의 제외를 풀었다")
  assert.deepEqual(await ignoredOf(), [])
})

test("머지된 줄에 worker 를 배정하려다 거절되면 제외를 풀지 않고 거절로 끝난다", async () => {
  const workers = [{ role: "impl", worktree: "w1", status: "working", dispatch: "d1", pr: 33 }]
  save([item({ pr: "33", workers, "pr-rows": [{ id: "r1", number: 1, name: "저장", requirements: [], after: [], status: "머지됨", prs: [{ repo: "", number: 33, merged: true }] }] })])
  await ok(["ignore", "x", "33"], "BOARD-IGNORE x PR #33")
  await refused(["pr-row", "x", "1", "--assign", "w1"], /머지/)
  assert.deepEqual(await ignoredOf(), ["33"])
})

test("worker-dismiss 가 읽은 뒤 같은 워크트리에 새 worker 가 붙었으면 작업 중 줄을 끝남으로 바꾸지 않고 거절한다", async () => {
  const row = { role: "impl", dispatch: "d-old", worktree: "w-a", branch: "feat/a", pr: null, status: "lost", at: "2026-11-23T10:00:00+09:00", endedAt: "2026-11-23T11:00:00+09:00" }
  save([item({ worktree: "w-a", workers: [row] })])
  const relaunched = { ...row, dispatch: "d-new", status: "working", at: "2026-11-23T12:00:00+09:00", endedAt: null }
  boardWriteSeam.before = () => {
    delete boardWriteSeam.before
    save([item({ worktree: "w-a", workers: [relaunched] })])
  }
  let got
  try {
    got = await orch(["worker-dismiss", "x", "w-a"])
  } finally {
    delete boardWriteSeam.before
  }
  assert.equal(got.code, 1, JSON.stringify(got))
  assert.match(got.out, /^BOARD-DISMISS-REFUSED x: w-a 줄은 끊김이 아니다\(working\)/)
  const saved = JSON.parse(readFileSync(file, "utf8")).items[0]
  assert.deepEqual([saved.workers, saved.worktree], [[relaunched], "w-a"])
})
