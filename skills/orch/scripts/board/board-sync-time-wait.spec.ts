// 시각이 지난 `[wait: YYYY-MM-DD HH:MM]` 단계를 보드 동기화가 끝내지 않고 할 차례로 바꾸는지, 루프의 다음 단계 알림이 한 번 오는지 본다.
// 알림은 루프(loop/steps/step-ready.ts)가 부르는 함수를 같은 차례로 부른다. 준비 도구는 board-sync-world.ts 에 있다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { run, states, step, tmp, worker, type Json } from "../../tests/helpers/board-sync-world.ts"
import { readyNotices } from "../core/step-ready.ts"
import { boardReadySteps, withBoardNotices } from "../lib/advance/step-ready.ts"
import { noticeNext } from "../lib/help/notices.ts"

const PAST = "[wait: 2020-01-01 00:00]"
const FUTURE = "[wait: 2099-01-01 00:00]"

let saved: NodeJS.ProcessEnv
let file: string
// world 의 beforeEach 가 tmp 를 만든 뒤에 돈다. 알림 함수는 --board 를 받지 않아 저장소의 기본 보드 자리를 쓴다
beforeEach(() => {
  saved = { ...process.env }
  mkdirSync(join(tmp, ".orch"), { recursive: true })
  file = join(tmp, ".orch/board.json")
  process.env.ORCH_DIR = join(tmp, ".orch")
  process.env.ORCH_MACHINE_DIR = join(tmp, "machine")
  process.env.GIT_CEILING_DIRECTORIES = tmp
})
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
})

const save = (rows: Json[]) => writeFileSync(file, JSON.stringify({ items: rows }))
const read = (): Record<string, Json> => Object.fromEntries((JSON.parse(readFileSync(file, "utf8")) as { items: Json[] }).items.map((item) => [String(item.id), item]))
const texts = (id: string) => (read()[id].details as { text: string; done: boolean }[]).map((row) => `${row.done ? "✓ " : ""}${row.text}`)

const item = (id: string, status: string, details: string[], extra: Json = {}): Json => ({
  id,
  title: id,
  status,
  details: details.map((text) => step(text.replace(/^✓ /, ""), text.startsWith("✓ "))),
  ...extra,
})

async function tick(extra: string[] = []): Promise<void> {
  writeFileSync(join(tmp, "state.json"), JSON.stringify(states))
  const result = await run(["--board", file, "--repo", tmp, ...extra], { env: { ORCH_DIR: join(tmp, ".orch"), ORCH_MACHINE_DIR: join(tmp, "machine") } })
  assert.equal(result.code, 0, result.stderr)
}

// 루프 한 틱의 다음 단계 알림. 보낸 알림의 제목을 낸다. 알림 함수가 부르는 git 도 메모리 모델로 답하게 run 안에서 부른다
// loops 는 같은 보드를 보는 루프 수다. 모두 보드를 읽은 뒤 차례로 보낸다
async function tell(loops = 1): Promise<string[]> {
  const sent: string[] = []
  await run([], {
    env: { ORCH_DIR: join(tmp, ".orch"), ORCH_MACHINE_DIR: join(tmp, "machine") },
    command: () => {
      const read = Array.from({ length: loops }, () => boardReadySteps(tmp, { paths: new Set(), dispatches: new Set() }, new Map(), []))
      for (const steps of read)
        withBoardNotices(tmp, file, (previous, untold) => {
          const result = readyNotices(previous, untold(steps), Date.now(), null)
          for (const { id, key, kind, notice } of result.fire) {
            result.records[key] = notice
            sent.push(`${kind} ${id} ${notice.mark} ${notice.step}`)
          }
          return result.records
        })
      return 0
    },
  })
  return sent
}

describe("시각이 지난 대기 단계", () => {
  test("마지막 단계의 시각이 지나면 표시만 떼고 단계를 남기며 항목을 done 이 아니라 doing 으로 올린다", async () => {
    save([item("a", "wait", ["✓ 1. 구현", `2. ${PAST} 예외를 줄인다`])])
    for (let n = 0; n < 3; n++) await tick()
    assert.deepEqual(texts("a"), ["✓ 1. 구현", "2. 예외를 줄인다"])
    assert.equal(read().a.status, "doing")
  })

  test("이미 지난 시각으로 적은 단계도 끝내지 않고, 표시뿐이던 줄은 할 일 글을 채워 남긴다", async () => {
    save([item("a", "doing", [`1. ${PAST}`])])
    await tick()
    await tick()
    assert.deepEqual(texts("a"), ["1. 기다리던 시각이 지난 뒤 할 일"])
    assert.equal(read().a.status, "doing")
  })

  test("뒤에 겹친 [auto], [ask], 사건 꼬리표는 남기고, decide 항목의 상태는 바꾸지 않는다", async () => {
    states["9"] = "OPEN"
    save([
      item("auto", "wait", [`1. ${PAST} [auto] 구현 (앞 사건: 보고)`]),
      item("ask", "wait", [`1. ${PAST} [ask] 배포 결정`]),
      item("tag", "wait", [`1. ${PAST} 확인 (#9 merge)`]),
      item("decide", "decide", [`1. ${PAST} 방향을 정한다`]),
    ])
    await tick()
    await tick()
    assert.deepEqual(texts("auto"), ["1. [auto] 구현 (앞 사건: 보고)"])
    assert.deepEqual(texts("ask"), ["1. [ask] 배포 결정"])
    assert.deepEqual(texts("tag"), ["1. 확인 (#9 merge)"])
    assert.deepEqual(texts("decide"), ["1. 방향을 정한다"])
    assert.deepEqual(
      ["auto", "ask", "tag", "decide"].map((id) => read()[id].status),
      ["doing", "wait", "wait", "decide"],
    )
  })

  test("자동 진행을 끈 저장소에서도 표시만 떼고 단계와 항목을 끝내지 않는다", async () => {
    writeFileSync(join(tmp, ".orch/config.json"), JSON.stringify({ board: { auto_advance: false } }))
    save([item("a", "wait", [`1. ${PAST} 확인`])])
    await tick()
    await tick()
    assert.deepEqual(texts("a"), ["1. 확인"])
    assert.equal(read().a.status, "doing")
  })
})

describe("시각이 풀린 단계의 알림", () => {
  test("첫 미완료가 된 표시 없는 단계를 STEP-READY plain 으로 한 번만 알리고, 시각을 다시 적어 풀리면 다시 알린다", async () => {
    save([item("a", "wait", [`1. ${PAST} 지표를 확인한다`])])
    assert.deepEqual(await tell(), [], "표시를 떼기 전에는 알리지 않는다")
    await tick()
    assert.deepEqual(await tell(), ["STEP-READY a plain 1. 지표를 확인한다"])
    await tick()
    assert.deepEqual([await tell(), await tell()], [[], []])
    assert.match(noticeNext("STEP-READY", "a plain 1. 지표를 확인한다")!, /orch board step a 1 done/)

    save([item("a", "wait", [`1. ${FUTURE} 지표를 확인한다`])])
    assert.deepEqual(await tell(), [])
    save([item("a", "wait", [`1. ${PAST} 지표를 확인한다`])])
    await tick()
    assert.deepEqual(await tell(), ["STEP-READY a plain 1. 지표를 확인한다"])
  })

  test("앞 단계가 열려 있으면 알리지 않고, 앞 단계를 끝내 차례가 되면 번호가 바뀌어도 알린다", async () => {
    save([item("a", "doing", ["1. 앞 일", `2. ${PAST} 다음 일`])])
    await tick()
    assert.deepEqual(await tell(), [])
    save([item("a", "doing", ["1. 다음 일"])])
    assert.deepEqual(await tell(), ["STEP-READY a plain 1. 다음 일"])
    assert.deepEqual(await tell(), [])
  })

  test("뒤에 [auto] 나 [ask] 가 있던 단계는 그 표시의 STEP-READY 를 한 번 알린다", async () => {
    save([item("auto", "wait", [`1. ${PAST} [auto] 구현`]), item("ask", "wait", [`1. ${PAST} [ask] 결정`])])
    await tick()
    assert.deepEqual((await tell()).sort(), ["STEP-READY ask ask 1. [ask] 결정", "STEP-READY auto auto 1. [auto] 구현"])
    assert.deepEqual(await tell(), [])
    // 승인받아 띄운 뒤 표시를 지운 단계를 새 차례로 다시 알리지 않는다
    save([item("ask", "doing", ["1. 결정"])])
    assert.deepEqual(await tell(), [])
  })

  test("시각 대기를 거치지 않은 표시 없는 단계는 알리지 않는다", async () => {
    save([item("a", "doing", ["1. 구현"])])
    await tick()
    assert.deepEqual(await tell(), [])
  })
})

describe("시각이 풀린 단계와 옛 완료 보고", () => {
  const report = (dispatch: string) => ["--worker-steps", JSON.stringify({ [dispatch]: { steps: null, noPr: true } })]
  const row = (dispatch: string, at: string) => worker("impl", dispatch, dispatch, { status: "done", "todo-steps": "1=1,2=2", at })

  test("풀기 전에 띄운 worker 의 보고는 되풀이해 넘겨도 풀린 단계를 끝내지 않고, 풀린 뒤 띄운 worker 의 보고는 끝낸다", async () => {
    save([item("a", "doing", ["1. 조사", `2. ${PAST} 확인`], { workers: [row("d1", "2026-01-01T00:00:00Z")] })])
    for (let n = 0; n < 3; n++) await tick(report("d1"))
    assert.deepEqual(texts("a"), ["✓ 1. 조사", "2. 확인"])
    assert.notEqual(read().a.status, "done")

    const after = read().a
    save([{ ...after, workers: [...(after.workers as Json[]), row("d2", "2099-01-01T00:00:00Z")] }])
    await tick(report("d2"))
    assert.deepEqual(texts("a"), ["✓ 1. 조사", "✓ 2. 확인"])
  })

  test("리뷰 항목은 대상 PR 이 머지돼 있어도 풀린 단계를 끝내지 않아 done 이 되지 않는다", async () => {
    states["5"] = "MERGED"
    save([item("review-pr-5", "doing", ["1. 리뷰", `2. ${PAST} 다시 확인한다`])])
    for (let n = 0; n < 3; n++) await tick()
    assert.deepEqual(texts("review-pr-5"), ["✓ 1. 리뷰", "2. 다시 확인한다"])
    assert.notEqual(read()["review-pr-5"].status, "done")
  })

  test("리뷰 항목은 풀린 뒤 띄운 리뷰 worker 가 있거나 단계에 사건 꼬리표가 있어도 리뷰 완료로 풀린 단계를 끝내지 않는다", async () => {
    states["5"] = "MERGED"
    states["9"] = "MERGED"
    const reviewer = worker("review", "r1", "r1", { status: "done", at: "2099-01-01T00:00:00Z" })
    save([item("review-pr-5", "doing", ["1. 리뷰", `2. ${PAST} 다시 확인한다 (#9 merge)`, `3. ${PAST} 결과를 본다`], { workers: [reviewer] })])
    for (let n = 0; n < 2; n++) await tick()
    assert.deepEqual(texts("review-pr-5"), ["✓ 1. 리뷰", "2. 다시 확인한다 (#9 merge)", "3. 결과를 본다"])
    assert.notEqual(read()["review-pr-5"].status, "done")
  })

  test("풀기 전에 끝난 worker 의 보고는 풀린 보고 받기 단계를 끝내지 않는다", async () => {
    save([item("a", "doing", [`1. ${PAST} 보고 받기(worker_done)`], { workers: [row("d1", "2026-01-01T00:00:00Z")] })])
    for (let n = 0; n < 3; n++) await tick()
    assert.deepEqual(texts("a"), ["1. 보고 받기(worker_done)"])
    assert.notEqual(read().a.status, "done")
  })

  test("푼 단계를 적지 못하면 표시를 떼지 않고 다음 틱에 다시 푼다", async () => {
    const records = join(tmp, "machine/step-ready.json")
    mkdirSync(join(tmp, "machine"), { recursive: true })
    writeFileSync(records, "{깨진 기록")
    save([item("a", "doing", [`1. ${PAST} 확인`])])
    await tick()
    assert.deepEqual(texts("a"), [`1. ${PAST} 확인`])
    rmSync(records)
    await tick()
    assert.deepEqual(texts("a"), ["1. 확인"])
  })
})

describe("다른 루프와 PR 머지", () => {
  test("두 루프가 알림 기록을 저장하기 전에 각각 보드를 읽어도 STEP-READY plain 은 한 번만 간다", async () => {
    save([item("a", "doing", [`1. ${PAST} 확인`])])
    await tick()
    assert.equal((await tell(2)).length, 1)
  })

  const lines = (mark = "") => ["1. PR", `2. ${PAST} ${mark}예외를 줄인다`, "3. 머지"]
  const stages = { stages: "pr=1,merge=3", pr: "9" }

  test("시각이 풀린 단계는 마일스톤 머지가 끝내지 않고 항목이 done 이 되지 않는다. 같은 틱에 머지돼도, 다음 틱에 머지돼도, [auto] 가 남아도 같다", async () => {
    for (const [mark, first] of [
      ["", "MERGED"],
      ["", "OPEN"],
      ["[auto] ", "OPEN"],
    ]) {
      states["9"] = first
      save([item("a", "doing", lines(mark), stages)])
      await tick()
      states["9"] = "MERGED"
      for (let n = 0; n < 2; n++) await tick()
      assert.equal(texts("a")[1], `2. ${mark}예외를 줄인다`, `${mark}${first}`)
      assert.notEqual(read().a.status, "done", `${mark}${first}`)
      // 손으로 끝내면 다음 틱이 머지를 마저 반영해 항목을 닫는다
      save([{ ...read().a, details: (read().a.details as Json[]).map((row, at) => (at === 1 ? { ...row, done: true } : row)) }])
      await tick()
      assert.equal(read().a.status, "done", `${mark}${first}`)
      rmSync(join(tmp, "machine"), { recursive: true, force: true })
    }
  })

  test("푼 뒤에 띄운 worker 가 맡았다고 적은 단계는 그 PR 머지가 끝내고, 풀기 전에 띄운 worker 의 것은 남긴다", async () => {
    for (const [at, closed] of [
      ["2099-01-01T00:00:00Z", true],
      ["2026-01-01T00:00:00Z", false],
    ] as const) {
      states["9"] = "OPEN"
      save([item("a", "doing", lines(), stages)])
      await tick()
      save([{ ...read().a, workers: [worker("impl", "w", "d9", { status: "done", pr: 9, "todo-steps": "1=2", at })] }])
      states["9"] = "MERGED"
      await tick()
      assert.equal((read().a.details as { done: boolean }[])[1].done, closed, at)
      rmSync(join(tmp, "machine"), { recursive: true, force: true })
    }
  })

  test("PR 번호를 적은 풀린 단계도 그 PR 머지가 끝내지 않는다", async () => {
    states["9"] = "OPEN"
    save([item("a", "doing", ["1. 조사", `2. ${PAST} PR #9 배포 지표를 본다`], { pr: "9" })])
    await tick()
    states["9"] = "MERGED"
    for (let n = 0; n < 2; n++) await tick()
    assert.deepEqual(texts("a"), ["1. 조사", "2. PR #9 배포 지표를 본다"])
  })

  test("끝낸 단계의 푼 기록은 지워, 같은 글로 새로 더한 단계는 머지가 지금처럼 끝낸다", async () => {
    states["9"] = "OPEN"
    save([item("a", "doing", [`1. ${PAST} PR #9 확인`], { pr: "9" })])
    await tick()
    save([{ ...read().a, details: [step("1. PR #9 확인", true)] }])
    await tick()
    save([{ ...read().a, details: [step("1. PR #9 확인", true), step("2. PR #9 확인", false)] }])
    states["9"] = "MERGED"
    await tick()
    assert.equal((read().a.details as { done: boolean }[])[1].done, true)
  })
})
