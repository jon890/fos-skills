// lib/queue/queue-logs.ts 가 끝난 머지 큐 로그만 휴지통으로 옮기는지 본다. lsof 와 gh 는 host 로 갈아 끼운다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { currentRunner, withRun } from "../proc.ts"
import { lsofOpenedBy, type QueueLogHost, queueLogCandidates, trashRetainedFile } from "./queue-logs.ts"

const NOW = Date.parse("2026-10-26T12:00:00Z")
const HOUR = 3600_000
const DAY = 24 * HOUR
let tmp: string
let dir: string
let trash: string
let open: Set<string>
let states: Record<number, string>

const host = (): QueueLogHost => ({
  now: () => NOW,
  openedBy: (file) => open.has(file),
  prStates: (numbers) => new Map(numbers.filter((n) => states[n]).map((n) => [n, states[n]])),
})

// 마지막으로 바뀐 때를 NOW 에서 agoMs 전으로 둔다
function put(name: string, text: string, agoMs = 4 * DAY): string {
  const file = join(dir, name)
  writeFileSync(file, text)
  const when = new Date(NOW - agoMs)
  utimesSync(file, when, when)
  return file
}

function sweep(apply = true, days?: number) {
  const lines: string[] = []
  const moved = queueLogCandidates({ dir, host: host(), days })
  for (const file of moved) trashRetainedFile(file, "queue", trash, apply, (line) => lines.push(line))
  return { moved, lines }
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "queue-logs-"))
  dir = join(tmp, "queue")
  trash = join(tmp, "trash")
  mkdirSync(dir)
  open = new Set()
  states = { 1: "MERGED", 2: "MERGED", 3: "MERGED", 4: "MERGED", 5: "MERGED", 6: "MERGED", 7: "MERGED", 8: "MERGED", 9: "MERGED" }
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

describe("마무리 로그", () => {
  test("끝난 마무리의 로그와 pid 를 휴지통으로 옮긴다", () => {
    const out = put("finish-7.out", "a\nFINISH-DONE\n")
    const pid = put("finish-7.pid", "999999999")
    const done = sweep()
    assert.deepEqual(done.moved.sort(), [out, pid].sort())
    assert.ok(!existsSync(out) && !existsSync(pid))
    assert.ok(existsSync(join(trash, "queue", "finish-7.out")))
    assert.ok(existsSync(join(trash, "queue", "finish-7.pid")))
  })

  test("pid 의 프로세스가 살아 있으면 남긴다", () => {
    const out = put("finish-8.out", "a\nFINISH-DONE\n")
    put("finish-8.pid", String(process.pid))
    sweep()
    assert.ok(existsSync(out))
  })

  test("끝 표시가 없으면 남긴다", () => {
    const out = put("finish-9.out", "머지를 기다린다\n")
    sweep()
    assert.ok(existsSync(out))
  })

  test("끝 표시 없이 pid 만 죽었으면 남길 시간 동안 남기고 지나면 옮긴다", () => {
    const young = put("finish-5.out", "머지를 기다린다\n", HOUR / 2)
    put("finish-5.pid", "999999999", HOUR / 2)
    const old = put("finish-6.out", "머지를 기다린다\n", 2 * HOUR)
    const oldPid = put("finish-6.pid", "999999999", 2 * HOUR)
    sweep(true, 0)
    assert.ok(existsSync(young))
    assert.ok(!existsSync(old) && !existsSync(oldPid))
  })

  test("FINISH-FAIL 은 남길 시간 안이면 남기고 지나면 옮긴다", () => {
    const young = put("finish-1.out", "FINISH-FAIL\n", HOUR / 2)
    const old = put("finish-2.out", "FINISH-FAIL\n", 2 * HOUR)
    sweep(true, 0)
    assert.ok(existsSync(young))
    assert.ok(!existsSync(old))
  })
})

describe("머지 큐 로그", () => {
  test("QUEUE-DONE 으로 끝났고 연 프로세스가 없으면 옮긴다", () => {
    const file = put("queue-a.out", "12:00 5 MERGED\nQUEUE-DONE\n")
    sweep()
    assert.ok(!existsSync(file))
  })

  test("연 프로세스가 있으면 남긴다", () => {
    const file = put("queue-b.out", "QUEUE-DONE\n")
    open.add(file)
    sweep()
    assert.ok(existsSync(file))
  })

  test("끝 표시가 없어도 담긴 PR 이 모두 머지됐으면 옮긴다", () => {
    const file = put("queue-c.log", "12:00 5 판정: 갱신 필요\n12:01 6 MERGED\n")
    states = { 5: "MERGED", 6: "CLOSED" }
    sweep()
    assert.ok(!existsSync(file))
  })

  test("열린 PR 이 있거나 상태를 못 읽으면 남긴다", () => {
    const open1 = put("queue-d.out", "12:00 5 판정\n12:01 6 판정\n")
    const unknown = put("queue-e.out", "12:00 7 판정\n")
    states = { 5: "MERGED", 6: "OPEN" }
    sweep()
    assert.ok(existsSync(open1) && existsSync(unknown))
  })

  test("STOP 로그는 남길 시간 안이면 남긴다", () => {
    const young = put("queue-f.out", "12:00 5 판정\nSTOP 5 충돌\n", HOUR / 2)
    const old = put("queue-g.out", "STOP 5 충돌\n", 2 * HOUR)
    sweep(true, 0)
    assert.ok(existsSync(young))
    assert.ok(!existsSync(old))
  })
})

test("모르는 파일은 남기고 줄도 내지 않는다", () => {
  const file = put("notes.txt", "QUEUE-DONE\n")
  const done = sweep()
  assert.ok(existsSync(file))
  assert.deepEqual(done.lines, [])
})

test("dry-run 은 옮기지 않고 할 일만 낸다", () => {
  const file = put("finish-3.out", "FINISH-DONE\n")
  const done = sweep(false)
  assert.ok(existsSync(file))
  assert.deepEqual(done.moved, [file])
  assert.match(done.lines[0], /옮길 것/)
  assert.ok(!existsSync(trash))
})

test("휴지통에 같은 이름이 있으면 번호를 붙인다", () => {
  mkdirSync(join(trash, "queue"), { recursive: true })
  writeFileSync(join(trash, "queue", "finish-4.out"), "old")
  put("finish-4.out", "FINISH-DONE\n")
  sweep()
  assert.ok(existsSync(join(trash, "queue", "finish-4.out.2")))
})

test("폴더가 없으면 아무것도 하지 않는다", () => {
  rmSync(dir, { recursive: true })
  assert.deepEqual(sweep().moved, [])
})

describe("lsofOpenedBy", () => {
  test("PID 출력이 있으면 열린 파일이고 정상적으로 빈 결과면 닫힌 파일이다", () => {
    const live = put("queue-live.out", "QUEUE-DONE\n")
    const ended = put("queue-ended.out", "QUEUE-DONE\n")
    const fallback = currentRunner()
    withRun(
      (argv, opts) => {
        if (argv[0] !== "lsof") return fallback(argv, opts)
        assert.deepEqual(argv.slice(1, 3), ["-t", "--"])
        return argv[3] === live ? { code: 0, stdout: "101\n", stderr: "", timedOut: false } : { code: 1, stdout: "", stderr: "", timedOut: false }
      },
      () => {
        assert.equal(lsofOpenedBy(live), true)
        assert.equal(lsofOpenedBy(ended), false)
        const moved = queueLogCandidates({ dir, host: { ...host(), openedBy: lsofOpenedBy } })
        assert.deepEqual(moved, [ended])
      },
    )
  })

  test("lsof 가 오류를 내면 열린 파일인지 판단할 수 없다", () => {
    const file = put("queue-unknown.out", "QUEUE-DONE\n")
    withRun(
      () => ({ code: 1, stdout: "", stderr: "조회 실패", timedOut: false }),
      () => {
        assert.equal(lsofOpenedBy(file), null)
        assert.deepEqual(queueLogCandidates({ dir, host: { ...host(), openedBy: lsofOpenedBy } }), [])
      },
    )
  })
})

test("기한보다 최근 파일과 열린 PR 의 끝난 로그와 pid 는 남긴다", () => {
  states[6] = "OPEN"
  const recent = put("finish-7.out", "FINISH-DONE\n", 23 * HOUR)
  const edge = put("finish-5.out", "FINISH-DONE\n", DAY)
  const openOut = put("finish-6.out", "FINISH-FAIL\n")
  const openPid = put("finish-6.pid", "999999999")
  const held = put("queue-held.log", "MERGED 7\nQUEUE-HELD 6\n")
  const done = put("q.out", "MERGED 6\nQUEUE-DONE\n")
  const orphan = put("finish-8.pid", "999999999")
  assert.deepEqual(sweep().moved, [orphan])
  for (const file of [recent, edge, openOut, openPid, held, done]) assert.ok(existsSync(file))
})
