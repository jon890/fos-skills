// 머지 큐가 PR 을 고르고 빼는 조건(steps/select.ts)을 본다. 앞지르기와 넘김의 큰 흐름은 merge-queue.spec.ts 와 merge-queue-handover.spec.ts 가 본다.
// GitHub 는 메모리 모델, git 은 가짜가 답한다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { FAKE_GIT } from "../../../tests/fixtures/queue-fake-git.ts"
import { both, CI, ok, pr, stepsWorld } from "../../../tests/helpers/queue-steps.ts"
import type { Json } from "../../../tests/helpers/queue-steps.ts"
import { queueIn, shell } from "../../../tests/helpers/queue-world.ts"
import { ConfigError } from "../../lib/config.ts"
import { claimFile } from "../../lib/queue/pr-claim.ts"
import { joinFile, readJoin, writeJoin } from "./join.ts"
import type { JoinEntry } from "./queue-join.schema.ts"

const DIRTY = " M src/a.ts\0"

// 다시 걸 PR 로 적은 보류. 번호에서 HEAD 로
function holds(dir: string): Record<string, string> {
  const file = join(dir, ".orch", "state", "verification-holds.json")
  const rows = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, { head: string }>) : {}
  return Object.fromEntries(Object.entries(rows).map(([n, { head }]) => [n, head]))
}

describe("로컬 변경으로 빠진 PR 뒤의 묶음", () => {
  // PR 1 의 워크트리에 커밋하지 않은 변경이 있다
  const local = (w: ReturnType<typeof stepsWorld>): Json => ({ _worktrees: { "feat-1": w.dir }, _status: DIRTY })

  test("건너뛴 PR 의 HEAD 를 읽지 못하면 빈 HEAD 를 적지 않고 직접 다시 걸라고 알린다", async (t) => {
    const w = stepsWorld(t)
    w.fails = (method, args) => method === "pulls.view" && args[0] === "2"
    const r = await w.run({ 1: pr(1), 2: pr(2), ...local(w) }, "--chain", "1,2", "1", "2")
    assert.match(r.stdout, /^SKIP 2 /m, both(r))
    assert.match(r.stdout, /^경고: 2 HEAD 를 읽지 못해 로컬 변경 보류를 기록하지 못했다\. 앞 PR 1 가 머지되면 직접 다시 건다/m)
    assert.deepEqual(holds(w.dir), { 1: "abc" })
  })

  test("스레드로 빠졌던 앞 PR 이 재판정에서 로컬 변경으로 빠지면, 앞서 건너뛴 그 묶음의 뒤 PR 도 다시 걸 PR 로 적는다", async (t) => {
    const w = stepsWorld(t)
    // PR 3 을 머지하는 동안 PR 1 의 스레드가 풀리고 worker 가 파일을 고치기 시작한다
    let resolved = false
    const bash = shell({
      스레드: (env) => ({ code: 0, stdout: env.PR === "1" && !resolved ? "1\n" : "0\n", stderr: "", timedOut: false }),
      고치기: () => {
        resolved = true
        w.set(local(w))
      },
    })
    writeFileSync(w.env.FAKE_STATE!, JSON.stringify(Object.fromEntries([1, 2, 3, 4, 5].map((n) => [n, pr(n)]))))
    const args = ["--repo", w.dir, "--threads-cmd", "스레드", "--no-sweep", "--keep-branch", "--chain", "4,5", "--chain", "1,2", "1", "2", "3:고치기", "4", "5"]
    const r = await queueIn(args, w.env, { git: FAKE_GIT, bash })
    assert.match(r.stdout, /1 보류 사유를 다시 판정한다/, both(r))
    assert.deepEqual(holds(w.dir), { 1: "abc", 2: "abc" })
    assert.deepEqual(w.merged(), ["3 abc", "4 abc", "5 abc"])
  })
})

const OLD = "a".repeat(40)
const NEW = "b".repeat(40)
// 차례 PR. 첫 체크가 조회를 여러 번 한 뒤에 나타나, 그동안 뒤 PR 이나 넘겨받은 PR 이 앞지른다
const front = () => pr(1, { statusCheckRollup: [], appear: { left: 14, checks: CI } })
const OVERTAKE = ["--required", "CI", "--missing-timeout", "0", "--require-up-to-date", "--up-to-date-when", "overlap"]

// PR 2 의 머지 전 명령이 도는 사이 HEAD 가 바뀌는데, 그때만 원격을 받지 못해 무엇이 올라왔는지 확인하지 못한다. 차례 PR 을 다시 읽을 때는 원격이 돌아와 있다.
// again 은 새 HEAD 를 다시 판정해 머지 전 명령을 낼 때 부른다
function unreachable(w: ReturnType<typeof stepsWorld>, again = () => {}): void {
  let down = false
  w.hook("before-merge", (input) => {
    const { head } = (JSON.parse(input) as { pr: { head: string } }).pr
    if (head === OLD) {
      down = true
      w.change(2, { headRefOid: NEW })
    }
    if (head === NEW) again()
    return { code: 0 }
  })
  w.before = (_method, args) => {
    if (args[0] === "1") down = false
  }
  w.git = (args) => (down && (args.includes("fetch") || args.includes("log")) ? { ...ok, code: 128, stderr: "fatal: unable to access" } : undefined)
}

describe("앞지르다 빠진 뒤 PR", () => {
  test("원격을 받지 못해 새 커밋을 확인하지 못한 PR 은 잊지 않고 정리 전에 다시 판정해 머지한다", async (t) => {
    const w = stepsWorld(t)
    unreachable(w)
    const r = await w.run({ 1: front(), 2: pr(2, { headRefOid: OLD }) }, ...OVERTAKE, "1", "2")
    assert.match(r.stdout, /2 보류\. 다음 PR 로 간다[^]*1 차례로 돌아와/, both(r))
    assert.deepEqual(w.merged(), ["1 abc", `2 ${NEW}`], both(r))
    assert.equal(r.code, 0)
  })

  test("큐가 다시 보지 않을 PR 의 실행권은 큐가 끝나기 전에 바로 놓는다", async (t) => {
    const w = stepsWorld(t)
    const held = (n: number) => claimFile(w.dir, "queue", n).read(existsSync)
    const seen: boolean[][] = []
    w.before = (method, args) => {
      if (method === "pulls.merge" && args[0] === "1") seen.push([held(1), held(2), held(3)])
    }
    const r = await w.run({ 1: front(), 2: pr(2), 3: pr(3, { statusCheckRollup: [{ ...CI[0], status: "IN_PROGRESS" }] }) }, ...OVERTAKE, "1", "2:exit 1", "3")
    assert.match(r.stdout, /^STOP 2 머지 전 명령 실패/m, both(r))
    assert.deepEqual(seen, [[true, false, true]])
  })
})

describe("큐가 도는 동안 깨진 설정", () => {
  const broken = () => {
    throw new ConfigError("핸들러 설정이 틀렸다")
  }

  test("앞지르던 PR 에서 드러나면 차례 PR 을 머지하거나 건너뛰지 않고 사용법 오류로 멈춘다", async (t) => {
    const w = stepsWorld(t)
    w.hook("before-merge", (input) => ((JSON.parse(input) as { pr: { number: number } }).pr.number === 2 ? broken() : { code: 0 }))
    const r = await w.run({ 1: front(), 2: pr(2), 3: pr(3) }, ...OVERTAKE, "1", "2", "3")
    assert.equal(r.code, 2, both(r))
    assert.match(r.stderr, /핸들러 설정이 틀렸다/)
    assert.deepEqual(w.merged(), [])
  })

  test("보류한 PR 을 정리 전에 다시 판정하다 드러나도 큐를 끝낸 것으로 알리지 않는다", async (t) => {
    const w = stepsWorld(t)
    unreachable(w, broken)
    const r = await w.run({ 1: front(), 2: pr(2, { headRefOid: OLD }) }, ...OVERTAKE, "1", "2")
    assert.equal(r.code, 2, both(r))
    assert.match(r.stderr, /핸들러 설정이 틀렸다/)
    assert.deepEqual(w.merged(), ["1 abc"])
  })
})

describe("넘겨받은 PR 의 결과", () => {
  const ARGS = ["--required", "CI", "--missing-timeout", "0", "--sweep-arg", "--run", "--sweep-arg", "run_t", "1"]

  // PR 2 를 이 큐에 넘긴다. 넘긴 쪽이 읽을 결과를 읽는 함수를 돌려준다
  function offer(w: ReturnType<typeof stepsWorld>, head: string): () => JoinEntry {
    const dir = join(w.dir, "joins")
    w.env.ORCH_QUEUE_JOIN_DIR = dir
    writeJoin(joinFile(dir, 2), { pr: 2, item: "2", head, run: "run_t", last: false, pid: process.pid, at: "2026-01-01T00:00:00Z", status: "pending" })
    return () => readJoin(joinFile(dir, 2)) ?? assert.fail("넘김 파일을 읽지 못했다")
  }

  test("머지 전 명령을 마친 뒤 새 커밋을 확인하지 못했으면, 넘긴 큐가 다시 판정하되 그 명령을 다시 내지 않게 적는다", async (t) => {
    const w = stepsWorld(t)
    unreachable(w)
    const result = offer(w, OLD)
    const r = await w.run({ 1: front(), 2: pr(2, { headRefOid: OLD }) }, ...ARGS)
    const { status, retry, ran, conflict } = result()
    assert.deepEqual([status, retry, ran, conflict], ["held", true, { head: OLD, base: "main" }, undefined], both(r))
  })

  test("충돌로 멈췄으면 다른 보류와 구분해 충돌로 적는다", async (t) => {
    const w = stepsWorld(t)
    const result = offer(w, "abc")
    writeFileSync(w.env.FAKE_STATE!, JSON.stringify({ 1: front(), 2: pr(2, { mergeable: "CONFLICTING" }) }))
    // 코디네이터에게 보내는 충돌 알림은 이 테스트가 보지 않는다
    const orca = () => ({ code: 1, stdout: "", stderr: "offline", timedOut: false })
    const r = await queueIn(["--repo", w.dir, "--threads-cmd", "echo 0", "--no-sweep", "--keep-branch", ...ARGS], { ...w.env, ORCA: "orca" }, { git: FAKE_GIT, bash: shell(), orca })
    const { status, retry, conflict } = result()
    assert.deepEqual([status, retry, conflict], ["held", undefined, true], both(r))
  })

  test("이 큐가 설정 오류로 멈추면, 넘긴 큐가 기다리지 않고 제 차례에 처리하게 되돌린다", async (t) => {
    const w = stepsWorld(t)
    w.hook("before-merge", () => {
      throw new ConfigError("핸들러 설정이 틀렸다")
    })
    const result = offer(w, "abc")
    const r = await w.run({ 1: front(), 2: pr(2) }, ...ARGS)
    assert.equal(r.code, 2, both(r))
    assert.equal(result().status, "declined")
  })
})
