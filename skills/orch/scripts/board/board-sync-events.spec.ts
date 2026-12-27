// 보드 맞추기의 단계를 모두 끝낸 항목, 사건 단계, 갱신 필요 알림, 동시에 열린 PR 을 본다. 준비 도구는 board-sync-world.ts 에 있다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { describe, test } from "node:test"
import { tmp, board, states, setStates, run, sync, load, step, worker, git, gitRepo } from "../../tests/helpers/board-sync-world.ts"
import type { Json } from "../../tests/helpers/board-sync-world.ts"

describe("단계를 모두 끝낸 doing 항목", () => {
  test("열린 PR, 워크트리, 남은 일 줄이 없고 단계가 모두 끝났으면 done 으로 바꾼다", async () => {
    states["5"] = "CLOSED"
    const r = await sync([
      { id: "a", status: "doing", details: [step("1. 구현", true), "✓ 2. dev 화면 확인", "참고: 배경"] },
      { id: "closed", status: "doing", pr: "5", details: [step("1. 정리", true)] },
    ])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "done")
    assert.equal(r.board.closed.status, "done")
    assert.match(r.result.stdout, /board-sync: a 는 단계를 모두 끝냈고 열린 PR, 워크트리, 남은 일 줄이 없어 done 으로 바꾼다/)
  })

  test("남은 단계, 열린 PR, 남은 일 줄, 단계 없음이면 그대로 둔다", async () => {
    states["8"] = "OPEN"
    const items = [
      { id: "left", status: "doing", details: [step("1. 구현", true), step("2. 확인", false)] },
      { id: "open", status: "doing", pr: "8", details: [step("1. 구현", true)] },
      { id: "noted", status: "doing", details: [step("1. PR", true), step("남은 일: PR #9", false)] },
      { id: "empty", status: "doing", details: ["참고: 배경만 있다"] },
      { id: "unknown", status: "doing", pr: "99", details: [step("1. 구현", true)] },
    ]
    const before = JSON.stringify({ items })
    const r = await sync(items)
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(readFileSync(board, "utf8"), before)
  })

  test("worker 의 워크트리가 남아 있으면 그대로 둔다", async () => {
    gitRepo()
    const r = await sync([
      { id: "here", status: "doing", worktree: basename(tmp), details: [step("1. 구현", true)] },
      { id: "branch", status: "doing", branch: "main", details: [step("1. 구현", true)] },
      { id: "gone", status: "doing", worktree: "removed-wt", details: [step("1. 구현", true)] },
    ])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.here.status, "doing")
    assert.equal(r.board.branch.status, "doing")
    assert.equal(r.board.gone.status, "done")
  })
})

describe("손으로 쓴 사건 단계", () => {
  const details = () => ["1. PR (#7 pr)", "2. 머지 (#7 merge)", "3. 배포 (#7 deploy)", "4. 반영 (#7 release)", "5. 사람이 확인"].map((text) => step(text, false))
  test("항목의 PR 과 무관하게 꼬리표의 PR 을 읽고 수동 항목의 next 도 처리한다", async () => {
    states["7"] = "MERGED"
    states["8"] = "OPEN"
    const r = await sync([
      { id: "a", status: "doing", pr: 8, details: details() },
      { id: "g", status: "doing", next: details() },
      { id: "other", status: "doing", details: [step("1. 머지 (#8 merge)", false)] },
    ])
    assert.equal(r.code, 0, r.result.stderr)
    for (const [id, key] of [
      ["a", "details"],
      ["g", "next"],
    ]) {
      assert.deepEqual(
        r.board[id][key],
        details().map((d, i) => ({ ...d, done: i < 2 })),
      )
    }
    assert.equal(r.board.a.status, "doing")
    assert.equal(r.board.g.status, "doing")
    assert.deepEqual(r.board.other.details, [step("1. 머지 (#8 merge)", false)])
  })
  test("조회 실패와 dry-run 은 완료 값을 바꾸지 않는다", async () => {
    let r = await sync([{ id: "g", status: "doing", details: details() }], [], { env: { ORCH_OUTPUT: "short" } })
    assert.deepEqual(r.board.g.details, details())
    assert.match(r.result.stdout, /BOARD g event-skipped 2 PR #7 merge: PR 상태 조회 실패/)
    assert.match(r.result.stdout, /BOARD g remaining-events/)
    states["7"] = "MERGED"
    r = await sync([{ id: "g", status: "doing", details: details() }], ["--dry-run"])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.board.g.details, details())
    assert.match(r.result.stdout, /step g 2/)
  })
  test("머지 커밋이 포함된 배포 성공만 deploy 단계를 끝낸다", async () => {
    gitRepo()
    const sha = git(tmp, "rev-parse", "HEAD")
    mkdirSync(join(tmp, ".orch"), { recursive: true })
    writeFileSync(join(tmp, ".orch", "config.json"), JSON.stringify({ finish: { deploy_workflow: "deploy.yml", deploy_branch: "main" } }))
    states["7"] = "MERGED"
    states["merge:7"] = sha
    for (const conclusion of ["failure", "success"]) {
      states.runs = [{ headSha: sha, status: "completed", conclusion }]
      const r = await sync([{ id: "g", status: "doing", details: details() }])
      assert.equal(r.code, 0, r.result.stderr)
      assert.deepEqual(
        r.board.g.details,
        details().map((d, i) => ({ ...d, done: i < (conclusion === "success" ? 3 : 2) })),
      )
    }
  })
})

// 사용자 결정 2026-11-24: PR 본문의 완료 근거 블록은 보드 완료를 막지 않는다. 머지 사건은 PR MERGED 로 끝난다
test("머지된 기능 PR 은 본문의 후속 검증이 대기거나 본문 조회가 실패해도 done 으로 바꾼다", async () => {
  states["7"] = "MERGED"
  const head = "a".repeat(40)
  states["evidence:7"] = {
    headRefOid: head,
    headRefName: "feat/domain",
    body: `<!-- fos-feature-evidence -->
검증 커밋: ${head}
후속 검증: 대기 | 배포 후 smoke
<!-- /fos-feature-evidence -->`,
  }
  const items = [{ id: "a", status: "doing", pr: "#7", branch: "feat/domain", details: ["1. PR #7 머지와 검증"] }]
  const waiting = await sync(items)
  assert.equal(waiting.code, 0, waiting.result.stderr)
  assert.equal(waiting.board.a.status, "done")
  states.evidenceFails = true
  const failed = await sync([{ id: "b", status: "doing", pr: "#7", details: ["1. PR #7 머지와 검증"] }])
  assert.equal(failed.code, 0, failed.result.stderr)
  assert.equal(failed.board.b.status, "done")
  assert.doesNotMatch(failed.result.stdout, /근거/)
})

test("머지 사건 단계는 본문에 근거 블록이 없어도 PR MERGED 로 끝난다", async () => {
  states["7"] = "MERGED"
  states["evidence:7"] = { headRefOid: "a".repeat(40), headRefName: "feat/domain", body: "" }
  const r = await sync([{ id: "e", status: "doing", pr: "7", branch: "feat/domain", details: ["1. 머지 (#7 merge)", "2. 수동 확인"] }])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(r.board.e.details[0].done, true)
  assert.doesNotMatch(r.result.stdout, /기능 완료 근거/)
})

test("이미 끝난 사건 단계가 있는 둘째 PR 은 수동 단계가 남아도 못 맞춘 머지가 아니다", async () => {
  states["8"] = "MERGED"
  const r = await sync([{ id: "m", status: "doing", pr: "8", "merged-pr": "7", stages: "pr=1,merge=2", details: [step("1. PR", true), step("2. 머지", true), "3. 수동 확인"] }])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(r.board.m.status, "doing")
  assert.doesNotMatch(r.result.stdout, /BOARD-UNMATCHED/)
})

test("머지 꼬리표가 모두 끝나면 후속 머지만 기록하고 열린 PR 과 남은 단계는 보존한다", async () => {
  states["8"] = "MERGED"
  states["9"] = "OPEN"
  const details = [step("1. 머지 (#7 merge)", true), step("2. 배포 (#7 deploy)", false), step("3. 수동 확인", false)]
  const item = { id: "m", status: "doing", pr: "7, 8, 9", "merged-pr": "7", details }
  const r = await sync([item])
  assert.equal(r.code, 0, r.result.stderr)
  assert.deepEqual(r.board.m, { ...item, pr: "7, 9", "merged-pr": "7, 8" })
  assert.doesNotMatch(r.result.stdout, /BOARD-UNMATCHED/)
  const again = await run(["--board", board, "--repo", tmp])
  assert.equal(again.code, 0, again.stderr)
  assert.deepEqual(load().m, r.board.m)
})

test("보드에 PR 번호가 없어도 맡은 브랜치에서 후속 머지를 찾아 기록한다", async () => {
  states.list = [{ number: 8, headRefName: "feat/a", state: "MERGED" }]
  const details = [step("1. 머지 (#7 merge)", true), step("2. 수동 확인", false)]
  const item = { id: "m", status: "doing", branch: "feat/a", details }
  const r = await sync([item])
  assert.equal(r.code, 0, r.result.stderr)
  assert.deepEqual(r.board.m, { ...item, "merged-pr": 8 })
  assert.doesNotMatch(r.result.stdout, /BOARD-UNMATCHED/)
})

test("앞 사건 근거의 PR 이 머지되어도 다음 자동 단계는 남긴다", async () => {
  states["665"] = "MERGED"
  const r = await sync([{ id: "a", status: "doing", pr: "665", details: ["1. PR #665 구현", "2. [auto] PR4 (앞 사건: #665 merge)"] }])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(r.board.a.status, "doing")
  assert.equal(r.board.a.details[0].done, true)
  assert.equal(r.board.a.details[1].done, false)
})

test("못 맞춘 머지는 기록하고 다른 PR 은 따로 남기며 꼬리표로 풀면 지운다", async () => {
  states["7"] = "MERGED"
  states["8"] = "MERGED"
  const first = await sync([{ id: "a", status: "doing", pr: "7", details: ["1. 확인 (앞 사건: #7 merge)"] }])
  assert.match(first.result.stdout, /BOARD-UNMATCHED a PR #7/)
  const file = join(tmp, ".orch/state/board-unmatched.json")
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items.a["7"].notified, null)
  const second = await sync([{ ...first.board.a, pr: "8" }])
  assert.match(second.result.stdout, /BOARD-UNMATCHED a PR #8/)
  const fixed = await sync([{ ...second.board.a, details: ["1. 머지 (#7 merge)", "2. 수동 확인"] }])
  assert.equal(fixed.code, 0, fixed.result.stderr)
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8")).items.a), ["8"])
})

describe("갱신 필요 알림", () => {
  test("머지된 PR 번호가 든 끝나지 않은 단계를 항목 id, 단계 번호, PR 번호로 알리고 끝내지 않는다", async () => {
    states["481"] = "MERGED"
    states["9"] = "MERGED"
    const r = await sync([
      { id: "m", status: "doing", pr: "9", "merged-pr": "9", stages: "pr=1,merge=2", details: [step("1. PR", true), step("2. 머지", true), "3. 릴리스 #481 반영 확인", "4. 배포 뒤 확인"] },
    ])
    assert.equal(r.code, 0, r.result.stderr)
    assert.match(r.result.stdout, /m 갱신 필요: 3 번 단계가 머지된 PR #481 를 가리키지만 끝나지 않았다/)
    assert.notEqual((r.board.m.details as Json[])[2].done, true)
    assert.doesNotMatch(r.result.stdout, /4 번 단계/)
  })

  test("짧은 출력은 update-needed 한 줄이고 바뀐 항목 수에 세지 않는다", async () => {
    states["481"] = "MERGED"
    writeFileSync(join(tmp, "state.json"), JSON.stringify(states))
    writeFileSync(board, JSON.stringify({ items: [{ id: "a", status: "doing", details: ["1. 릴리스 #481 반영"] }] }))
    const r = await run(["--board", board, "--repo", tmp], { env: { ORCH_OUTPUT: "short" } })
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(r.stdout.trim().split("\n"), ["BOARD a update-needed 1 PR #481. 다음: 일이 끝났으면 orch board step a 1 done, 아니면 그대로 둔다", "BOARD-SYNC 0"])
  })

  test("열린 PR 이나 사건 꼬리표, 자동 진행 표시, 이 틱이 끝내는 단계, done 항목은 알리지 않는다", async () => {
    states["481"] = "OPEN"
    states["7"] = "MERGED"
    states["8"] = "MERGED"
    const r = await sync([
      { id: "open", status: "doing", details: ["1. 릴리스 #481 반영"] },
      { id: "tag", status: "doing", details: ["1. 릴리스 #8 반영 (#8 release)"] },
      { id: "auto", status: "doing", details: ["1. [auto] 릴리스 #8 반영"] },
      { id: "legacy", status: "doing", pr: "7", details: ["1. 구현 #7", "2. 남은 일"] },
      { id: "closed", status: "done", details: ["1. 릴리스 #8 반영"] },
      { id: "evidence", status: "doing", details: ["1. 다음 (앞 사건: #8 merge)"] },
    ])
    assert.equal(r.code, 0, r.result.stderr)
    assert.doesNotMatch(r.result.stdout, /갱신 필요/)
  })

  test("merged-pr 에 든 PR 은 조회하지 않고 머지된 것으로 본다", async () => {
    const r = await sync([{ id: "a", status: "doing", "merged-pr": "31", details: ["1. 릴리스 #31 반영"] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.match(r.result.stdout, /a 갱신 필요: 1 번 단계가 머지된 PR #31/)
  })
})

describe("갱신 필요 알림의 반복", () => {
  const shortRun = () => run(["--board", board, "--repo", tmp], { env: { ORCH_OUTPUT: "short" } })
  const prepare = (details: string[]) => {
    writeFileSync(join(tmp, "state.json"), JSON.stringify(states))
    writeFileSync(board, JSON.stringify({ items: [{ id: "a", status: "doing", "merged-pr": "481", details }] }))
  }

  test("같은 항목·단계·PR·글은 한 번만 알리고 dry-run 은 기록하지 않는다", async () => {
    prepare(["1. 릴리스 #481 반영"])
    const dry = await run(["--board", board, "--repo", tmp, "--dry-run"], { env: { ORCH_OUTPUT: "short" } })
    assert.match(dry.stdout, /update-needed 1 PR #481/)
    assert.match((await shortRun()).stdout, /BOARD a update-needed 1 PR #481/)
    assert.deepEqual((await shortRun()).stdout.trim().split("\n"), ["BOARD-SYNC 0"])
    assert.deepEqual((await shortRun()).stdout.trim().split("\n"), ["BOARD-SYNC 0"])
  })

  test("단계 글이 바뀌거나 해결됐다가 다시 생기면 다시 알린다", async () => {
    prepare(["1. 릴리스 #481 반영"])
    assert.match((await shortRun()).stdout, /update-needed 1 PR #481/)
    prepare(["1. 릴리스 #481 반영 다시"])
    assert.match((await shortRun()).stdout, /update-needed 1 PR #481/)
    prepare(["1. 릴리스 반영"])
    assert.doesNotMatch((await shortRun()).stdout, /update-needed/)
    prepare(["1. 릴리스 #481 반영 다시"])
    assert.match((await shortRun()).stdout, /update-needed 1 PR #481/)
  })
})
test("보드에서 사라졌다가 다시 생긴 항목은 갱신 필요를 다시 알리고, dry-run 은 사라진 항목의 기록을 지우지 않는다", async () => {
  states["7"] = "MERGED"
  const item = { id: "a", status: "doing", details: [step("1. #7 반영 확인", false)] }
  const other = { id: "b", status: "doing", details: [step("1. 구현", false)] }
  const told = async (items: Json[], extra: string[] = []) => /갱신 필요/.test((await sync(items, extra)).result.stdout)
  assert.equal(await told([other, item]), true)
  await told([other], ["--dry-run"])
  assert.equal(await told([other, item]), false)
  await told([other])
  assert.equal(await told([other, item]), true)
})

test("못 맞춘 머지 기록은 그 항목의 단계로만 정리하고, dry-run 은 기록을 지우지 않는다", async () => {
  states["7"] = "MERGED"
  const other = { id: "b", status: "doing", details: [step("1. 구현", true), step("2. [ask] 확인", true)] }
  const file = join(tmp, ".orch/state/board-unmatched.json")
  const records = () => Object.keys(JSON.parse(readFileSync(file, "utf8")).items)
  const first = await sync([other, { id: "a", status: "doing", pr: "7", details: [step("1. 확인", false)] }])
  assert.match(first.result.stdout, /BOARD-UNMATCHED a PR #7/)
  assert.deepEqual(records(), ["a"])
  await sync([other], ["--dry-run"])
  assert.deepEqual(records(), ["a"])
  const gone = await sync([other])
  assert.equal(gone.code, 0, gone.result.stderr)
  assert.deepEqual(records(), [])
})

test("PR 제목의 번호는 PR 을 새로 연결할 때 빈 업무 칸에만 저장한다", async () => {
  mkdirSync(join(tmp, ".orch"), { recursive: true })
  writeFileSync(join(tmp, ".orch/config.json"), JSON.stringify({ finish: { task_pattern: String.raw`\[([^\]]+)\]` } }))
  for (const supplied of [false, true]) {
    const prs = ["empty", "kept", "linked", "url"].map((headRefName, i) => ({ number: i + 7, headRefName, title: "[한글-프로젝트/458] 고침" }))
    states.list = prs
    const got = await sync(
      [
        { id: "empty", status: "wait", branch: "empty" },
        { id: "kept", status: "wait", branch: "kept", "task-ref": "P/1" },
        { id: "linked", status: "wait", branch: "linked", pr: 9 },
        { id: "url", status: "wait", branch: "url", task: "https://x/1" },
      ],
      supplied ? ["--open-prs", JSON.stringify(prs)] : [],
    )
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.empty["task-ref"], "한글-프로젝트/458")
    assert.equal(got.board.kept["task-ref"], "P/1")
    assert.equal(got.board.linked["task-ref"], undefined)
    assert.equal(got.board.url["task-ref"], undefined)
  }
})

test("하이픈으로 시작하는 PR 업무 번호를 옵션과 구분한다", async () => {
  mkdirSync(join(tmp, ".orch"), { recursive: true })
  writeFileSync(join(tmp, ".orch/config.json"), JSON.stringify({ finish: { task_pattern: String.raw`\[([^\]]+)\]` } }))
  const got = await sync([{ id: "dash", status: "wait", branch: "feat/dash" }], ["--open-prs", JSON.stringify([{ number: 99, headRefName: "feat/dash", title: "[-x] 고침" }])])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.dash["task-ref"], "-x")
  assert.equal(String(got.board.dash.pr), "99")
})

describe("board-sync 동시에 열린 PR", () => {
  const four = [step("1. PR", false), step("2. 머지", false), step("3. PR (wb)", false), step("4. 머지 (wb)", false)]
  const rows = (extra = {}) => [
    worker("impl", "wa", "d1", { pr: 7, status: "done", endedAt: "2026-01-02" }),
    worker("follow", "wb", "d2", { branch: "feat/b", pr: 9, stages: "pr=3,merge=4", at: "2026-01-03", ...extra }),
  ]
  const item = (extra: Json = {}): Json => ({ id: "a", status: "doing", stages: "pr=1,merge=2", pr: "7, 9", worktree: "wb", branch: "feat/b", details: four, workers: rows(), ...extra })
  const done = (...numbers: number[]) => four.map((d, i) => (numbers.includes(i + 1) ? { ...d, done: true } : d))
  const config = (body: unknown) => {
    mkdirSync(join(tmp, ".orch"), { recursive: true })
    writeFileSync(join(tmp, ".orch", "config.json"), JSON.stringify(body))
  }

  test("열린 PR 마다 자기 묶음의 [pr] 단계를 끝내고 pr 칸에 두 번호를 둔다", async () => {
    setStates({ "7": "OPEN", "9": "OPEN" })
    const r = await sync([item()])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.pr, "7, 9")
    assert.deepEqual(r.board.a.details, done(1, 3))
  })

  test("뒤 PR 만 머지되면 뒤 묶음만 끝내고 판정 함수를 부르지 않으며 pr 칸에는 앞 PR 이 남는다", async () => {
    // task_pattern 이 있고 info:9 가 없으면 판정 함수를 부를 때 조회 실패로 다시 판정하게 된다. 부르지 않으면 반영된다
    config({ finish: { task_pattern: "^\\[(PROJ-[0-9]+)\\]" } })
    setStates({ "7": "OPEN", "9": "MERGED" })
    const r = await sync([item()])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.equal(r.board.a.pr, 7)
    assert.equal(r.board.a["merged-pr"], 9)
    assert.deepEqual(r.board.a.details, done(1, 3, 4))
  })

  test("앞 PR 이 머지되면 마지막 PR 이라 done 이 되고 뒤 묶음도 끝난 채 남는다", async () => {
    config({ finish: { task_pattern: "^\\[(PROJ-[0-9]+)\\]" } })
    setStates({ "7": "MERGED", "info:7": { title: "[PROJ-1] 작업", headRefName: "feat/a" } })
    const r = await sync([item({ pr: 7, "merged-pr": 9, details: done(3, 4) })])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "done")
    assert.deepEqual(r.board.a.details, done(1, 2, 3, 4))
    assert.equal(r.board.a["merged-pr"], "9, 7")
  })

  test("두 PR 이 같은 틱에 머지되면 번호가 작은 PR 만 반영하고 마지막 PR 로 보지 않는다", async () => {
    config({ finish: { task_pattern: "^\\[(PROJ-[0-9]+)\\]" } })
    setStates({ "7": "MERGED", "9": "MERGED", "info:9": { title: "[PROJ-1] 작업", headRefName: "feat/b" }, "info:7": { title: "[PROJ-1] 작업", headRefName: "feat/a" } })
    const r = await sync([item()])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.equal(r.board.a.pr, 9)
    assert.equal(r.board.a["merged-pr"], 7)
    assert.deepEqual(r.board.a.details, done(1, 2))
    setStates({ "7": "MERGED", "9": "MERGED", "info:9": { title: "[PROJ-1] 작업", headRefName: "feat/b" } })
    const next = await run(["--board", board, "--repo", tmp])
    assert.equal(next.code, 0, next.stderr)
    assert.equal(load().a.status, "done")
    assert.deepEqual(load().a.details, done(1, 2, 3, 4))
  })

  test("남은 PR 의 상태를 읽지 못하면 항목을 고치지 않는다", async () => {
    setStates({ "9": "MERGED" })
    const r = await sync([item()])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.board.a.details, four)
    assert.equal(r.board.a.pr, "7, 9")
    assert.equal("merged-pr" in r.board.a, false)
  })

  test("앞 PR 이 머지 없이 닫혔어도 열린 뒤 PR 의 [pr] 단계를 끝낸다", async () => {
    setStates({ "7": "CLOSED", "9": "OPEN" })
    const r = await sync([item()])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.board.a.details, done(3))
  })

  test("후속 줄의 PR 을 이어도 대표 브랜치 칸은 두고 빈 업무 칸은 채운다", async () => {
    config({ finish: { task_pattern: "^\\[(PROJ-[0-9]+)\\]" } })
    setStates({ "7": "OPEN", "9": "OPEN" })
    const r = await sync(
      [item({ pr: 7, branch: "feat/a", worktree: "wa", workers: rows({ pr: null }) })],
      ["--open-prs", JSON.stringify([{ number: 9, headRefName: "feat/b", title: "[PROJ-1] 후속" }])],
    )
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.pr, "7, 9")
    assert.equal(r.board.a.branch, "feat/a")
    assert.equal(r.board.a["task-ref"], "PROJ-1")
  })

  test("done_after 가 deploy 면 마지막으로 머지된 PR 의 배포 성공 뒤에 done 이다", async () => {
    gitRepo()
    const sha = git(tmp, "rev-parse", "HEAD")
    config({ board: { done_after: "deploy" }, finish: { task_pattern: "^\\[(PROJ-[0-9]+)\\]", deploy_workflow: "deploy.yml", deploy_branch: "main" } })
    const five = [step("1. PR", false), step("2. 머지", false), step("3. 배포", false), step("4. PR (wb)", false), step("5. 머지 (wb)", false)]
    const base = (extra: Json = {}): Json => item({ stages: "pr=1,merge=2,deploy=3", details: five, workers: rows({ stages: "pr=4,merge=5" }), ...extra })
    // 뒤 PR 이 먼저 머지됐다. 앞 PR 이 열려 있으니 배포를 보지 않는다
    setStates({ "7": "OPEN", "9": "MERGED", "merge:9": sha, "info:7": { title: "[PROJ-1] 작업", headRefName: "feat/a" }, runs: [{ headSha: sha, status: "completed", conclusion: "success" }] })
    let r = await sync([base()])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.deepEqual(
      (r.board.a.details as Json[]).map((d) => d.done),
      [true, false, false, true, true],
    )
    // 앞 PR 이 마지막으로 머지됐다. 배포가 끝나지 않았으면 done 이 아니다
    setStates({ "7": "MERGED", "merge:7": sha, "info:7": { title: "[PROJ-1] 작업", headRefName: "feat/a" }, runs: [{ headSha: sha, status: "in_progress", conclusion: null }] })
    r = await sync([{ ...(r.board.a as Json) }])
    assert.equal(r.board.a.status, "doing")
    assert.deepEqual(
      (r.board.a.details as Json[]).map((d) => d.done),
      [true, true, false, true, true],
    )
    assert.equal(r.board.a["merged-pr"], "9, 7")
    // 배포가 성공하면 done 이다
    setStates({ "7": "MERGED", "merge:7": sha, "info:7": { title: "[PROJ-1] 작업", headRefName: "feat/a" }, runs: [{ headSha: sha, status: "completed", conclusion: "success" }] })
    r = await sync([{ ...(r.board.a as Json) }])
    assert.equal(r.board.a.status, "done")
    assert.deepEqual(
      (r.board.a.details as Json[]).map((d) => d.done),
      [true, true, true, true, true],
    )
  })

  test("배포를 기다리는 동안 이은 후속 PR 이 열려 있으면 앞 PR 의 배포가 성공해도 남은 단계를 끝내지 않고 항목을 닫지 않는다", async () => {
    gitRepo()
    const sha = git(tmp, "rev-parse", "HEAD")
    git(tmp, "commit", "--allow-empty", "-q", "-m", "later")
    const later = git(tmp, "rev-parse", "HEAD")
    config({ board: { done_after: "deploy" }, finish: { deploy_workflow: "deploy.yml", deploy_branch: "main", task_pattern: "^\\[(PROJ-[0-9]+)\\]" } })
    const five = [step("1. PR", true), step("2. 머지", true), step("3. 배포", false), step("4. PR (wb)", true), step("5. 머지 (wb)", false)]
    const info = (headRefName: string) => ({ title: "[PROJ-1] 작업", headRefName })
    const deployed = { "7": "MERGED", "info:7": info("feat/a"), "info:9": info("feat/b"), "merge:7": sha, runs: [{ headSha: sha, status: "completed", conclusion: "success" }] }
    for (const [stages, details] of [
      ["pr=4,merge=5", five],
      [undefined, five.slice(0, 3)],
    ] as const) {
      setStates({ ...deployed, "9": "OPEN" })
      const r = await sync([item({ stages: "pr=1,merge=2,deploy=3", "merged-pr": 7, details, workers: rows({ stages }) })])
      assert.equal(r.code, 0, r.result.stderr)
      assert.equal(r.board.a.status, "doing", String(stages))
      assert.equal(r.board.a.pr, "7, 9", String(stages))
      assert.deepEqual(
        (r.board.a.details as Json[]).map((d) => d.done),
        details.map((d) => d.done),
        String(stages),
      )
      // 후속 PR 이 머지돼도 그 배포가 성공하기 전에는 앞 PR 의 배포로 닫지 않는다
      const merged = { ...deployed, "9": "MERGED", "merge:9": later }
      const ticks = async (state: Json) => {
        setStates(state)
        writeFileSync(join(tmp, "state.json"), JSON.stringify(states))
        for (let tick = 0; tick < 3; tick++) assert.equal((await run(["--board", board, "--repo", tmp])).code, 0)
        return load().a.status
      }
      assert.equal(await ticks(merged), "doing", String(stages))
      assert.equal(await ticks({ ...merged, runs: [{ headSha: later, status: "completed", conclusion: "success" }] }), "done", String(stages))
    }
  })

  test("done_after 기본(merge)이면 마지막 PR 머지 때 done 이고 배포 단계는 남는다", async () => {
    const five = [step("1. PR", true), step("2. 머지", false), step("3. 배포", false), step("4. PR (wb)", true), step("5. 머지 (wb)", true)]
    config({ finish: { task_pattern: "^\\[(PROJ-[0-9]+)\\]" } })
    setStates({ "7": "MERGED", "info:7": { title: "[PROJ-1] 작업", headRefName: "feat/a" } })
    const r = await sync([item({ stages: "pr=1,merge=2,deploy=3", pr: 7, "merged-pr": 9, details: five, workers: rows({ stages: "pr=4,merge=5" }) })])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "done")
    assert.deepEqual(
      (r.board.a.details as Json[]).map((d) => d.done),
      [true, true, false, true, true],
    )
  })

  test("후속 줄은 자기 브랜치의 열린 PR 을 pr 칸과 줄에 잇고 앞 줄의 브랜치도 잇는다", async () => {
    const open = JSON.stringify([
      { number: 7, headRefName: "feat/a", title: "a" },
      { number: 9, headRefName: "feat/b", title: "b" },
    ])
    const r = await sync(
      [
        item({
          pr: undefined,
          workers: [worker("impl", "wa", "d1", { status: "done", endedAt: "2026-01-02" }), worker("follow", "wb", "d2", { branch: "feat/b", stages: "pr=3,merge=4", at: "2026-01-03" })],
        }),
      ],
      ["--open-prs", open],
    )
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.pr, "9, 7")
    const linked = r.board.a.workers as Json[]
    assert.equal(linked[0].pr, 7)
    assert.equal(linked[1].pr, 9)
    assert.equal(r.board.a.branch, "feat/b")
    assert.deepEqual(r.board.a.details, done(1, 3))
  })

  test("대표가 후속 줄로 바뀐 항목은 앞 구현 줄의 브랜치에 열린 PR 을 더한다", async () => {
    const open = JSON.stringify([
      { number: 7, headRefName: "feat/a", title: "a" },
      { number: 9, headRefName: "feat/b", title: "b" },
    ])
    setStates({ "9": "OPEN" })
    const r = await sync(
      [
        item({
          pr: 9,
          workers: [worker("impl", "wa", "d1", { status: "done", endedAt: "2026-01-02" }), worker("follow", "wb", "d2", { branch: "feat/b", pr: 9, stages: "pr=3,merge=4", at: "2026-01-03" })],
        }),
      ],
      ["--open-prs", open],
    )
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.pr, "9, 7")
    assert.equal((r.board.a.workers as Json[])[0].pr, 7)
    assert.equal(r.board.a.branch, "feat/b")
    assert.deepEqual(r.board.a.details, done(1, 3))
  })

  test("후속 묶음 단계에 머지된 PR 번호가 적혀 있어도 갱신 필요 알림이 나오지 않는다", async () => {
    setStates({ "7": "OPEN", "9": "MERGED" })
    const noted = [step("1. PR", false), step("2. 머지", false), step("3. PR (wb) #9", false), step("4. 머지 (wb) #9", false)]
    const r = await sync([item({ pr: 7, "merged-pr": 9, details: noted })])
    assert.equal(r.code, 0, r.result.stderr)
    assert.doesNotMatch(r.result.stdout, /갱신 필요/)
  })
})

test("지운 목표 집계 옵션은 사용법 오류로 거절한다", async () => {
  for (const flag of ["--goal", "--goal-items"]) {
    const result = await run([flag, "x"])
    assert.equal(result.code, 2)
  }
})

test("단계 글의 16진 id 앞부분이 머지된 PR 번호와 같아도 그 단계를 끝내지 않고 못 맞춘 머지로 알린다", async () => {
  states["49"] = "MERGED"
  const details = [step("1. 인계 #49dfc2f9 확인", false)]
  const r = await sync([
    { id: "a", status: "doing", pr: "49", details },
    { id: "b", status: "doing", details },
  ])
  assert.equal(r.code, 0, r.result.stderr)
  assert.deepEqual([r.board.a.status, r.board.a.details, r.board.a["merged-pr"]], ["doing", details, 49])
  assert.doesNotMatch(r.result.stdout, /갱신 필요/)
  assert.match(r.result.stdout, /BOARD-UNMATCHED a PR #49/)
})

describe("머지 꼬리표가 모두 끝난 항목의 후속 머지", () => {
  const details = [step("1. 머지 (#7 merge)", true), step("2. 수동 확인", false)]
  const item = (extra: Json): Json => ({ id: "a", status: "doing", pr: "8", "merged-pr": "7", details, ...extra })

  for (const [name, extra, state] of [
    ["끝나지 않은 머지 꼬리표가 남았으면 기록하지 않는다", { details: [...details, step("3. 머지 (#9 merge)", false)] }, { "9": "OPEN" }],
    ["이미 기록한 PR 은 pr 칸에 그대로 둔다", { pr: "8", "merged-pr": "7, 8" }, {}],
    ["꼬리표가 가리키는 PR 은 후속 머지로 보지 않는다", { pr: "7", "merged-pr": undefined }, { "7": "MERGED" }],
    ["열린 후속 PR 이 있으면 같은 브랜치의 다른 머지를 찾지 않는다", { pr: "9", branch: "feat/a" }, { "9": "OPEN", list: [{ number: 8, headRefName: "feat/a", state: "MERGED" }] }],
  ] as [string, Json, Json][]) {
    test(name, async () => {
      setStates({ "8": "MERGED", ...state })
      const before = JSON.parse(JSON.stringify(item(extra))) as Json
      const r = await sync([before], ["--open-prs", "[]"])
      assert.equal(r.code, 0, r.result.stderr)
      assert.deepEqual(r.board.a, before)
      assert.match(r.result.stdout, /바뀐 항목 없음/)
    })
  }

  test("연동 요청의 항목과 마무리가 돌고 있는 PR 은 PR 마무리에 맡긴다", async () => {
    setStates({ "8": "MERGED", "10": "MERGED" })
    mkdirSync(join(tmp, ".orch/state/requests"), { recursive: true })
    writeFileSync(
      join(tmp, ".orch/state/requests/R1.json"),
      JSON.stringify({ id: "R1", number: 1, repo: tmp, title: "연동 요청", state: "accepted", from: { repo: tmp, run: "r" }, delivery_id: "approval", board: { to: "a" }, scope_version: 2 }),
    )
    mkdirSync(join(tmp, ".orch/queue"), { recursive: true })
    writeFileSync(join(tmp, ".orch/queue/finish-10.pid"), String(process.pid))
    const items = [item({}), item({ id: "b", pr: "10" })]
    const r = await sync(items)
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual([r.board.a, r.board.b], items)
  })
})

describe("사건 단계의 조건", () => {
  const doneOf = (item: Json) => (item.details as Json[]).map((one) => one.done)

  test("되돌린 PR 은 머지 단계만 다시 끝내지 않고, 다른 사건은 끝내고 지난 시각 대기는 표시만 뗀다", async () => {
    setStates({ "7": "MERGED" })
    const details = [step("1. PR (#7 pr)", false), step("2. 머지 (#7 merge)", false), step("3. [wait: 2020-01-01 00:00] 확인", false)]
    const r = await sync([{ id: "a", status: "doing", "auto-undone": ["7"], details }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(doneOf(r.board.a), [true, false, false])
    assert.equal((r.board.a.details as Json[])[2].text, "3. 확인")
  })

  test("한 틱에 같은 PR 의 머지 단계를 모두 끝내고 다른 PR 의 열림 단계도 끝낸다", async () => {
    setStates({ "7": "MERGED", "8": "OPEN" })
    const details = [step("1. 머지 (#7 merge)", false), step("2. 문서 (#7 merge)", false), step("3. 후속 PR (#8 pr)", false)]
    const r = await sync([{ id: "a", status: "doing", details }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(doneOf(r.board.a), [true, true, true])
  })

  test("배포 설정이 없는 저장소의 배포 단계는 머지 커밋을 읽어도 끝내지 않는다", async () => {
    gitRepo()
    setStates({ "7": "MERGED", "merge:7": git(tmp, "rev-parse", "HEAD") })
    const r = await sync([{ id: "a", status: "doing", details: [step("1. 배포 (#7 deploy)", false)] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(doneOf(r.board.a), [false])
  })

  test("시각이 지난 대기라도 이미 끝난 단계는 다시 쓰지 않고, PR 의 머지를 기다리는 단계는 시각이 지나도 끝내지 않는다", async () => {
    setStates({ "8": "OPEN" })
    const due = "[wait: 2020-01-01 00:00] 확인"
    const items = [
      { id: "ended", status: "doing", details: [step(`1. ${due}`, true), step("2. 구현", false)] },
      { id: "event", status: "doing", pr: "8", stages: "merge=1", details: [step(`1. ${due}`, false), step("2. 구현", false)] },
    ]
    const r = await sync(items)
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(doneOf(r.board.event), [false, false])
    assert.deepEqual(r.board.ended, items[0])
    assert.doesNotMatch(r.result.stdout, /ended/)
  })
})
