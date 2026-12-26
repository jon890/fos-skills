// 보드 맞추기가 기다리기만 하는 항목을 wait 로 내리고, `[wait: PR #N 머지]` 가 가리키는 다른 항목의 PR 이 머지되면 표시를 떼고 올리는 것을 본다.
// 단계 종류의 조합은 board-activity.spec.ts 가, 묶음 조회는 board-sync-pr.spec.ts 가 본다. 준비 도구는 board-sync-world.ts 에 있다.

import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { states, step, sync, tmp, worker, type Json } from "../../tests/helpers/board-sync-world.ts"
import { repoRunner } from "../../tests/helpers/repo-git.ts"
import { setRecord, updateFollowState } from "../lib/board/board-follow-state.ts"
import { notifyUnmatched, unmatchedRecords } from "../lib/board/board-unmatched.ts"
import { cloudFile, newCloudRecord } from "../lib/cloud/records.ts"
import { saveText } from "../lib/fs.ts"
import type { LaunchWait } from "../lib/launch/launch-wait-row.ts"
import { withRun } from "../lib/proc.ts"

const open = (...texts: string[]) => texts.map((text) => step(text, false))
const texts = (item: Json) => (item.details as { text: string; done: boolean }[]).map(({ text, done }) => `${done ? "✓ " : ""}${text}`)
const all = (board: Record<string, Json>) => Object.values(board)

// 바뀌는 것이 없을 때까지 되풀이해 상태가 번갈아 바뀌지 않는지 본다. 틱마다의 상태를 낸다
async function ticks(items: Json[], count = 4, extra: string[] = []) {
  const seen: string[][] = []
  let got = await sync(items, extra)
  for (let tick = 0; ; tick++) {
    assert.equal(got.code, 0, got.result.stderr)
    seen.push(all(got.board).map((item) => String(item.status)))
    if (tick === count - 1) return { got, seen }
    got = await sync(all(got.board), extra)
  }
}

describe("기다리기만 하는 항목", () => {
  test("다른 항목의 PR 을 꼬리표로 기다리는 항목도 wait 로 내리고, 자기 PR 의 사건을 기다리면 doing 에 둔다", async () => {
    Object.assign(states, { 9: "OPEN", 5: "OPEN", 6: "MERGED", list: [{ number: 5, headRefName: "feat/mine", title: "내 작업", state: "OPEN" }] })
    const items = [
      { id: "other", status: "doing", details: open("1. 앞 작업 머지 (#9 merge)", "2. 앞 작업 배포 (#9 deploy)") },
      { id: "marked", status: "doing", details: open("1. [wait] 앞 작업 머지 (#9 merge)", "2. [ask] 확인") },
      { id: "linked", status: "doing", pr: 5, details: open("1. 머지 (#5 merge)", "2. [ask] 확인") },
      { id: "head", status: "doing", branch: "feat/mine", details: open("1. 머지 (#5 merge)") },
      { id: "deploy", status: "doing", "merged-pr": 6, details: open("1. 배포 (#6 deploy)") },
      { id: "work", status: "doing", details: open("1. 앞 작업 머지 (#9 merge)", "2. 구현") },
      { id: "lifted", status: "wait", details: open("1. 앞 작업 머지 (#9 merge)", "2. 구현") },
    ]
    const { got, seen } = await ticks(items)
    const expected = ["wait", "wait", "doing", "doing", "doing", "doing", "doing"]
    assert.deepEqual(seen, [expected, expected, expected, expected], got.result.stdout)
  })

  test("꼬리표 단계가 다른 PR 의 머지로 끝나 할 일이 남으면 같은 틱에 doing 으로 올린다", async () => {
    states["9"] = "MERGED"
    const { got, seen } = await ticks([{ id: "a", status: "wait", details: open("1. 앞 작업 머지 (#9 merge)", "2. 구현") }])
    assert.deepEqual(seen, [["doing"], ["doing"], ["doing"], ["doing"]])
    assert.deepEqual(texts(got.board.a), ["✓ 1. 앞 작업 머지 (#9 merge)", "2. 구현"])
  })

  test("시각만 기다리던 항목은 wait 로 내렸다가 시각이 되면 예전처럼 done 까지 간다", async () => {
    const waiting = await ticks([{ id: "a", status: "doing", details: open("1. [wait: 2099-01-01 00:00] 확인") }], 2)
    assert.deepEqual(waiting.seen, [["wait"], ["wait"]])
    const due = await ticks([{ ...waiting.got.board.a, details: open("1. [wait: 2020-01-01 00:00] 확인") }], 3)
    assert.deepEqual(due.seen, [["doing"], ["done"], ["done"]])
  })

  test("클라우드 작업이 도는 항목은 wait 로 내리지 않고, 끝나면 내리며, 기록을 읽지 못하면 그대로 두고 알린다", async () => {
    const record = newCloudRecord({ id: "c1", item: "a" } as LaunchWait, { path: "spec.md", title: "작업", branch: "feat/a", model: "m", effort: null }, 1)
    const write = (body: string) => withRun(repoRunner, () => saveText(cloudFile(tmp), body))
    const item = { id: "a", status: "doing", details: open("1. [ask] 확인") }
    for (const [state, expected] of [
      ["starting", "doing"],
      ["running", "doing"],
      ["overdue", "doing"],
      ["ended", "wait"],
    ]) {
      write(JSON.stringify([{ ...record, state }]))
      assert.equal((await sync([item])).board.a.status, expected, state)
    }
    write("{")
    const broken = await sync([item])
    assert.equal(broken.board.a.status, "doing")
    assert.match(broken.result.stderr, /클라우드 작업 기록을 읽지 못해 기다리는 항목을 wait 로 내리지 않는다/)
  })
})

describe("[wait: PR #N 머지]", () => {
  const waits = "1. [wait: PR #9 머지] 이어서 배포한다"

  test("다른 항목의 PR 이 머지되면 단계를 끝내지 않고 표시만 떼며 항목을 doing 으로 올린 뒤 그대로 둔다", async () => {
    states["9"] = "OPEN"
    const items = [
      { id: "a", status: "doing", details: open(waits) },
      { id: "later", status: "wait", details: open("1. [ask] 확인", "2. [wait: #9 merge] 이어서 배포한다") },
      { id: "decide", status: "decide", details: open(waits) },
      { id: "tagged", status: "doing", details: open("1. [wait: PR #9 머지] 배포 확인 (#9 deploy)") },
      { id: "ignored", status: "doing", pr: 9, details: open(waits) },
    ]
    withRun(repoRunner, () => updateFollowState(tmp, (state) => setRecord(state, "ignored", "9", { state: "ignored", mergedAt: "", stages: [], notified: null })))
    const before = await ticks(items, 2)
    assert.deepEqual(before.seen, Array(2).fill(["wait", "wait", "decide", "wait", "wait"]))
    assert.deepEqual(texts(before.got.board.a), [waits])
    states["9"] = "MERGED"
    const merged = await sync(all(before.got.board))
    assert.match(merged.result.stdout, /a 의 1 번 단계가 기다리던 PR #9 가 머지돼 wait 표시를 뗀다\. 단계는 끝내지 않는다/)
    const after = await ticks(all(merged.board), 3)
    assert.deepEqual([all(merged.board).map(({ status }) => status), ...after.seen], Array(4).fill(["doing", "doing", "decide", "wait", "doing"]))
    assert.deepEqual(all(after.got.board).map(texts), [["1. 이어서 배포한다"], ["1. [ask] 확인", "2. 이어서 배포한다"], ["1. 이어서 배포한다"], ["1. 배포 확인 (#9 deploy)"], ["1. 이어서 배포한다"]])
  })

  test("연결된 PR 이면 예전처럼 머지 때 단계를 끝낸다", async () => {
    states["9"] = "MERGED"
    const got = await sync([{ id: "a", status: "doing", pr: 9, details: open(waits, "2. [ask] 확인") }])
    assert.deepEqual(texts(got.board.a), [`✓ ${waits}`, "2. [ask] 확인"])
  })

  test("표시 뒤에 글이 없던 단계는 할 일 글을 채워 남긴다", async () => {
    states["9"] = "MERGED"
    const got = await sync([{ id: "a", status: "wait", details: open("1. [wait: PR #9 머지]") }])
    assert.equal(got.code, 0, got.result.stderr)
    assert.deepEqual([texts(got.board.a), got.board.a.status], [["1. PR #9 머지 뒤 할 일"], "doing"])
  })

  test("상태를 읽지 못했거나 되돌린 PR 이거나 어느 저장소의 번호인지 모르면 바꾸지 않는다", async () => {
    states["9"] = "MERGED"
    const orch = join(tmp, "orch")
    mkdirSync(join(orch, "state"), { recursive: true })
    writeFileSync(join(orch, "config.json"), "{}")
    writeFileSync(join(orch, "state/launch-history.jsonl"), JSON.stringify({ at: "2026-01-01T00:00:00Z", dispatch: "mine", worktree: join(tmp, "wt/x"), spec: join(tmp, "x.md") }))
    const rows = ["mine", "theirs"].map((id) => worker("impl", id, id, { branch: id, status: "done", endedAt: "2026-01-01T01:00:00Z" }))
    const items = [
      { id: "unread", status: "wait", details: open("1. [wait: PR #99 머지] 이어서") },
      { id: "undone", status: "wait", "auto-undone": ["9"], details: open(waits) },
      { id: "other-repo", status: "wait", "feature-repo": "/other/repo", details: open(waits) },
      { id: "shared", status: "wait", workers: rows, details: open(waits) },
      { id: "words", status: "wait", details: open("1. [wait: PR #9 머지와 배포] 이어서") },
    ]
    const got = await sync(items, [], { env: { ORCH_DIR: orch } })
    assert.equal(got.code, 0, got.result.stderr)
    assert.deepEqual(
      all(got.board).map((item) => [item.id, item.status, texts(item)]),
      items.map((item) => [item.id, "wait", texts(item)]),
    )
  })

  test("머지 없이 닫히면 단계를 그대로 두고 코디네이터에게 한 번만 알리며, 다시 열렸다 닫히면 다시 알린다", async () => {
    states["9"] = "CLOSED"
    const sent: string[] = []
    const tick = async (items: Json[]) => {
      const got = await sync(items)
      assert.equal(got.code, 0, got.result.stderr)
      notifyUnmatched(tmp, "run", (_run, kind, text) => {
        sent.push(`${kind} ${text}`)
        return { ok: true, id: "m" }
      })
      return got
    }
    let got = await tick([{ id: "a", status: "doing", details: open(waits) }])
    assert.match(got.result.stdout, /^BOARD-UNMATCHED a PR #9: 머지 없이 닫혔는데/m)
    for (let i = 0; i < 3; i++) {
      got = await tick(all(got.board))
      assert.doesNotMatch(got.result.stdout, /BOARD-UNMATCHED/)
    }
    assert.deepEqual([got.board.a.status, texts(got.board.a), sent.length], ["wait", [waits], 1], sent.join("\n"))
    assert.match(sent[0], /^BOARD-UNMATCHED BOARD-UNMATCHED a PR #9: .*orch board step a <번호> wait "PR #<새 번호> 머지"/)
    // 조회에 실패한 틱은 기록을 지우지 않는다
    delete states["9"]
    got = await tick(all(got.board))
    assert.deepEqual(Object.keys(unmatchedRecords(tmp).a), ["9"])
    states["9"] = "OPEN"
    got = await tick(all(got.board))
    assert.deepEqual(unmatchedRecords(tmp), {})
    states["9"] = "CLOSED"
    got = await tick(all(got.board))
    assert.equal(sent.length, 2)
    // 더 기다리지 않게 고치면 기록이 없어진다
    await tick([{ ...got.board.a, details: open("1. [wait: 사용자] 이어서 배포한다") }])
    assert.deepEqual(unmatchedRecords(tmp), {})
  })
})
