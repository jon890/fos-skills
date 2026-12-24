import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { collectEvents, eventLines, EventsTimeout, successReports, unreflectedEvents, type EventSources, type Merged } from "./board-events.ts"
import { withGitExec } from "../../../../../modules/kit/git-exec.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { withRun, type Runner } from "../proc.ts"
import type { BoardItem } from "../../core/board.ts"
import type { Followup } from "../../core/followups.ts"
import type { FollowState } from "./board-follow.schema.ts"

const REPO = "/repo"
const merged = (entries: Record<string, string>) => new Map(Object.entries(entries).map(([pr, at]): [string, Merged] => [pr, { mergedAt: at, mergeCommit: `c${pr}` }]))

function sources(items: BoardItem[], over: Partial<EventSources> = {}): EventSources & { asked: string[][] } {
  const asked: string[][] = []
  const all = merged({ 10: "2026-12-01T00:00:00Z", 11: "2026-12-02T00:00:00Z", 12: "2026-12-03T00:00:00Z", 20: "2026-12-04T00:00:00Z" })
  return {
    repo: REPO,
    items,
    foreignWorktrees: new Set(),
    asked,
    merged: (prs) => {
      asked.push(prs)
      return new Map([...all].filter(([pr]) => prs.includes(pr)))
    },
    reports: () => [],
    followups: () => [],
    deployed: null,
    ...over,
  }
}

const followup = (over: Partial<Followup>): Followup => ({
  pr: 30,
  title: "배포 확인",
  text: "버전 확인",
  merge_commit: "c30",
  deploy: "success",
  added_at: "2026-12-05T00:00:00Z",
  notified_at: null,
  done_at: null,
  note: null,
  finish_args: [],
  pid_file: null,
  ...over,
})

describe("머지 사건", () => {
  test("열린 단계가 가리키는 머지된 PR 을 항목, 사건, 고칠 명령으로 낸다", () => {
    const events = collectEvents(
      sources([
        { id: "text", status: "doing", details: ["✓ 1. 설계", "2. PR #10 머지"] },
        { id: "tag", status: "wait", details: ["1. 구현 (#12 merge)"] },
        {
          id: "feature",
          status: "doing",
          details: ["1. [ask] 기능 technical-design"],
          workers: [{ role: "impl", worktree: "w", dispatch: "d", pr: 11, "feature-steps": "1", status: "done", at: "", endedAt: null }],
        },
      ]),
    )
    assert.deepEqual(
      events.map((e) => [e.item, e.kind, e.text, e.fix]),
      [
        ["tag", "merge", "PR #12 머지", "orch board step tag 1 done"],
        ["feature", "merge", "PR #11 머지", "orch board step feature 1 done"],
        ["text", "merge", "PR #10 머지", "orch board step text 2 done"],
      ],
    )
  })

  test("단계 글의 16진 id 앞부분을 PR 번호로 읽지 않는다", () => {
    const src = sources([{ id: "hex", status: "doing", details: ["1. 인계 #10dfc2f9 확인", "2. #11을 머지"] }])
    assert.deepEqual(
      collectEvents(src).map((e) => [e.pr, e.fix]),
      [["11", "orch board step hex 2 done"]],
    )
    assert.deepEqual(src.asked, [["11"]])
  })

  test("반영을 마쳤거나 머지 전이거나 설명에만 번호가 있는 단계, 닫힌 항목, 다른 저장소 항목은 내지 않는다", () => {
    const src = sources([
      { id: "reflected", status: "doing", "merged-pr": "10", details: ["1. PR #10 머지 뒤 정리"] },
      { id: "open-pr", status: "doing", details: ["1. PR #99 머지"] },
      { id: "waiting", status: "wait", details: ["1. [wait: 2026-12-10 09:00] 다시 잰다(#11 머지 뒤)"] },
      { id: "closed", status: "done", details: ["1. PR #12 머지"] },
      { id: "other", status: "doing", "feature-repo": "/other", details: ["1. PR #20 머지"] },
      { id: "finished", status: "doing", details: ["✓ 1. PR #20 머지"] },
    ])
    assert.deepEqual(collectEvents(src), [])
    assert.deepEqual(src.asked, [["99"]])
  })

  test("항목에서 제외한 PR 은 단계, PR 줄, 배포, 배포 뒤 할 일 어느 사건으로도 내지 않고, 다른 항목과 다른 PR 의 사건은 낸다", () => {
    const row = { id: "r1", number: 1, name: "화면", requirements: [], after: [], status: "열림", prs: [{ number: 10 }] }
    const staged = { stages: "merge=1,deploy=2", details: ["✓ 1. [merge] PR 머지", "2. [deploy] 배포"] }
    const items = [
      { id: "row", status: "doing", feature: "docs/features/a", pr: "10", details: ["✓ 1. 기능 technical-design"], "pr-rows": [row] },
      { id: "text", status: "doing", details: ["1. PR #10 머지", "2. PR #11 머지"] },
      { id: "tag", status: "doing", details: ["1. 화면 (#10 merge)", "2. 배포 (#10 deploy)"] },
      // 제외한 10 은 배포를 기다릴 PR 이 아니다. 마지막으로 반영한 20 의 배포로 본다
      { id: "wait", status: "doing", pr: "10, 20", "merged-pr": "20", ...staged },
      { id: "after", status: "doing", details: ["1. [wait] 배포 뒤 확인 (PR 10) · 버전 확인"] },
    ] as unknown as BoardItem[]
    const over = { deployed: () => true, followups: () => [followup({ pr: 10, board_item: "after" })] }
    const got = (links: Partial<EventSources>) =>
      collectEvents(sources(items, { ...over, ...links }))
        .map((e) => `${e.item} ${e.text}`)
        .sort()
    assert.deepEqual(got({}), ["after PR #10 배포 뒤 확인", "row PR #10 머지(PR 줄)", "tag PR #10 머지", "tag PR #10 배포", "text PR #10 머지", "text PR #11 머지", "wait PR #10 배포"])
    const record = { state: "ignored", mergedAt: "", stages: [], notified: null } as never
    assert.deepEqual(got({ links: () => Object.fromEntries(items.map((item) => [item.id, { 10: record }])) }), ["text PR #11 머지", "wait PR #20 배포"])
    assert.ok(got({ links: () => ({ row: { 10: record } }) }).includes("tag PR #10 머지"))
  })

  test("다른 세션 PR 연결 기록의 대기와 보류만 머지 사건으로 내고 넘김, 무시, 연결, 되돌림은 뺀다", () => {
    const record = (state: string, mergedAt: string) => ({ state, mergedAt, stages: ["technical-design"], notified: null }) as never
    const src = sources(
      [
        { id: "feat", status: "doing", "auto-undone": ["45"], details: ["✓ 1. 기능 spec", "2. [ask] 기능 technical-design"] },
        { id: "closed", status: "done", details: ["1. [ask] 기능 spec"] },
      ],
      {
        links: () => ({
          feat: {
            40: record("held", "2026-12-04T00:00:00Z"),
            41: record("pending", "2026-12-05T00:00:00Z"),
            42: record("skipped", "2026-12-05T01:00:00Z"),
            43: record("ignored", "2026-12-05T02:00:00Z"),
            44: record("linked", "2026-12-05T03:00:00Z"),
            45: record("held", "2026-12-05T04:00:00Z"),
          },
          closed: { 50: record("held", "2026-12-05T05:00:00Z") },
        }),
      },
    )
    assert.deepEqual(
      collectEvents(src).map((e) => [e.item, e.pr, e.text, e.fix]),
      [
        ["feat", "41", "PR #41 머지(연결 대기)", "orch board follow"],
        ["feat", "40", "PR #40 머지(연결 보류)", "orch board ignore feat 40 또는 orch board step feat 2 done"],
      ],
    )
    assert.deepEqual(
      collectEvents({ ...src, finishing: (pr) => pr === "40" }).map((e) => e.pr),
      ["41"],
    )
    assert.deepEqual(collectEvents({ ...src, requestItems: new Set(["feat"]) }), [])
  })

  test("되돌린 PR(auto-undone)은 머지 사건으로 내지 않는다", () => {
    const src = sources([
      {
        id: "undone",
        status: "doing",
        "auto-undone": ["11"],
        details: ["1. [ask] 기능 technical-design"],
        workers: [{ role: "impl", worktree: "w", dispatch: "d", pr: 11, "feature-steps": "1", status: "done", at: "", endedAt: null }],
      },
    ])
    assert.deepEqual(collectEvents(src), [])
  })
  test("마무리에 맡긴 PR 과 요청 항목, 보드를 나눠 쓸 때 이 저장소가 맡지 않은 항목은 내지 않는다", () => {
    const items: BoardItem[] = [
      { id: "finishing", status: "doing", details: ["1. PR #10 머지"] },
      { id: "request", status: "doing", details: ["1. PR #11 머지"] },
      { id: "theirs", status: "doing", details: ["1. PR #12 머지"] },
      { id: "mine", status: "doing", details: ["1. PR #20 머지"] },
    ]
    const events = collectEvents(sources(items, { finishing: (pr) => pr === "10", requestItems: new Set(["request"]), ownItems: new Set(["finishing", "request", "mine"]) }))
    assert.deepEqual(
      events.map((e) => e.item),
      ["mine"],
    )
  })

  test("다른 저장소 worker 줄의 PR 은 조회하지 않는다", () => {
    const src = sources(
      [
        {
          id: "shared",
          status: "doing",
          pr: "10",
          stages: "merge=1",
          details: ["1. [merge] PR 머지"],
          workers: [{ role: "impl", worktree: "far", dispatch: "x", pr: 10, status: "working", at: "", endedAt: null }],
        },
      ],
      { foreignWorktrees: new Set(["far"]) },
    )
    assert.deepEqual(collectEvents(src), [])
    assert.deepEqual(src.asked, [])
  })
})

describe("worker 보고 사건", () => {
  const reports = () => [
    { dispatch: "d-working", at: "2026-12-04T00:00:00Z" },
    { dispatch: "d-nopr", at: "2026-12-03T00:00:00Z" },
    { dispatch: "d-pr", at: "2026-12-02T00:00:00Z" },
  ]
  const row = (dispatch: string, over: Record<string, unknown> = {}) => ({ role: "impl", worktree: dispatch, dispatch, pr: null, status: "done", at: "", endedAt: null, ...over })

  test("보고 뒤 작업 중으로 남은 줄과 PR 없는 일의 열린 단계를 낸다", () => {
    const events = collectEvents(
      sources(
        [
          { id: "working", status: "doing", details: ["1. 구현"], workers: [row("d-working", { status: "working", pr: 5 })] },
          { id: "nopr", status: "doing", details: ["1. [ask] 기능 spec"], workers: [row("d-nopr", { "feature-steps": "1", "feature-report": "pending" })] },
        ],
        { reports },
      ),
    )
    assert.deepEqual(
      events.map((e) => [e.item, e.kind, e.dispatch, e.fix]),
      [
        ["working", "report", "d-working", "orch loop status (루프가 꺼졌으면 orch loop start)"],
        ["nopr", "report", "d-nopr", "orch board step nopr 1 done"],
      ],
    )
  })

  test("공통 보고 단계는 이전 worker 의 보고로 열림을 내지 않고 마지막 담당자의 보고만 본다", () => {
    const old = row("d-nopr", { at: "2026-12-01T00:00:00Z" })
    const fresh = row("d-new", { at: "2026-12-02T00:00:00Z", status: "working" })
    const details = ["✓ 1. 첫 일", "2. 보고 받기(worker_done)"]
    assert.deepEqual(collectEvents(sources([{ id: "relay", status: "doing", details, workers: [old, fresh] }], { reports })), [])
    const events = collectEvents(sources([{ id: "relay", status: "doing", details, workers: [old] }], { reports }))
    assert.deepEqual(
      events.map((e) => [e.dispatch, e.fix]),
      [["d-nopr", "orch board step relay 2 done"]],
    )
  })

  test("PR 없는 일반 작업은 todo-steps 짝으로 보고가 끝낸 할 일의 단계를 본다", () => {
    const todo = (steps: number[] | null) => () => [{ dispatch: "d-todo", at: "2026-12-03T00:00:00Z", steps }]
    const item = (): BoardItem => ({ id: "todo", status: "doing", details: ["1. 조사", "2. 정리", "3. [merge] PR 머지"], workers: [row("d-todo", { "todo-steps": "1=1,2=2,3=3" })] })
    assert.deepEqual(
      collectEvents(sources([item()], { reports: todo([2]) })).map((e) => e.fix),
      ["orch board step todo 2 done"],
    )
    assert.deepEqual(
      collectEvents(sources([item()], { reports: todo(null) })).map((e) => e.fix),
      ["orch board step todo 1 done"],
    )
    assert.deepEqual(collectEvents(sources([item()], { reports: todo([3]) })), [])
    assert.deepEqual(collectEvents(sources([{ ...item(), details: ["✓ 1. 조사", "✓ 2. 정리"] }], { reports: todo(null) })), [])
    const part = (): BoardItem => ({ ...item(), id: "part", workers: [row("d-part", { "todo-steps": "1=2" })] })
    const partReports = () => [{ dispatch: "d-part", at: "2026-12-03T00:00:00Z", steps: null as number[] | null }]
    assert.deepEqual(
      collectEvents(sources([part()], { reports: partReports })).map((e) => e.fix),
      ["orch board step part 2 done"],
    )
  })

  test("머지 전 PR 있는 일의 성공 보고, 보고 없는 줄, 끝난 보고 단계는 내지 않는다", () => {
    const events = collectEvents(
      sources(
        [
          { id: "pr", status: "doing", details: ["1. 보고 받기(worker_done)"], workers: [row("d-pr", { pr: 7 })] },
          { id: "silent", status: "doing", details: ["1. [ask] 기능 spec"], workers: [row("d-none", { "feature-steps": "1", "feature-report": "pending" })] },
          { id: "closed-step", status: "doing", details: ["✓ 1. 보고 받기(worker_done)", "2. 다음 일"], workers: [row("d-nopr")] },
        ],
        { reports },
      ),
    )
    assert.deepEqual(events, [])
  })
})

test("성공한 보고만 dispatch 와 받은 시각으로 읽는다", () => {
  assert.deepEqual(
    successReports([
      { type: "worker_done", dispatch_id: "ok", outcome: "succeeded", created_at: "t1", body: "끝냈다 steps=2,3" },
      { type: "worker_done", payload: JSON.stringify({ dispatchId: "nested", outcome: "succeeded" }), createdAt: "t2" },
      { type: "worker_done", dispatch_id: "bad", outcome: "failed", created_at: "t3" },
      { type: "worker_done", outcome: "succeeded", created_at: "t4" },
    ]),
    [
      { dispatch: "ok", at: "t1", steps: [2, 3] },
      { dispatch: "nested", at: "t2", steps: null },
    ],
  )
})

describe("배포 사건", () => {
  test("배포가 끝난 [deploy] 단계와 배포를 확인한 할 일의 열린 단계를 낸다", () => {
    const events = collectEvents(
      sources(
        [
          { id: "deploy", status: "doing", pr: "20", stages: "merge=1,deploy=2", details: ["✓ 1. [merge] PR 머지", "2. [deploy] 배포"] },
          { id: "host", status: "wait", details: ["✓ 1. 구현", "2. [wait] 배포 뒤 확인 (PR 30) · 버전 확인"] },
          { id: "followup-31", status: "wait", details: "배포 뒤 할 일" },
        ],
        {
          deployed: (commit) => commit === "c20",
          followups: () => [followup({ board_item: "host" }), followup({ pr: 31, added_at: "2026-12-06T00:00:00Z", done_at: "2026-12-06T01:00:00Z" })],
        },
      ),
    )
    assert.deepEqual(
      events.map((e) => [e.item, e.kind, e.text, e.fix]),
      [
        ["followup-31", "deploy", "PR #31 배포 뒤 확인", "orch board set followup-31 done"],
        ["host", "deploy", "PR #30 배포 뒤 확인", "orch followup done 30"],
        ["deploy", "deploy", "PR #20 배포", "orch board step deploy 2 done"],
      ],
    )
  })

  test("다른 저장소 worker 의 PR 을 가리키는 배포 꼬리표는 조회하지 않는다", () => {
    const src = sources(
      [{ id: "shared", status: "doing", details: ["1. 배포 확인 (#20 deploy)"], workers: [{ role: "impl", worktree: "far", dispatch: "x", pr: 20, status: "done", at: "", endedAt: null }] }],
      { foreignWorktrees: new Set(["far"]), deployed: () => true },
    )
    assert.deepEqual(collectEvents(src), [])
    assert.deepEqual(src.asked, [])
  })

  test("worker 등록이 stages 칸에만 둔 배포 단계도 본다", () => {
    const events = collectEvents(
      sources([{ id: "staged", status: "doing", "merged-pr": "20", stages: "merge=1,deploy=2", details: ["✓ 1. PR 머지", "2. 배포"] }], { deployed: (commit) => commit === "c20" }),
    )
    assert.deepEqual(
      events.map((e) => [e.item, e.kind, e.fix]),
      [["staged", "deploy", "orch board step staged 2 done"]],
    )
  })

  test("태그 없는 배포 단계는 열린 PR 이 남으면 내지 않고, 모두 머지되면 가장 늦게 머지된 PR 의 배포를 본다", () => {
    const item = (pr: string, mergedPr: string): BoardItem => ({
      id: "group",
      status: "doing",
      pr,
      "merged-pr": mergedPr,
      stages: "merge=1,deploy=2",
      details: ["✓ 1. [merge] PR 머지", "2. [deploy] 배포"],
    })
    const deployed = (commit: string) => commit === "c10" || commit === "c20"
    assert.deepEqual(collectEvents(sources([item("99", "10")], { deployed })), [])
    assert.deepEqual(collectEvents(sources([item("", "10, 11")], { deployed })), [])
    assert.deepEqual(
      collectEvents(sources([item("", "11, 10")], { deployed })).map((e) => e.pr),
      ["10"],
    )
    assert.deepEqual(
      collectEvents(sources([item("20, 12", "")], { deployed })).map((e) => e.pr),
      ["20"],
    )
  })

  test("배포 뒤 확인이 붙은 열린 단계는 루프가 끝내므로 배포 사건에서 뺀다", () => {
    const check = (step: number) => ({ step, run: "gh pr view 1", expect: "MERGED", pr: "20", attachedAt: "2026-12-06T00:00:00Z" })
    const events = collectEvents(
      sources(
        [
          { id: "deploy", status: "doing", pr: "20", stages: "merge=1,deploy=2", details: ["✓ 1. [merge] PR 머지", "2. [deploy] 배포"], checks: [check(2)] },
          { id: "host", status: "wait", details: ["✓ 1. 구현", "2. [wait] 배포 뒤 확인 (PR 30) · 버전 확인"], checks: [check(2)] },
        ],
        { deployed: (commit) => commit === "c20", followups: () => [followup({ board_item: "host" })] },
      ),
    )
    assert.deepEqual(events, [])
  })

  test("제외한 PR 을 기다리는 확인이 붙은 단계는 루프가 끝내지 않으므로 다른 PR 의 배포 사건을 낸다", () => {
    const check = { step: 2, run: "gh pr view 1", expect: "MERGED", pr: "11", attachedAt: "2026-12-06T00:00:00Z" }
    const items: BoardItem[] = [
      { id: "deploy", status: "doing", pr: "20", stages: "merge=1,deploy=2", details: ["✓ 1. [merge] PR 머지", "2. [deploy] 배포"], checks: [check] },
      { id: "host", status: "wait", details: ["✓ 1. 구현", "2. [wait] 배포 뒤 확인 (PR 30) · 버전 확인"], checks: [check] },
    ]
    const ignored = { "11": { state: "ignored" as const, mergedAt: "", stages: [], notified: null } }
    const got = (links: FollowState["prs"]) =>
      collectEvents(sources(items, { deployed: (commit) => commit === "c20", followups: () => [followup({ board_item: "host" })], links: () => links })).map((e) => [e.item, e.pr])
    assert.deepEqual(got({}), [])
    assert.deepEqual(got({ deploy: ignored, host: ignored }).sort(), [
      ["deploy", "20"],
      ["host", "30"],
    ])
  })

  test("배포 전 PR, 배포 설정이 없는 저장소, 배포를 확인하지 못한 할 일, 끝난 단계는 내지 않는다", () => {
    const items: BoardItem[] = [
      { id: "deploy", status: "doing", pr: "20", stages: "merge=1,deploy=2", details: ["✓ 1. [merge] PR 머지", "2. [deploy] 배포"] },
      { id: "host", status: "wait", details: ["✓ 1. 구현", "✓ 2. [wait] 배포 뒤 확인 (PR 30) · 버전 확인", "3. 다음"] },
      { id: "followup-32", status: "wait", details: "배포 뒤 할 일" },
    ]
    const followups = () => [followup({ board_item: "host" }), followup({ pr: 32, deploy: "timeout" })]
    assert.deepEqual(collectEvents(sources(items, { deployed: () => false, followups })), [])
    assert.deepEqual(collectEvents(sources(items, { deployed: null, followups })), [])
  })
})

describe("정렬과 줄 수", () => {
  test("최근 사건부터 보이고 넘치면 남은 개수와 전체 명령을 끝 줄에 둔다", () => {
    const items: BoardItem[] = ["10", "11", "12", "20"].map((pr) => ({ id: `i${pr}`, status: "doing", details: [`1. PR #${pr} 머지`] }))
    const events = collectEvents(sources(items))
    assert.deepEqual(
      events.map((e) => e.pr),
      ["20", "12", "11", "10"],
    )
    assert.deepEqual(eventLines(events, 2), ["- i20 PR #20 머지 → orch board step i20 1 done", "- i12 PR #12 머지 → orch board step i12 1 done", "2개 더, `orch board events`"])
    assert.equal(eventLines(events).length, 4)
  })
})

test("시간 예산을 넘기면 외부 조회 전에 EventsTimeout 을 던진다", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "board-events-"))
  const saved = process.env.ORCH_DIR
  t.after(() => {
    rmSync(repo, { recursive: true, force: true })
    if (saved === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = saved
  })
  // git init 대신 .git 폴더 하나로 저장소를 만든다. 저장소 위치를 묻는 git 은 repoGit 이 답하고, 그 밖의 명령은 테스트를 실패시킨다
  mkdirSync(join(repo, ".git"))
  mkdirSync(join(repo, ".orch"), { recursive: true })
  process.env.ORCH_DIR = join(repo, ".orch")
  writeFileSync(join(repo, ".orch", "board.json"), JSON.stringify({ items: [{ id: "a", status: "doing", details: ["1. PR #10 머지"] }] }))
  const refuse: Runner = (argv) => {
    throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
  }
  const answer = repoGit(refuse)
  const call = () =>
    withGitExec(
      (gitArgs, opts) => answer(["git", ...gitArgs], { cwd: opts.cwd }),
      () => withRun(answer, () => unreflectedEvents(repo, { deadline: Date.now() - 1 })),
    )
  assert.throws(call, EventsTimeout)
})

test("PR 줄에 걸린 PR 이 머지됐는데 줄이 아직 머지 전이면 반영 안 된 머지로 내고, 숨긴 구현 단계 줄은 단계로 세지 않는다", () => {
  const row = (id: string, number: number, prs: { repo: string; number: number; merged?: boolean }[]) => ({ id, number, name: `줄${number}`, requirements: [], after: [], status: "계획 전", prs })
  const events = collectEvents(
    sources([
      {
        id: "rows",
        status: "doing",
        details: ["✓ 1. 기능 technical-design", "2. [ask] 기능 implementation 1/1"],
        "pr-rows": [
          row("r1", 1, [{ repo: REPO, number: 10 }]),
          row("r2", 2, [{ repo: "", number: 99 }]),
          row("r3", 3, [{ repo: "/other", number: 11 }]),
          row("r4", 4, [{ repo: "", number: 12, merged: true }]),
        ],
      },
    ]),
  )
  // 10 은 머지됐고 줄이 머지 전이다. 99 는 아직 열려 있고, 11 은 다른 저장소의 PR 이고, 12 는 이미 머지로 적었다
  assert.deepEqual(
    events.map((e) => [e.item, e.kind, e.text, e.fix]),
    [["rows", "merge", "PR #10 머지(PR 줄)", "orch loop status (루프가 꺼졌으면 orch loop start)"]],
  )
})
