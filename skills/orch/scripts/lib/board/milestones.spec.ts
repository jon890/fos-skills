// lib/board/milestones.ts 의 단계 정의 읽기, 기본 단계, 설정 판정, 사건마다 끝낼 보드 동작(lib/board/board-ops.ts)을 명령 꼴(opArgs)로 본다. 설정 파일은 임시 폴더에 쓴다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { ConfigError } from "../config.ts"
import { boardSettings, DEFAULT_STEPS, doneStep, eventKinds, eventNumbers, milestoneLines, parseSteps, prStages, specSteps, stagesOf, stagesText } from "./milestones.ts"
import type { Stages } from "./milestones.ts"
import { advanceOps, mergedOps, opArgs, prMergeOps } from "./board-ops.ts"

// 동작을 명령 꼴 글로 바꿔 기대값을 읽기 쉽게 둔다
const advanceCommands = (...given: Parameters<typeof advanceOps>) => {
  const got = advanceOps(...given)
  return { cmds: got.ops.map(opArgs), done: got.done }
}

const mergedCommands = (...given: Parameters<typeof mergedOps>) => {
  const got = mergedOps(...given)
  return { cmds: got.ops.map(opArgs), done: got.done }
}

const prMergeEdits = (...given: Parameters<typeof prMergeOps>) => prMergeOps(...given).map(opArgs)

const saved = { ORCH_DIR: process.env.ORCH_DIR, GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES }
let tmp = ""
let n = 0
before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "lib-milestones-")))
  // 임시 폴더 위의 git 저장소를 올라가 찾지 않게 막는다
  process.env.GIT_CEILING_DIRECTORIES = tmp
  delete process.env.ORCH_DIR
})
after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(tmp, { recursive: true, force: true })
})

// config.json 을 둔 새 저장소 폴더
function repo(config: unknown): string {
  n += 1
  const dir = join(tmp, `repo-${n}`)
  mkdirSync(join(dir, ".orch"), { recursive: true })
  if (config !== undefined) writeFileSync(join(dir, ".orch", "config.json"), JSON.stringify(config))
  return dir
}

const steps = (...rows: [number, boolean][]) => rows.map(([number, done]) => ({ number, done, text: `${number}. 단계` }))

describe("단계 정의", () => {
  test("꼬리표는 사건이 끝내는 단계, 꼬리표 없는 줄은 수동 단계다", () => {
    assert.deepEqual(parseSteps(["[pr] 구현과 PR", "QA 확인", "[MERGE] 기준 브랜치 머지"]), [
      { kind: "pr", text: "구현과 PR" },
      { kind: null, text: "QA 확인" },
      { kind: "merge", text: "기준 브랜치 머지" },
    ])
  })

  test("모르는 꼬리표, 같은 꼬리표 둘, 빈 본문은 Error 다", () => {
    assert.throws(() => parseSteps(["[qa] 확인"]), /꼬리표는/)
    assert.throws(() => parseSteps(["[pr] 하나", "[pr] 둘"]), /\[pr\] 가 둘이다/)
    assert.throws(() => parseSteps(["[pr] "]), /본문이 비었다/)
  })

  test("지시서의 보드 단계 절은 번호 줄만 읽고 다음 절에서 멈춘다", () => {
    const text = "# 일\n\n## 보드 단계\n1. [pr] 구현\n   설명 줄\n2) [merge] 머지\n\n## 할 일\n1. 구현 세부\n"
    assert.deepEqual(specSteps(text), [
      { kind: "pr", text: "구현" },
      { kind: "merge", text: "머지" },
    ])
    assert.equal(specSteps("# 일\n\n## 할 일\n1. 구현\n"), null)
    assert.equal(specSteps("# 일\n\n## 보드 단계\n번호 없는 줄\n"), null)
  })

  test("기본 단계는 머지 때 끝나는 「PR 머지」 한 줄이다", () => {
    assert.deepEqual(DEFAULT_STEPS, [{ kind: "merge", text: "PR 머지" }])
    assert.deepEqual(milestoneLines([...DEFAULT_STEPS]), { details: ["1. PR 머지"], stages: { merge: 1 } })
  })

  test("「PR 머지」 한 줄 묶음에 PR 번호를 적고 옛 두 줄과 이미 적힌 줄은 그대로 둔다", () => {
    const one = { id: "a", stages: "merge=1", details: [{ text: "1. PR 머지", done: false }] }
    assert.deepEqual(prMergeEdits(one, ["12"]), [["step-edit", "a", "1", "1. PR #12 머지"]])
    assert.deepEqual(prMergeEdits({ ...one, details: [{ text: "1. PR #12 머지", done: false }] }, ["12"]), [])
    assert.deepEqual(prMergeEdits({ ...one, details: [{ text: "1. 배포 전 머지", done: false }] }, ["12"]), [["step-edit", "a", "1", "1. 배포 전 머지 #12"]])
    assert.deepEqual(
      prMergeEdits(
        {
          id: "a",
          stages: "pr=1,merge=2",
          details: [
            { text: "1. PR", done: false },
            { text: "2. 머지", done: false },
          ],
        },
        ["12"],
      ),
      [],
    )
    // 후속 묶음 줄(merge=2)의 PR 은 그 줄에 적는다
    const follow = {
      ...one,
      details: [
        { text: "1. PR #12 머지", done: true },
        { text: "2. PR 머지 (wb)", done: false },
      ],
      workers: [{ role: "follow", worktree: "wb", branch: "b", pr: 13, stages: "merge=2", status: "working", at: "2026-01-02", endedAt: null }],
    }
    assert.deepEqual(prMergeEdits(follow, ["12", "13"]), [["step-edit", "a", "2", "2. PR #13 머지 (wb)"]])
  })

  test("단계 줄과 stages 를 시작 번호부터 만들고 stages 칸을 읽는다", () => {
    const made = milestoneLines(parseSteps(["[pr] PR", "확인", "[release] 출시"]), 4)
    assert.deepEqual(made.details, ["4. PR", "5. 확인", "6. 출시"])
    assert.equal(stagesText(made.stages), "pr=4,release=6")
    assert.deepEqual(stagesOf({ stages: "pr=4, release=6" }), { pr: 4, release: 6 })
    assert.equal(stagesOf({ stages: "" }), null)
    assert.equal(stagesOf({ stages: "qa=1" }), null)
    assert.equal(stagesOf({}), null)
  })
})

describe("boardSettings", () => {
  test("자동 진행 값은 다른 보드 설정을 읽을 때 검사하지 않는다", () => {
    for (const auto_advance of ["no", false]) assert.deepEqual(boardSettings(repo({ board: { auto_advance } })), boardSettings(repo(undefined)))
  })
  test("설정이 없으면 단계도 done 지점도 배포도 없다", () => {
    assert.deepEqual(boardSettings(repo(undefined)), { steps: null, doneAfter: null, deploy: null, taskLine: null })
  })

  test("board 절과 finish 의 배포 설정을 읽는다", () => {
    const got = boardSettings(repo({ board: { steps: ["[pr] PR"], done_after: "deploy" }, finish: { deploy_workflow: "d.yml", deploy_branch: "stage" } }))
    assert.deepEqual(got, { steps: [{ kind: "pr", text: "PR" }], doneAfter: "deploy", deploy: { workflow: "d.yml", branch: "stage" }, taskLine: null })
  })

  test("board.task_line 을 m, u 플래그 정규식으로 읽는다", () => {
    const { taskLine } = boardSettings(repo({ board: { task_line: "^이슈: (?<number>#\\d+)" } }))
    assert.equal(taskLine?.flags, "mu")
    assert.equal(taskLine?.exec("머리\n이슈: #12\n")?.groups?.number, "#12")
  })

  test("틀린 값과 모르는 키는 ConfigError 다", () => {
    for (const board of [
      { steps: [] },
      { steps: "PR" },
      { steps: ["[qa] x"] },
      { done_after: "pr" },
      { done_after: "later" },
      { colour: "red" },
      { task_line: "" },
      { task_line: "(" },
      { task_line: "이슈: #\\d+" },
    ]) {
      assert.throws(() => boardSettings(repo({ board })), ConfigError, JSON.stringify(board))
    }
  })
})

describe("사건마다 끝낼 단계", () => {
  const stages = { pr: 1, merge: 2, deploy: 3, release: 4 }

  test("done 지점은 done_after(기본 merge)의 단계이고 항목에 없으면 가장 늦은 사건 단계다", () => {
    assert.equal(doneStep(stages, null), 2)
    assert.equal(doneStep(stages, "release"), 4)
    assert.equal(doneStep(stages, "deploy"), 3)
    assert.equal(doneStep({ pr: 1, merge: 2 }, "release"), 2)
    assert.equal(doneStep({ pr: 1, release: 3 }, null), 3)
    assert.equal(doneStep({}, null), null)
  })

  test("PR 이 열리면 pr 단계만 끝낸다", () => {
    const got = advanceCommands("a", steps([1, false], [2, false], [3, false], [4, false]), stages, "pr", { last: false, doneAfter: null })
    assert.deepEqual(got, { cmds: [["step", "a", "1"]], done: false })
  })

  test("마지막 PR 의 배포는 앞 단계까지 끝내고 done 지점 전이면 doing 으로 둔다", () => {
    const got = advanceCommands("a", steps([1, true], [2, false], [3, false], [4, false]), stages, "deploy", { last: true, doneAfter: "release" })
    assert.deepEqual(got, {
      cmds: [
        ["step", "a", "2"],
        ["step", "a", "3"],
      ],
      done: false,
    })
  })

  test("마지막 PR 이 done 지점에 닿으면 그 번호까지의 수동 단계도 끝내고 done 으로 바꾼다", () => {
    const custom = { pr: 1, merge: 3 }
    const got = advanceCommands("a", steps([1, true], [2, false], [3, false]), custom, "merge", { last: true, doneAfter: null })
    assert.deepEqual(got, {
      cmds: [
        ["step", "a", "2"],
        ["step", "a", "3"],
        ["set", "a", "done", "--worktree", ""],
      ],
      done: true,
    })
  })

  test("done 지점 앞의 wait 단계는 끝내지 않고 항목을 done 으로 바꾸지 않는다", () => {
    const rows = [
      { number: 1, done: true, text: "1. 단계" },
      { number: 2, done: false, text: "2. [wait: 기획 확인] 확인" },
      { number: 3, done: false, text: "3. 단계" },
    ]
    const got = advanceCommands("a", rows, { pr: 1, merge: 3 }, "merge", { last: true, doneAfter: null })
    assert.deepEqual(got, { cmds: [["step", "a", "3"]], done: false })
  })

  test("확인 대기만 남으면 같은 구간의 수동 단계는 끝내고 항목은 done 으로 바꾸지 않는다", () => {
    const rows = [
      { number: 1, done: true, text: "1. 단계" },
      { number: 2, done: false, text: "2. [wait: 기획 확인] 확인" },
      { number: 3, done: false, text: "3. 수동 확인" },
      { number: 4, done: false, text: "4. 단계" },
    ]
    const got = advanceCommands("a", rows, { pr: 1, merge: 4 }, "merge", { last: true, doneAfter: null })
    assert.deepEqual(got, {
      cmds: [
        ["step", "a", "3"],
        ["step", "a", "4"],
      ],
      done: false,
    })
  })

  test("done 지점 뒤에 남은 wait 단계가 있으면 항목을 done 으로 바꾸지 않는다", () => {
    const rows = [
      { number: 1, done: true, text: "1. 단계" },
      { number: 2, done: false, text: "2. 단계" },
      { number: 3, done: false, text: "3. [wait: 기획 확인] 확인" },
    ]
    const got = advanceCommands("a", rows, { pr: 1, merge: 2 }, "merge", { last: true, doneAfter: null })
    assert.deepEqual(got, { cmds: [["step", "a", "2"]], done: false })
  })

  test("done 지점 뒤에 끝나지 않은 수동 단계가 남으면 사건 단계만 끝내고 done 으로 가지 않는다", () => {
    const got = advanceCommands("a", steps([1, true], [2, false], [3, false]), { pr: 1, merge: 2 }, "merge", { last: true, doneAfter: null })
    assert.deepEqual(got, { cmds: [["step", "a", "2"]], done: false })
  })

  test("done 지점 뒤에 남은 것이 나중 사건 단계뿐이면 done 으로 바꾼다", () => {
    const got = advanceCommands("a", steps([1, true], [2, false], [3, false], [4, false]), stages, "merge", { last: true, doneAfter: null })
    assert.deepEqual(got, {
      cmds: [
        ["step", "a", "2"],
        ["set", "a", "done", "--worktree", ""],
      ],
      done: true,
    })
  })

  test("중간 PR 은 deploy 까지만 끝내고 done 으로 가지 않는다", () => {
    const got = advanceCommands("a", steps([1, false], [2, false], [3, false], [4, false]), stages, "release", { last: false, doneAfter: null })
    assert.deepEqual(got, {
      cmds: [
        ["step", "a", "1"],
        ["step", "a", "2"],
        ["step", "a", "3"],
      ],
      done: false,
    })
  })

  test("중간 PR 의 머지는 남은 일 줄을 두고 pr 칸을 비우고 merged-pr 에 쌓는다", () => {
    const item = {
      id: "a",
      details: [
        { text: "1. 구현과 PR", done: false },
        { text: "2. 머지", done: false },
      ],
      "merged-pr": 5,
    }
    const got = mergedCommands(item, steps([1, false], [2, false]), { pr: 1, merge: 2 }, "7", "merge", { last: false, doneAfter: null, note: "남은 일: PR #8" })
    assert.deepEqual(got.cmds, [
      ["set", "a", "--detail", "1. 구현과 PR", "--detail", "2. 머지", "--detail", "남은 일: PR #8"],
      ["step", "a", "1"],
      ["step", "a", "2"],
      ["set", "a", "--pr", "", "--merged-pr", "5, 7"],
    ])
    assert.equal(got.done, false)
  })

  test("마지막 PR 의 머지는 남은 일 줄을 지우고 pr 칸을 두고 merged-pr 에도 적는다", () => {
    const item = { id: "a", details: [{ text: "1. 구현과 PR", done: true }, { text: "2. 머지", done: false }, "남은 일: PR #7"] }
    const got = mergedCommands(item, steps([1, true], [2, false]), { pr: 1, merge: 2 }, "8", "merge", { last: true, doneAfter: null, note: null })
    assert.deepEqual(got.cmds, [
      ["set", "a", "--detail", "✓ 1. 구현과 PR", "--detail", "2. 머지"],
      ["step", "a", "2"],
      ["set", "a", "done", "--worktree", ""],
      ["set", "a", "--merged-pr", "8"],
    ])
    assert.equal(got.done, true)
  })

  test("조건 전체가 이번 PR 머지인 wait 는 머지 반영이 함께 끝낸다", () => {
    const rows = [
      { number: 1, done: true, text: "1. 단계" },
      { number: 2, done: false, text: "2. [wait: PR #7 머지] 머지 대기" },
      { number: 3, done: false, text: "3. 단계" },
    ]
    const item = { id: "a", details: rows.map((row) => ({ text: row.text, done: row.done })) }
    const got = mergedCommands(item, rows, { pr: 1, merge: 3 }, "7", "merge", { last: true, doneAfter: null, note: null })
    assert.equal(got.done, true)
    assert.ok(got.cmds.some((cmd) => cmd[0] === "step" && cmd[2] === "2"))
    assert.ok(got.cmds.some((cmd) => cmd[0] === "set" && cmd.includes("done")))
  })

  test("조건이 이번 PR 머지가 아닌 wait 는 머지 반영이 끝내지 않는다", () => {
    const rows = [
      { number: 1, done: true, text: "1. 단계" },
      { number: 2, done: false, text: "2. [wait: 기획 확인] 확인" },
      { number: 3, done: false, text: "3. 단계" },
    ]
    const item = { id: "a", details: rows.map((row) => ({ text: row.text, done: row.done })) }
    const got = mergedCommands(item, rows, { pr: 1, merge: 3 }, "7", "merge", { last: true, doneAfter: null, note: null })
    assert.equal(got.done, false)
    assert.deepEqual(
      got.cmds.filter((cmd) => cmd[0] === "step"),
      [["step", "a", "3"]],
    )
  })
})

describe("PR 묶음", () => {
  const row = { role: "follow", worktree: "wb", branch: "feat/b", dispatch: "d", pr: 9, stages: "pr=4,merge=5", status: "working", at: "2026-11-13T01:00:00Z", endedAt: null }
  const item = { id: "a", stages: "pr=1,merge=2,deploy=3", pr: "7, 9", workers: [{ ...row, role: "impl", worktree: "wa", pr: 7, stages: undefined }, row] }

  test("줄의 pr 이 그 PR 이면 줄의 pr·merge 에 항목의 deploy 를 더하고 다른 PR 은 항목 stages 다", () => {
    assert.deepEqual(prStages(item, "9"), { pr: 4, merge: 5, deploy: 3 })
    assert.deepEqual(prStages(item, "7"), { pr: 1, merge: 2, deploy: 3 })
    assert.deepEqual(prStages({ id: "a", stages: "pr=1,merge=2" }, "9"), { pr: 1, merge: 2 })
    assert.equal(prStages({ id: "a" }, "9"), null)
  })

  test("줄에 stages 가 없거나 형식이 틀리면 항목 stages 를 쓴다", () => {
    const plain = {
      ...item,
      workers: [
        { ...row, stages: undefined },
        { ...row, worktree: "wc", stages: "pr=4" },
      ],
    }
    assert.deepEqual(prStages(plain, "9"), { pr: 1, merge: 2, deploy: 3 })
    assert.deepEqual([...eventNumbers(plain)].sort(), [1, 2, 3])
  })

  test("끝난 PR 단계를 지워 merge 만 남은 줄도 그 PR 의 머지 단계를 갖는다", () => {
    const cleared = { ...item, stages: "deploy=1", workers: [{ ...row, stages: "merge=2" }] }
    assert.deepEqual(prStages(cleared, "9"), { deploy: 1, merge: 2 })
    assert.deepEqual(
      [...eventKinds(cleared)],
      [
        [1, "deploy"],
        [2, "merge"],
      ],
    )
  })

  test("사건 단계의 번호와 종류는 항목과 모든 줄을 합친다", () => {
    assert.deepEqual(
      [...eventKinds(item)],
      [
        [1, "pr"],
        [2, "merge"],
        [3, "deploy"],
        [4, "pr"],
        [5, "merge"],
      ],
    )
    assert.deepEqual([...eventNumbers(item)].sort(), [1, 2, 3, 4, 5])
    assert.deepEqual([...eventNumbers({ id: "a" })], [])
  })

  test("kinds 를 주면 마지막 PR 이 다른 묶음의 앞 단계를 끝내고 배포는 남긴다", () => {
    const all = steps([1, true], [2, true], [3, false], [4, false], [5, false])
    const got = advanceCommands("a", all, prStages(item, "9") as Stages, "merge", { last: true, doneAfter: null, kinds: eventKinds(item) })
    assert.deepEqual(got, {
      cmds: [
        ["step", "a", "4"],
        ["step", "a", "5"],
        ["set", "a", "done", "--worktree", ""],
      ],
      done: true,
    })
  })

  test("kinds 를 줘도 done 지점 뒤에 끝나지 않은 수동 단계가 있으면 done 이 아니다", () => {
    const all = steps([1, true], [2, true], [3, false], [4, false], [5, false], [6, false])
    const got = advanceCommands("a", all, prStages(item, "9") as Stages, "merge", { last: true, doneAfter: null, kinds: eventKinds(item) })
    assert.deepEqual(got, {
      cmds: [
        ["step", "a", "4"],
        ["step", "a", "5"],
      ],
      done: false,
    })
  })

  test("앞 PR 의 묶음이 아직 끝나지 않았으면 마지막 PR 이 그 단계도 끝낸다", () => {
    const all = steps([1, false], [2, false], [3, false], [4, false], [5, false])
    const got = advanceCommands("a", all, prStages(item, "9") as Stages, "merge", { last: true, doneAfter: null, kinds: eventKinds(item) })
    assert.deepEqual(got.cmds, [
      ["step", "a", "1"],
      ["step", "a", "2"],
      ["step", "a", "4"],
      ["step", "a", "5"],
      ["set", "a", "done", "--worktree", ""],
    ])
  })

  test("kinds 없이 부르면 번호 순서의 지금 결과와 같다", () => {
    const all = steps([1, true], [2, true], [3, false], [4, false], [5, false])
    const got = advanceCommands("a", all, { pr: 4, merge: 5, deploy: 3 }, "merge", { last: true, doneAfter: null })
    assert.deepEqual(got.cmds, [
      ["step", "a", "3"],
      ["step", "a", "4"],
      ["step", "a", "5"],
      ["set", "a", "done", "--worktree", ""],
    ])
  })

  test("done_after 가 deploy 이면 마지막 PR 의 배포가 끝나야 done 이다", () => {
    const all = steps([1, true], [2, true], [3, false], [4, false], [5, false])
    const merged = advanceCommands("a", all, prStages(item, "9") as Stages, "merge", { last: true, doneAfter: "deploy", kinds: eventKinds(item) })
    assert.deepEqual(merged, {
      cmds: [
        ["step", "a", "4"],
        ["step", "a", "5"],
      ],
      done: false,
    })
    const deployed = advanceCommands("a", steps([1, true], [2, true], [3, false], [4, true], [5, true]), prStages(item, "9") as Stages, "deploy", {
      last: true,
      doneAfter: "deploy",
      kinds: eventKinds(item),
    })
    assert.deepEqual(deployed, {
      cmds: [
        ["step", "a", "3"],
        ["set", "a", "done", "--worktree", ""],
      ],
      done: true,
    })
  })

  test("mergedOps 의 remaining 은 중간 PR 의 pr 칸에 남은 열린 PR 을 둔다", () => {
    const base = {
      id: "a",
      details: [
        { text: "1. PR", done: false },
        { text: "2. 머지", done: false },
      ],
    }
    const mid = mergedCommands(base, steps([1, false], [2, false]), { pr: 1, merge: 2 }, "9", "merge", { last: false, doneAfter: null, note: null, remaining: ["7"] })
    assert.deepEqual(mid.cmds.at(-1), ["set", "a", "--pr", "7", "--merged-pr", "9"])
    const both = mergedCommands(base, steps([1, false], [2, false]), { pr: 1, merge: 2 }, "9", "merge", { last: false, doneAfter: null, note: null, remaining: ["7", "8"] })
    assert.deepEqual(both.cmds.at(-1), ["set", "a", "--pr", "7, 8", "--merged-pr", "9"])
    const none = mergedCommands(base, steps([1, false], [2, false]), { pr: 1, merge: 2 }, "9", "merge", { last: false, doneAfter: null, note: null })
    assert.deepEqual(none.cmds.at(-1), ["set", "a", "--pr", "", "--merged-pr", "9"])
  })
})
