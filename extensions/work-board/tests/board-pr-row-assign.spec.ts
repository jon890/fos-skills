// worker 를 PR 줄에 배정하거나 푸는 경로마다, 앞 작업이 남긴 값이 어떻게 정리되는지 표로 고정한다
// 경로: worker-add 의 기능 단계 경로와 단계 없는 경로, pr-row --assign, 되돌리기, 단계 줄 worker 로 바뀔 때의 배정 풀기
import assert from "node:assert/strict"
import { test } from "node:test"
import { linesRev } from "../../../modules/work-board/item.ts"
import { tempBoard } from "./board-run.ts"
import { itemOf, kindOf, seed, tx, type BoardOp } from "./board-tx.ts"

type Row = { id: string; prs: { repo: string; number: number }[] }
const step = (text: string, done = false) => ({ text, done })
const THREE = (
  [
    [1, "저장", []],
    [2, "화면", [1]],
    [3, "알림", [1, 2]],
  ] as const
).map(([number, name, predecessors]) => ({ number, name, requirements: [`REQ${number}`], predecessors }))

const designItem = () => ({
  id: "a",
  status: "doing",
  feature: "docs/features/a",
  "feature-repo": "/repo",
  pr: 77,
  workers: [{ worktree: "d", role: "impl", pr: 77, "feature-steps": "2", status: "done" }],
  details: [step("1. 기능 spec", true), step("2. 기능 technical-design")],
})

// 앞 작업이 worker 줄에 남긴 값. 줄 r1, r2 에 배정돼 있었으면 그 PR 도 줄에 걸어 둔다. #77 은 항목이 이미 머지를 반영한 설계 PR 이다
const LEFTOVERS: [string, Record<string, unknown>][] = [
  ["남은 값이 없는", {}],
  ["다른 줄(r1)에 PR #101 로 배정돼 있던", { "pr-row": "r1", pr: 101 }],
  ["같은 줄(r2)에 PR #102 로 배정돼 있던", { "pr-row": "r2", pr: 102 }],
  ["배정 없이 PR #103 만 남은", { pr: 103 }],
  ["기능 단계 연결과 PR 없는 보고 표시가 남은", { "feature-steps": "2", "feature-report": "pending" }],
  ["배정 풀림 표시와 PR #104 가 남은", { "pr-row-lost": true, pr: 104 }],
  ["머지를 반영한 PR #77 로 r1 에 배정돼 있던", { "pr-row": "r1", pr: 77 }],
]

type Add = Extract<BoardOp, { kind: "worker-add" }>

const add = (role: string, branch: string, extra: Partial<Omit<Add, "fields">> & { pr?: string }): BoardOp => {
  const { pr, ...rest } = extra
  return { kind: "worker-add", id: "a", role, fields: { worktree: "w", branch, ...(pr === undefined ? {} : { pr }) }, dispatch: "d2", ...rest }
}

// 경로마다 따로 저장하는 동작 목록이다. 하나씩 따로 트랜잭션으로 적용한다(CLI 명령 하나에 하나)
const PATHS: Record<string, BoardOp[]> = {
  "기능 단계 경로로 2번 줄에 배정하면": [add("impl", "bw", { featureStages: ["기능 implementation 2/3"], prRow: "2" })],
  "기능 단계 경로로 새 브랜치를 2번 줄에 배정하면": [add("impl", "bw2", { featureStages: ["기능 implementation 2/3"], prRow: "2" })],
  "기능 단계 경로로 PR #150 을 주며 2번 줄에 배정하면": [add("impl", "bw", { featureStages: ["기능 implementation 2/3"], prRow: "2", pr: "150" })],
  "단계 없는 경로로 2번 줄에 배정하면": [add("follow", "bw", { prRow: "2" })],
  "단계 없는 경로로 새 브랜치를 2번 줄에 배정하면": [add("follow", "bw2", { prRow: "2" })],
  "단계 없는 경로로 PR #150 을 주며 2번 줄에 배정하면": [add("follow", "bw", { prRow: "2", pr: "150" })],
  "pr-row --assign 으로 2번 줄에 배정하면": [{ kind: "pr-row", id: "a", number: 2, assign: "w" }],
  "pr-row --assign 의 자동 반영을 되돌리면": [
    { kind: "pr-row", id: "a", number: 2, assign: "w", auto: { kind: "link", pr: "150", extend: false } },
    { kind: "undo", id: "a" },
  ],
  "단계 줄로 일하는 설계 worker 로 다시 띄우면": [add("impl", "bw", { featureStages: ["기능 technical-design"] })],
}

// 칸 순서: pr-row, pr-row-lost, feature-steps, feature-report, pr, 줄 r1~r3 에 걸린 PR, 마지막 명령이 거절되는가
type Want = [string | null, boolean | null, string | null, string | null, number | null, number[][], boolean?]
const WANT: [string, Want[]][] = [
  [
    "기능 단계 경로로 2번 줄에 배정하면",
    [
      ["r2", null, null, null, null, [[], [], []]],
      ["r2", null, null, null, null, [[101], [], []]],
      ["r2", null, null, null, 102, [[], [102], []]],
      ["r2", null, null, null, null, [[], [], []]],
      ["r2", null, null, null, null, [[], [], []]],
      ["r2", null, null, null, null, [[], [], []]],
      ["r2", null, null, null, null, [[], [], []]],
    ],
  ],
  [
    "기능 단계 경로로 새 브랜치를 2번 줄에 배정하면",
    [
      ["r2", null, null, null, null, [[], [], []]],
      ["r2", null, null, null, null, [[101], [], []]],
      ["r2", null, null, null, null, [[], [102], []]],
      ["r2", null, null, null, null, [[], [], []]],
      ["r2", null, null, null, null, [[], [], []]],
      ["r2", null, null, null, null, [[], [], []]],
      ["r2", null, null, null, null, [[], [], []]],
    ],
  ],
  [
    "기능 단계 경로로 PR #150 을 주며 2번 줄에 배정하면",
    [
      ["r2", null, null, null, 150, [[], [150], []]],
      ["r2", null, null, null, 150, [[101], [150], []]],
      ["r2", null, null, null, 150, [[], [102, 150], []]],
      ["r2", null, null, null, 150, [[], [150], []]],
      ["r2", null, null, null, 150, [[], [150], []]],
      ["r2", null, null, null, 150, [[], [150], []]],
      ["r2", null, null, null, 150, [[], [150], []]],
    ],
  ],
  [
    "단계 없는 경로로 2번 줄에 배정하면",
    [
      ["r2", null, null, null, null, [[], [], []]],
      ["r2", null, null, null, null, [[101], [], []]],
      ["r2", null, null, null, 102, [[], [102], []]],
      ["r2", null, null, null, 103, [[], [103], []]],
      ["r2", null, null, null, null, [[], [], []]],
      ["r2", null, null, null, 104, [[], [104], []]],
      ["r2", null, null, null, null, [[], [], []]],
    ],
  ],
  [
    "단계 없는 경로로 새 브랜치를 2번 줄에 배정하면",
    [
      ["r2", null, null, null, null, [[], [], []]],
      ["r2", null, null, null, null, [[101], [], []]],
      ["r2", null, null, null, null, [[], [102], []]],
      ["r2", null, null, null, null, [[], [], []]],
      ["r2", null, null, null, null, [[], [], []]],
      ["r2", null, null, null, null, [[], [], []]],
      ["r2", null, null, null, null, [[], [], []]],
    ],
  ],
  [
    "단계 없는 경로로 PR #150 을 주며 2번 줄에 배정하면",
    [
      ["r2", null, null, null, 150, [[], [150], []]],
      ["r2", null, null, null, 150, [[101], [150], []]],
      ["r2", null, null, null, 150, [[], [102, 150], []]],
      ["r2", null, null, null, 150, [[], [150], []]],
      ["r2", null, null, null, 150, [[], [150], []]],
      ["r2", null, null, null, 150, [[], [150], []]],
      ["r2", null, null, null, 150, [[], [150], []]],
    ],
  ],
  [
    "pr-row --assign 으로 2번 줄에 배정하면",
    [
      ["r2", null, null, null, null, [[], [], []]],
      ["r2", null, null, null, 101, [[101], [101], []]],
      ["r2", null, null, null, 102, [[], [102], []]],
      ["r2", null, null, null, 103, [[], [103], []]],
      ["r2", null, null, null, null, [[], [], []]],
      ["r2", null, null, null, 104, [[], [104], []]],
      ["r2", null, null, null, null, [[], [], []]],
    ],
  ],
  [
    "pr-row --assign 의 자동 반영을 되돌리면",
    [
      [null, null, null, null, null, [[], [], []]],
      ["r1", null, null, null, 101, [[101], [], []]],
      ["r2", null, null, null, 102, [[], [102], []], true],
      [null, null, null, null, 103, [[], [], []]],
      [null, null, null, "pending", null, [[], [], []]],
      [null, null, null, null, 104, [[], [], []]],
      ["r1", null, null, null, null, [[], [], []]],
    ],
  ],
  [
    "단계 줄로 일하는 설계 worker 로 다시 띄우면",
    [
      [null, null, "3", null, null, [[], [], []]],
      [null, null, "3", null, null, [[101], [], []]],
      [null, null, "3", null, null, [[], [102], []]],
      [null, null, "3", null, null, [[], [], []]],
      [null, null, "2", "pending", null, [[], [], []]],
      [null, true, "3", null, null, [[], [], []]],
      [null, null, "3", null, null, [[], [], []]],
    ],
  ],
]

const workerOf = (file: string) => (itemOf(file, "a")!.workers as Record<string, unknown>[]).find((one) => one.worktree === "w")!

for (const [path, wants] of WANT) {
  LEFTOVERS.forEach(([leftover, extra], index) => {
    const [pick, lost, steps, report, pr, rowPrs, refusedLast] = wants[index]
    const label = [`배정 ${pick ?? "없음"}`, lost ? "배정 풀림 표시 남음" : "", steps ? `기능 단계 ${steps}` : "", report ? `보고 표시 ${report}` : "", `PR ${pr ?? "없음"}`].filter(Boolean).join(", ")
    test(`${leftover} worker 를 ${path} ${label} 이고 줄 PR 은 ${JSON.stringify(rowPrs)} 이다`, () => {
      const b = tempBoard()
      try {
        seed(b.file, designItem())
        const rev = linesRev(itemOf(b.file, "a"))
        assert.equal(kindOf(tx(b.file, { kind: "feature-advance", id: "a", pr: "77", done: "2", status: "doing", guard: { rev }, prRows: THREE, design: "c1" })), "ok")
        const saved = itemOf(b.file, "a")!
        const rows = saved["pr-rows"] as Row[]
        if (typeof extra["pr-row"] === "string" && typeof extra.pr === "number" && extra.pr !== 77) rows.find((row) => row.id === extra["pr-row"])!.prs.push({ repo: "", number: extra.pr })
        seed(b.file, { ...saved, workers: [...(saved.workers as unknown[]), { worktree: "w", role: "impl", branch: "bw", status: "done", dispatch: "d1", ...extra }] })
        const commands = PATHS[path]
        commands.forEach((op, at) => {
          const result = tx(b.file, op)
          const refused = at === commands.length - 1 && refusedLast === true
          assert.equal(kindOf(result), refused ? "invalid" : "ok", `${op.kind}: ${JSON.stringify(result)}`)
        })
        const worker = workerOf(b.file)
        assert.deepEqual(
          [worker["pr-row"] ?? null, worker["pr-row-lost"] ?? null, worker["feature-steps"] ?? null, worker["feature-report"] ?? null, worker.pr ?? null],
          [pick, lost, steps, report, pr],
        )
        assert.deepEqual(
          (itemOf(b.file, "a")!["pr-rows"] as Row[]).map((row) => row.prs.map((one) => one.number)),
          rowPrs,
        )
      } finally {
        b.cleanup()
      }
    })
  })
}
