// 보드 맞추기의 worker 줄(보고 단계, 끊김 줄 되살림, 다른 저장소가 띄운 줄, 리뷰 줄)을 본다. 준비 도구는 board-sync-world.ts 에 있다.
// PR 연결과 마지막 PR 판정은 board-sync-pr.spec.ts, 사건 단계와 알림은 board-sync-events.spec.ts,
// 기능 단계는 board-sync-feature.spec.ts, 사람 차례와 PR 줄은 board-sync-rows.spec.ts 가 본다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { test } from "node:test"
import { tmp, board, states, setStates, run, sync, load, step, worker, git, gitRepo, launched } from "../../tests/helpers/board-sync-world.ts"
import type { Json } from "../../tests/helpers/board-sync-world.ts"
import { commandStatus, liveDispatches } from "./board-activity.ts"
import { keptForeignPrs, main as syncBoard } from "./board-sync.ts"
import { github, withGitHub } from "../lib/github/port.ts"
import { setRecord, updateFollowState } from "../lib/board/board-follow-state.ts"
import { recordUnmatched, unmatchedRecords } from "../lib/board/board-unmatched.ts"
import { boardPath } from "../lib/board/board-file.ts"
import { registerRun } from "../lib/coordinator/loop.ts"
import { withRun } from "../lib/proc.ts"
import { repoRunner } from "../../tests/helpers/repo-git.ts"

test("동기화는 같은 번호의 로컬 PR 이 먼저 머지돼도 다른 저장소를 기다리다가 그 PR 이 머지되면 단계를 푼다", async () => {
  gitRepo()
  git(tmp, "remote", "add", "origin", "https://github.com/example/board.git")
  const text = [
    step("1. [wait: PR example/other#7 머지] 설치 확인", false),
    step("2. https://git.example.com/example/other/pull/7 머지", false),
    step("3. [wait: git.example.com/example/other#7 merge]", false),
  ]
  const item = { id: "scoped", status: "doing", pr: "7", details: text }
  writeFileSync(join(tmp, "state.json"), JSON.stringify({ 7: "MERGED" }))
  writeFileSync(board, JSON.stringify({ items: [item] }))
  const execute = (state: "OPEN" | "MERGED") =>
    run(["--board", board, "--repo", tmp], {
      command: (args) => {
        const base = github()
        return withGitHub(
          {
            ...base,
            pulls: {
              ...base.pulls,
              viewJson(n, fields, read) {
                if (!read?.repo) return base.pulls.viewJson(n, fields, read)
                assert.equal(String(n), "7")
                assert.ok(["github.com/example/other", "git.example.com/example/other"].includes(read.repo))
                assert.equal(read.host, read.repo.split("/")[0])
                assert.equal(read.hostLoginOnly, read.host === "git.example.com")
                return { ok: true, value: { state } }
              },
            },
          },
          () => syncBoard(args),
        )
      },
    })
  const opened = await execute("OPEN")
  assert.equal(opened.code, 0, opened.stderr)
  assert.deepEqual(load().scoped.details, text)
  const merged = await execute("MERGED")
  assert.equal(merged.code, 0, merged.stderr)
  assert.deepEqual(load().scoped.details, [step("1. 설치 확인", false), { ...text[1], done: true }, { ...text[2], done: true }])
})

test("동기화는 연결된 저장소의 번호를 읽고 저장소를 모르거나 인증이 실패한 단계를 그대로 둔다", async () => {
  gitRepo()
  const checkout = join(tmp, "other")
  mkdirSync(checkout)
  gitRepo(checkout)
  git(tmp, "remote", "add", "origin", "https://github.com/example/board.git")
  git(checkout, "remote", "add", "origin", "https://git.example.com/example/other.git")
  const waiting = (id: string, fields: Json, condition = "#12") => ({
    id,
    status: "wait",
    ...fields,
    details: [step(`1. [wait: PR ${condition} 머지] 결과 확인`, false)],
  })
  const items = [
    waiting("inferred", { "feature-repo": checkout }),
    waiting("unknown", { "request-to": "other", workers: [worker("impl", "other", "unregistered")] }),
    waiting("mixed", { "feature-repo": checkout, workers: [worker("impl", "here", "here")] }),
    waiting("auth", {}, "git.example.com/example/private#12"),
  ]
  launched("here")
  writeFileSync(board, JSON.stringify({ items }))
  writeFileSync(join(tmp, "state.json"), JSON.stringify({ 12: "MERGED" }))
  const got = await run(["--board", board, "--repo", tmp], {
    command: (args) => {
      const base = github()
      return withGitHub(
        {
          ...base,
          pulls: {
            ...base.pulls,
            viewJson(n, fields, read) {
              if (!read?.repo) return base.pulls.viewJson(n, fields, read)
              assert.equal(read.host, "git.example.com")
              if (read.repo.endsWith("/private")) return { ok: false, failure: { kind: "exit", code: 1, command: "gh pr view", stdout: "", stderr: "gh auth login" } }
              assert.equal(read.repo, "git.example.com/example/other")
              return { ok: true, value: { state: "MERGED" } }
            },
          },
        },
        () => syncBoard(args),
      )
    },
  })
  assert.equal(got.code, 0, got.stderr)
  assert.deepEqual(load().inferred.details, [step("1. 결과 확인", false)])
  assert.match(got.stdout, /unknown 1번 PR 저장소를 모름/)
  assert.match(got.stdout, /mixed 1번 PR 저장소를 모름/)
  assert.match(got.stdout, /auth.*조회 실패.*gh auth login/)
  for (const item of items.slice(1)) assert.deepEqual(load()[item.id].details, item.details)
})

test("저장소가 아닌 임시 폴더로 돌려도 기본 보드는 홈이 아니라 그 폴더에 있다", async () => {
  let path = ""
  await run([], {
    command: () => {
      path = boardPath(tmp)
      return 0
    },
  })
  assert.equal(path, join(tmp, ".orch/board.json"))
})

test("PR 없는 보고 단계는 담당 worker 의 완료를 받으면 끝난다", async () => {
  mkdirSync(join(tmp, "report"))
  const report = {
    id: "measure",
    status: "doing",
    worktree: "report",
    branch: "feat/a",
    details: [step("1. 보고 받기(worker_done)", false)],
    workers: [worker("impl", "report", "d1"), worker("review", "review", "d2")],
  }
  const waiting = await sync([report], ["--worker-ends", '{"d2":"done"}'])
  assert.equal(waiting.code, 0, waiting.result.stderr)
  assert.deepEqual(waiting.board.measure.details, report.details)
  const completed = await sync([report], ["--worker-ends", '{"d1":"done"}'])
  assert.equal(completed.code, 0, completed.result.stderr)
  assert.deepEqual(completed.board.measure.details, [step("1. 보고 받기(worker_done)", true)])
  assert.equal(completed.board.measure.status, "done")
})

test("worker_done 의 steps= 는 그 dispatch 의 항목 단계를 끝내고, 번호 없는 보고는 todo-steps 가 가리키는 남은 단계만 끝낸다", async () => {
  const todo = {
    id: "survey",
    status: "doing",
    details: [step("1. 회차를 돌린다", false), step("2. 결과를 비교한다", false), step("3. 보고한다", false)],
    workers: [worker("impl", "survey", "d1", { "todo-steps": "1=1,2=2,3=3" }), worker("review", "review", "d2")],
  }
  // 다른 dispatch 의 보고와 리뷰 줄의 보고는 단계를 끝내지 않는다
  const other = await sync([todo], ["--worker-steps", JSON.stringify({ d9: { steps: [1], noPr: true }, d2: { steps: [1], noPr: true } })])
  assert.equal(other.code, 0, other.result.stderr)
  assert.deepEqual(other.board.survey.details, todo.details)
  const some = await sync([todo], ["--worker-steps", JSON.stringify({ d1: { steps: [1, 2, 7], noPr: true } })])
  assert.equal(some.code, 0, some.result.stderr)
  assert.deepEqual(
    (some.board.survey.details as Json[]).map((d) => d.done),
    [true, true, false],
  )
  assert.equal(some.board.survey.status, "doing")
  assert.match(some.result.stdout, /할 일 7 의 단계가 없어 건너뛴다/)
  const all = await sync([some.board.survey], ["--worker-steps", JSON.stringify({ d1: { steps: null, noPr: true } })])
  assert.equal(all.code, 0, all.result.stderr)
  assert.deepEqual(
    (all.board.survey.details as Json[]).map((d) => d.done),
    [true, true, true],
  )
  assert.equal(all.board.survey.status, "done")
  // 맡은 단계가 보고 받기 한 줄이면 번호 없는 보고로 그 줄을 끝내고 항목을 done 으로 둔다
  const legacy = await sync([{ ...todo, details: [step("1. 보고 받기(worker_done)", false)] }], ["--worker-steps", JSON.stringify({ d1: { steps: null, noPr: true } })])
  assert.equal(legacy.code, 0, legacy.result.stderr)
  assert.equal(legacy.board.survey.status, "done")
})

test("PR 이 있는 일의 steps= 는 할 일 번호와 단계의 짝이 없어 보드 단계를 끝내지 않는다", async () => {
  // 할 일(1. 구현, 2. 테스트)과 보드 단계(1. PR 머지, 2. 사람의 운영 확인)는 번호가 같아도 다른 일이다
  const item = { id: "feat", status: "doing", stages: "merge=1", details: [step("1. PR 머지", false), step("2. 사람의 운영 확인", false)], workers: [worker("impl", "feat", "d1")] }
  const got = await sync([item], ["--worker-steps", JSON.stringify({ d1: { steps: [1, 2], noPr: false } })])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(got.board.feat.details, item.details)
  assert.equal(got.board.feat.status, "doing")
  // 번호 없는 보고는 PR 이 있는 일의 단계를 끝내지 않는다
  const none = await sync([item], ["--worker-steps", JSON.stringify({ d1: { steps: null, noPr: false } })])
  assert.equal(none.code, 0, none.result.stderr)
  assert.deepEqual(none.board.feat.details, item.details)
})

test("번호 없는 worker_done 은 사건 단계를 끝내지 않고, 짝이 없으면 일반 단계도 끝내지 않는다", async () => {
  setStates({ "7": "OPEN" })
  const item = { id: "tagged", status: "doing", details: [step("1. PR 기다림 (#7 merge)", false), step("2. [merge] 머지", false), step("3. 조사", false)], workers: [worker("impl", "tagged", "d1")] }
  const got = await sync([item], ["--worker-steps", JSON.stringify({ d1: { steps: null, noPr: true } })])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(
    (got.board.tagged.details as Json[]).map((d) => d.done),
    [false, false, false],
  )
  assert.equal(got.board.tagged.status, "doing")
  const owned = await sync([{ ...item, workers: [worker("impl", "tagged", "d1", { "todo-steps": "1=3" })] }], ["--worker-steps", JSON.stringify({ d1: { steps: null, noPr: true } })])
  assert.equal(owned.code, 0, owned.result.stderr)
  assert.deepEqual(
    (owned.board.tagged.details as Json[]).map((d) => d.done),
    [false, false, true],
  )
  assert.equal(owned.board.tagged.status, "doing")
})

test("다시 연 항목은 담당 줄의 todo-steps 로 할 일 번호를 단계 번호로 옮기고, 같은 보고가 다시 와도 결과가 같다", async () => {
  // 첫 문장이 같은 할 일 둘(2, 3 단계)도 글이 아니라 번호 짝으로 구분한다
  const item = {
    id: "again",
    status: "doing",
    details: [step("1. 결과를 비교한다", true), step("2. 결과를 비교한다", false), step("3. 결과를 비교한다", false)],
    workers: [worker("impl", "again", "d1", { "todo-steps": "1=2,2=3" })],
  }
  const first = await sync([item], ["--worker-steps", JSON.stringify({ d1: { steps: [1], noPr: true } })])
  assert.equal(first.code, 0, first.result.stderr)
  assert.deepEqual(
    (first.board.again.details as Json[]).map((d) => d.done),
    [true, true, false],
  )
  const repeat = await sync([first.board.again], ["--worker-steps", JSON.stringify({ d1: { steps: [1], noPr: true } })])
  assert.equal(repeat.code, 0, repeat.result.stderr)
  assert.deepEqual(
    (repeat.board.again.details as Json[]).map((d) => d.done),
    [true, true, false],
  )
  assert.equal(repeat.board.again.status, "doing")
  // 짝에 없는 할 일 번호는 건너뛴다
  const missing = await sync([item], ["--worker-steps", JSON.stringify({ d1: { steps: [3], noPr: true } })])
  assert.deepEqual(missing.board.again.details, item.details)
  assert.match(missing.result.stdout, /할 일 3 의 단계가 없어 건너뛴다/)
  const both = await sync([item], ["--worker-steps", JSON.stringify({ d1: { steps: [1, 2], noPr: true } })])
  assert.equal(both.code, 0, both.result.stderr)
  assert.equal(both.board.again.status, "done")
})

test("다시 연 항목에서 앞 담당자의 옛 보고는 새 담당자의 단계를 끝내지 않는다", async () => {
  const item = {
    id: "reopen",
    status: "doing",
    details: [step("1. 옛 조사", true), step("2. 새 조사", false)],
    workers: [worker("impl", "old", "d0", { status: "done", at: "2026-01-01" }), worker("follow", "reopen", "d1", { at: "2026-01-02" })],
  }
  const old = await sync([item], ["--worker-steps", JSON.stringify({ d0: { steps: null, noPr: true } })])
  assert.equal(old.code, 0, old.result.stderr)
  assert.deepEqual(old.board.reopen.details, item.details)
  assert.equal(old.board.reopen.status, "doing")
  const fresh = await sync([item], ["--worker-steps", JSON.stringify({ d0: { steps: null, noPr: true }, d1: { steps: null, noPr: true } })])
  assert.equal(fresh.code, 0, fresh.result.stderr)
  assert.deepEqual(
    (fresh.board.reopen.details as Json[]).map((d) => d.done),
    [true, false],
  )
  assert.equal(fresh.board.reopen.status, "doing")
  const owned = await sync(
    [{ ...item, workers: [item.workers[0], worker("follow", "reopen", "d1", { at: "2026-01-02", "todo-steps": "1=2" })] }],
    ["--worker-steps", JSON.stringify({ d1: { steps: null, noPr: true } })],
  )
  assert.equal(owned.code, 0, owned.result.stderr)
  assert.deepEqual(
    (owned.board.reopen.details as Json[]).map((d) => d.done),
    [true, true],
  )
  assert.equal(owned.board.reopen.status, "done")
})

test("조사만 맡은 worker 의 번호 없는 보고는 그 단계만 끝내고 항목을 doing 으로 둔다", async () => {
  const details = [1, 2, 3, 4, 5, 6, 7].map((number) => step(`${number}. 단계 ${number}`, false))
  const item = { id: "invest", status: "doing", details, workers: [worker("impl", "invest", "d1", { "todo-steps": "2=2" })] }
  const got = await sync([item], ["--worker-steps", JSON.stringify({ d1: { steps: null, noPr: true } })])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(
    (got.board.invest.details as Json[]).map((d) => d.done),
    [false, true, false, false, false, false, false],
  )
  assert.equal(got.board.invest.status, "doing")
})

test("짝이 없는 번호 없는 보고는 일반 단계를 끝내지 않고, 담당 worker 완료는 보고 받기 한 줄만 끝낸다", async () => {
  const item = { id: "plain", status: "doing", details: [step("1. 조사", false), step("2. 정리", false), step("3. 보고 받기(worker_done)", false)], workers: [worker("impl", "plain", "d1")] }
  const none = await sync([item], ["--worker-steps", JSON.stringify({ d1: { steps: null, noPr: true } })])
  assert.equal(none.code, 0, none.result.stderr)
  assert.deepEqual(
    (none.board.plain.details as Json[]).map((d) => d.done),
    [false, false, false],
  )
  assert.equal(none.board.plain.status, "doing")
  const reported = await sync([item], ["--worker-ends", '{"d1":"done"}', "--worker-steps", JSON.stringify({ d1: { steps: null, noPr: true } })])
  assert.equal(reported.code, 0, reported.result.stderr)
  assert.deepEqual(
    (reported.board.plain.details as Json[]).map((d) => d.done),
    [false, false, true],
  )
  assert.equal(reported.board.plain.status, "doing")
})

test("잘못된 --worker-steps 는 사용법 오류다", async () => {
  for (const value of ["[]", '{"d1":{"steps":[0],"noPr":true}}', '{"d1":{"steps":null}}', "x"]) {
    assert.equal((await sync([], ["--worker-steps", value])).code, 2, value)
  }
})

test("「PR 머지」 한 줄 항목은 열린 PR 의 번호를 줄에 적고 끝내지 않는다. 옛 두 줄 항목은 [pr] 단계를 끝낸다", async () => {
  setStates({ "7": "OPEN", "8": "OPEN" })
  const one = { id: "one", status: "doing", pr: 7, stages: "merge=1", details: [step("1. PR 머지", false)] }
  const two = { id: "two", status: "doing", pr: 8, stages: "pr=1,merge=2", details: [step("1. PR", false), step("2. 머지", false)] }
  const got = await sync([one, two])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(got.board.one.details, [step("1. PR #7 머지", false)])
  assert.deepEqual(got.board.two.details, [step("1. PR", true), step("2. 머지", false)])
  // 번호를 적으면 줄 규칙(본문 80자)을 넘는 줄은 그대로 두고 동기화를 멈추지 않는다
  const long = { id: "long", status: "doing", pr: 7, stages: "merge=1", details: [step(`1. PR ${"가".repeat(77)}`, false)] }
  const kept = await sync([long, two])
  assert.equal(kept.code, 0, kept.result.stderr)
  assert.deepEqual(kept.board.long.details, long.details)
  // 이미 번호가 적혀 있으면 다시 고치지 않는다
  const again = await sync([got.board.one])
  assert.equal(again.code, 0, again.result.stderr)
  assert.match(again.result.stdout, /바뀐 항목 없음/)
  assert.deepEqual(again.board.one.details, [step("1. PR #7 머지", false)])
})

test("워크트리 칸이 비워진 뒤에도 담당 worker 의 완료가 보고 단계를 끝낸다", async () => {
  gitRepo()
  launched("d0", "d1")
  const report = {
    id: "measure",
    status: "doing",
    worktree: "report",
    details: [step("1. 보고 받기(worker_done)", false)],
    workers: [worker("impl", "old", "d0", { status: "done" }), worker("follow", "report", "d1", { at: "2026-01-02" })],
  }
  const lost = await sync([report])
  assert.equal(lost.code, 0, lost.result.stderr)
  assert.ok(!lost.board.measure.worktree)
  assert.equal((lost.board.measure.workers as Json[])[1].status, "lost")

  const waiting = await sync([lost.board.measure])
  assert.equal(waiting.code, 0, waiting.result.stderr)
  assert.equal(waiting.board.measure.status, "doing")
  assert.deepEqual(waiting.board.measure.details, report.details)

  const completed = await sync([waiting.board.measure], ["--worker-revivals", '{"d1":"done"}'])
  assert.equal(completed.code, 0, completed.result.stderr)
  assert.equal((completed.board.measure.workers as Json[])[1].status, "done")
  assert.equal(completed.board.measure.status, "done")
  assert.deepEqual(completed.board.measure.details, [step("1. 보고 받기(worker_done)", true)])
})

test("이전 worker 가 먼저 복구돼도 마지막 담당자의 완료를 기다린다", async () => {
  const report = {
    id: "measure",
    status: "doing",
    details: [step("1. 보고 받기(worker_done)", false)],
    workers: [worker("impl", "old", "d0", { status: "lost" }), worker("follow", "report", "d1", { status: "lost", at: "2026-01-02" })],
  }
  const earlier = await sync([report], ["--worker-revivals", '{"d0":"done"}'])
  assert.equal(earlier.code, 0, earlier.result.stderr)
  assert.equal(earlier.board.measure.status, "doing")

  const waiting = await sync([earlier.board.measure])
  assert.equal(waiting.code, 0, waiting.result.stderr)
  assert.equal(waiting.board.measure.status, "doing")
  assert.deepEqual(waiting.board.measure.details, report.details)
  assert.equal((waiting.board.measure.workers as Json[])[0].at, report.workers[0].at)

  const completed = await sync([waiting.board.measure], ["--worker-revivals", '{"d1":"done"}'])
  assert.equal(completed.code, 0, completed.result.stderr)
  assert.equal(completed.board.measure.status, "done")
  assert.deepEqual(completed.board.measure.details, [step("1. 보고 받기(worker_done)", true)])
})

test("대표가 빈 구현 항목의 리뷰가 끝나도 열린 구현 PR 의 항목을 닫지 않는다", async () => {
  setStates({ "7": "OPEN" })
  const orch = join(tmp, "orch")
  mkdirSync(join(orch, "state"), { recursive: true })
  const impl = join(tmp, "impl.md"),
    review = join(tmp, "review.md")
  writeFileSync(impl, "# 구현\n보드 항목 id: implementation")
  writeFileSync(review, "# 리뷰\n보드 항목 id: implementation\n리뷰 PR: #7")
  writeFileSync(
    join(orch, "state/launch-history.jsonl"),
    [
      { at: "2026-01-01T00:00:00Z", dispatch: "d0", worktree: join(tmp, "old"), spec: impl },
      { at: "2026-01-02T00:00:00Z", dispatch: "d1", worktree: join(tmp, "review"), spec: review },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n"),
  )
  for (const pr of [7, null]) {
    const r = await sync(
      [{ id: "implementation", status: "doing", worktree: "", pr, stages: "pr=1,merge=2", details: ["1. PR", "2. 머지"], workers: [worker("review", "review", "d1", { pr: 7 })] }],
      ["--worker-ends", '{"d1":"done"}', "--completed-items", '["implementation"]'],
      { env: { ORCH_DIR: orch } },
    )
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.implementation.status, "doing")
    assert.equal((r.board.implementation.details as any[])[1].done, false)
  }
})

test("루프 끝남은 해당 줄만 끝내고 done 항목의 줄도 끝낸다", async () => {
  const r = await sync(
    [
      { id: "a", status: "doing", details: ["1. 남음"], workers: [worker("impl", "w1", "d1"), worker("review", "r1", "d2")] },
      { id: "b", status: "done", workers: [worker("review", "r2", "d3")] },
    ],
    ["--worker-ends", '{"d1":"done","d3":"done"}'],
  )
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal((r.board.a.workers as any[])[0].status, "done")
  assert.equal((r.board.a.workers as any[])[1].status, "working")
  assert.equal((r.board.b.workers as any[])[0].status, "done")
  for (const value of ["[]", "null", '{"d":"other"}', "{broken"]) assert.equal((await run(["--board", board, "--repo", tmp, "--worker-ends", value])).code, 2)
})

test("끊김으로 적힌 줄은 되살림 결과대로 working 이나 done 으로 다시 쓰고 항목 상태는 건드리지 않는다", async () => {
  const lost = (worktree: string, dispatch: string) => worker("impl", worktree, dispatch, { status: "lost", endedAt: "2026-01-01T00:10:00+09:00" })
  const r = await sync(
    [
      { id: "a", status: "doing", details: ["1. 남음"], workers: [lost("w1", "d1"), lost("w2", "d2"), lost("w3", "d3")] },
      { id: "b", status: "done", workers: [lost("w4", "d4"), lost("w5", "d5")] },
    ],
    ["--worker-revivals", '{"d1":"working","d2":"done","d4":"working","d5":"done"}'],
  )
  assert.equal(r.code, 0, r.result.stderr)
  const rows = (id: string) => r.board[id].workers as Json[]
  assert.deepEqual(
    rows("a").map((row) => [row.status, row.endedAt === null]),
    [
      ["working", true],
      ["done", false],
      ["lost", false],
    ],
  )
  assert.equal(rows("a")[2].endedAt, "2026-01-01T00:10:00+09:00")
  assert.equal(r.board.a.status, "doing")
  // 닫힌 항목은 작업 중으로 되살리지 않지만 성공으로 끝난 줄은 done 으로 고친다
  assert.deepEqual(
    rows("b").map((row) => row.status),
    ["lost", "done"],
  )
  assert.equal(r.board.b.status, "done")
})

test("끊김 줄의 되살림은 같은 틱에 새로 끊긴 줄과 섞여도 줄마다 따로 적용한다", async () => {
  const r = await sync(
    [{ id: "a", status: "doing", details: ["1. 남음"], workers: [worker("impl", "w1", "d1", { status: "lost", endedAt: "2026-01-01T00:10:00+09:00" }), worker("follow", "w2", "d2")] }],
    ["--worker-revivals", '{"d1":"working"}', "--worker-ends", '{"d2":"lost"}'],
  )
  assert.equal(r.code, 0, r.result.stderr)
  assert.deepEqual(
    (r.board.a.workers as Json[]).map((row) => row.status),
    ["working", "lost"],
  )
})

test("끊김 줄을 되살린 리뷰 항목은 이번 틱에 닫지 않는다", async () => {
  setStates({ "7": "OPEN" })
  const r = await sync(
    [
      {
        id: "review-pr-7-a",
        status: "doing",
        stepAt: "2026-01-01T00:00:00Z",
        details: ["1. 리뷰"],
        workers: [worker("review", "r1", "d1", { pr: 7, status: "lost", endedAt: "2026-01-02T00:00:00Z" })],
      },
    ],
    ["--worker-revivals", '{"d1":"working"}'],
  )
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(r.board["review-pr-7-a"].status, "doing")
  assert.equal((r.board["review-pr-7-a"].workers as Json[])[0].status, "working")
})

test("워크트리가 안 보여도 살아 있다고 받은 끊김 줄은 working 으로 되살리고, 성공으로 끝난 줄은 done 으로 고친다", async () => {
  gitRepo()
  const r = await sync(
    [
      {
        id: "a",
        status: "doing",
        details: ["1. 남음"],
        workers: [
          worker("impl", "gone", "d1", { status: "lost", endedAt: "2026-01-01T00:10:00+09:00" }),
          worker("follow", basename(tmp), "d2", { status: "lost", endedAt: "2026-01-01T00:10:00+09:00" }),
          worker("impl", "gone2", "d3", { status: "lost", endedAt: "2026-01-01T00:10:00+09:00" }),
        ],
      },
    ],
    ["--worker-revivals", '{"d1":"working","d2":"working","d3":"done"}'],
  )
  assert.equal(r.code, 0, r.result.stderr)
  assert.deepEqual(
    (r.board.a.workers as Json[]).map((row) => row.status),
    ["working", "working", "done"],
  )
})

test("되살림이 없는 끊김 줄은 워크트리가 없어졌고 열린 PR 이 없을 때만 done 으로 접는다", async () => {
  gitRepo()
  launched("d1", "d2", "d3", "d4")
  const lost = (worktree: string, dispatch: string, extra = {}) => worker("impl", worktree, dispatch, { status: "lost", endedAt: "2026-01-01T00:10:00+09:00", ...extra })
  const items = [
    {
      id: "a",
      status: "doing",
      details: ["1. 남음"],
      workers: [
        lost("gone-closed", "d1", { branch: "feat/closed" }),
        lost("gone-open-branch", "d2", { branch: "feat/open" }),
        lost("gone-open-pr", "d3", { branch: "feat/renamed", pr: 7 }),
        lost(basename(tmp), "d4", { branch: "feat/closed" }),
      ],
    },
  ]
  // 열린 PR 은 작성자를 가리지 않는 목록(가짜 gh 의 state.list)에서 찾는다. 루프가 주는 내 PR 목록(--open-prs)은 비어 있어도 쓰지 않는다
  setStates({
    list: [
      { number: 7, headRefName: "feat/other", title: "x" },
      { number: 8, headRefName: "feat/open", title: "y" },
    ],
  })
  const r = await sync(items, ["--open-prs", "[]"])
  assert.equal(r.code, 0, r.result.stderr)
  // 워크트리가 남은 줄(d4)과 열린 PR 이 있는 줄(d2 브랜치, d3 PR 번호)은 다시 띄울 일이 남았을 수 있어 끊김으로 둔다
  assert.deepEqual(
    (r.board.a.workers as Json[]).map((row) => [row.dispatch, row.status]),
    [
      ["d1", "done"],
      ["d2", "lost"],
      ["d3", "lost"],
      ["d4", "lost"],
    ],
  )
  assert.equal(r.board.a.status, "doing")
  // 보고 받기 단계를 기다리는 항목의 줄은 접지 않는다. 접으면 보고를 받은 것으로 단계가 끝나 항목이 닫힌다
  const waiting = await sync([{ ...items[0], details: [step("1. 보고 받기(worker_done)", false)] }], ["--open-prs", "[]"])
  assert.equal(waiting.code, 0, waiting.result.stderr)
  assert.deepEqual(
    (waiting.board.a.workers as Json[]).map((row) => row.status),
    ["lost", "lost", "lost", "lost"],
  )
  assert.equal(waiting.board.a.status, "doing")
  // 열린 PR 목록 조회에 실패하면 워크트리 기준으로 접지 않는다
  setStates({ listFails: true })
  const failed = await sync(items)
  assert.equal(failed.code, 0, failed.result.stderr)
  assert.deepEqual(
    (failed.board.a.workers as Json[]).map((row) => row.status),
    ["lost", "lost", "lost", "lost"],
  )
  // 열린 PR 이 하나도 없으면 워크트리가 없어진 줄은 모두 접힌다
  setStates({})
  const fetched = await sync(items, ["--open-prs", JSON.stringify([{ number: 8, headRefName: "feat/open", title: "y" }])])
  assert.equal(fetched.code, 0, fetched.result.stderr)
  assert.deepEqual(
    (fetched.board.a.workers as Json[]).map((row) => row.status),
    ["done", "done", "done", "lost"],
  )
})

test("같은 워크트리에 더 늦게 적힌 다른 dispatch 의 줄이 있으면 옛 끊김 줄은 워크트리가 남아도 done 으로 접는다", async () => {
  const r = await sync([
    { id: "a", status: "doing", details: ["1. 남음"], workers: [worker("impl", "w1", "d-old", { status: "lost", at: "2026-11-23T10:00:00+09:00", endedAt: "2026-11-23T11:00:00+09:00" })] },
    { id: "b", status: "doing", details: ["1. 남음"], workers: [worker("impl", "w1", "d-new", { at: "2026-12-01T10:00:00+09:00" })] },
    // 같은 워크트리를 다른 항목이 재사용해도 리뷰 줄은 접지 않는다. 접으면 리뷰 완료로 세어진다
    {
      id: "review-pr-7-r2",
      status: "doing",
      stepAt: "2026-01-01T00:00:00Z",
      details: ["1. 리뷰"],
      workers: [worker("review", "w1", "d-review", { pr: 7, status: "lost", at: "2026-11-20T10:00:00+09:00", endedAt: "2026-11-23T11:00:00+09:00" })],
    },
    // 더 늦은 줄이 없는 끊김 줄은 그대로 둔다
    { id: "c", status: "doing", details: ["1. 남음"], workers: [worker("impl", "w2", "d-alone", { status: "lost", at: "2026-11-23T10:00:00+09:00", endedAt: "2026-11-23T11:00:00+09:00" })] },
  ])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal((r.board.a.workers as Json[])[0].status, "done")
  assert.equal((r.board.b.workers as Json[])[0].status, "working")
  assert.equal((r.board.c.workers as Json[])[0].status, "lost")
  assert.equal((r.board["review-pr-7-r2"].workers as Json[])[0].status, "lost")
})

test("같은 Task 가 다른 워크트리로 넘어가 대체된 끊김 줄은 done 으로 접되, 보고 대기 줄과 리뷰 줄은 끊김으로 둬 항목을 닫지 않는다", async () => {
  const lost = (worktree: string, dispatch: string, extra = {}) => worker("impl", worktree, dispatch, { status: "lost", endedAt: "2026-01-01T00:10:00+09:00", ...extra })
  const r = await sync(
    [
      { id: "plain", status: "doing", details: ["1. 남음"], workers: [lost("w1", "d1")] },
      { id: "report", status: "doing", details: [step("1. 보고 받기(worker_done)", false)], workers: [lost("w2", "d2")] },
      { id: "feature", status: "doing", details: ["1. 남음"], workers: [lost("w3", "d3", { "feature-report": "pending" })] },
      // 리뷰 줄의 끝남은 리뷰 완료로 세어지므로 대체돼도 접지 않는다. 항목 닫기는 기존 리뷰 규칙(마지막 줄이 끊긴 리뷰 항목)이 정한다
      {
        id: "review-pr-7-r2",
        status: "doing",
        stepAt: "2026-01-01T00:00:00Z",
        details: ["1. 리뷰"],
        workers: [worker("review", "w4", "d4", { pr: 7, status: "lost", endedAt: "2026-01-02T00:00:00Z" })],
      },
    ],
    ["--worker-revivals", '{"d1":"superseded","d2":"superseded","d3":"superseded","d4":"superseded"}'],
  )
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal((r.board.plain.workers as Json[])[0].status, "done")
  assert.equal((r.board.report.workers as Json[])[0].status, "lost")
  assert.equal(r.board.report.status, "doing")
  assert.deepEqual(r.board.report.details, [step("1. 보고 받기(worker_done)", false)])
  assert.equal((r.board.feature.workers as Json[])[0].status, "lost")
  assert.equal((r.board["review-pr-7-r2"].workers as Json[])[0].status, "lost")
})

test("기능 단계 보고를 기다리는 줄과 dispatch 없는 끊김 줄은 워크트리가 없어지고 열린 PR 이 없어도 접지 않고, 접은 줄은 배정 시각을 지킨다", async () => {
  gitRepo()
  launched("d1", "d2")
  const r = await sync(
    [
      {
        id: "a",
        status: "doing",
        details: ["1. 남음"],
        workers: [
          worker("impl", "gone-feature", "d1", { status: "lost", "feature-report": "pending", endedAt: "2026-01-01T00:10:00+09:00" }),
          worker("impl", "gone-plain", "d2", { status: "lost", endedAt: "2026-01-01T00:10:00+09:00" }),
          // dispatch 가 없는 줄은 접으면 배정 시각이 지금으로 덮여 최신 담당 줄로 보이므로 그대로 둔다
          { ...worker("impl", "gone-nodispatch", "", { status: "lost", at: "2025-12-01T00:00:00+09:00", endedAt: "2026-01-01T00:10:00+09:00" }), dispatch: null },
        ],
      },
    ],
    ["--open-prs", "[]"],
  )
  assert.equal(r.code, 0, r.result.stderr)
  const rows = r.board.a.workers as Json[]
  assert.deepEqual(
    rows.map((row) => row.status),
    ["lost", "done", "lost"],
  )
  assert.equal(rows[2].at, "2025-12-01T00:00:00+09:00")
  // 접은 줄은 배정 시각을 그대로 지킨다
  assert.equal(rows[1].at, "2026-01-01")
})

// 보드를 나눠 쓰는 두 저장소의 루프가 같은 틱에 차례로 돈다. 한쪽은 되살리고 다른 쪽은 자기 git 목록에 없는 워크트리를 보게 된다(2026-11-17 fos-assistant, fos-agents).
// 저장소 둘은 각자 git 목록과 띄우기 이력을 갖는다. 이력은 ORCH_DIR 로 저장소마다 나눈다
function repoWith(dir: string, own: string[], worktrees: string[] = []): { repo: string; env: Record<string, string> } {
  mkdirSync(dir, { recursive: true })
  gitRepo(dir)
  for (const name of worktrees) git(dir, "worktree", "add", "-q", "-b", name, join(dir, "wt", name))
  const orch = join(dir, "orch")
  mkdirSync(join(orch, "state"), { recursive: true })
  writeFileSync(
    join(orch, "state/launch-history.jsonl"),
    own.map((dispatch) => JSON.stringify({ at: "2026-01-01T00:00:00Z", dispatch, worktree: join(dir, "wt", "x"), spec: join(dir, "x.md") })).join("\n"),
  )
  return { repo: dir, env: { ORCH_DIR: orch } }
}

// 한 메인이 여러 저장소의 일을 보드 하나로 맡으면 보드가 있는 저장소에는 띄우기 이력이 없고, worker 의 워크트리는 그 저장소의 git 목록에 없다
const ENDED_AT = "2026-01-01T00:10:00+09:00"
const liveWorker = (dispatch: string) => ({ dispatchId: dispatch, dispatchStatus: "dispatched", taskId: `task-${dispatch}` })
const statuses = (item: Json) => (item.workers as Json[]).map((row) => [row.dispatch, row.status])

// 저장소 who 를 기준으로 보드를 맞춘다
async function syncFrom(who: { repo: string; env: Record<string, string> }, items: Json[], extra: string[] = [], env: Record<string, string> = {}) {
  writeFileSync(join(tmp, "state.json"), JSON.stringify(states))
  writeFileSync(board, JSON.stringify({ items }))
  const result = await run(["--board", board, "--repo", who.repo, ...extra], { env: { ...who.env, ...env } })
  assert.equal(result.code, 0, result.stdout + result.stderr)
  return { result, board: load() }
}

const otherRepoItem = () => ({
  id: "a",
  status: "doing",
  worktree: "theirs",
  details: [step("1. 구현", false)],
  workers: [worker("impl", "theirs", "d-theirs"), worker("follow", "theirs-lost", "d-lost", { status: "lost", endedAt: ENDED_AT })],
})

test("보드만 있는 저장소에서 맞춰도 다른 저장소의 살아 있는 worker 줄이 그대로다", async () => {
  const boardOnly = repoWith(join(tmp, "mine"), [])
  const item = otherRepoItem()
  const got = await syncFrom(boardOnly, [item])
  assert.deepEqual(got.board.a.workers, item.workers)
  assert.deepEqual([got.board.a.worktree, got.board.a.status], ["theirs", "doing"])
})

test("보드만 있는 저장소에서 맞춰도 정말 끝난 worker 의 줄은 끝난다", async () => {
  const boardOnly = repoWith(join(tmp, "mine"), [])
  const got = await syncFrom(boardOnly, [otherRepoItem()], ["--worker-ends", '{"d-theirs":"done"}', "--worker-revivals", '{"d-lost":"done"}'])
  assert.deepEqual(statuses(got.board.a), [
    ["d-theirs", "done"],
    ["d-lost", "done"],
  ])
})

test("보드만 있는 저장소에서 줄이 모두 끝난 다른 저장소의 워크트리 칸은 비워, 단계를 끝낸 항목이 닫힌다", async () => {
  const boardOnly = repoWith(join(tmp, "mine"), [])
  const item = { id: "a", status: "doing", worktree: "theirs", details: [step("1. 구현", true)], workers: [worker("impl", "theirs", "d-theirs", { status: "done", endedAt: ENDED_AT })] }
  const got = await syncFrom(boardOnly, [item])
  assert.deepEqual([got.board.a.worktree, got.board.a.status], [undefined, "done"])
})

test("자기 저장소의 사라진 워크트리는 끊김이 되고, 함께 있는 다른 저장소의 줄은 그대로다", async () => {
  const mine = repoWith(join(tmp, "mine"), ["d-mine"])
  const item = { id: "a", status: "doing", details: [step("1. 구현", false)], workers: [worker("impl", "removed", "d-mine"), worker("follow", "theirs", "d-theirs")] }
  const got = await syncFrom(mine, [item])
  assert.deepEqual(statuses(got.board.a), [
    ["d-mine", "lost"],
    ["d-theirs", "working"],
  ])
})

for (const [name, broken, code] of [
  ["띄우기 기록 폴더", "launched-workers", 0],
  ["띄우기 이력", "launch-history.jsonl", 1],
] as const) {
  test(`${name}를 읽지 못하면 아무 worker 줄도 끝내지 않는다`, async () => {
    const mine = repoWith(join(tmp, "mine"), ["d-mine"])
    const path = join(mine.env.ORCH_DIR, "state", broken)
    // 폴더 자리에 파일을, 파일 자리에 폴더를 두어 읽기를 실패시킨다
    rmSync(path, { force: true })
    if (broken.endsWith(".jsonl")) mkdirSync(path)
    else writeFileSync(path, "")
    const items = [{ id: "a", status: "doing", worktree: "removed", details: [step("1. 구현", false)], workers: [worker("impl", "removed", "d-mine"), worker("follow", "theirs", "d-theirs")] }]
    writeFileSync(join(tmp, "state.json"), JSON.stringify(states))
    writeFileSync(board, JSON.stringify({ items }))
    const result = await run(["--board", board, "--repo", mine.repo], { env: mine.env })
    assert.equal(result.code, code, result.stdout + result.stderr)
    assert.match(result.stderr, /띄우기 이력을 읽지 못해/)
    assert.deepEqual(load().a, items[0])
  })
}

test("done 항목의 작업 중 줄도 dispatch 가 살아 있으면 워크트리 폴더가 안 보여도 끊김으로 적지 않는다", async () => {
  const mine = repoWith(join(tmp, "mine"), ["d-mine"])
  setStates({ workers: [liveWorker("d-mine")] })
  const item = { id: "a", status: "done", worktree: "removed", workers: [worker("verify", "removed", "d-mine")] }
  const got = await syncFrom(mine, [item], [], { ORCA_TERMINAL_HANDLE: "term-main" })
  assert.deepEqual(statuses(got.board.a), [["d-mine", "working"]])
  assert.equal(got.board.a.worktree, "removed")
})

test("폴더가 안 보이는 살아 있는 worker 가 있으면 단계 명령이 그 항목을 wait 로 내리지 않는다", async () => {
  const mine = repoWith(join(tmp, "mine"), ["d-mine"])
  const item = { id: "a", status: "doing", details: [step("1. [wait: 사용자] 답", false)], workers: [worker("impl", "removed", "d-mine")] }
  writeFileSync(board, JSON.stringify({ items: [item] }))
  const settle = async (dispatchStatus: string) => {
    writeFileSync(join(tmp, "state.json"), JSON.stringify({ workers: [{ ...liveWorker("d-mine"), dispatchStatus }] }))
    let status: string | null = null
    await run([], {
      env: { ...mine.env, ORCA_TERMINAL_HANDLE: "term-main" },
      command: () => {
        status = commandStatus(mine.repo, board, [item])(item, false)
        return 0
      },
    })
    return status
  }
  // null 은 상태를 그대로 둔다는 뜻이다
  assert.deepEqual([await settle("dispatched"), await settle("failed")], [null, "wait"])
})

test("살아 있는 dispatch 의 작업 중 줄은 워크트리 폴더가 안 보여도 끊김으로 적지 않는다", async () => {
  const mine = repoWith(join(tmp, "mine"), ["d-mine", "d-gone"])
  setStates({ workers: [liveWorker("d-mine"), { dispatchId: "d-gone", dispatchStatus: "failed", taskId: "task-gone" }] })
  const item = { id: "a", status: "doing", worktree: "removed", details: [step("1. 구현", false)], workers: [worker("impl", "removed", "d-mine"), worker("follow", "removed-too", "d-gone")] }
  const got = await syncFrom(mine, [item], [], { ORCA_TERMINAL_HANDLE: "term-main" })
  assert.deepEqual(statuses(got.board.a), [
    ["d-mine", "working"],
    ["d-gone", "lost"],
  ])
  assert.equal(got.board.a.worktree, "removed")
})

test("Orca 목록을 읽지 못하면 이 저장소가 띄운 줄은 폴더로 판단하고 이유를 알린다", async () => {
  const mine = repoWith(join(tmp, "mine"), ["d-mine"])
  setStates({ workers: "Orca 에 연결하지 못했다" })
  const item = { id: "a", status: "doing", details: [step("1. 구현", false)], workers: [worker("impl", "removed", "d-mine")] }
  const got = await syncFrom(mine, [item], [], { ORCA_TERMINAL_HANDLE: "term-main" })
  assert.deepEqual(statuses(got.board.a), [["d-mine", "lost"]])
  assert.match(got.result.stderr, /Orca worker 목록을 읽지 못해 폴더로 판단한다/)
})

test("잘못 끝난 끊김 줄은 dispatch 가 살아 있으면 되살리고, 끝남 줄은 사람이 끝낸 줄과 구분할 수 없어 되돌리지 않는다", async () => {
  const boardOnly = repoWith(join(tmp, "mine"), [])
  setStates({ workers: [liveWorker("d-lost"), liveWorker("d-done")] })
  const item = {
    id: "a",
    status: "doing",
    details: [step("1. 구현", false)],
    workers: [worker("impl", "theirs", "d-lost", { status: "lost", endedAt: ENDED_AT }), worker("follow", "theirs-done", "d-done", { status: "done", endedAt: ENDED_AT })],
  }
  const got = await syncFrom(boardOnly, [item], [], { ORCA_TERMINAL_HANDLE: "term-main" })
  assert.deepEqual(statuses(got.board.a), [
    ["d-lost", "working"],
    ["d-done", "done"],
  ])
})

test("상주 루프의 Run 이 등록돼 있으면 Orca 터미널 밖에서도 그 Run 의 살아 있는 dispatch 를 읽는다", async () => {
  const boardOnly = repoWith(join(tmp, "mine"), [])
  setStates({ workers: [liveWorker("d-live"), { dispatchId: "d-end", dispatchStatus: "completed", taskId: "task-end" }] })
  writeFileSync(join(tmp, "state.json"), JSON.stringify(states))
  let got: { dispatches: string[]; errors: string[] } | undefined
  await run([], {
    env: boardOnly.env,
    command: () => {
      registerRun(boardOnly.repo, "run-main", null)
      got = liveDispatches([boardOnly.repo], new Set(["d-live", "d-end", "d-unknown"]))
      return 0
    },
  })
  assert.deepEqual(got, { dispatches: ["d-live"], errors: [] })
})

test("다른 저장소가 띄운 살아 있는 worker 의 줄은 이 저장소의 루프가 끊김으로 쓰지 않아 되살린 줄이 다음 틱에도 working 이다", async () => {
  const owner = repoWith(join(tmp, "owner"), ["d-theirs"], ["theirs"])
  const sharer = repoWith(join(tmp, "sharer"), ["d-mine"])
  const tick = (who: { repo: string; env: Record<string, string> }, extra: string[] = []) => run(["--board", board, "--repo", who.repo, ...extra], { env: who.env })
  writeFileSync(join(tmp, "state.json"), JSON.stringify(states))
  writeFileSync(
    board,
    JSON.stringify({
      items: [{ id: "a", status: "doing", worktree: "theirs", details: ["1. 남음"], workers: [worker("follow", "theirs", "d-theirs", { status: "lost", endedAt: "2026-01-01T00:10:00+09:00" })] }],
    }),
  )
  const state = () => {
    const item = load().a
    return { worktree: item.worktree, rows: (item.workers as Json[]).map((row) => [row.status, row.endedAt]) }
  }
  // 틱 1: 띄운 저장소의 루프가 되살리고, 보드만 나눠 쓰는 저장소의 루프가 이어서 같은 보드를 본다
  assert.equal((await tick(owner, ["--worker-revivals", '{"d-theirs":"working"}'])).code, 0)
  assert.deepEqual(state(), { worktree: "theirs", rows: [["working", null]] })
  assert.equal((await tick(sharer)).code, 0)
  assert.deepEqual(state(), { worktree: "theirs", rows: [["working", null]] })
  // 틱 2: 이미 working 인 줄은 두 루프 모두 그대로 둔다
  assert.equal((await tick(owner, ["--worker-ends", "{}"])).code, 0)
  assert.equal((await tick(sharer)).code, 0)
  assert.deepEqual(state(), { worktree: "theirs", rows: [["working", null]] })
})

test("이 저장소가 띄운 worker 의 워크트리가 사라졌으면 띄우기 이력이 있어도 끊김으로 쓴다", async () => {
  const mine = repoWith(join(tmp, "mine"), ["d-mine"])
  writeFileSync(join(tmp, "state.json"), JSON.stringify(states))
  writeFileSync(
    board,
    JSON.stringify({ items: [{ id: "a", status: "doing", worktree: "gone", details: ["1. 남음"], workers: [worker("impl", "gone", "d-mine"), worker("follow", "theirs", "d-theirs")] }] }),
  )
  const r = await run(["--board", board, "--repo", mine.repo], { env: mine.env })
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    (load().a.workers as Json[]).map((row) => row.status),
    ["lost", "working"],
  )
})

test("여러 저장소가 같은 브랜치 이름으로 연 PR 은 그 저장소가 띄운 줄에만 잇고, 다른 저장소 줄의 PR 번호는 지우거나 조회하지 않는다", async () => {
  // 2026-11-23 OCR: 세 저장소의 worker 가 같은 브랜치로 PR 을 열었고 한 저장소의 PR 이 다른 저장소 줄에 붙었다
  const admin = repoWith(join(tmp, "admin"), ["d-admin"])
  const metering = repoWith(join(tmp, "metering"), ["d-metering"])
  // 두 저장소의 워크트리에는 같은 브랜치 이름 tc/548 을 둔다
  for (const [who, name] of [
    [admin, "wt-admin"],
    [metering, "wt-metering"],
  ] as const) {
    git(who.repo, "worktree", "add", "-q", "-b", "tc/548", join(who.repo, "wt", name))
  }
  const branch = { branch: "tc/548" }
  writeFileSync(
    board,
    JSON.stringify({
      items: [
        {
          id: "a",
          status: "doing",
          details: ["1. 구현", "2. 머지"],
          workers: [worker("impl", "wt-admin", "d-admin", { ...branch, at: "2026-01-01T00:00:00Z" }), worker("impl", "wt-metering", "d-metering", { ...branch, at: "2026-01-01T00:05:00Z" })],
        },
      ],
    }),
  )
  const tick = async (who: { repo: string; env: Record<string, string> }, open: unknown[], state: Record<string, unknown>) => {
    // 가짜 gh 는 --repo 폴더의 state.json 을 읽는다. 저장소마다 PR 번호가 따로다
    writeFileSync(join(who.repo, "state.json"), JSON.stringify(state))
    const r = await run(["--board", board, "--repo", who.repo, "--open-prs", JSON.stringify(open)], { env: who.env })
    assert.equal(r.code, 0, r.stderr)
  }
  const rows = () => Object.fromEntries((load().a.workers as Json[]).map((row) => [row.worktree, row.pr]))
  // Admin 의 루프: 가장 최근 줄은 Metering 의 것이지만 Admin 줄에 잇는다
  await tick(admin, [{ number: 48, headRefName: "tc/548" }], { "48": "OPEN" })
  assert.deepEqual(rows(), { "wt-admin": 48, "wt-metering": null })
  // Metering 의 루프: Admin 의 #48 이 pr 칸에 있어도 자기 줄에 자기 PR 을 잇는다. Metering 저장소의 #48 은 없는 PR 이라 조회하면 실패한다
  await tick(metering, [{ number: 12, headRefName: "tc/548" }], { "12": "OPEN" })
  assert.deepEqual(rows(), { "wt-admin": 48, "wt-metering": 12 })
  assert.deepEqual([...String(load().a.pr).matchAll(/\d+/g)].map((m) => m[0]).sort(), ["12", "48"])
  // Metering 의 PR 이 머지돼 그 단계를 끝내고 pr 칸을 비워도 Admin 의 #48 은 남는다
  writeFileSync(board, JSON.stringify({ items: [{ ...load().a, details: ["1. 구현 #12", "2. 머지"] }] }))
  await tick(metering, [], { "12": "MERGED" })
  assert.equal(load().a.status, "doing")
  assert.equal(String(load().a.pr), "48")
})

test("다른 저장소 줄의 PR 이 pr 칸에 남아 있으면 이 저장소 PR 이 머지돼도 항목을 닫지 않고 그 PR 번호를 남긴다", async () => {
  const mine = repoWith(join(tmp, "mine"), ["d-mine"])
  const done = { status: "done", endedAt: "2026-01-01T01:00:00Z" }
  const item = (extra = {}) => ({
    id: "a",
    status: "doing",
    pr: "7, 9",
    details: [step("1. PR", false), step("2. 머지", false)],
    workers: [worker("impl", "mine", "d-mine", { pr: 7, ...done }), worker("impl", "theirs", "d-theirs", { pr: 9, ...done })],
    ...extra,
  })
  const tick = async (items: Json[], extra: Json = {}) => {
    // 이 저장소의 #9 는 없는 PR 이라 조회하면 실패한다
    writeFileSync(join(mine.repo, "state.json"), JSON.stringify({ "7": "MERGED", ...extra }))
    writeFileSync(board, JSON.stringify({ items }))
    const r = await run(["--board", board, "--repo", mine.repo, "--open-prs", "[]"], { env: mine.env })
    assert.equal(r.code, 0, r.stderr)
    return load().a
  }
  for (const stages of [{ stages: "pr=1,merge=2" }, {}]) {
    const got = await tick([item(stages)])
    assert.equal(got.status, "doing", JSON.stringify(stages))
    assert.equal(String(got.pr), "9", JSON.stringify(stages))
    assert.ok(prNumbersOf(got["merged-pr"]).includes("7"), JSON.stringify(stages))
  }
  // 그 저장소가 #9 의 머지를 반영해 pr 칸에서 빠졌으면 막지 않는다
  assert.equal((await tick([item({ pr: "", "merged-pr": "7, 9", details: [step("1. PR", true), step("2. 머지", true)] })])).status, "done")
})

test("다른 저장소 줄의 PR 번호를 적은 사건 단계와 글은 이 저장소의 같은 번호 PR 이 머지돼도 끝내거나 알리지 않는다", async () => {
  const mine = repoWith(join(tmp, "mine"), ["d-mine"])
  const theirs = repoWith(join(tmp, "theirs"), ["d-theirs"])
  const details = [step("1. 저쪽 머지 (#9 merge)", false), step("2. 이쪽 머지 (#7 merge)", false)]
  const plain = [step("1. 저쪽 #9 반영 확인", false), step("2. 이쪽 #7 반영 확인", false)]
  const workers = [worker("impl", "mine", "d-mine", { pr: 7 }), worker("impl", "theirs", "d-theirs", { pr: 9 })]
  writeFileSync(
    board,
    JSON.stringify({
      items: [
        { id: "tag", status: "doing", pr: "7, 9", details, workers },
        { id: "text", status: "doing", details: plain, workers },
      ],
    }),
  )
  const tick = async (who: { repo: string; env: Record<string, string> }, state: Json) => {
    writeFileSync(join(who.repo, "state.json"), JSON.stringify(state))
    const r = await run(["--board", board, "--repo", who.repo, "--open-prs", "[]"], { env: who.env })
    assert.equal(r.code, 0, r.stderr)
    return r.stdout
  }
  const done = () => (load().tag.details as Json[]).map((one) => one.done)
  // 이 저장소에도 우연히 머지된 #9 가 있다
  const out = await tick({ ...mine, env: { ...mine.env, ORCH_OUTPUT: "short" } }, { "7": "MERGED", "9": "MERGED" })
  assert.deepEqual(done(), [false, true])
  assert.match(out, /BOARD text update-needed 2 PR #7\./)
  assert.match(out, /BOARD tag event-skipped 1 PR #9 merge: 다른 저장소의 PR/)
  assert.doesNotMatch(out, /text .*PR #9/)
  // 그 PR 을 연 저장소의 동기화가 끝낸다
  await tick(theirs, { "9": "MERGED" })
  assert.deepEqual(done(), [true, true])
})

const prNumbersOf = (field: unknown): string[] => [...String(field ?? "").matchAll(/\d+/g)].map((m) => m[0])

test("다른 저장소의 구현 줄만 있는 항목은 대표 브랜치로도 이 저장소 PR 을 잇지 않는다", async () => {
  const mine = repoWith(join(tmp, "mine"), ["d-mine"])
  writeFileSync(join(mine.repo, "state.json"), JSON.stringify({ "9": "OPEN" }))
  writeFileSync(board, JSON.stringify({ items: [{ id: "a", status: "doing", branch: "tc/548", details: ["1. 구현"], workers: [worker("impl", "theirs", "d-theirs", { branch: "tc/548" })] }] }))
  const r = await run(["--board", board, "--repo", mine.repo, "--open-prs", JSON.stringify([{ number: 9, headRefName: "tc/548" }])], { env: mine.env })
  assert.equal(r.code, 0, r.stderr)
  assert.equal(load().a.pr, undefined)
})

test("보드가 있는 저장소의 옛 항목은 보드를 함께 쓰는 저장소에서 같은 번호의 PR 이 머지돼도 닫지 않고, 보드가 있는 저장소의 머지로 닫는다", async () => {
  const owner = repoWith(join(tmp, "owner"), ["d-owner"])
  const guest = repoWith(join(tmp, "guest"), ["d-guest"])
  const shared = join(owner.repo, "board.json")
  const old = { id: "old", status: "doing", pr: 588, worktree: "gone", details: [step("1. 머지", true)] }
  const mine = { id: "mine", status: "doing", pr: 588, details: [step("1. 머지", true)], workers: [worker("impl", "w", "d-guest", { pr: 588, status: "done", endedAt: "2026-01-01T01:00:00Z" })] }
  writeFileSync(shared, JSON.stringify({ items: [old, mine] }))
  const items = () => Object.fromEntries((JSON.parse(readFileSync(shared, "utf8")) as { items: Json[] }).items.map((item) => [item.id, item]))
  const tick = async (who: { repo: string; env: Record<string, string> }) => {
    writeFileSync(join(who.repo, "state.json"), JSON.stringify({ "588": "MERGED" }))
    const r = await run(["--board", shared, "--repo", who.repo, "--open-prs", "[]"], { env: who.env })
    assert.equal(r.code, 0, r.stderr)
  }
  await tick(guest)
  assert.deepEqual([items().old.status, String(items().old.pr), items().old.worktree], ["doing", "588", "gone"])
  assert.equal(items().mine.status, "done", "이 저장소의 worker 가 맡은 항목은 그대로 닫는다")
  await tick(owner)
  assert.equal(items().old.status, "done")
})

test("--worker-revivals 는 dispatch 와 working|done|superseded 객체만 받는다", async () => {
  writeFileSync(board, JSON.stringify({ items: [] }))
  for (const value of ["[]", "null", '{"d":"lost"}', "{broken"]) assert.equal((await run(["--board", board, "--repo", tmp, "--worker-revivals", value])).code, 2)
})

test("사라진 대표 줄을 끝낸 뒤 남은 후속 줄로 대표를 바꾼다", async () => {
  // 대표 줄의 워크트리를 git 목록에서 찾을 수 없는 상태로 준비한다.
  gitRepo()
  launched("d1", "d2")
  const name = basename(tmp)
  for (const follow of [true, false]) {
    const r = await sync([
      { id: "a", status: "doing", worktree: "missing", details: ["1. 남음"], workers: [worker("impl", "missing", "d1"), ...(follow ? [worker("follow", name, "d2", { at: "2026-02-01" })] : [])] },
    ])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal((r.board.a.workers as any[])[0].status, "lost")
    assert.equal(r.board.a.worktree, follow ? name : undefined)
  }
})

test("리뷰 줄의 보고는 리뷰만 하는 항목만 닫고 구현 항목을 닫지 않는다", async () => {
  setStates({ "7": "OPEN" })
  const r = await sync(
    [
      { id: "review-pr-7-a", status: "doing", details: ["1. 리뷰"], workers: [worker("review", "r", "d1", { pr: 7 })] },
      { id: "impl-a", status: "doing", details: ["1. 구현"], workers: [worker("impl", "w", "d0"), worker("review", "r2", "d2", { pr: 7 })] },
    ],
    ["--worker-ends", '{"d1":"done","d2":"done"}'],
  )
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(r.board["review-pr-7-a"].status, "done")
  assert.equal(r.board["impl-a"].status, "doing")
})

test("마지막 PR 을 판정하지 못하면 작업 중 리뷰 worker 가 있어도 항목을 닫지 않는다", async () => {
  setStates({ "7": "MERGED" })
  const r = await sync([{ id: "a", status: "doing", pr: 7, stages: "pr=1,merge=2", details: ["1. PR", "2. 머지"], workers: [worker("impl", "w", "d0"), worker("review", "r", "d1", { pr: 7 })] }])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(r.board.a.status, "doing")
  assert.deepEqual(r.board.a.details, ["1. PR", "2. 머지"])
  assert.equal((r.board.a.workers as any[])[1].status, "working")
})

test("리뷰만 있는 항목은 마지막 줄이 끊겨도 닫고 상태 변경 뒤 끝난 줄만 복구한다", async () => {
  setStates({ "7": "OPEN" })
  for (const first of ["done", "lost"]) {
    const r = await sync(
      [{ id: "review-pr-7-a", status: "doing", details: ["1. 리뷰"], workers: [worker("review", "r1", "d1", { pr: 7, status: first }), worker("review", "r2", "d2", { pr: 7 })] }],
      ["--worker-ends", '{"d2":"lost"}'],
    )
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board["review-pr-7-a"].status, "done")
    assert.equal((r.board["review-pr-7-a"].workers as any[])[1].status, "lost")
  }
  const r = await sync([
    { id: "review-pr-7-a", status: "doing", stepAt: "2026-01-01T00:00:00Z", details: ["1. 리뷰"], workers: [worker("review", "r1", "d1", { pr: 7, status: "lost", endedAt: "2026-01-02T00:00:00Z" })] },
  ])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(r.board["review-pr-7-a"].status, "done")
})

test("다시 연 리뷰 항목은 지난 끝남과 지난 완료 보고로 닫지 않는다", async () => {
  setStates({ "7": "OPEN" })
  const r = await sync(
    [
      {
        id: "review-pr-7",
        status: "doing",
        stepAt: "2026-01-03T00:00:00Z",
        details: [{ text: "1. 후속 확인", done: false }],
        workers: [worker("review", "r1", "d1", { pr: 7, status: "done", endedAt: "2026-01-02T00:00:00Z" })],
      },
    ],
    ["--worker-ends", '{"d1":"done"}', "--completed-items", '["review-pr-7"]', "--completed-reviews", "[7]"],
  )
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(r.board["review-pr-7"].status, "doing")
  assert.equal((r.board["review-pr-7"].details as any[])[0].done, false)
})

test("시각 wait 는 첫 단계가 아니어도 지난 줄의 표시만 떼고, 표시 없는 단계가 열린 wait 항목만 doing 으로 되돌린다", async () => {
  const details = [
    "참고: 설명",
    "1. 아직 앞 단계",
    "2. [wait: 2020-01-01 00:00] 지난 시각",
    "3. [wait: 2099-01-01 00:00] 미래",
    "4. [wait: 2026-02-30 00:00] 잘못된 날짜",
    "5. [wait: 내일 아침] 글",
    "6. [wait] 조건",
  ]
  const result = await sync(["doing", "wait", "todo", "done"].map((status) => ({ id: status, status, details })))
  assert.equal(result.code, 0, result.result.stderr)
  for (const status of ["doing", "wait", "todo", "done"]) {
    const item = result.board[status]
    // 표시 없는 앞 단계가 열려 있으면 wait 만 doing 이 된다. doing 은 그대로다
    assert.equal(item.status, status === "wait" ? "doing" : status)
    const rows = item.details as Array<Json | string>
    const marked = rows.filter((row) => typeof row === "object" && row.done === true)
    assert.deepEqual(marked, [])
    const texts = rows.map((row) => (typeof row === "string" ? row : String((row as Json).text)))
    assert.deepEqual(texts, status === "done" ? details : details.map((line) => line.replace("[wait: 2020-01-01 00:00] ", "")))
  }
})

test("항목에서 제외한 PR 의 머지는 못 맞춘 머지로 알리지 않고, 남아 있던 기록은 정리하며 다른 PR 의 기록은 남긴다", async () => {
  states["7"] = "MERGED"
  const steps = [{ number: 1, done: false, text: "1. 수동 확인" }]
  withRun(repoRunner, () => {
    for (const pr of ["6", "8"]) assert.ok(recordUnmatched(tmp, { id: "a" }, steps, pr))
    for (const pr of ["6", "7"]) updateFollowState(tmp, (state) => setRecord(state, "a", pr, { state: "ignored", mergedAt: "", stages: [], notified: null }))
  })
  const r = await sync([{ id: "a", status: "doing", pr: "7", details: ["1. 수동 확인"] }])
  assert.equal(r.code, 0, r.result.stderr)
  assert.doesNotMatch(r.result.stdout, /BOARD-UNMATCHED/)
  assert.deepEqual(Object.keys(withRun(repoRunner, () => unmatchedRecords(tmp)).a), ["8"])
})

test("기능 단계를 확인하지 못해 머지나 보고 반영을 건너뛰어도 이번 틱에 받은 worker 의 끝남은 줄에 적는다", async () => {
  mkdirSync(join(tmp, "ended"), { recursive: true })
  states["78"] = "MERGED"
  const details = [step("1. 기능 implementation 1/1", false), step("2. 수동 확인", false)]
  const merged = {
    id: "merged",
    status: "doing",
    feature: "docs/features/b",
    pr: 78,
    workers: [worker("impl", "ended", "d1", { pr: 78, "feature-steps": "1,2", status: "done" }), worker("review", "ended", "d2")],
    details,
  }
  const reported = { id: "reported", status: "doing", feature: "docs/features/b", workers: [worker("impl", "ended", "d3", { "feature-steps": "1,2", "feature-report": "pending" })], details }
  const got = await sync([merged, reported], ["--worker-ends", '{"d2":"lost","d3":"done"}'])
  assert.equal(got.code, 0, got.result.stderr)
  assert.match(got.result.stdout, /^BOARD-SYNC-SKIP merged /m)
  assert.match(got.result.stdout, /^BOARD-SYNC-SKIP reported /m)
  assert.equal((got.board.merged.workers as Json[])[1].status, "lost")
  assert.equal((got.board.reported.workers as Json[])[0].status, "done")
  assert.equal((got.board.reported.workers as Json[])[0]["feature-report"], "pending", "보고는 다음 틱에 다시 반영한다")
  for (const item of [got.board.merged, got.board.reported]) assert.deepEqual(item.details, details)
  assert.equal(got.board.merged["merged-pr"], undefined)
})

test("완료 보고 인자가 정한 형식과 다르면 사용법 오류로 끝나고 보드를 고치지 않는다", async () => {
  states["5"] = "MERGED"
  const items = [{ id: "a", status: "doing", pr: "5", details: [step("1. PR #5 머지", false)] }]
  for (const [option, value] of [
    ["--worker-steps", '{"d1":3}'],
    ["--worker-steps", '{"d1":{"steps":"1","noPr":true}}'],
    ["--worker-steps", '{"d1":{"steps":[1.5],"noPr":true}}'],
    ["--completed-reviews", "[0]"],
    ["--completed-reviews", "[1.5]"],
    ["--completed-items", "[7]"],
    ["--open-prs", '{"number":9}'],
  ]) {
    const got = await sync(items, [option, value])
    assert.equal(got.code, 2, `${option} ${value}: ${got.result.stderr}`)
    assert.equal(got.board.a.status, "doing", `${option} ${value}`)
  }
})

test("done 항목은 남은 보고 단계, 사건 꼬리표, 리뷰 단계, worker 의 보고가 있어도 고치지 않는다", async () => {
  states["7"] = "MERGED"
  const ended = { status: "done", endedAt: "2026-01-01T01:00:00Z" }
  const items = [
    { id: "report", details: [step("1. 보고 받기(worker_done)", false)], workers: [worker("impl", "w1", "d1", ended)] },
    { id: "tagged", details: [step("1. 머지 (#7 merge)", false)] },
    { id: "review-pr-7", details: [step("1. 리뷰", false)] },
    { id: "feature", details: [step("1. 기능 spec", false)], workers: [worker("impl", "w2", "d2", { ...ended, "feature-steps": "1", "feature-report": "pending" })] },
    { id: "steps", details: [step("1. 조사", false)], workers: [worker("impl", "w3", "d3", { ...ended, "todo-steps": "1=1" })] },
  ].map((item) => ({ status: "done", ...item }))
  const got = await sync(items, ["--worker-steps", '{"d3":{"steps":[1],"noPr":true}}'])
  assert.equal(got.code, 0, got.result.stderr)
  for (const item of items) assert.deepEqual(got.board[item.id], item, item.id)
})

test("PR 은 구현과 후속 worker 의 브랜치에서만 찾고, PR 없는 보고를 맡은 줄에는 잇지 않는다", async () => {
  states["9"] = "OPEN"
  const other = { branch: "feat/other", at: "2026-01-02" }
  const got = await sync(
    [
      { id: "review", status: "doing", details: [step("1. 구현", false)], workers: [worker("impl", "w1", "d1"), worker("review", "w2", "d2", other)] },
      { id: "report", status: "doing", branch: "feat/other", details: [step("1. 기능 spec", false)], workers: [worker("impl", "w3", "d3", { ...other, "feature-report": "pending" })] },
      { id: "stage-report", status: "doing", details: [step("1. 기능 spec", false)], workers: [worker("impl", "w3", "d3", { ...other, "feature-steps": "1", "feature-report": "pending" })] },
      { id: "stage-review", status: "doing", details: [step("1. 기능 spec", false)], workers: [worker("review", "w4", "d4", { ...other, "feature-steps": "1" })] },
    ],
    ["--open-prs", JSON.stringify([{ number: 9, headRefName: "feat/other" }])],
  )
  assert.equal(got.code, 0, got.result.stderr)
  for (const [id, item] of Object.entries(got.board)) assert.equal(item.pr, undefined, id)
})

test("기능 단계 줄에 이미 걸린 PR 은 같은 브랜치의 다른 열린 PR 로 바꾸지 않는다", async () => {
  states["5"] = states["9"] = "OPEN"
  const item = { id: "a", status: "doing", pr: "5", details: [step("1. 기능 spec", false)], workers: [worker("impl", "w", "d1", { pr: 5, "feature-steps": "1" })] }
  const got = await sync([item], ["--open-prs", JSON.stringify([{ number: 9, headRefName: "feat/a" }])])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal((got.board.a.workers as Json[])[0].pr, 5)
  assert.equal(got.board.a.pr, "5")
})

test("배정 시각이 없는 옛 줄은 적힌 순서와 관계없이 마지막 담당자로 보지 않는다", async () => {
  states["8"] = states["9"] = "OPEN"
  const { at: _at, ...old } = worker("impl", "old", "d-old", { branch: "feat/old" })
  const last = worker("impl", "new", "d-new", { branch: "feat/new", status: "done", endedAt: "2026-01-02T00:00:00Z" })
  for (const workers of [
    [old, last],
    [last, old],
  ]) {
    const got = await sync(
      [
        { id: "report", status: "doing", details: [step("1. 보고 받기(worker_done)", false)], workers },
        { id: "steps", status: "doing", details: [step("1. 조사", false)], workers: workers.map((row) => ({ ...row, "todo-steps": "1=1" })) },
        { id: "link", status: "doing", details: [step("1. 구현", false), step("2. 확인", false)], workers },
      ],
      [
        "--worker-steps",
        '{"d-new":{"steps":[1],"noPr":true}}',
        "--open-prs",
        JSON.stringify([
          { number: 9, headRefName: "feat/old" },
          { number: 8, headRefName: "feat/new" },
        ]),
      ],
    )
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.report.status, "done")
    assert.equal(got.board.steps.status, "done")
    assert.equal(got.board.link.pr, 8)
  }
})

test("번호 없는 보고와 할 일 번호는 사건 단계, 대기 단계, 기능 항목의 단계를 끝내지 않는다", async () => {
  const pairs = { "todo-steps": "1=1,2=2,3=3,4=4,5=5" }
  const events = [step("1. 앞 PR", false), step("2. [merge] 머지", false), step("3. 머지 (#7 merge)", false), step("4. [wait: 사용자 확인] 답", false), step("5. 조사", false)]
  const feature = [step("1. 기능 spec", false), step("2. 확인", false)]
  const linked = [step("1. 구현", false)]
  const items = [
    { id: "events", status: "doing", stages: "merge=1", details: events, workers: [worker("impl", "w1", "d1", pairs)] },
    { id: "feature", status: "doing", details: feature, workers: [worker("impl", "w2", "d2", { ...pairs, "feature-steps": "1" })] },
    { id: "linked", status: "doing", details: linked, workers: [worker("impl", "w3", "d3", pairs)] },
    { id: "bare", status: "doing", details: ["참고: 단계가 없다"], workers: [worker("impl", "w4", "d4")] },
  ]
  const none = { steps: null, noPr: true }
  const got = await sync(items, ["--worker-steps", JSON.stringify({ d1: none, d2: none, d3: { steps: null, noPr: false }, d4: none })])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(
    got.board.events.details,
    events.map((one, i) => ({ ...one, done: i === 4 })),
  )
  assert.deepEqual(got.board.feature.details, feature)
  assert.deepEqual(got.board.linked.details, linked, "PR 이 있는 일의 번호 없는 보고는 머지가 끝낸다")
  assert.equal(got.board.bare.status, "doing", "단계가 없는 항목은 보고로 닫지 않는다")
})

test("--completed-items 는 worker 줄이 없는 일반 항목을 닫지 않는다", async () => {
  const items = [{ id: "a", status: "doing", details: [step("1. 구현", false)] }]
  const got = await sync(items, ["--completed-items", '["a"]'])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(got.board.a, items[0])
})

test("다시 연 리뷰 항목은 없어진 워크트리 칸을 비우는 틱에도 지난 끝남으로 닫지 않는다", async () => {
  gitRepo()
  launched("d1")
  states["7"] = "OPEN"
  const got = await sync([
    {
      id: "review-pr-7",
      status: "doing",
      stepAt: "2026-02-01T00:00:00Z",
      worktree: "removed",
      details: [step("1. 다시 리뷰", false)],
      workers: [worker("review", "removed", "d1", { status: "done", endedAt: "2026-01-01T01:00:00Z" })],
    },
  ])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board["review-pr-7"].worktree, undefined)
  assert.equal(got.board["review-pr-7"].status, "doing")
})

test("되살림 결과는 끊김으로 적힌 줄에만 쓰고, 워크트리가 안 보이는 끊김 줄도 살아 있으면 끝난 시각을 지우고 되살린다", async () => {
  gitRepo()
  const at = "2026-01-01T01:00:00Z"
  const items = [
    { id: "ended", status: "doing", details: [step("1. 구현", false)], workers: [worker("impl", basename(tmp), "d1", { status: "done", endedAt: at })] },
    { id: "gone", status: "doing", details: [step("1. 구현", false)], workers: [worker("impl", "removed", "d2", { status: "lost", endedAt: at })] },
  ]
  states.open = [{ number: 9, title: "일", headRefName: "feat/a" }]
  states["9"] = "OPEN"
  const got = await sync(items, ["--open-prs", "[]", "--worker-revivals", '{"d1":"working","d2":"working"}'])
  assert.equal(got.code, 0, got.result.stderr)
  for (const [id, status, endedAt] of [
    ["ended", "done", at],
    ["gone", "working", null],
  ]) {
    const [row] = got.board[String(id)].workers as Json[]
    assert.deepEqual([row.status, row.endedAt], [status, endedAt], String(id))
  }
})

test("없어진 대표 워크트리 칸은 끝난 줄이나 다른 워크트리의 작업 중 줄이 있어도 비운다", async () => {
  gitRepo()
  launched("d3", "d4", "d5")
  const ended = { status: "done", endedAt: "2026-01-01T01:00:00Z" }
  const got = await sync([
    { id: "ended", status: "done", worktree: "removed", workers: [worker("impl", "removed", "d3", ended)] },
    { id: "other", status: "doing", worktree: "removed", details: [step("1. 구현", false)], workers: [worker("impl", "removed", "d4", ended), worker("review", basename(tmp), "d5")] },
  ])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.ended.worktree, undefined)
  assert.notEqual(got.board.other.worktree, "removed")
})

test("보고 받기 단계는 담당 줄이 없으면 두고, 이미 끝난 보고 받기 단계는 PR 머지의 반영을 막지 않는다", async () => {
  states["5"] = "MERGED"
  const got = await sync([
    { id: "alone", status: "doing", details: [step("1. 보고 받기(worker_done)", false)] },
    { id: "merged", status: "doing", pr: "5", details: [step("1. 보고 받기(worker_done)", true), step("2. PR #5 머지", false)] },
  ])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(got.board.alone.details, [step("1. 보고 받기(worker_done)", false)])
  assert.equal(got.board.merged.status, "done")
})

test("같은 번호의 PR 이 이 저장소 줄에도 있으면 이 저장소의 PR 로 보고, 다른 저장소의 리뷰 줄은 대표 브랜치의 연결을 막지 않는다", async () => {
  const mine = repoWith(join(tmp, "mine"), ["d-mine"])
  writeFileSync(join(mine.repo, "state.json"), JSON.stringify({ "7": "MERGED", "9": "OPEN" }))
  const done = { status: "done", endedAt: "2026-01-01T01:00:00Z", pr: 7 }
  writeFileSync(
    board,
    JSON.stringify({
      items: [
        { id: "same", status: "doing", pr: "7", details: [step("1. PR #7 머지", false)], workers: [worker("impl", "mine", "d-mine", done), worker("impl", "theirs", "d-theirs", done)] },
        {
          id: "review",
          status: "doing",
          branch: "feat/b",
          details: [step("1. 구현", false)],
          workers: [worker("impl", "mine", "d-mine", { status: "done", role: "verify", branch: "" }), worker("review", "theirs", "d-theirs")],
        },
      ],
    }),
  )
  const got = await run(["--board", board, "--repo", mine.repo, "--open-prs", JSON.stringify([{ number: 9, headRefName: "feat/b" }])], { env: mine.env })
  assert.equal(got.code, 0, got.stderr)
  assert.equal(load().same.status, "done")
  assert.equal(load().review.pr, 9)
})

test("보드를 함께 쓰는 저장소는 feature-repo 가 자기인 기능 항목만 자기 PR 의 머지로 반영한다", async () => {
  const owner = repoWith(join(tmp, "owner"), ["d-owner"])
  const guest = repoWith(join(tmp, "guest"), ["d-guest"])
  const shared = join(owner.repo, "board.json")
  const item = (id: string, repo: string) => ({
    id,
    status: "doing",
    feature: "docs/features/a",
    "feature-repo": repo,
    pr: 5,
    details: [step("1. 기능 docs-consolidate", false)],
    workers: [{ worktree: "old", role: "impl", pr: 5, "feature-steps": "1", status: "done" }],
  })
  writeFileSync(shared, JSON.stringify({ items: [item("mine", guest.repo), item("theirs", owner.repo)] }))
  writeFileSync(join(guest.repo, "state.json"), JSON.stringify({ "5": "MERGED" }))
  const got = await run(["--board", shared, "--repo", guest.repo, "--open-prs", "[]"], { env: guest.env })
  assert.equal(got.code, 0, got.stderr)
  const after = (JSON.parse(readFileSync(shared, "utf8")) as { items: Json[] }).items
  assert.deepEqual(
    after.map((one) => one.status),
    ["done", "doing"],
  )
})

test("머지 꼬리표가 모두 끝난 항목의 다른 저장소 PR 은 이 저장소의 같은 번호 PR 이 머지돼도 옮기지 않는다", async () => {
  const mine = repoWith(join(tmp, "mine"), ["d-mine"])
  writeFileSync(join(mine.repo, "state.json"), JSON.stringify({ "9": "MERGED" }))
  const item = {
    id: "a",
    status: "doing",
    pr: "9",
    "merged-pr": "7",
    details: [step("1. 머지 (#7 merge)", true), step("2. 확인", false)],
    workers: [worker("impl", "mine", "d-mine", { status: "done", pr: 7 }), worker("impl", "theirs", "d-theirs", { status: "done", pr: 9 })],
  }
  writeFileSync(board, JSON.stringify({ items: [item] }))
  const got = await run(["--board", board, "--repo", mine.repo, "--open-prs", "[]"], { env: mine.env })
  assert.equal(got.code, 0, got.stderr)
  assert.equal(load().a.pr, "9")
  assert.equal(load().a["merged-pr"], "7")
})

// 두 저장소가 한 항목을 나눠 맡는다. #7 은 mine 의 줄, #9 는 theirs 의 줄이고 일반 단계 하나가 남는다
function sharedItem(extra: Json = {}) {
  const mine = repoWith(join(tmp, "mine"), ["d-mine"])
  const theirs = repoWith(join(tmp, "theirs"), ["d-theirs"])
  const ended = { status: "done", endedAt: "2026-01-01T01:00:00Z" }
  const item = {
    id: "a",
    status: "doing",
    details: [step("1. PR #7 머지", false), step("2. PR #9 머지", false), step("3. 확인", false)],
    workers: [worker("impl", "mine", "d-mine", { pr: 7, branch: "feat/mine", ...ended }), worker("impl", "theirs", "d-theirs", { pr: 9, branch: "feat/theirs", ...ended })],
    ...extra,
  }
  writeFileSync(board, JSON.stringify({ items: [item] }))
  const tick = async (who: { repo: string; env: Record<string, string> }, state: Json) => {
    writeFileSync(join(who.repo, "state.json"), JSON.stringify(state))
    const before = readFileSync(board, "utf8")
    const got = await run(["--board", board, "--repo", who.repo, "--open-prs", "[]"], { env: { ...who.env, ORCH_OUTPUT: "short" } })
    assert.equal(got.code, 0, got.stderr)
    return { wrote: readFileSync(board, "utf8") !== before, changed: /^BOARD-SYNC (\d+)$/m.exec(got.stdout)?.[1] }
  }
  return { mine, theirs, tick }
}

const prFields = () => [prNumbersOf(load().a.pr), prNumbersOf(load().a["merged-pr"])]

test("이미 머지를 반영한 다른 저장소의 PR 번호는 이 저장소 PR 의 머지를 반영할 때 pr 칸에 다시 적지 않는다", async () => {
  for (const extra of [{}, { absorbed: ["b"] }]) {
    const { mine, tick } = sharedItem({ pr: "7", "merged-pr": "9", ...extra })
    await tick(mine, { "7": "MERGED" })
    assert.deepEqual(prFields(), [[], ["9", "7"]], JSON.stringify(extra))
  }
})

test("두 저장소가 번갈아 맞춰도 머지된 PR 번호가 pr 칸에 다시 생기지 않고, 같은 상태로 다시 맞추면 보드를 쓰지 않는다", async () => {
  const { mine, theirs, tick } = sharedItem({ pr: "7, 9" })
  await tick(mine, { "7": "MERGED" })
  assert.deepEqual(prFields(), [["9"], ["7"]])
  await tick(theirs, { "9": "MERGED" })
  assert.deepEqual(prFields(), [[], ["7", "9"]])
  for (const round of [1, 2]) {
    assert.deepEqual(await tick(mine, { "7": "MERGED" }), { wrote: false, changed: "0" }, `${round}번째 mine`)
    assert.deepEqual(await tick(theirs, { "9": "MERGED" }), { wrote: false, changed: "0" }, `${round}번째 theirs`)
  }
  assert.equal(load().a.status, "doing")
})

test("전에 pr 칸에 다시 적힌 머지된 PR 번호는 그 PR 의 저장소가 맞출 때 지워지고 다시 생기지 않는다", async () => {
  const { mine, theirs, tick } = sharedItem({ pr: "9", "merged-pr": "9, 7" })
  assert.equal((await tick(mine, { "7": "MERGED" })).wrote, false)
  await tick(theirs, { "9": "MERGED" })
  assert.deepEqual(prFields(), [[], ["9", "7"]])
  assert.equal((await tick(mine, { "7": "MERGED" })).wrote, false)
  assert.equal((await tick(theirs, { "9": "MERGED" })).wrote, false)
})

test("되돌린 PR 과 번호가 같은 다른 저장소의 PR 은 pr 칸에서 빠졌어도 다시 적는다", async () => {
  // 이 저장소의 #9 를 되돌리면 pr 칸에서 9 가 빠진다. 다른 저장소의 #9 는 아직 머지되지 않았다
  const { mine, tick } = sharedItem({ pr: "7", "auto-undone": ["9"] })
  await tick(mine, { "7": "MERGED" })
  assert.deepEqual(prFields(), [["9"], ["7"]])
})

test("같은 번호의 다른 저장소 PR 은 그 저장소가 머지를 기록하되 저장소를 모르는 단계는 남겨 둔다", async () => {
  // merged-pr 의 9 는 이 저장소의 옛 #9 다. 줄이 #7 을 새로 맡아 #9 를 가리키는 줄은 다른 저장소의 것뿐이다
  const { mine, theirs, tick } = sharedItem({ pr: "7, 9", "merged-pr": "9" })
  await tick(mine, { "7": "MERGED" })
  assert.deepEqual(prFields(), [["9"], ["9", "7"]])
  await tick(theirs, { "9": "OPEN" })
  assert.deepEqual(prFields(), [["9"], ["9", "7"]])
  await tick(theirs, { "9": "MERGED" })
  assert.deepEqual(prFields(), [[], ["9", "7"]])
  assert.deepEqual(
    (load().a.details as Json[]).map((line) => line.done),
    [true, false, false],
  )
})

test("pr 칸에 남기는 다른 저장소의 번호는 이번 틱에 merged-pr 에 더하는 번호와, pr 칸에 없는 이미 반영한 번호를 뺀다", () => {
  const kept = (item: Json, merged?: string) => [...keptForeignPrs(item, merged === undefined ? [] : [{ kind: "set", id: "a", fields: { pr: "", "merged-pr": merged } }], new Set(["9"]))]
  assert.deepEqual(kept({}), ["9"])
  assert.deepEqual(kept({ pr: "7", "merged-pr": "9" }), [])
  assert.deepEqual(kept({ pr: "7, 9", "merged-pr": "9" }, "9, 7"), ["9"])
  assert.deepEqual(kept({ pr: "7, 9", "merged-pr": "7" }, "7, 9"), [])
})

// 아래는 틀리면 끝나지 않은 일이 닫히거나 머지된 PR 이 계속 남는 조건이다
const ENDED = { status: "done", endedAt: "2026-01-01T01:00:00Z" }
const doneFlags = (item: Json): unknown[] => (item.details as Json[]).map((line) => line.done)

test("다시 연 리뷰 항목은 새로 끝난 줄이 있어도 다른 리뷰 worker 가 작업 중이면 닫지 않고, 그 worker 까지 끝나면 닫는다", async () => {
  states["7"] = "OPEN"
  const item = {
    id: "review-pr-7",
    status: "doing",
    stepAt: "2026-02-01T00:00:00Z",
    details: [step("1. 다시 리뷰", false)],
    workers: [worker("review", "review-1", "d1", { status: "done", endedAt: "2026-01-01T01:00:00Z" }), worker("review", "review-2", "d2", { status: "done", endedAt: "2026-02-01T01:00:00Z" })],
  }
  const working = await sync([{ ...item, workers: [...item.workers, worker("review", "review-3", "d3")] }])
  assert.equal(working.code, 0, working.result.stderr)
  assert.equal(working.board["review-pr-7"].status, "doing")
  assert.deepEqual(working.board["review-pr-7"].details, item.details)
  assert.equal((await sync([item])).board["review-pr-7"].status, "done")
})

test("다른 PR 을 다시 맡은 리뷰 항목은 항목 이름에 적힌 옛 PR 이 머지돼도 닫지 않는다", async () => {
  setStates({ "7": "MERGED", "9": "OPEN" })
  const item = { id: "review-pr-7", status: "doing", details: [step("1. 리뷰", false)], workers: [worker("review", "review", "d1", { pr: 9 })] }
  const got = await sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board["review-pr-7"].status, "doing")
  assert.deepEqual(got.board["review-pr-7"].details, item.details)
})

test("로컬 리뷰가 끝나도 다른 저장소나 저장소를 모르는 PR 의 머지 단계는 남겨 둔다", async () => {
  gitRepo()
  git(tmp, "remote", "add", "origin", "https://github.com/example/app.git")
  const items = [
    { id: "review-pr-7", status: "doing", details: [step("1. 리뷰", false), step("2. example/tools#7 머지", false)] },
    { id: "review-pr-8", status: "doing", "request-to": "other", details: [step("1. 리뷰", false), step("2. PR #8 머지", false)] },
  ]
  writeFileSync(board, JSON.stringify({ items }))
  writeFileSync(join(tmp, "state.json"), JSON.stringify({ 7: "MERGED", 8: "MERGED" }))
  const result = await run(["--board", board, "--repo", tmp], {
    command: (args) => {
      const base = github()
      return withGitHub(
        {
          ...base,
          pulls: {
            ...base.pulls,
            viewJson: (n, fields, read) => (read?.repo === "github.com/example/tools" ? { ok: true, value: { state: "OPEN" } } : base.pulls.viewJson(n, fields, read)),
          },
        },
        () => syncBoard(args),
      )
    },
  })
  assert.equal(result.code, 0, result.stderr)
  for (const item of items) {
    const updated = load()[item.id]
    assert.deepEqual(updated.details, [{ ...item.details[0], done: true }, item.details[1]], item.id)
    assert.notEqual(updated.status, "done")
  }
})

test("저장소가 붙은 로컬 PR 도 제외와 되돌림을 지키고 다른 저장소의 같은 번호는 따로 반영한다", async () => {
  gitRepo()
  git(tmp, "remote", "add", "origin", "https://github.com/example/app.git")
  setStates({ 7: "MERGED" })
  withRun(repoRunner, () => updateFollowState(tmp, (state) => setRecord(state, "ignored", "7", { state: "ignored", mergedAt: "", stages: [], notified: null })))
  const details = [step("1. [wait: PR example/app#7 머지] 확인", false), step("2. github.com/example/tools#7 머지", false), step("3. git.example.com/example/app#7 머지", false)]
  const got = await sync([
    { id: "ignored", status: "doing", details },
    { id: "undone", status: "doing", "auto-undone": "7", details },
  ])
  assert.equal(got.code, 0, got.result.stderr)
  for (const id of ["ignored", "undone"]) assert.deepEqual(got.board[id].details, [details[0], { ...details[1], done: true }, { ...details[2], done: true }], id)
})

test("배포 단계까지 끝난 뒤 다시 연 수동 단계는 그 PR 의 배포가 성공해 있어도 끝내지 않고 항목을 닫지 않는다", async () => {
  gitRepo()
  const sha = git(tmp, "rev-parse", "HEAD")
  mkdirSync(join(tmp, ".orch"), { recursive: true })
  writeFileSync(join(tmp, ".orch/config.json"), JSON.stringify({ board: { done_after: "deploy" }, finish: { deploy_workflow: "deploy.yml", deploy_branch: "main" } }))
  setStates({ "7": "MERGED", "merge:7": sha, runs: [{ headSha: sha, status: "completed", conclusion: "success" }] })
  const details = [step("1. PR", true), step("2. 머지", true), step("3. 배포 전 확인", false), step("4. 배포", true)]
  const got = await sync([{ id: "a", status: "doing", pr: "7", "merged-pr": "7", stages: "pr=1,merge=2,deploy=4", details }])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(got.board.a.details, details)
  assert.equal(got.board.a.status, "doing")
})

test("머지까지 반영한 항목에 릴리스 단계만 남으면 그 단계를 끝난 것으로 적지 않고 닫는다", async () => {
  states["7"] = "MERGED"
  const details = [step("1. 머지", true), step("2. 릴리스", false)]
  const got = await sync([{ id: "a", status: "doing", pr: "7", "merged-pr": "7", stages: "merge=1,release=2", details }])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(doneFlags(got.board.a), [true, false])
  assert.equal(got.board.a.status, "done")
})

test("단계 묶음 항목은 되돌린 PR 의 단계를 사람이 다시 끝내면 앞 PR 이 닫혔거나 되돌린 채여도 닫는다", async () => {
  setStates({ "6": "CLOSED", "7": "MERGED" })
  const base = { status: "doing", pr: "6, 7", "auto-undone": ["7"], stages: "pr=1,merge=2" }
  const got = await sync([
    { ...base, id: "done", details: [step("1. PR", true), step("2. 머지", true)] },
    { ...base, id: "left", details: [step("1. PR", true), step("2. 머지", false)] },
  ])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.done.status, "done")
  assert.equal(got.board.left.status, "doing")
  assert.deepEqual(doneFlags(got.board.left), [true, false])
})

test("합친 항목의 pr 칸에 제외한 PR 만 남으면 단계를 모두 끝낸 뒤 닫는다", async () => {
  states["7"] = "OPEN"
  const item = { id: "a", status: "doing", pr: "7", absorbed: ["b"], details: [step("1. 구현", true)] }
  assert.equal((await sync([item])).board.a.status, "doing")
  withRun(repoRunner, () => updateFollowState(tmp, (state) => setRecord(state, "a", "7", { state: "ignored", mergedAt: "", stages: [], notified: null })))
  const got = await sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, "done")
})

test("보드를 함께 쓰는 저장소도 완료로 넘겨받은 리뷰 항목은 띄우기 이력이 없어도 닫는다", async () => {
  const owner = repoWith(join(tmp, "owner"), [])
  const guest = repoWith(join(tmp, "guest"), [])
  const shared = join(owner.repo, "board.json")
  const items = ["review-pr-7", "review-pr-8"].map((id) => ({ id, status: "doing", details: [step("1. 리뷰", false)] }))
  writeFileSync(shared, JSON.stringify({ items }))
  writeFileSync(join(guest.repo, "state.json"), JSON.stringify({ "7": "OPEN", "8": "OPEN" }))
  const got = await run(["--board", shared, "--repo", guest.repo, "--open-prs", "[]", "--completed-items", '["review-pr-7"]'], { env: guest.env })
  assert.equal(got.code, 0, got.stderr)
  const after = (JSON.parse(readFileSync(shared, "utf8")) as { items: Json[] }).items
  assert.deepEqual(
    after.map((item) => item.status),
    ["done", "doing"],
  )
})

test("PR 이 없는 항목은 적힌 순서와 관계없이 가장 늦게 배정된 구현이나 후속 줄의 브랜치에서 PR 을 찾는다", async () => {
  setStates({ "8": "OPEN", "9": "OPEN" })
  const open = JSON.stringify([
    { number: 8, headRefName: "feat/old" },
    { number: 9, headRefName: "feat/new" },
  ])
  const old = worker("impl", "wa", "d1", { ...ENDED, at: "2026-01-01", branch: "feat/old" })
  const last = worker("follow", "wb", "d2", { ...ENDED, at: "2026-01-02", branch: "feat/new" })
  for (const workers of [[old, last], [last, old], [last]]) {
    const got = await sync([{ id: "a", status: "doing", details: [step("1. 구현", false)], workers }], ["--open-prs", open])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(String(got.board.a.pr), "9")
  }
})

test("후속 PR 의 머지를 반영해도 앞서 반영한 PR 의 머지 기록이 남는다", async () => {
  states["7"] = "MERGED"
  const got = await sync([{ id: "a", status: "doing", pr: "7", "merged-pr": "5", details: [step("1. PR #7 머지", false), step("2. 확인", false)] }])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a["merged-pr"], "5, 7")
})

test("합친 단계 묶음 항목의 머지 반영도 되돌리기 기록을 남긴다", async () => {
  states["7"] = "MERGED"
  const details = [step("1. PR", true), step("2. 머지", false), step("3. 확인", false)]
  const got = await sync([{ id: "a", status: "doing", absorbed: ["b"], pr: "7", stages: "pr=1,merge=2", details }])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(doneFlags(got.board.a), [true, true, false])
  assert.equal((got.board.a["auto-undo"] as Json | undefined)?.pr, "7")
})

test("이미 끝난 단계와 머지를 기다린다고 표시한 단계는 가리키는 PR 이 머지됐어도 갱신하라고 알리지 않는다", async () => {
  states["5"] = "MERGED"
  const got = await sync([
    { id: "a", status: "doing", "merged-pr": "5", details: [step("1. PR #5 정리", true), step("2. [merge] PR #5 머지", false), step("3. 확인", false)] },
    { id: "b", status: "doing", "merged-pr": "5", details: [step("1. PR #5 정리", false)] },
  ])
  assert.equal(got.code, 0, got.result.stderr)
  assert.doesNotMatch(got.result.stdout, /a 갱신 필요/)
  assert.match(got.result.stdout, /b 갱신 필요: 1 번/)
})

test("PR 없는 보고를 기다리는 항목에는 같은 브랜치의 PR 을 잇거나 그 머지를 반영하지 않는다", async () => {
  setStates({ "5": "MERGED", "9": "OPEN" })
  const report = step("1. 보고 받기(worker_done)", false)
  const workers = [worker("impl", "wa", "d1")]
  const items = [
    { id: "link", status: "doing", details: [report], workers },
    { id: "merge", status: "doing", pr: "5", details: [report, step("2. PR #5 정리", false)], workers },
    { id: "tag", status: "doing", details: [report, step("2. 정리 (#5 merge)", false)], workers },
  ]
  const got = await sync(items, ["--open-prs", JSON.stringify([{ number: 9, headRefName: "feat/a" }])])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.link.pr, undefined)
  assert.equal(got.board.merge["merged-pr"], undefined)
  assert.deepEqual(got.board.merge.details, items[1].details)
  assert.deepEqual(got.board.tag.details, items[2].details)
})
