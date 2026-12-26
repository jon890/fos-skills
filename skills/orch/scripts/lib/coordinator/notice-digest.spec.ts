import assert from "node:assert/strict"
import { beforeEach, afterEach, type TestContext } from "node:test"
import fs, { existsSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { test } from "../../../tests/helpers/command-test.ts"
import { join } from "node:path"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { fakeCommandRules, type FakeBin } from "../../../tests/fixtures/fake-bin.ts"
import { deliverNotice, sendNotice, setNoticeOwner } from "./run-notice.ts"
import { splitNext } from "../help/next.ts"
import { withRun } from "../proc.ts"
import { digestBody, dropLoopUpdates, flushDigest, queueDigest, heldLoopUpdates, markStreakSent, RELOAD_HINT, reportNetworkChanges, watchStreak } from "./notice-digest.ts"
let repo: string, bin: FakeBin
const saved = { ...process.env }
beforeEach((t) => {
  repo = tempDir("notice-digest-", t)
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.GIT_CEILING_DIRECTORIES = repo
  bin = fakeCommandRules(repo, "orca", [{ args: ["send"], stdout: JSON.stringify({ ok: true, result: { message: { id: "notice" } } }) }])
  process.env.ORCA = bin.path
})
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
})

const bodies = () =>
  bin
    .calls()
    .filter((c) => c.argv.includes("send"))
    .map((c) => c.argv[c.argv.indexOf("--body") + 1])

const kinds = () =>
  bin
    .calls()
    .filter((c) => c.argv.includes("send"))
    .map((c) => c.argv[c.argv.indexOf("--subject") + 1].split(" ")[0])

test("할 일이 있는 kind 는 그 틱에 바로 간다", () => {
  for (const kind of ["CI-FAILED", "WORKER-STALLED", "UNANSWERED", "FINISH-MISSING", "HEAVY-SLOT-HELD"]) sendNotice(kind, null, "x", "R", repo)
  assert.deepEqual(kinds(), ["CI-FAILED", "WORKER-STALLED", "UNANSWERED", "FINISH-MISSING", "HEAVY-SLOT-HELD"])
})
test("안내성 kind 는 주기 전에는 가지 않고 주기에 DIGEST 하나로 묶여 간다", () => {
  for (const kind of ["WATCH-ERROR", "LEGACY-NOTICE", "STAGE-STALLED", "LOOP-RESTARTED"]) sendNotice(kind, null, `${kind} 본문`, "R", repo)
  assert.deepEqual(kinds(), [])
  assert.equal(flushDigest(repo, "R", 1800), false)
  assert.deepEqual(kinds(), [])
  assert.equal(flushDigest(repo, "R", 1800, Date.now() + 1801_000), true)
  assert.deepEqual(kinds(), ["DIGEST"])
  const body = bin.calls().at(-1)!.argv[bin.calls().at(-1)!.argv.indexOf("--body") + 1]
  for (const kind of ["WATCH-ERROR", "LEGACY-NOTICE", "STAGE-STALLED", "LOOP-RESTARTED"]) assert.match(body, new RegExp(kind))
  assert.equal(flushDigest(repo, "R", 1800, Date.now() + 9000_000), false, "모을 것이 없으면 보내지 않는다")
  assert.equal(kinds().length, 1)
})
test("모아 둔 취소뿐인 CI 실패는 PR 번호와 할 일을 적어 DIGEST 로 간다", () => {
  queueDigest(repo, "R", "CI-FAILED", "#7 test: 취소만 있음")
  assert.deepEqual(kinds(), [])
  assert.equal(flushDigest(repo, "R", 1800, Date.now() + 1801_000), true)
  assert.deepEqual(kinds(), ["DIGEST"])
  assert.match(bodies()[0], /CI-FAILED #7 test: 취소만 있음[\s\S]*worker 에게 고치라고 하지 않/)
})
test("DIGEST 전송이 실패하면 쌓아 둔 것을 지우지 않고 다음에 다시 보낸다", () => {
  sendNotice("STAGE-STALLED", null, "x", "R", repo)
  bin.setRules([{ args: ["send"], code: 1, stderr: "offline" }])
  assert.equal(flushDigest(repo, "R", 1, Date.now() + 5000), false)
  bin.setRules([{ args: ["send"], stdout: JSON.stringify({ ok: true, result: { message: { id: "n" } } }) }])
  assert.equal(flushDigest(repo, "R", 1, Date.now() + 5000), true)
})
test("같은 WATCH-ERROR 가 연속 세 번째 틱에 한 번 바로 보내고 풀리면 다시 센다", () => {
  assert.deepEqual(
    [1, 2, 3].map(() => watchStreak(repo, "q@R", "offline")),
    [false, false, true],
  )
  markStreakSent(repo, "q@R")
  assert.equal(watchStreak(repo, "q@R", "offline"), false)
  assert.equal(watchStreak(repo, "q@R", null), false)
  assert.deepEqual(
    [1, 2, 3].map(() => watchStreak(repo, "q@R", "offline")),
    [false, false, true],
  )
})
test("한 Run 에 등록된 다른 저장소의 루프가 보낸 같은 알림은 보내지 않는다", (t) => {
  process.env.ORCH_MACHINE_DIR = join(repo, "machine")
  t.after(() => setNoticeOwner(null))
  setNoticeOwner("/repo/a")
  sendNotice("DECISION-PENDING", null, "같은 결정", "R")
  setNoticeOwner("/repo/b")
  sendNotice("DECISION-PENDING", null, "같은 결정", "R")
  assert.equal(kinds().length, 1, "다른 저장소의 루프는 이미 보낸 같은 알림을 건너뛴다")
  setNoticeOwner("/repo/a")
  sendNotice("DECISION-PENDING", null, "같은 결정", "R")
  sendNotice("DECISION-PENDING", null, "다른 결정", "R")
  assert.equal(kinds().length, 3, "같은 저장소의 되풀이 억제는 호출한 쪽이 맡고 다른 본문은 보낸다")
})
test("한 Run 에 등록된 두 저장소의 PR 알림은 본문이 같아도 각각 보낸다", (t) => {
  process.env.ORCH_MACHINE_DIR = join(repo, "machine")
  t.after(() => setNoticeOwner(null))
  setNoticeOwner("/repo/a")
  sendNotice("CONFLICT-ORPHAN", 12, "워크트리 없음. 새 worker 는 띄우지 않는다", "R")
  setNoticeOwner("/repo/b")
  sendNotice("CONFLICT-ORPHAN", 34, "워크트리 없음. 새 worker 는 띄우지 않는다", "R")
  assert.equal(kinds().length, 2, "다른 저장소의 PR 은 다른 일이다")
})
test("연속 오류의 바로 보내기가 실패하면 다음 틱도 다시 시도하고 성공을 확정한 뒤에는 멈춘다", () => {
  const fires = () => watchStreak(repo, "q@R", "offline")
  assert.deepEqual([fires(), fires(), fires()], [false, false, true])
  assert.equal(fires(), true, "전송이 실패해 확정하지 않았으면 다시 낸다")
  markStreakSent(repo, "q@R")
  assert.equal(fires(), false)
})

test("서로 다른 호스트나 틱 종류의 성공으로 진행 중인 연결 장애를 풀지 않고, 장애와 회복은 DIGEST 로 모은다", () => {
  const report = (tick: "fast" | "slow", host: string, failed: boolean) => reportNetworkChanges(repo, "R", tick, [{ host, failed }])
  const host = "github.example.com"
  report("slow", host, true)
  report("fast", host, false)
  report("slow", "github.com", false)
  report("slow", host, true)
  report("slow", host, false)
  report("slow", host, false)
  assert.deepEqual(kinds(), [], "연결 장애와 회복은 코디네이터를 깨우지 않는다")
  assert.equal(flushDigest(repo, "R", 1, Date.now() + 5000), true)
  const body = bodies().at(-1)!
  assert.deepEqual(
    body
      .split("\n")
      .slice(1)
      .map((line) => line.split(" ").slice(2).join(" ")),
    [`NETWORK-DOWN ${host}`, `NETWORK-UP ${host}`],
  )
})

test("할 일 없는 루프 알림 일곱 종류는 바로 가지 않고 DIGEST 로 모인다", () => {
  const quiet = ["LOOP-UPDATED", "BOARD-AUTO", "LAUNCH-WAIT-STARTED", "LAUNCH-WAIT-LONG", "LIMIT-CHECK", "NETWORK-DOWN", "NETWORK-UP"]
  for (const kind of quiet) sendNotice(kind, null, `${kind} 본문`, "R", repo)
  assert.deepEqual(kinds(), [])
  for (const kind of ["LOOP-UPDATE-FAIL", "LAUNCH-WAIT-FAILED", "LAUNCH-WAIT-UNKNOWN"]) sendNotice(kind, null, "x", "R", repo)
  assert.deepEqual(kinds(), ["LOOP-UPDATE-FAIL", "LAUNCH-WAIT-FAILED", "LAUNCH-WAIT-UNKNOWN"], "실패와 결과 모름은 그대로 바로 간다")
  assert.equal(flushDigest(repo, "R", 1, Date.now() + 5000), true)
  for (const kind of quiet) assert.match(bodies().at(-1)!, new RegExp(` ${kind} ${kind} 본문`))
})

test("루프가 새 설치본으로 다시 떴으면 DIGEST 맨 위 줄에 유휴 시간에 알아서 업데이트된다고 알리고 사람에게 시키지 않는다", () => {
  sendNotice("STAGE-STALLED", null, "x", "R", repo)
  sendNotice("LOOP-UPDATED", null, "repo 루프: 1.0.0 → 2.0.0 으로 다시 떴다", "R", repo)
  assert.equal(flushDigest(repo, "R", 1, Date.now() + 5000), true)
  const lines = bodies().at(-1)!.split("\n")
  assert.equal(lines[0], RELOAD_HINT)
  assert.match(lines[0], /유휴 시간에 알아서 업데이트된다/)
  assert.doesNotMatch(lines[0], /reload-plugins/)
  assert.equal(lines[1], "2건")
  sendNotice("STAGE-STALLED", null, "y", "R", repo)
  assert.equal(flushDigest(repo, "R", 1, Date.now() + 9000), true)
  assert.equal(bodies().at(-1)!.split("\n")[0], "1건", "LOOP-UPDATED 가 없는 묶음에는 안내를 붙이지 않는다")
})

test("deliverNotice 는 저장소가 주어진 모음 kind 를 쌓고 성공으로 돌려주며 나머지는 바로 보낸다", () => {
  assert.deepEqual(deliverNotice("R", "LAUNCH-WAIT-LONG", "대기 30분", null, { repo }), { ok: true, id: "digest" })
  assert.deepEqual(kinds(), [])
  assert.equal(deliverNotice("R", "LAUNCH-WAIT-LONG", "저장소 없음").ok, true)
  assert.equal(deliverNotice("R", "LAUNCH-WAIT-FAILED", "실패", null, { repo }).ok, true)
  assert.deepEqual(kinds(), ["LAUNCH-WAIT-LONG", "LAUNCH-WAIT-FAILED"])
})

test("LOOP-UPDATED 만 쌓였으면 주기가 지나도 DIGEST 를 보내지 않고 들고 있는다", () => {
  sendNotice("LOOP-UPDATED", null, "repo 루프: 1.0.0 → 2.0.0 으로 다시 떴다", "R", repo)
  sendNotice("LOOP-UPDATED", null, "repo 루프: 2.0.0 → 3.0.0 으로 다시 떴다", "R", repo)
  assert.equal(flushDigest(repo, "R", 1, Date.now() + 9000_000), false, "할 일 없는 알림이라 코디네이터를 깨우지 않는다")
  assert.deepEqual(kinds(), [])
  const held = heldLoopUpdates(repo, "R")
  assert.equal(held?.count, 2, "orch status 가 세션 시작 때 보일 묶은 줄이 있어야 한다")
  assert.match(held!.line, /유휴 시간에/)
  assert.match(held!.line, /3\.0\.0 으로 다시 떴다 \(2건 묶음\)$/, "마지막 갱신 한 줄에 건수를 붙인다")
})

test("들고 있던 LOOP-UPDATED 는 다른 kind 가 섞인 다음 DIGEST 에 한 줄로 묶여 간다", () => {
  sendNotice("LOOP-UPDATED", null, "1.0.0 → 2.0.0", "R", repo)
  sendNotice("LOOP-UPDATED", null, "2.0.0 → 3.0.0", "R", repo)
  assert.equal(flushDigest(repo, "R", 1, Date.now() + 5000), false)
  sendNotice("STAGE-STALLED", null, "단계 멈춤", "R", repo)
  assert.equal(flushDigest(repo, "R", 1, Date.now() + 9000), true)
  const lines = bodies().at(-1)!.split("\n")
  assert.equal(lines[0], RELOAD_HINT)
  assert.equal(lines[1], "3건")
  assert.equal(lines.filter((line) => line.includes("LOOP-UPDATED")).length, 1, "LOOP-UPDATED 는 한 줄로 묶는다")
  assert.match(lines[2], /LOOP-UPDATED 2\.0\.0 → 3\.0\.0 \(2건 묶음\)$/)
  assert.match(splitNext(lines[3]).head, /STAGE-STALLED 단계 멈춤$/)
  assert.ok(splitNext(lines[3]).action, "할 일이 있는 줄에는 다음 할 일을 붙인다")
  assert.equal(heldLoopUpdates(repo, "R"), null, "보낸 뒤에는 들고 있는 것이 없다")
})

test("들고 있던 LOOP-UPDATED 는 바로 보내는 다음 알림 끝 줄에 붙고, 보낸 뒤에만 지운다", () => {
  sendNotice("LOOP-UPDATED", null, "1.0.0 → 2.0.0", "R", repo)
  bin.setRules([{ args: ["send"], code: 1, stderr: "offline" }])
  assert.throws(() => sendNotice("CI-FAILED", 7, "CI 실패", "R", repo))
  assert.equal(heldLoopUpdates(repo, "R")?.count, 1, "전송이 실패하면 들고 있던 것을 남긴다")
  bin.setRules([{ args: ["send"], stdout: JSON.stringify({ ok: true, result: { message: { id: "n" } } }) }])
  sendNotice("CI-FAILED", 7, "CI 실패", "R", repo)
  const lines = bodies().at(-1)!.split("\n")
  assert.equal(splitNext(lines[0]).head, "CI 실패", "원래 본문은 그대로 맨 앞에 둔다")
  assert.ok(splitNext(lines[0]).action, "할 일은 원래 본문 바로 뒤에 붙는다")
  assert.match(lines[1], /유휴 시간에.*LOOP-UPDATED 1\.0\.0 → 2\.0\.0$/)
  assert.equal(heldLoopUpdates(repo, "R"), null)
  assert.equal(flushDigest(repo, "R", 1, Date.now() + 9000), false, "이미 보인 갱신을 DIGEST 로 다시 보내지 않는다")
  assert.equal(deliverNotice("R", "BOT-PR-QUEUED", "봇 PR 을 넣었다", null, { repo }).ok, true)
  assert.equal(bodies().at(-1), "봇 PR 을 넣었다", "들고 있는 것이 없으면 본문을 바꾸지 않는다")
})

test("LOOP-UPDATED 가 한 건이면 DIGEST 줄 모양이 그대로다", () => {
  const items = [
    { kind: "LOOP-UPDATED", text: "a", at: "2026-12-14T02:47:00.000Z" },
    { kind: "BOARD-AUTO", text: "b", at: "2026-12-14T02:50:00.000Z" },
  ]
  assert.equal(digestBody(items), [RELOAD_HINT, "2건", "- 02:47 LOOP-UPDATED a", "- 02:50 BOARD-AUTO b"].join("\n"))
})

test("repo 없이 부르는 바로 보내는 알림도 상주 루프의 저장소에서 들고 있던 LOOP-UPDATED 를 붙인다", (t) => {
  process.env.ORCH_MACHINE_DIR = join(repo, "machine")
  t.after(() => setNoticeOwner(null))
  sendNotice("LOOP-UPDATED", null, "1.0.0 → 2.0.0", "R", repo)
  setNoticeOwner(repo)
  sendNotice("CI-FAILED", 7, "CI 실패", "R")
  assert.match(bodies().at(-1)!, /LOOP-UPDATED 1\.0\.0 → 2\.0\.0$/, "CI 실패처럼 repo 를 넘기지 않는 호출자에서도 갱신 안내가 붙어야 한다")
  assert.equal(heldLoopUpdates(repo, "R"), null)
})

test("DIGEST 를 보내는 동안 다른 틱이 쌓은 알림은 지우지 않고 다음에 보낸다", () => {
  sendNotice("STAGE-STALLED", null, "먼저 쌓은 알림", "R", repo)
  const later = Date.now() + 5000
  const sent = withRun(
    (argv) => {
      if (argv.includes("send")) queueDigest(repo, "R", "BOARD-AUTO", "보내는 동안 쌓은 알림")
      const git = argv[0] === "git"
      return { code: git ? 128 : 0, stdout: git ? "" : JSON.stringify({ ok: true, result: { message: { id: "n" } } }), stderr: "", timedOut: false }
    },
    () => flushDigest(repo, "R", 1, later),
  )
  assert.equal(sent, true)
  assert.equal(flushDigest(repo, "R", 1, later + 5000), true)
  assert.match(bodies().at(-1)!, /^1건\n.*BOARD-AUTO 보내는 동안 쌓은 알림/)
})

// 다른 틱의 쓰기 other 를 잠금을 잡기 직전에 끼운다. 잠금 없이 쓰면 임시 파일을 만들기 직전이다. 어느 쪽이든 그 앞에서 읽은 값으로 쓰면 other 를 덮는다
function withOtherTick(t: TestContext, name: string, other: () => void, work: () => void): void {
  const { openSync, writeFileSync } = fs
  let left = 1
  const once = (file: unknown) => {
    const path = String(file)
    if (left === 0 || !(path.endsWith(`${name}.lock`) || (path.includes(`${name}.`) && path.endsWith(".tmp") && !existsSync(path.replace(/\.\d+\.tmp$/, ".lock"))))) return
    left = 0
    other()
  }
  const opened = t.mock.method(fs, "openSync", (...args: Parameters<typeof openSync>) => (once(args[0]), openSync(...args)))
  const written = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof writeFileSync>) => (once(args[0]), writeFileSync(...args)))
  syncBuiltinESMExports()
  try {
    work()
  } finally {
    opened.mock.restore()
    written.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(left, 0, "다른 틱의 쓰기가 끼지 않았다")
}

test("두 틱이 함께 쌓거나 지워도 서로의 알림을 덮지 않는다", (t) => {
  const queued = (text: string) => () => queueDigest(repo, "R", "BOARD-AUTO", text)
  withOtherTick(t, "R.json", queued("나"), queued("가"))
  queueDigest(repo, "R", "LOOP-UPDATED", "보인 갱신")
  withOtherTick(t, "R.json", queued("다"), () => dropLoopUpdates(repo, "R", 1))
  assert.equal(flushDigest(repo, "R", 1, Date.now() + 5000), true)
  for (const text of ["가", "나", "다"]) assert.match(bodies().at(-1)!, new RegExp(`BOARD-AUTO ${text}`))
  assert.doesNotMatch(bodies().at(-1)!, /보인 갱신/)
})

test("두 틱이 함께 연속 오류를 세어도 서로의 횟수를 덮지 않는다", (t) => {
  for (const key of ["a@R", "b@R"]) for (let i = 0; i < 2; i++) watchStreak(repo, key, "offline")
  let other = false
  withOtherTick(
    t,
    "__streaks__.json",
    () => (other = watchStreak(repo, "b@R", "offline")),
    () => watchStreak(repo, "a@R", "offline"),
  )
  assert.equal(other, true)
  withOtherTick(
    t,
    "__streaks__.json",
    () => markStreakSent(repo, "b@R"),
    () => markStreakSent(repo, "a@R"),
  )
  assert.deepEqual([watchStreak(repo, "a@R", "offline"), watchStreak(repo, "b@R", "offline")], [false, false], "보냈다는 표시를 덮으면 같은 오류를 또 보낸다")
})

// 끝난 틱이 놓지 못한 잠금을 남긴다. 기다리는 시간은 시계만 돌려 실제로 쉬지 않는다
function leaveLock(t: TestContext, name: string): string {
  const lock = join(repo, ".orch/state/notice-digest", `${name}.lock`)
  fs.mkdirSync(join(lock, ".."), { recursive: true })
  fs.writeFileSync(lock, "999999-dead")
  fs.utimesSync(lock, new Date(Date.now() + 3600_000), new Date(Date.now() + 3600_000))
  const now = Date.now
  let skew = 0
  t.mock.method(Date, "now", () => now() + skew)
  t.mock.method(Atomics, "wait", () => ((skew += 1000), "timed-out"))
  return lock
}

test("연속 오류 기록의 잠금이 남아 있어도 던지지 않는다. 던지면 상주 루프가 끝난다", (t) => {
  watchStreak(repo, "tick@R", "offline")
  const lock = leaveLock(t, "__streaks__.json")
  assert.equal(watchStreak(repo, "tick@R", "offline"), false)
  assert.equal(watchStreak(repo, "tick@R", null), false)
  assert.doesNotThrow(() => markStreakSent(repo, "tick@R"))
  fs.unlinkSync(lock)
  assert.equal(watchStreak(repo, "tick@R", "offline"), false)
  assert.equal(watchStreak(repo, "tick@R", "offline"), true)
})

test("모아 둔 알림의 잠금이 남아 있으면 DIGEST 를 보내지 않고 남겨, 풀린 뒤 한 번만 보낸다", (t) => {
  sendNotice("STAGE-STALLED", null, "x", "R", repo)
  const lock = leaveLock(t, "R.json")
  assert.equal(flushDigest(repo, "R", 1, Date.now() + 5000), false)
  assert.equal(flushDigest(repo, "R", 1, Date.now() + 5000), false)
  assert.deepEqual(kinds(), [])
  assert.equal(deliverNotice("R", "BOARD-AUTO", "y", null, { repo }).ok, false, "쌓지 못한 알림을 보낸 것으로 답하면 다시 보내지 않는다")
  fs.unlinkSync(lock)
  assert.equal(flushDigest(repo, "R", 1, Date.now() + 5000), true)
  assert.deepEqual(kinds(), ["DIGEST"])
})

test("붙여 보낸 갱신 안내를 잠금 때문에 지우지 못해도 보낸 알림을 실패로 알리지 않는다", (t) => {
  sendNotice("LOOP-UPDATED", null, "1.0.0 → 2.0.0", "R", repo)
  leaveLock(t, "R.json")
  assert.doesNotThrow(() => sendNotice("CI-FAILED", 7, "CI 실패", "R", repo))
  assert.deepEqual(kinds(), ["CI-FAILED"])
})
