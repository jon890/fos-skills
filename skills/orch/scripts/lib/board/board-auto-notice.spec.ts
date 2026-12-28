// 자동 반영 알림(lib/board/board-auto-notice.ts)을 임시 저장소의 보드와 가짜 전송으로 본다.
// 저장소는 `.git` 폴더 하나로 두고, 주 checkout 을 묻는 git 은 repoGit 이 답한다(프로세스를 띄우지 않는다)
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { withRun, type Runner } from "../proc.ts"
import { withGitExec } from "../../../../../modules/kit/git-exec.ts"
import { autoNoticeLine, notifyAuto as realNotifyAuto, type AutoRecord } from "./board-auto-notice.ts"

const refuse: Runner = (argv) => {
  throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
}

const answer = repoGit(refuse)

// lib/proc 의 run 과 modules/kit/git-exec 의 gitExec 둘 다 같은 가짜로 답한다
const notifyAuto = (...args: Parameters<typeof realNotifyAuto>) =>
  withGitExec(
    (gitArgs, opts) => answer(["git", ...gitArgs], { cwd: opts.cwd }),
    () => withRun(answer, () => realNotifyAuto(...args)),
  )

let root: string
let repo: string
let board: string
const saved: Record<string, string | undefined> = {}
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "board-auto-notice-")))
  repo = join(root, "repo")
  mkdirSync(join(repo, ".orch"), { recursive: true })
  mkdirSync(join(repo, ".git"))
  board = join(repo, ".orch", "board.json")
  for (const key of ["ORCH_DIR", "ORCH_MACHINE_DIR"]) saved[key] = process.env[key]
  Object.assign(process.env, { ORCH_DIR: join(repo, ".orch"), ORCH_MACHINE_DIR: join(root, "machine") })
})
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(root, { recursive: true, force: true })
})

const record = (at: string, pr = "77"): AutoRecord => ({
  kind: "merge",
  pr,
  at,
  before: { lines: { "1": { text: "1. 기능 technical-design", done: false }, "2": null }, fields: { "merged-pr": null } },
  after: { lines: { "1": { text: "1. 기능 technical-design", done: true }, "2": { text: "2. [ask] 기능 implementation 1/1", done: false } }, fields: { "merged-pr": 77 } },
})

const write = (...items: Record<string, unknown>[]) => writeFileSync(board, JSON.stringify({ items }))

function recorder() {
  const sent: { kind: string; pr: number | null; text: string; run: string | null; now: boolean }[] = []
  return {
    sent,
    send: (kind: string, pr: number | null, text: string, run: string | null, now: boolean) => {
      sent.push({ kind, pr, text, run, now })
    },
  }
}

test("알림 줄은 끝낸 단계, 더한 단계, 되돌릴 명령을 담는다", () => {
  assert.equal(autoNoticeLine("a", record("t1")), "BOARD-AUTO a merge PR #77 1. 기능 technical-design -> 2. [ask] 기능 implementation 1/1, 되돌리기: orch board undo a")
  assert.equal(
    autoNoticeLine("b", { kind: "merge", pr: "5", at: "t", before: { lines: {}, fields: { status: "doing" } }, after: { lines: {}, fields: { status: "wait" } } }),
    "BOARD-AUTO b merge PR #5 - -> -, 되돌리기: orch board undo b",
  )
})

test("새 기록마다 주 Run 에 한 번 알리고, 기록의 시각이 바뀌면 다시 알린다", () => {
  write({ id: "a", status: "doing", "auto-undo": record("t1") }, { id: "plain", status: "doing" })
  const r = recorder()
  assert.deepEqual(notifyAuto(repo, board, "run-1", r.send), ["a"])
  assert.deepEqual(notifyAuto(repo, board, "run-1", r.send), [])
  assert.equal(r.sent.length, 1)
  assert.deepEqual(r.sent[0], { kind: "BOARD-AUTO", pr: 77, text: autoNoticeLine("a", record("t1")), run: "run-1", now: false })
  write({ id: "a", status: "doing", "auto-undo": record("t2", "78") })
  assert.deepEqual(notifyAuto(repo, board, "run-1", r.send), ["a"])
  assert.equal(r.sent.length, 2)
  // 같은 초(at 이 같음)에 다른 PR 의 반영이 와도 다시 알린다
  write({ id: "a", status: "doing", "auto-undo": record("t2", "79") })
  assert.deepEqual(notifyAuto(repo, board, "run-1", r.send), ["a"])
  assert.equal(r.sent.length, 3)
})

test("머지 알림은 대기를 푼 일과 같은 PR 을 언급한 후속 작업마다 완료 명령을 적는다", () => {
  const before = { text: "2. [wait: PR #77 머지] 설치 확인", done: false }
  const after = { text: "2. 설치 확인", done: false }
  const closed = { text: "1. PR #77 머지", done: true }
  const undo = {
    kind: "merge",
    pr: "77",
    at: "t",
    before: { lines: { 1: { ...closed, done: false }, 2: before } },
    after: { lines: { 1: closed, 2: after } },
  }
  write({
    id: "a",
    status: "doing",
    "auto-undo": undo,
    details: [closed, after, "3. #77 다음 PR", "4. #770 확인", "5. 다음 (앞 사건: #77 merge)", "6. [wait: PR #8 머지] #77 관련 확인", "7. 배포 (#77 deploy)", "8. 관련 없는 일"],
  })
  const r = recorder()
  assert.deepEqual(notifyAuto(repo, board, "run-1", r.send), ["a"])
  assert.deepEqual(notifyAuto(repo, board, "run-1", r.send), [])
  assert.equal(r.sent.length, 1)
  assert.equal(r.sent[0].now, false)
  assert.match(r.sent[0].text, /남은 일.*2\. 설치 확인.*orch board step a 2 done.*3\. #77 다음 PR.*orch board step a 3 done/)
  assert.doesNotMatch(r.sent[0].text, /#770|앞 사건|관련 확인|deploy|관련 없는 일|step a 1 done/)
  assert.match(r.sent[0].text, /orch board undo a/)
})

test("머지로 단계를 끝내 항목도 닫았으면 묶지 않고 한 번만 바로 알린다", () => {
  const before = { text: "1. PR #77 머지", done: false }
  const after = { ...before, done: true }
  const undo = {
    kind: "merge",
    pr: "77",
    at: "t",
    before: { lines: { 1: before }, fields: { status: "doing" } },
    after: { lines: { 1: after }, fields: { status: "done" } },
  }
  write({ id: "a", status: "done", details: [after], "auto-undo": undo })
  const r = recorder()
  assert.deepEqual(notifyAuto(repo, board, "run-1", r.send), ["a"])
  assert.deepEqual(notifyAuto(repo, board, "run-1", r.send), [])
  assert.equal(r.sent.length, 1)
  assert.equal(r.sent[0].now, true)
  assert.match(r.sent[0].text, /BOARD-AUTO a merge PR #77 1\. PR #77 머지.*항목 완료.*orch board undo a/)
})

test("전송이 실패하면 적지 않아 다음에 다시 보낸다. Run 이 없으면 보내지 않는다", () => {
  write({ id: "a", status: "doing", "auto-undo": record("t1") })
  assert.deepEqual(
    notifyAuto(repo, board, "run-1", () => {
      throw new Error("끊김")
    }),
    [],
  )
  assert.deepEqual(notifyAuto(repo, board, null, recorder().send), [])
  const r = recorder()
  assert.deepEqual(notifyAuto(repo, board, "run-1", r.send), ["a"])
})

test("다른 저장소가 띄운 worker 의 항목은 알리지 않는다", () => {
  write({ id: "a", status: "doing", "auto-undo": record("t1"), workers: [{ role: "impl", worktree: "elsewhere", dispatch: "ctx_other", pr: 77, status: "done", at: "", endedAt: null }] })
  const r = recorder()
  assert.deepEqual(notifyAuto(repo, board, "run-1", r.send), [])
  assert.equal(r.sent.length, 0)
})

test("PR 줄의 머지 반영 알림은 머지됨이 된 줄을, 설계 머지 반영 알림은 새로 생긴 줄을 함께 적는다", () => {
  const row = (number: number, name: string, status: string) => ({
    number,
    name,
    prs: status === "계획 전" || status === "차례 전" ? [] : [{ repo: "", number: 100 + number, merged: status === "머지됨" }],
  })
  assert.equal(
    autoNoticeLine("a", {
      kind: "merge",
      pr: "101",
      at: "t",
      before: { lines: {}, fields: { "pr-row:r1": row(1, "저장", "리뷰 대기"), "pr-row:r2": row(2, "화면", "차례 전") } },
      after: { lines: {}, fields: { "pr-row:r1": row(1, "저장", "머지됨"), "pr-row:r2": row(2, "화면", "계획 전") } },
    }),
    "BOARD-AUTO a merge PR #101 PR1 저장 -> -, 되돌리기: orch board undo a",
  )
  assert.equal(
    autoNoticeLine("a", {
      kind: "merge",
      pr: "77",
      at: "t",
      before: { lines: { 2: { text: "2. 기능 technical-design", done: false } }, fields: { "pr-row:r1": null, "pr-row:r2": null } },
      after: { lines: { 2: { text: "2. 기능 technical-design", done: true } }, fields: { "pr-row:r1": row(1, "저장", "계획 전"), "pr-row:r2": row(2, "화면", "차례 전") } },
    }),
    "BOARD-AUTO a merge PR #77 2. 기능 technical-design -> PR1 저장; PR2 화면, 되돌리기: orch board undo a",
  )
})
