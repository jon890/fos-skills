// 옛 루프가 다시 뜰지 정하고(decide, busyReason) 새 루프에게 넘기는(handOver) 조건 가운데 하나만 어긋난 경우를 본다.
// 넘기기의 큰 흐름은 orch-loop-self-update.spec.ts, 판정의 순서는 loop-self-update.spec.ts 가 본다. 자식 프로세스를 띄우지 않고 신호도 가짜 표가 받는다.
import assert from "node:assert/strict"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { hand, HEIR_PID, lines, lockFile, loopPids, orchFile, OTHER_PID, processTable, repo, sentNotices, takeover, text, tmp, useHandoverWorld } from "../../tests/helpers/handover-world.ts"
import { readLoop } from "../lib/coordinator/loop.ts"
import { stopChildren, withRun } from "../lib/proc.ts"
import { busyReason, decide } from "./self-update.ts"

useHandoverWorld()

test("설치본을 처음 발견한 시각을 모르면 기다림 상한을 넘긴 것으로 보지 않는다", () => {
  assert.deepEqual(decide({ target: "/new", failed: null, since: null, now: Date.now(), busy: "마무리", lastCode: 0 }), { kind: "wait", reason: "마무리" })
})

test("마무리 목록을 읽지 못하면 기다리고, 마무리 pid 파일이 아닌 파일은 세지 않는다", () => {
  const busy = () =>
    withRun(
      () => ({ code: 0, stdout: "", stderr: "", timedOut: false }),
      () => busyReason(repo),
    )
  const queue = orchFile("queue")
  mkdirSync(queue, { recursive: true })
  writeFileSync(join(queue, "other.pid"), String(process.pid))
  assert.equal(busy(), null)
  rmSync(queue, { recursive: true })
  writeFileSync(queue, "폴더가 아니다")
  assert.equal(busy(), "마무리 목록을 읽지 못했다")
})

test("새 루프가 상한 안에 뜨지 않으면 새 루프를 끝낸 뒤에 잠금을 되찾는다", async (t) => {
  const { signals, heirAlive } = processTable(t, "lingers")
  const { outcome } = await hand(() => undefined, { waitMs: 100 })
  assert.equal(outcome, "failed")
  assert.deepEqual(signals, [[HEIR_PID, "SIGTERM"]], "TERM 뒤에 스스로 끝나면 KILL 을 보내지 않는다")
  assert.equal(heirAlive(), false)
  assert.equal(text(lockFile()), String(process.pid))
})

test("TERM 을 무시하는 새 루프는 KILL 로 끝내 루프가 둘 남지 않게 한다", async (t) => {
  const { signals, heirAlive } = processTable(t, "ignores")
  const { outcome } = await hand(() => undefined, { waitMs: 100 })
  assert.equal(outcome, "failed")
  assert.deepEqual(signals, [
    [HEIR_PID, "SIGTERM"],
    [HEIR_PID, "SIGKILL"],
  ])
  assert.equal(heirAlive(), false)
})

test("새 루프가 신호로 끝나면 상한까지 기다리지 않고 그 신호의 종료 코드로 알린다", async (t) => {
  processTable(t)
  const { outcome } = await hand((heir) => heir.child.emit("exit", null, "SIGKILL"), { waitMs: 500 })
  assert.equal(outcome, "failed")
  assert.deepEqual(lines("LOOP-UPDATE-FAIL"), ["LOOP-UPDATE-FAIL 종료 코드 137"])
})

test("새 루프의 pid 를 받지 못하면 잠금을 바꾸지 않는다", async () => {
  let during = ""
  const { outcome } = await hand(
    (heir) => {
      during = text(lockFile())
      heir.child.emit("error", new Error("EAGAIN"))
    },
    { unspawned: true },
  )
  assert.equal(outcome, "failed")
  assert.equal(during, String(process.pid))
  assert.equal(text(lockFile()), String(process.pid))
})

test("새 루프의 오류 출력 파일을 만들지 못해도 출력 없이 띄워 넘긴다", async () => {
  mkdirSync(orchFile("state", "handover.err"), { recursive: true })
  const { outcome, heirs } = await hand((heir) => writeFileSync(orchFile("state", "loop.json"), JSON.stringify({ ...readLoop(repo), pid: heir.child.pid })))
  assert.equal(outcome, "handed")
  assert.equal(heirs[0].stderr, "ignore")
})

test("자기 자신과, KILL 을 보낸 직후 아직 살아 보이는 새 루프는 잠금을 얻은 다른 루프로 보지 않는다", async (t) => {
  const { heirAlive } = processTable(t, "remains")
  for (const pid of [process.pid, HEIR_PID]) loopPids.add(pid)
  const { outcome } = await hand(() => undefined, { waitMs: 100 })
  assert.equal(outcome, "failed")
  assert.equal(heirAlive(), true)
  assert.deepEqual(lines("LOOP-HANDOVER-LOST"), [])
  assert.equal(text(lockFile()), String(process.pid))
})

test("새 루프가 실패한 사이 다른 루프가 잠금을 얻었으면 되찾지 않는다", async (t) => {
  processTable(t)
  const { outcome, timers } = await hand((heir) => {
    takeover()
    heir.child.emit("exit", 1, null)
  })
  assert.equal(outcome, "lost")
  assert.deepEqual(timers, ["stop"])
  assert.equal(text(lockFile()), String(OTHER_PID))
  assert.equal(readLoop(repo)?.pid, OTHER_PID)
  assert.deepEqual(sentNotices("LOOP-UPDATE-FAIL"), [])
})

test("되찾을 잠금이 없어졌으면 새로 만들고, 그 사이 다른 루프가 만들었으면 물러난다", async (t) => {
  processTable(t)
  const fail = (heir: Parameters<Parameters<typeof hand>[0]>[0]) => {
    rmSync(lockFile())
    heir.child.emit("exit", 1, null)
  }
  const back = await hand(fail)
  assert.equal(back.outcome, "failed")
  assert.equal(text(lockFile()), String(process.pid))
  const late = await hand(fail, {
    createLock: () => {
      takeover()
      return false
    },
  })
  assert.equal(late.outcome, "lost")
  assert.deepEqual(late.timers, ["stop"])
  assert.equal(readLoop(repo)?.pid, OTHER_PID)
})

// stopChildren 이 적은 신호는 이 프로세스에서 지워지지 않는다. 파일의 마지막에 둔다
test("넘기는 사이 종료 신호를 받으면 잠금과 상태를 되돌리지 않고 신호 처리기에 맡긴다", async (t) => {
  const { signals } = processTable(t)
  const handed = await hand(() => void stopChildren("SIGTERM", 0), { waitMs: 500 })
  assert.equal(handed.outcome, "lost")
  assert.deepEqual(handed.timers, ["stop"])
  assert.deepEqual(signals, [], "새 루프는 신호 처리기가 끝낸다")
  assert.equal(text(lockFile()), String(HEIR_PID))
  const early = await hand(() => undefined, { entry: join(tmp, "missing.ts") })
  assert.equal(early.outcome, "lost")
  assert.deepEqual(early.timers, ["stop"])
  assert.deepEqual(sentNotices("LOOP-UPDATE-FAIL"), [])
})
