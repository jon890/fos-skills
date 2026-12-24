// lib/board/board.ts 의 보드 항목 찾기(prNumbers, findBoardItems), 중간 PR 동작(lib/board/board-ops.ts 의 intermediateOps), 지시서의 중간 과정 줄(interimOf)을 본다. 보드는 임시 파일이다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { linkBoardPr, prTaskRef, findBoardItems, interimOf, noteLine, prNumbers, registerBoard, seedDefaultSteps } from "./board.ts"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { withGitHub } from "../github/port.ts"
import { boardWriteSeam } from "./board-file.ts"
import { intermediateOps, opArgs, rewriteFirst } from "./board-ops.ts"
import type { BoardOp } from "../../../../../modules/work-board/ops.ts"

const intermediateCommands = (...given: Parameters<typeof intermediateOps>) => intermediateOps(...given).map(opArgs)

let tmp = ""
let n = 0
test("통째 저장은 마지막 목록 하나가 맨 앞이고 나머지 동작의 순서는 같다", () => {
  const ops: BoardOp[] = [
    { kind: "set", id: "a", fields: { worktree: "" } },
    { kind: "set", id: "a", detail: ["옛 목록"] },
    { kind: "set", id: "a", detail: ["새 목록"] },
    { kind: "step", id: "a", number: "1" },
  ]
  assert.deepEqual(rewriteFirst(ops), [ops[2], ops[0], ops[3]])
  assert.deepEqual(rewriteFirst([ops[0]]), [ops[0]])
})
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "lib-board-"))
})
after(() => rmSync(tmp, { recursive: true, force: true }))

function board(items: unknown): string {
  n += 1
  const file = join(tmp, `board-${n}.json`)
  writeFileSync(file, JSON.stringify({ items }))
  return file
}

describe("prNumbers", () => {
  test("pr 칸의 숫자는 글자에 붙지 않은 것만 PR 번호로 읽는다", () => {
    const cases: [unknown, string[]][] = [
      ["#492 495", ["492", "495"]],
      ["492/495", ["492", "495"]],
      ["#492 (v2)", ["492"]],
      ["492, #495", ["492", "495"]],
      ["PR한2", []],
      ["", []],
      [null, []],
      [492, ["492"]],
    ]
    for (const [field, want] of cases) assert.deepEqual([...prNumbers(field)].sort(), want, JSON.stringify(field))
  })
})

describe("findBoardItems", () => {
  test("pr 칸에 그 PR 이 든 항목을 브랜치보다 먼저 찾는다", () => {
    const file = board([
      { id: "by-pr", pr: "#77, #78" },
      { id: "by-branch", branch: "feat/x" },
    ])
    assert.deepEqual(findBoardItems(file, "77", "feat/x", null, tmp), { by: "pr", ids: ["by-pr"] })
  })

  test("pr 칸에 없으면 pr 칸이 빈 항목을 브랜치나 워크트리 이름으로 찾는다", () => {
    const file = board([
      { id: "other-pr", pr: "12", branch: "feat/x" },
      { id: "branch", pr: "", branch: "feat/x" },
      { id: "worktree", worktree: "x-wt" },
      { id: "unrelated", branch: "feat/y", worktree: "y-wt" },
    ])
    assert.deepEqual(findBoardItems(file, "77", "feat/x", null, tmp), { by: "branch", ids: ["branch"] })
    assert.deepEqual(findBoardItems(file, "77", "feat/z", "x-wt", tmp), { by: "branch", ids: ["worktree"] })
    assert.deepEqual(findBoardItems(file, "77", "feat/x", "x-wt", tmp), { by: "branch", ids: ["branch", "worktree"] })
    assert.equal(findBoardItems(file, "77", "feat/z", null, tmp), null)
  })

  test("브랜치로 찾을 때 done 항목과 merged-pr 에 이 PR 이 든 항목은 뺀다", () => {
    const file = board([
      { id: "done", status: "done", branch: "feat/x" },
      { id: "handled", status: "doing", branch: "feat/x", "merged-pr": "#77" },
      { id: "open", status: "doing", branch: "feat/x", "merged-pr": 70 },
    ])
    assert.deepEqual(findBoardItems(file, "77", "feat/x", null, tmp), { by: "branch", ids: ["open"] })
  })

  test("pr 칸이 차 있어도 구현·후속 줄의 브랜치나 워크트리가 같고 그 줄의 pr 이 비었으면 줄로 찾는다", () => {
    const row = (role: string, worktree: string, branch: string, pr: number | null) => ({ role, worktree, branch, pr, status: "working", at: "2026-01-01", dispatch: null, endedAt: null })
    const file = board([
      { id: "rows", status: "doing", pr: 9, branch: "feat/b", workers: [row("impl", "wa", "feat/a", null), row("follow", "wb", "feat/b", 9)] },
      { id: "filled", status: "doing", pr: 9, workers: [row("impl", "wc", "feat/a", 5)] },
      { id: "review", status: "doing", pr: 9, workers: [row("review", "wd", "feat/a", null)] },
      { id: "handled", status: "doing", pr: 9, "merged-pr": "77", workers: [row("impl", "we", "feat/a", null)] },
    ])
    assert.deepEqual(findBoardItems(file, "77", "feat/a", null, tmp), { by: "branch", ids: ["rows"], rows: { rows: "wa" } })
    assert.deepEqual(findBoardItems(file, "77", "other", "wa", tmp), { by: "branch", ids: ["rows"], rows: { rows: "wa" } })
    assert.equal(findBoardItems(file, "77", "feat/z", null, tmp), null)
  })

  test("대표 브랜치로 찾은 항목도 같은 브랜치의 줄이 있으면 rows 에 담는다", () => {
    const file = board([
      {
        id: "rep",
        status: "doing",
        branch: "feat/b",
        workers: [{ role: "follow", worktree: "wb", branch: "feat/b", pr: null, stages: "pr=3,merge=4", status: "working", at: "2026-01-02", dispatch: null, endedAt: null }],
      },
    ])
    assert.deepEqual(findBoardItems(file, "77", "feat/b", null, tmp), { by: "branch", ids: ["rep"], rows: { rep: "wb" } })
  })

  test("줄의 pr 만 저장된 항목도 그 PR 로 찾는다", () => {
    const file = board([
      { id: "half", status: "doing", pr: 78, workers: [{ role: "follow", worktree: "wb", branch: "feat/b", pr: 77, status: "working", at: "2026-01-02", dispatch: null, endedAt: null }] },
    ])
    assert.deepEqual(findBoardItems(file, "77", "feat/z", null, tmp), { by: "pr", ids: ["half"] })
  })

  test("리뷰·검증 줄의 대상 PR 로는 항목을 찾지 않는다", () => {
    const row = (role: string, pr: number) => ({ role, worktree: "w" + role, branch: "x", pr, status: "working", at: "2026-01-02", dispatch: null, endedAt: null })
    const file = board([
      { id: "review-only", status: "doing", workers: [row("review", 77), row("verify", 77)] },
      { id: "impl", status: "doing", pr: 77 },
    ])
    assert.deepEqual(findBoardItems(file, "77", "feat/z", null, tmp), { by: "pr", ids: ["impl"] })
    const only = board([{ id: "review-only", status: "doing", workers: [row("review", 77)] }])
    assert.equal(findBoardItems(only, "77", "feat/z", null, tmp), null)
  })

  test("줄로 찾은 항목은 linkBoardPr 이 pr 칸에 더하고 그 줄의 pr 을 채운다", () => {
    const file = board([
      {
        id: "rows",
        status: "doing",
        pr: 9,
        branch: "feat/b",
        stages: "pr=1,merge=2",
        details: ["1. PR", "2. 머지"],
        workers: [{ role: "impl", worktree: "wa", branch: "feat/a", pr: null, status: "done", at: "2026-01-01", dispatch: null, endedAt: "2026-01-02" }],
      },
    ])
    assert.equal(linkBoardPr(tmp, file, "77", "feat/a"), "rows")
    const row = (JSON.parse(readFileSync(file, "utf8")) as { items: Array<Record<string, any>> }).items[0]
    assert.equal(row.pr, "9, 77")
    assert.equal(row.workers[0].pr, 77)
    assert.equal(row.workers[0].status, "done")
  })

  test("빈 브랜치 이름은 branch 칸이 없는 항목과 맞지 않는다", () => {
    const file = board([{ id: "blank" }])
    assert.equal(findBoardItems(file, "77", "", null, tmp), null)
  })

  test("숫자 id 는 문자열로 내고, 같은 PR 이 든 항목이 둘이면 모두 낸다", () => {
    const file = board([
      { id: 7, pr: "77" },
      { id: "b", pr: "#77" },
    ])
    assert.deepEqual(findBoardItems(file, "77", "feat/x", null, tmp), { by: "pr", ids: ["7", "b"] })
  })

  test("보드가 없거나 깨졌으면 null 이다", () => {
    assert.equal(findBoardItems(join(tmp, "missing.json"), "77", "feat/x", null, tmp), null)
    const broken = join(tmp, "broken.json")
    writeFileSync(broken, "{broken")
    assert.equal(findBoardItems(broken, "77", "feat/x", null, tmp), null)
  })
})

describe("intermediateOps", () => {
  test("남은 일 줄을 바꾸고 그 PR 의 끝나지 않은 단계를 끝내고 PR 을 merged-pr 로 옮긴다", () => {
    const steps = [
      { number: 1, done: false, text: "1. PR #77" },
      { number: 2, done: true, text: "2. PR #77 확인" },
      { number: 3, done: false, text: "3. PR #770" },
    ]
    const note = noteLine(["#78"], ["spec-b.md"])
    assert.equal(note, "남은 일: PR #78, 지시서 spec-b.md")
    assert.deepEqual(intermediateCommands("a", ["1. PR #77", "남은 일: 옛 줄"], steps, "77", note), [
      ["set", "a", "--detail", "1. PR #77", "--detail", "남은 일: PR #78, 지시서 spec-b.md"],
      ["step", "a", "1"],
      ["set", "a", "--pr", "", "--merged-pr", "77"],
    ])
  })

  test("merged-pr 에 든 앞 PR 을 지우지 않고 뒤에 더한다", () => {
    assert.deepEqual(intermediateCommands("a", [], [], "77", null, "70, 71"), [["set", "a", "--pr", "", "--merged-pr", "70, 71, 77"]])
    assert.deepEqual(intermediateCommands("a", [], [], "77", null, 77), [["set", "a", "--pr", "", "--merged-pr", "77"]])
  })

  test("하위 항목이 그대로면 다시 쓰지 않는다", () => {
    assert.equal(noteLine([], []), null)
    assert.deepEqual(intermediateCommands("a", [{ text: "1. 구현", done: false }], [], "77", null), [["set", "a", "--pr", "", "--merged-pr", "77"]])
  })
})

describe("interimOf", () => {
  test("중간 과정 줄의 PR 번호는 #N 을 먼저 읽고, 숫자가 없으면 null 이다", () => {
    assert.deepEqual(interimOf("# CI 고침\n중간 과정: PR #7\n"), { pr: "7" })
    assert.deepEqual(interimOf("# 리뷰\n- 중간 과정: 2차 PR #7\n"), { pr: "7" })
    assert.deepEqual(interimOf("중간 과정: 리뷰 반영"), { pr: null })
  })

  test("중간 과정 줄이 없으면 null 이다", () => {
    assert.equal(interimOf("# 새 기능\n보드 항목 id: a\n중간 과정 없이 만든다\n"), null)
    assert.equal(interimOf(""), null)
  })

  test("첫 ## 제목 뒤 본문이 인용한 중간 과정 줄은 읽지 않는다", () => {
    assert.equal(interimOf("# 지시서 규칙 고치기\n\n## 할 일\n1. 문서에 적는다\n- 중간 과정: PR #N 줄을 넣는다\n"), null)
    assert.deepEqual(interimOf("# CI 고침\n브랜치: `feat/x`\n중간 과정: PR #7\n\n## 할 일\n- 중간 과정: PR #8\n"), { pr: "7" })
  })
})

test("PR 업무 번호는 설정 규칙으로 읽고 한글과 기본 프로젝트를 받는다", () => {
  const repo = join(tmp, "refs")
  mkdirSync(join(repo, ".orch"), { recursive: true })
  const file = join(repo, ".orch/config.json")
  assert.equal(prTaskRef(repo, "[P/1] 제목"), null)
  writeFileSync(file, JSON.stringify({ finish: { task_pattern: String.raw`\[([^\]]+)\]` }, board: { task: { adapter: "dooray", web_url: "https://x.dooray.com", project: "P" } } }))
  assert.equal(prTaskRef(repo, "[458] 제목"), "P/458")
  assert.equal(prTaskRef(repo, "[한글/458] 제목"), "한글/458")
  assert.equal(prTaskRef(repo, "없음"), null)
  assert.equal(prTaskRef(repo, "[bad ref] 제목"), null)
})

test("하이픈으로 시작하는 업무 번호도 PR 과 함께 연결한다", () => {
  const file = board([{ id: "dash", status: "wait", branch: "feat/dash" }])
  assert.equal(linkBoardPr(tmp, file, "99", "feat/dash", "-x"), "dash")
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0]["task-ref"], "-x")
  assert.equal(findBoardItems(file, "99", "feat/dash", null, tmp)?.by, "pr")
})

test("기본 단계를 넣기 직전에 다른 명령이 단계를 더했으면 그 단계를 지우지 않고 기본 단계를 넣지 않는다", () => {
  const seeded = (race: Record<string, unknown> | null) => {
    const file = board([{ id: "a", status: "wait", details: ["인계 받음(원격): 요약"] }])
    boardWriteSeam.before = () => {
      delete boardWriteSeam.before
      if (race) writeFileSync(file, JSON.stringify({ items: [{ id: "a", status: "wait", ...race }] }))
    }
    try {
      seedDefaultSteps(tmp, file, "a")
    } finally {
      delete boardWriteSeam.before
    }
    const item = JSON.parse(readFileSync(file, "utf8")).items[0]
    return { details: item.details.map((line: string | { text: string }) => (typeof line === "string" ? line : line.text)), stages: item.stages }
  }
  assert.deepEqual(seeded(null), { details: ["인계 받음(원격): 요약", "1. PR 머지"], stages: "merge=1" })
  assert.deepEqual(seeded({ details: ["인계 받음(원격): 요약", { text: "1. 사용자가 더한 단계", done: false }] }), {
    details: ["인계 받음(원격): 요약", "1. 사용자가 더한 단계"],
    stages: undefined,
  })
  // 단계가 아닌 줄만 늘었으면 그 줄을 남기고 기본 단계를 넣는다
  assert.deepEqual(seeded({ details: ["인계 받음(원격): 요약", "뒤에 더한 설명"] }).details, ["인계 받음(원격): 요약", "뒤에 더한 설명", "1. PR 머지"])
})

describe("registerBoard", () => {
  const quiet = <T>(work: () => T, written: string[] = []): T => {
    const write = process.stderr.write
    process.stderr.write = ((chunk: string) => written.push(String(chunk)) > 0) as typeof process.stderr.write
    try {
      return work()
    } finally {
      process.stderr.write = write
    }
  }
  // 저장소 하나에 보드와 지시서를 두고 워크트리 new 에 띄운다. GitHub 조회는 모두 실패한다
  function launch(items: unknown[], text: string, before?: (file: string) => void) {
    const repo = mkdtempSync(join(tmp, "register-"))
    mkdirSync(join(repo, ".git"), { recursive: true })
    mkdirSync(join(repo, ".orch"))
    const file = join(repo, ".orch/board.json")
    const spec = join(repo, "spec.md")
    writeFileSync(file, JSON.stringify({ items }))
    writeFileSync(spec, `# 테스트\n${text}`)
    let first = true
    if (before)
      boardWriteSeam.before = () => {
        if (first) before(file)
        first = false
        return undefined
      }
    const saved = process.env.ORCH_DIR
    delete process.env.ORCH_DIR
    try {
      const written: string[] = []
      const got = quiet(() => withGitHub(new MemoryGitHub(), () => registerBoard(repo, spec, join(repo, "new"), "new", "review/new", "d1")), written)
      return { got, notice: written.join(""), items: JSON.parse(readFileSync(file, "utf8")).items as Record<string, any>[] }
    } finally {
      if (saved !== undefined) process.env.ORCH_DIR = saved
      delete boardWriteSeam.before
    }
  }
  const other = { id: "new", title: "이름만 같은 일", status: "doing", worktree: "impl-wt", branch: "feat/impl", details: [{ text: "1. 구현", done: false }] }

  test("대상을 못 찾은 리뷰와 검증은 이름이 같은 기존 항목을 고치지 않고 새 항목을 만든다", () => {
    for (const [text, role] of [
      ["리뷰 PR: #99", "review"],
      ["worker 역할: 검증", "verify"],
    ])
      for (const status of ["doing", "done", "decide"]) {
        const existing = { ...other, status }
        const made = launch([existing, { ...other, id: "new-r2" }], text)
        assert.deepEqual(made.items[0], existing)
        assert.equal(made.items.length, 3)
        assert.equal(made.items[2].id, "new-r3")
        assert.equal(made.items[2].workers[0].role, role)
        assert.deepEqual(made.got, { item: "new-r3", role, attached: false })
      }
  })

  test("새 리뷰 항목을 쓰기 직전에 같은 id 가 생기면 다음 이름으로 만들고 그 id 를 돌려준다", () => {
    const made = launch([], "리뷰 PR: #99", (file) => writeFileSync(file, JSON.stringify({ items: [other] })))
    assert.deepEqual(made.items[0], other)
    assert.equal(made.items[1].id, "new-r2")
    assert.equal(made.got?.item, "new-r2")
  })

  const rows = [1, 2].map((number) => ({ id: `r${number}`, number, name: `줄${number}`, requirements: [], after: [], status: "계획 전", prs: [] }))
  const feature = { id: "a", status: "doing", feature: "docs/features/a", details: [{ text: "1. 기능 technical-design", done: true }], workers: [], "pr-rows": rows }

  test("기능 단계가 없는 지시서의 PR 줄 번호도 그 줄에 배정한다", () => {
    const made = launch([feature], "보드 항목 id: a\nPR 줄: 2")
    assert.deepEqual(made.got?.prRow, { number: 2, name: "줄2" })
    assert.equal(made.items[0].workers[0]["pr-row"], "r2")
    const reviewed = launch([feature], "보드 항목 id: a\nPR 줄: 2\n리뷰 PR: #99")
    assert.equal(reviewed.items[0].workers[0]["pr-row"], "r2")
  })

  const merged = { ...feature, "pr-rows": [{ ...rows[0], status: "머지됨", prs: [{ repo: "", number: 91, merged: true }] }, rows[1]] }
  const absorbed = { ...feature, absorbed: ["old-item"] }

  test("PR 줄 번호가 틀려도 이미 뜬 worker 를 보드에 붙이고, 줄에 걸지 못했다고 알린다", () => {
    for (const [item, text, reason] of [
      [feature, "PR 줄: 9", /PR 줄 9 가 없다\. 있는 줄: 1 줄1, 2 줄2/],
      [feature, "PR 줄: 9\n리뷰 PR: #99", /PR 줄 9 가 없다/],
      [merged, "PR 줄: 1", /PR1 은 이미 머지됐다/],
      [{ ...feature, "pr-rows": undefined }, "PR 줄: 1", /항목에 PR 줄이 없다/],
    ] as const) {
      const made = launch([item], `보드 항목 id: a\n${text}`)
      assert.deepEqual(
        made.items[0].workers.map((row: Record<string, unknown>) => [row.worktree, row.dispatch, row["pr-row"]]),
        [["new", "d1", undefined]],
        text,
      )
      assert.match(made.notice, /^BOARD-PR-ROW-UNPICKED /m)
      assert.match(made.notice, reason)
      assert.equal(made.got?.prRow, undefined)
    }
    // 머지된 줄의 PR 을 다시 보는 리뷰는 그 줄에 붙는다
    assert.equal(launch([merged], "보드 항목 id: a\nPR 줄: 1\n리뷰 PR: #91").items[0].workers[0]["pr-row"], "r1")
  })

  test("다른 항목을 합친 항목에 틀린 PR 줄 번호로 띄워도 더한 머지 단계에 주인 worker 가 있다", () => {
    const good = launch([absorbed], "보드 항목 id: a\nPR 줄: 2").items[0]
    const made = launch([absorbed], "보드 항목 id: a\nPR 줄: 9")
    const [item] = made.items
    assert.deepEqual(item.details, good.details)
    assert.equal(item.stages, good.stages)
    assert.deepEqual(
      item.workers.map((row: Record<string, unknown>) => [row.worktree, row.stages]),
      good.workers.map((row: Record<string, unknown>) => [row.worktree, row.stages]),
    )
    assert.match(made.notice, /BOARD-PR-ROW-UNPICKED .*PR 줄 9 가 없다/)
  })

  test("줄을 고른 뒤 쓰기 직전에 그 PR 줄이 사라져도 worker 를 붙이고 알린다", () => {
    const made = launch([feature], "보드 항목 id: a\nPR 줄: 2", (file) => writeFileSync(file, JSON.stringify({ items: [{ ...feature, "pr-rows": [rows[0]] }] })))
    assert.equal(made.items[0].workers.length, 1)
    assert.equal(made.items[0].workers[0]["pr-row"], undefined)
    assert.match(made.notice, /BOARD-PR-ROW-UNPICKED .*PR 줄 2 가 없다/)
  })
})
