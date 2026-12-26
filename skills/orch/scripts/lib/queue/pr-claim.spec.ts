// lib/queue/pr-claim.ts: PR 하나의 실행권은 한 프로세스만 쥔다. 쥔 쪽이 죽으면 회수하고, 살아 있는지 읽지 못하면 회수하지 않는다.
// PR 558 리뷰에서 재현된 순서(동시 잡기, 확인 실패, 회수하다 죽은 상태, 늦은 회수)를 여기 고정한다.
//
// 프로세스를 띄우지 않는다. 쥔 쪽이 살아 있는지는 판단 함수(holderLiveness)에 pid 생존과 시작 시각, 명령줄을 주고 본다.
// 잡기와 놓기의 흐름은 ps 를 가짜로 둔다(lib/proc.ts 의 withRun). 다른 프로세스가 쥔 실행권은 그 owner 파일을 심어 흉내 낸다.
//   다른 프로세스  이 테스트의 부모(process.ppid)다. 살아 있는 pid 라 alive 가 true 이고, 시작 시각과 명령줄은 가짜 ps 가 답한다
//   그 프로세스가 죽는다  가짜 ps 가 그 pid 에 다른 시작 시각을 답한다. pid 가 죽은 경우는 판단 함수 테스트가 본다
// rename 으로 한쪽만 잡히는 것은 운영체제 동작으로 본다(lib/owner-lock.ts).
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { peek, reclaimDead } from "../owner-lock.ts"
import { withRun } from "../proc.ts"
import type { RunOptions, RunResult } from "../proc.ts"
import { identity } from "../process.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { claimFile, claimPrs, holderLiveness, refusal, releaseByToken, releaseClaim, sweepClaims, takeClaim } from "./pr-claim.ts"

const OTHER = process.ppid
// 가짜 ps 가 답하는 pid 별 시작 시각과 명령줄. 표에 없는 pid 는 ps 가 실패한다
const table = new Map<number, string>()
const SELF_ID = "Mon Dec 15 10:00:00 2026 node --test pr-claim.spec.ts"
const OTHER_ID = "Mon Dec 15 09:00:00 2026 node merge_queue.ts --repo /r 1"

const refuse = (argv: string[]): RunResult => {
  throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
}

const gitFake = repoGit(refuse)

function fake(argv: string[], opts: RunOptions = {}): RunResult {
  if (argv.includes("-p") && argv.includes("lstart=")) {
    const seen = table.get(Number(argv[argv.indexOf("-p") + 1]))
    return seen === undefined ? { code: 1, stdout: "", stderr: "ps: 실패\n", timedOut: false } : { code: 0, stdout: `${seen}\n`, stderr: "", timedOut: false }
  }
  return gitFake(argv, opts)
}

// 테스트마다 ps 표를 새로 채우고 가짜 ps 아래에서 돈다
function claimTest(name: string, body: (t: TestContext) => void | Promise<void>): void {
  test(name, (t) => {
    table.clear()
    table.set(process.pid, SELF_ID)
    table.set(OTHER, OTHER_ID)
    return withRun(fake, () => body(t))
  })
}

function dir(t: TestContext): string {
  const made = mkdtempSync(join(tmpdir(), "pr-claim-"))
  t.after(() => rmSync(made, { recursive: true, force: true }))
  return made
}

function plant(file: string, owner: unknown): void {
  mkdirSync(file, { recursive: true })
  writeFileSync(join(file, "owner"), typeof owner === "string" ? owner : JSON.stringify(owner))
}

// 다른 프로세스(OTHER)가 쥔 실행권을 심는다
function heldByOther(file: string, note = "", token = "other"): void {
  plant(file, { pid: OTHER, identity: OTHER_ID, token, at: "2026-12-15T09:00:00.000Z", note })
}

// 그 프로세스가 죽었다. 같은 pid 를 다른 프로세스가 쓴다
function otherDies(): void {
  table.set(OTHER, "Mon Dec 15 11:00:00 2026 다른 명령")
}

const owner = (pid: number, id: string) => JSON.stringify({ pid, identity: id, token: "t", at: "", note: "" })

const probe = (live: Record<number, string | Error>) => ({
  alive: (pid: number) => pid in live,
  identity: (pid: number) => {
    const seen = live[pid]
    if (seen instanceof Error) throw seen
    return seen ?? null
  },
})

test("쥔 pid 가 살아 있고 시작 시각과 명령줄이 같으면 살아 있는 실행권이다", () => {
  assert.equal(holderLiveness(owner(41, OTHER_ID), probe({ 41: OTHER_ID })), "live")
})

test("쥔 pid 가 죽었거나 다른 프로세스에 다시 쓰였거나 owner 가 깨졌으면 죽은 실행권이다", () => {
  assert.equal(holderLiveness(owner(41, OTHER_ID), probe({})), "dead")
  assert.equal(holderLiveness(owner(41, OTHER_ID), probe({ 41: "Mon Jan  1 00:00:00 2001 other-command" })), "dead")
  assert.equal(holderLiveness("{", probe({ 41: OTHER_ID })), "dead")
  assert.equal(holderLiveness(JSON.stringify({ pid: 41, identity: OTHER_ID }), probe({ 41: OTHER_ID })), "dead")
})

test("쥔 pid 는 살아 있는데 시작 시각과 명령줄을 읽지 못하면 unknown 이다", () => {
  assert.deepEqual(holderLiveness(owner(41, OTHER_ID), probe({ 41: new Error("pid 41 의 시작 시각과 명령줄을 읽지 못했다") })), { unknown: "pid 41 의 시작 시각과 명령줄을 읽지 못했다" })
})

claimTest("새로 잡은 실행권은 글자가 같은지만 보는 옛 버전도 살아 있다고 본다", (t) => {
  const file = join(dir(t), "pr-claims", "queue-1")
  // ps 처럼 TZ 를 받으면 그 시간대로, 받지 않으면 서울 시간대인 셸로 답한다
  const ps = (argv: string[], opts: RunOptions = {}) => {
    const got = fake(argv, opts)
    return opts.env?.TZ === undefined ? got : { ...got, stdout: got.stdout.replace("10:00:00", "01:00:00") }
  }
  withRun(ps, () => {
    assert.equal(takeClaim(file).kind, "taken")
    // 옛 버전의 읽기와 비교
    const old = ps(["ps", "-p", String(process.pid), "-o", "lstart=", "-o", "command="], { env: { LC_ALL: "C" } }).stdout.trim()
    assert.equal(JSON.parse(readFileSync(join(file, "owner"), "utf8")).identity, old)
  })
})

claimTest("다른 시간대의 셸이 적은 옛 실행권도 쥔 프로세스가 살아 있으면 회수하지 않는다", (t) => {
  const file = join(dir(t), "pr-claims", "finish-1")
  plant(file, { pid: OTHER, identity: OTHER_ID.replace("09:00:00", "18:00:00"), token: "other", at: "2026-12-15T09:00:00.000Z", note: "" })
  assert.equal(takeClaim(file).kind, "held")
})

claimTest("잡고 놓으면 실행권이 없어지고 묘비만 남는다. 같은 token 으로 다시 잡으면 이미 내 것이다", (t) => {
  const base = dir(t)
  const file = join(base, "pr-claims", "queue-1")
  const taken = takeClaim(file, { note: "queue merge run=run_1", token: "tok" })
  assert.equal(taken.kind, "taken")
  const owner = JSON.parse(readFileSync(join(file, "owner"), "utf8"))
  assert.equal(owner.pid, process.pid)
  assert.equal(owner.identity, identity(process.pid))
  assert.equal(owner.note, "queue merge run=run_1")
  assert.equal(takeClaim(file, { token: "tok" }).kind, "mine")
  assert.equal(takeClaim(file, { inherit: "tok" }).kind, "mine")
  if (taken.kind === "taken") releaseClaim(taken.claim)
  assert.equal(existsSync(file), false)
  assert.deepEqual(
    readdirSync(join(base, "pr-claims")).filter((name) => !name.startsWith("queue-1.dead-")),
    [],
  )
})

// 동시에 잡으려 할 때 rename 이 한쪽만 통과시키는 것은 운영체제 동작으로 본다. 여기서는 token 이 다른 호출이 차례로 잡는다
claimTest("여러 쪽이 같은 PR 을 잡으려 하면 처음 잡은 쪽만 잡고 나머지는 쥔 쪽을 알려 준다", (t) => {
  const file = join(dir(t), "pr-claims", "queue-7")
  const all = Array.from({ length: 8 }, (_, i) => takeClaim(file, { note: `n${i}`, token: `tok${i}` }))
  assert.deepEqual(
    all.map((one) => one.kind),
    ["taken", ...Array(7).fill("held")],
  )
  for (const one of all.slice(1)) if (one.kind === "held") assert.deepEqual([one.holder.pid, one.holder.note], [process.pid, "n0"])
})

claimTest("쥔 프로세스가 죽으면 다음 호출이 회수한다. 살아 있으면 잡지 못한다", (t) => {
  const file = join(dir(t), "pr-claims", "queue-1")
  heldByOther(file, "queue merge run=run_a")
  const blocked = takeClaim(file)
  assert.equal(blocked.kind, "held")
  if (blocked.kind === "held") assert.deepEqual([blocked.holder.pid, blocked.holder.note], [OTHER, "queue merge run=run_a"])
  otherDies()
  assert.equal(takeClaim(file).kind, "taken")
})

claimTest("pid 가 다른 프로세스에 다시 쓰였거나 owner 가 깨진 실행권은 죽은 것으로 보고 회수한다", (t) => {
  const base = dir(t)
  plant(join(base, "reused"), { pid: process.pid, identity: "Mon Jan  1 00:00:00 2001 other-command", token: "old", at: "", note: "" })
  plant(join(base, "broken"), "{")
  mkdirSync(join(base, "empty"))
  for (const name of ["reused", "broken", "empty"]) assert.equal(takeClaim(join(base, name)).kind, "taken", name)
})

// 리뷰의 순서: ps 가 잠깐 실패하면 쥔 쪽이 있는지 모르는 채로 큐를 걸었다
claimTest("쥔 쪽이 살아 있는지 읽지 못하면 회수하지 않고 unknown 을 낸다", (t) => {
  const base = dir(t)
  const file = join(base, "pr-claims", "queue-1")
  heldByOther(file)
  // 쥔 쪽의 ps 가 실패한다
  table.delete(OTHER)
  const owner = readFileSync(join(file, "owner"), "utf8")
  assert.equal(takeClaim(file).kind, "unknown")
  assert.equal(readFileSync(join(file, "owner"), "utf8"), owner)
  const refused = refusal({ kind: "unknown", reason: "x" })
  assert.equal(refused.code, 1)
  assert.match(refused.lines[0], /^QUEUE-CLAIM-FAIL /)
  // 내 정보를 읽지 못해도 잡지 않는다
  table.delete(process.pid)
  assert.equal(takeClaim(join(base, "pr-claims", "queue-2")).kind, "unknown")
  assert.equal(existsSync(join(base, "pr-claims", "queue-2")), false)
})

// 리뷰의 순서: 이전 잠금을 넘겨받다가 종료돼, 남은 잠금과 넘겨받기 표시가 다음 호출에서 회수되지 않았다
claimTest("회수하던 프로세스가 도중에 죽어 묘비만 남아도 다음 호출이 잡는다", (t) => {
  const file = join(dir(t), "pr-claims", "queue-1")
  plant(file, { pid: 99_999_999, identity: "x", token: "dead", at: "", note: "" })
  assert.equal(reclaimDead(file, peek(file)!), true)
  assert.equal(existsSync(file), false)
  assert.equal(takeClaim(file).kind, "taken")
})

// 리뷰의 순서: A 와 B 가 같은 죽은 잠금을 읽고, B 가 회수해 일하는 동안 A 가 회수를 이어 가고, C 가 잡으려 한다
claimTest("같은 죽은 실행권을 늦게 회수하는 쪽은 새 주인의 실행권을 옮기지 못하고, 세 번째 호출도 잡지 못한다", (t) => {
  const file = join(dir(t), "pr-claims", "queue-1")
  plant(file, { pid: 99_999_999, identity: "x", token: "dead", at: "", note: "" })
  const seenByA = peek(file)!
  const b = takeClaim(file, { note: "b", token: "b" })
  assert.equal(b.kind, "taken")
  assert.equal(reclaimDead(file, seenByA), false)
  assert.equal(JSON.parse(readFileSync(join(file, "owner"), "utf8")).token, "b")
  const c = takeClaim(file)
  assert.equal(c.kind, "held")
})

// 리뷰의 순서: A 가 쥔다 → C 가 잡기 실패 후 A 를 읽는다 → A 가 놓는다 → B 가 잡는다 → C 가 A 의 죽음을 확인하고 회수한다
claimTest("놓기 전에 읽은 실행권을 늦게 회수하려 해도, 그 사이 새로 잡힌 실행권을 옮기지 못한다", (t) => {
  const file = join(dir(t), "pr-claims", "queue-1")
  const a = takeClaim(file, { token: "a" })
  assert.equal(a.kind, "taken")
  const seenByC = peek(file)!
  if (a.kind === "taken") releaseClaim(a.claim)
  const b = takeClaim(file, { token: "b" })
  assert.equal(b.kind, "taken")
  assert.equal(reclaimDead(file, seenByC), false)
  assert.equal(JSON.parse(readFileSync(join(file, "owner"), "utf8")).token, "b")
})

claimTest("token 으로 놓은 실행권도 늦은 회수가 새 주인의 실행권을 옮기지 못한다", (t) => {
  const file = join(dir(t), "pr-claims", "queue-1")
  assert.equal(takeClaim(file, { token: "a" }).kind, "taken")
  const seenByC = peek(file)!
  releaseByToken(file, ["a"])
  assert.equal(takeClaim(file, { token: "b" }).kind, "taken")
  assert.equal(reclaimDead(file, seenByC), false)
  assert.equal(JSON.parse(readFileSync(join(file, "owner"), "utf8")).token, "b")
})

// sweepClaims 의 회수도 같은 틈이 있다: 한 시간 넘은 실행권을 읽은 뒤 놓이고 새 주인이 잡는다
claimTest("sweepClaims 가 읽은 실행권이 그 사이 놓이고 새로 잡혀도 새 실행권을 옮기지 않는다", (t) => {
  const base = dir(t)
  const file = join(base, "queue-1")
  const a = takeClaim(file, { token: "a" })
  assert.equal(a.kind, "taken")
  const seen = peek(file)!
  if (a.kind === "taken") releaseClaim(a.claim)
  assert.equal(takeClaim(file, { token: "b" }).kind, "taken")
  // sweepClaims 안의 회수는 읽은 seen 으로 reclaimDead 를 부른다. 같은 호출이 실패해야 한다
  assert.equal(reclaimDead(file, seen), false)
  sweepClaims(base, Date.now() + 2 * 60 * 60 * 1000)
  assert.equal(JSON.parse(readFileSync(join(file, "owner"), "utf8")).token, "b")
})

claimTest("한 시간 넘게 남은 묘비는 지우고 죽은 실행권은 묘비로 옮긴다. 살아 있는 실행권과 새 묘비는 둔다", (t) => {
  const base = dir(t)
  plant(join(base, "queue-9"), { pid: 99_999_999, identity: "x", token: "dead", at: "", note: "" })
  plant(join(base, "queue-8.dead-abc"), "tomb")
  assert.equal(takeClaim(join(base, "queue-1")).kind, "taken")
  assert.deepEqual(readdirSync(base).sort(), ["queue-1", "queue-8.dead-abc", "queue-9"])
  sweepClaims(base, Date.now() + 2 * 60 * 60 * 1000)
  const left = readdirSync(base)
  assert.equal(left.length, 2, left.join(" "))
  assert.equal(left.includes("queue-1"), true, left.join(" "))
  assert.equal(
    left.some((name) => name.startsWith("queue-9.dead-")),
    true,
    left.join(" "),
  )
})

claimTest("claimPrs 는 인자 순서와 상관없이 낮은 번호부터 잡는다. 순서가 다른 두 호출이 하나씩 잡고 서로 막히지 않는다", (t) => {
  const repo = dir(t)
  const claims = join(repo, ".orch", "state", "pr-claims")
  // 다른 호출이 `1 2` 로 걸어 1 을 먼저 잡은 순간이다. `2 1` 로 건 이 호출은 2 를 잡지 않고 1 에서 물러난다
  heldByOther(join(claims, "queue-1"))
  const claimed = claimPrs(repo, "queue", ["2", "1"])
  assert.equal(claimed.kind, "held")
  if (claimed.kind === "held")
    assert.deepEqual(
      claimed.held.map((one) => one.pr),
      ["1"],
    )
  assert.deepEqual(readdirSync(claims), ["queue-1"])
})

claimTest("claimPrs 는 하나라도 다른 쪽이 쥐었으면 아무것도 잡지 않고, 쥔 쪽을 QUEUE-DUP 줄로 알린다", (t) => {
  const repo = dir(t)
  const claims = join(repo, ".orch", "state", "pr-claims")
  heldByOther(join(claims, "queue-2"), "queue merge run=run_b")
  const claimed = claimPrs(repo, "queue", ["1", "2", "3"], { note: "queue merge" })
  assert.equal(claimed.kind, "held")
  if (claimed.kind !== "held") return
  const refused = refusal(claimed)
  assert.equal(refused.code, 4)
  assert.equal(refused.lines.length, 1)
  assert.match(refused.lines[0], new RegExp(`^QUEUE-DUP 2 이미 진행 중이다: pid ${OTHER} \\S+ queue merge run=run_b$`))
  assert.deepEqual(
    readdirSync(claims).filter((name) => !name.includes(".dead-")),
    ["queue-2"],
  )
  otherDies()
  const again = claimPrs(repo, "queue", ["1", "2", "2", "3"])
  assert.equal(again.kind, "ok")
  if (again.kind === "ok") assert.equal(again.claims.length, 3)
})

// 머지 큐가 보류로 뺀 PR 의 실행권을 놓는 길이다. 부모가 잡은 실행권을 token 을 물려받은 자식이 놓는다
claimTest("token 이 같은 실행권만 놓고, 그 뒤 다른 쪽이 잡은 실행권은 처음 잡은 쪽이 끝날 때 건드리지 않는다", (t) => {
  const file = join(dir(t), "pr-claims", "queue-1")
  const mine = takeClaim(file, { token: "parent" })
  if (mine.kind !== "taken") return assert.fail(mine.kind)
  releaseByToken(file, ["someone-else"])
  assert.equal(existsSync(file), true)
  releaseByToken(file, ["parent"])
  assert.equal(existsSync(file), false)
  heldByOther(file, "requeued")
  releaseClaim(mine.claim)
  releaseByToken(file, ["parent"])
  assert.equal(JSON.parse(readFileSync(join(file, "owner"), "utf8")).pid, OTHER)
})

// PR 568 리뷰의 순서: C 가 A 의 inode 를 읽은 뒤 A 가 정상으로 놓고 B 가 잡는다. C 가 A 의 inode 와 읽지 못한 owner 로 회수하면 B 의 실행권을 옮긴다
claimTest("inode 를 읽고 owner 를 읽는 사이에 놓이고 새 주인이 잡으면 새 주인의 것으로 다시 읽는다. 살아 있는 새 주인의 실행권을 회수하지 않는다", (t) => {
  const base = dir(t)
  const file = join(base, "pr-claims", "finish-1")
  plant(file, { pid: process.pid, identity: identity(process.pid), token: "a", at: "", note: "a" })
  const seen = peek(file, () => {
    // A 가 정상으로 놓는다. B 의 시작은 아래에서 따로 본다. 여기서는 그 사이 owner 가 사라진 것만 만든다
    renameSync(file, `${file}.released-a`)
    rmSync(`${file}.released-a`, { recursive: true, force: true })
    plant(file, { pid: process.pid, identity: identity(process.pid), token: "b", at: "", note: "b" })
  })
  assert.equal(JSON.parse(seen!.owner).token, "b")
  // 놓인 채 아무도 잡지 않았으면 없는 것으로 읽는다. 앞 주인의 inode 로 빈 owner 를 만들지 않는다
  const gone = peek(file, () => rmSync(file, { recursive: true, force: true }))
  assert.equal(gone, null)
  // 새 주인 B(다른 프로세스)가 쥔 동안 C 는 잡지 못한다
  heldByOther(file, "b")
  assert.equal(takeClaim(file).kind, "held")
  assert.equal(JSON.parse(readFileSync(join(file, "owner"), "utf8")).pid, OTHER)
})

claimTest("PR 번호는 정수로 바꿔 쓴다. 0568 과 568 은 같은 실행권이다", (t) => {
  const repo = dir(t)
  assert.equal(String(claimFile(repo, "queue", "0568")), String(claimFile(repo, "queue", 568)))
  const first = claimPrs(repo, "queue", ["0568"], { token: "one" })
  assert.equal(first.kind, "ok")
  const second = claimPrs(repo, "queue", ["568"], { token: "two" })
  assert.equal(second.kind, "held")
  if (second.kind === "held") assert.equal(second.held[0].pr, "568")
  if (first.kind === "ok") for (const claim of first.claims) releaseClaim(claim)
})
