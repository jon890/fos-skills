// lib/queue/queue-turn.ts 의 차례 기록 쓰기, 읽기, 지우기와 로그 줄을 임시 저장소의 .orch 아래에서 본다.
// 프로세스를 띄우지 않는다. 저장소는 `.git` 폴더 하나이고, git 과 ps 는 가짜가 답한다(lib/proc.ts 의 withRun).

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { clearTurn, finishedTurns, queueTree, readTurns, STUCK_MERGED_MIN, STUCK_PHASE_MIN, stuckKey, stuckText, stuckTurn, turnDir, turnFile, turnLine, writeTurn } from "./queue-turn.ts"
import type { QueueTurn } from "./queue-turn.schema.ts"
import { withRun } from "../proc.ts"
import type { RunOptions, RunResult } from "../proc.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"

const refuse = (argv: string[]): RunResult => {
  throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
}

const gitFake = repoGit(refuse)
// ps -Ao pid=,ppid=,etime=,command= 의 답이다. 큐(4242)와 그 자손, 상관없는 프로세스가 섞여 있다
const PS_LINES = "1 0 99:00 launchd\n4242 1 21:00:00 node merge_queue.ts\n4300 4242 20:00 bash -c finish\n4301 4300 20:00 git fetch origin\n5000 1 01:00 node other.ts\n"

function fake(argv: string[], opts: RunOptions = {}): RunResult {
  if (argv.includes("-Ao")) return { code: 0, stdout: PS_LINES, stderr: "", timedOut: false }
  return gitFake(argv, opts)
}

const turnTest = (name: string, body: () => void) => test(name, () => withRun(fake, body))

const NOW = Date.parse("2026-11-04T12:00:00Z")
let repo: string

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "lib-queue-turn-")))
  mkdirSync(join(repo, ".git"))
  delete process.env.ORCH_DIR
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

function turn(extra: Partial<QueueTurn> = {}): QueueTurn {
  return { pid: 4242, prs: [9, 10], pr: 9, phase: "체크 대기", since: new Date(NOW - 3 * 60_000).toISOString(), held: [], ...extra }
}

describe("기록", () => {
  turnTest("pid 마다 파일 하나를 .orch/state/queue-turn 에 쓰고, 다시 쓰면 바꾸고, 지우면 없앤다", () => {
    writeTurn(repo, turn())
    writeTurn(repo, turn({ phase: "머지" }))
    assert.equal(String(turnFile(repo, 4242)), join(repo, ".orch", "state", "queue-turn", "4242.json"))
    assert.deepEqual(readdirSync(String(turnDir(repo))), ["4242.json"])
    assert.deepEqual(
      readTurns(repo, () => true),
      [turn({ phase: "머지" })],
    )
    clearTurn(repo, 4242)
    assert.equal(existsSync(String(turnFile(repo, 4242))), false)
    clearTurn(repo, 4242)
  })

  turnTest("머지 큐가 아닌 pid, 형식이 틀린 파일, 이름과 pid 가 다른 파일은 읽지 않는다", () => {
    writeTurn(repo, turn())
    writeTurn(repo, turn({ pid: 7 }))
    writeFileSync(join(String(turnDir(repo)), "8.json"), "{")
    writeFileSync(join(String(turnDir(repo)), "5.json"), JSON.stringify(turn({ pid: 6 })))
    writeFileSync(join(String(turnDir(repo)), "11.json"), JSON.stringify({ ...turn({ pid: 11 }), prs: ["9"] }))
    assert.deepEqual(
      readTurns(repo, (pid) => pid !== 7).map((t) => t.pid),
      [4242],
    )
  })

  turnTest("폴더가 없으면 빈 목록이다", () => {
    assert.deepEqual(
      readTurns(repo, () => true),
      [],
    )
    assert.deepEqual(
      finishedTurns(repo, () => true),
      [],
    )
  })

  turnTest("held 는 형식이 맞는 항목만 읽고 없으면 빈 목록이다. 끝난 큐의 기록은 finishedTurns 가 낸다", () => {
    writeTurn(repo, turn({ held: [{ pr: 9, reason: "9 실패한 체크 1 개" }] }))
    writeFileSync(join(String(turnDir(repo)), "7.json"), JSON.stringify({ ...turn({ pid: 7 }), held: [{ pr: "x" }, { pr: 8, reason: "r" }] }))
    writeFileSync(join(String(turnDir(repo)), "6.json"), JSON.stringify({ pid: 6, prs: [], pr: null, phase: "끝", since: "x" }))
    writeFileSync(join(String(turnDir(repo)), "5.json"), "{")
    assert.deepEqual(readTurns(repo, (pid) => pid === 4242)[0].held, [{ pr: 9, reason: "9 실패한 체크 1 개" }])
    const done = finishedTurns(repo, (pid) => pid === 4242)
    assert.deepEqual(
      done.map((d) => [String(d.file).split("/").at(-1), d.turn?.held ?? null]),
      [
        ["5.json", null],
        ["6.json", []],
        ["7.json", [{ pr: 8, reason: "r" }]],
      ],
    )
  })

  turnTest("run 이 있는 기록은 그대로 읽고, run 이 없거나 빈 문자열이거나 숫자인 옛 기록은 필드 없이 읽는다", () => {
    writeTurn(repo, turn({ run: "run_x" }))
    writeFileSync(join(String(turnDir(repo)), "7.json"), JSON.stringify(turn({ pid: 7 })))
    writeFileSync(join(String(turnDir(repo)), "8.json"), JSON.stringify({ ...turn({ pid: 8 }), run: "" }))
    writeFileSync(join(String(turnDir(repo)), "9.json"), JSON.stringify({ ...turn({ pid: 9 }), run: 3 }))
    const turns = readTurns(repo, () => true)
    assert.deepEqual(
      turns.map((t) => [t.pid, "run" in t ? t.run : "없음"]),
      [
        [4242, "run_x"],
        [7, "없음"],
        [8, "없음"],
        [9, "없음"],
      ],
    )
    assert.deepEqual(
      turns.find((t) => t.pid === 4242),
      turn({ run: "run_x" }),
    )
  })
})

describe("turnLine", () => {
  test("pid, 차례, 단계, 분, 남은 PR 을 한 줄로 낸다", () => {
    assert.equal(turnLine(turn(), NOW), "pid 4242 #9 체크 대기 3분 남은 #9 #10")
    assert.equal(turnLine(turn({ pr: null, prs: [], phase: "머지 뒤 정리" }), NOW), "pid 4242 차례 없음 머지 뒤 정리 3분 남은 없음")
    assert.equal(turnLine(turn({ since: "x" }), NOW), "pid 4242 #9 체크 대기 ?분 남은 #9 #10")
  })
})

describe("멈춘 큐 판정", () => {
  const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()
  const never = () => {
    throw new Error("MERGED 를 묻지 않아야 한다")
  }

  test("한 단계에 기준 시간 넘게 머물면 멈춘 것이고, 그 전에는 아니다", () => {
    assert.equal(
      stuckTurn(turn({ since: ago(STUCK_PHASE_MIN - 1) }), NOW, () => false),
      null,
    )
    const stuck = stuckTurn(turn({ since: ago(STUCK_PHASE_MIN) }), NOW, () => false)
    assert.deepEqual(stuck && { minutes: stuck.minutes, merged: stuck.merged }, { minutes: STUCK_PHASE_MIN, merged: false })
  })

  test("머지 단계에서 차례 PR 이 이미 MERGED 면 짧은 시간에도 멈춘 것이다", () => {
    const asked: number[] = []
    const stuck = stuckTurn(turn({ phase: "머지", since: ago(STUCK_MERGED_MIN) }), NOW, (pr) => {
      asked.push(pr)
      return true
    })
    assert.deepEqual(asked, [9])
    assert.equal(stuck?.merged, true)
    assert.equal(
      stuckTurn(turn({ phase: "머지", since: ago(STUCK_MERGED_MIN) }), NOW, () => false),
      null,
    )
  })

  test("기준보다 이르거나 머지 전 단계가 아니면 MERGED 를 묻지 않는다", () => {
    assert.equal(stuckTurn(turn({ phase: "머지", since: ago(STUCK_MERGED_MIN - 1) }), NOW, never), null)
    assert.equal(stuckTurn(turn({ phase: "체크 대기", since: ago(30) }), NOW, never), null)
  })

  test("묶음을 처리하는 단계는 CI 를 여러 번 새로 기다리므로 오래 머물러도 멈춘 것이 아니다", () => {
    assert.equal(stuckTurn(turn({ phase: "묶음 처리", since: ago(STUCK_PHASE_MIN * 3) }), NOW, never), null)
  })

  test("차례 PR 이 없거나 끝난 기록, 시각을 읽지 못하는 기록은 멈춘 것이 아니다", () => {
    assert.equal(stuckTurn(turn({ pr: null, phase: "머지 뒤 정리", since: ago(600) }), NOW, never), null)
    assert.equal(stuckTurn(turn({ phase: "끝", since: ago(600) }), NOW, never), null)
    assert.equal(stuckTurn(turn({ since: "언젠가" }), NOW, never), null)
  })

  test("알림 본문은 판정 줄, 멈추는 명령, 프로세스 줄이고 열쇠는 단계마다 다르다", () => {
    const stuck = stuckTurn(turn({ phase: "머지", since: ago(1260) }), NOW, () => true)!
    assert.equal(
      stuckText(stuck, "orch queue stop --pid 4242", ["4242 1 21:00:00 node merge_queue.ts"]),
      "pid 4242 #9 머지 1260분째 그대로다(PR 은 이미 MERGED)\n멈추기: orch queue stop --pid 4242\n프로세스(pid ppid 경과 명령줄):\n  4242 1 21:00:00 node merge_queue.ts",
    )
    assert.equal(stuckText(stuck, "orch queue stop", []), "pid 4242 #9 머지 1260분째 그대로다(PR 은 이미 MERGED)\n멈추기: orch queue stop")
    const later = stuckTurn(turn({ phase: "머지", since: ago(1200) }), NOW, () => true)!
    assert.notEqual(stuckKey(stuck), stuckKey(later))
  })

  turnTest("프로세스 줄은 큐와 그 자손만 고른다", () => {
    assert.deepEqual(queueTree(4242), ["4242 1 21:00:00 node merge_queue.ts", "4300 4242 20:00 bash -c finish", "4301 4300 20:00 git fetch origin"])
  })
})
