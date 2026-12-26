// lockRelaunch 의 잡기, 놓기, 죽은 잠금 회수와, 후속 지시가 쓰는 holdFollowUp 을 임시 폴더로 본다. 프로세스를 띄우지 않고 pid 는 가짜 표가 답한다.
// 여러 실행의 다툼은 죽은 pid 를 확인하는 순간에 다른 실행을 끼워 넣어 만든다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { withRun } from "../proc.ts"
import type { RunResult } from "../proc.ts"
import { withPidTable } from "../process.ts"
import * as hold from "./relaunch-hold.ts"
import * as follow from "./resume-lock.ts"

// 저장소 위치를 묻는 git 만 답한다
const refuse = (): RunResult => ({ code: 127, stdout: "", stderr: "거절", timedOut: false })
const inRepo = <T>(action: () => T): T => withRun((argv, opts = {}) => repoGit(refuse)(argv, opts), action)
const lockRelaunch = (at: string, dispatch: string) => inRepo(() => hold.lockRelaunch(at, dispatch))
const unlockRelaunch = (at: string, dispatch: string) => inRepo(() => hold.unlockRelaunch(at, dispatch))

const DEAD = 99_999_999
const OTHER = 900_004_242
const gone = () => Object.assign(new Error("ESRCH"), { code: "ESRCH" })

let repo: string, dir: string, lock: string
const saved = process.env.ORCH_DIR
beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "relaunch-hold-")))
  process.env.ORCH_DIR = join(repo, ".orch")
  dir = join(repo, ".orch", "state", "relaunch-lock")
  lock = join(dir, "ctx_1.lock")
  mkdirSync(join(repo, ".git"))
  mkdirSync(dir, { recursive: true })
})
afterEach(() => {
  if (saved === undefined) delete process.env.ORCH_DIR
  else process.env.ORCH_DIR = saved
  rmSync(repo, { recursive: true, force: true })
})

// 다른 프로세스가 남긴 잠금
function heldBy(pid: number, token = "other"): void {
  mkdirSync(lock)
  writeFileSync(join(lock, "owner"), `${pid} ${token}`)
}

const owner = () => readFileSync(join(lock, "owner"), "utf8")

test("잡은 동안 두 번째 실행은 주인의 pid 를 받고, 놓으면 다시 잡는다", () => {
  assert.equal(lockRelaunch(repo, "ctx_1"), null)
  assert.equal(lockRelaunch(repo, "ctx_1"), process.pid)
  assert.equal(lockRelaunch(repo, "ctx_2"), null)
  unlockRelaunch(repo, "ctx_1")
  assert.equal(lockRelaunch(repo, "ctx_1"), null)
  unlockRelaunch(repo, "ctx_1")
  unlockRelaunch(repo, "ctx_2")
  assert.deepEqual(readdirSync(dir), [])
})

test("다른 실행이 잡은 잠금은 놓지 않는다", () => {
  heldBy(OTHER)
  unlockRelaunch(repo, "ctx_1")
  assert.equal(owner(), `${OTHER} other`)
})

test("여러 실행이 같은 죽은 잠금을 동시에 회수해도 한 실행만 잡는다", () => {
  heldBy(DEAD)
  const results: (number | null)[] = []
  let entered = 0
  const table = {
    signal(pid: number) {
      if (pid !== DEAD) return
      // 죽은 것을 확인하고 회수하기 전에 다른 실행이 같은 잠금을 회수해 잡는다
      if (entered++ < 3) results.push(lockRelaunch(repo, "ctx_1"))
      throw gone()
    },
  }
  results.push(withPidTable(table, () => lockRelaunch(repo, "ctx_1")))
  assert.equal(results.length, 4)
  assert.deepEqual(
    results.filter((got) => got === null),
    [null],
  )
  assert.ok(owner().startsWith(`${process.pid} `))
})

test("옛 버전이 만든 pid 파일 잠금은 살아 있으면 거부하고 죽었으면 회수한다", () => {
  const table = {
    signal(pid: number) {
      if (pid === DEAD) throw gone()
    },
  }
  writeFileSync(lock, `${OTHER}\n`)
  assert.equal(
    withPidTable(table, () => lockRelaunch(repo, "ctx_1")),
    OTHER,
  )
  writeFileSync(lock, `${DEAD}\n`)
  assert.equal(
    withPidTable(table, () => lockRelaunch(repo, "ctx_1")),
    null,
  )
  assert.ok(owner().startsWith(`${process.pid} `))
})

test("앞 실행의 pid 를 다른 프로세스가 다시 받았으면 폴더 잠금과 옛 pid 파일을 모두 회수하고, 앞 실행이 그대로면 거부한다", () => {
  // 살아 있는 이 프로세스의 pid 로 본다. 이 프로세스보다 한참 전에 시작한 주인은 pid 를 물려준 앞 프로세스다
  const before = performance.timeOrigin - 3_600_000
  const old = (path: string) => utimesSync(path, new Date(before), new Date(before))
  heldBy(process.pid)
  old(lock)
  assert.equal(lockRelaunch(repo, "ctx_1"), null)
  unlockRelaunch(repo, "ctx_1")
  writeFileSync(lock, `${process.pid}\n`)
  old(lock)
  assert.equal(lockRelaunch(repo, "ctx_1"), null)
  unlockRelaunch(repo, "ctx_1")

  heldBy(process.pid)
  assert.equal(lockRelaunch(repo, "ctx_1"), process.pid)
})

test("후속 지시는 다시 띄우거나 이어 띄우는 실행이 있으면 보내지 않고, 놓으면 흔적을 남기지 않는다", () => {
  heldBy(OTHER)
  const busy = withPidTable({ signal() {} }, () => inRepo(() => follow.holdFollowUp(repo, "ctx_1")))
  assert.ok(!busy.ok && busy.reason.includes(`pid ${OTHER}`))
  rmSync(lock, { recursive: true })

  const first = inRepo(() => follow.holdFollowUp(repo, "ctx_1"))
  assert.ok(first.ok)
  assert.equal(lockRelaunch(repo, "ctx_1"), process.pid)
  inRepo(first.release)
  assert.deepEqual(readdirSync(dir), [])
  assert.deepEqual(readdirSync(join(repo, ".orch", "state", "resume")), [])
})
