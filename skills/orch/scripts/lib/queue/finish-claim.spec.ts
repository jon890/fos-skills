// lib/queue/finish-claim.ts: PR 하나의 마무리는 실행권을 쥔 프로세스 하나만 돌고, pid 파일은 쥔 동안에만 쓰고 지운다.
// PR 558 리뷰에서 재현된 「끝나는 마무리와 새 마무리의 겹침」 을 순서대로 고정한다.
//
// 프로세스를 띄우지 않는다. 다른 마무리는 같은 프로세스에서 token 이 다른 호출로 흉내 낸다. 실행권은 token 으로 주인을 가리므로
// 쥔 쪽이 살아 있는 동안 다른 호출은 다른 프로세스와 같게 잡지 못한다(쥔 쪽의 생존 판단은 pr-claim.spec.ts 의 holderLiveness 테스트가 본다).
// ps 는 이 프로세스의 시작 시각과 명령줄만 답하는 가짜이고, git 은 tests/helpers/repo-git.ts 의 가짜다(lib/proc.ts 의 withRun).
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { withRun } from "../proc.ts"
import type { RunOptions, RunResult } from "../proc.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { askRerun, beginFinish, rerunFile, rerunOrRelease, retakeForRerun, takeRerun } from "./finish-claim.ts"
import { clearRetry, currentRound, routingPending, routingRetry, routingStart, saveRetry, startRoutingRound, withRoutingRound } from "./routing-retry.ts"
import { claimFile } from "./pr-claim.ts"

const refuse = (argv: string[]): RunResult => {
  throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
}

const gitFake = repoGit(refuse)

function fake(argv: string[], opts: RunOptions = {}): RunResult {
  if (argv.includes("-p") && argv.includes("lstart=")) {
    const pid = Number(argv[argv.indexOf("-p") + 1])
    if (pid === process.pid) return { code: 0, stdout: "Mon Dec 15 10:00:00 2026 node --test finish-claim.spec.ts\n", stderr: "", timedOut: false }
    return { code: 1, stdout: "", stderr: "", timedOut: false }
  }
  return gitFake(argv, opts)
}

const finishTest = (name: string, body: (t: TestContext) => void) => test(name, (t) => withRun(fake, () => body(t)))

function setup(t: TestContext): { repo: string; pidFile: string; marker: string } {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "finish-claim-")))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  mkdirSync(join(repo, ".git"))
  const before = process.env.ORCH_DIR
  delete process.env.ORCH_DIR
  t.after(() => {
    if (before !== undefined) process.env.ORCH_DIR = before
  })
  const pidFile = join(repo, ".orch", "queue", "finish-7.pid")
  return { repo, pidFile, marker: join(repo, ".orch", "state", "finish-rerun", "7") }
}

// 다른 마무리가 같은 PR 의 마무리를 시작하려 한 결과
function other(c: { repo: string; pidFile: string }): ReturnType<typeof beginFinish> {
  return beginFinish(c.repo, 7, c.pidFile)
}

finishTest("실행권을 잡으면 pid 를 쓴다. 도는 동안 다른 마무리는 시작하지 못하고 pid 파일도 건드리지 못한다", (t) => {
  const c = setup(t)
  writeFileSync(join(c.repo, "x"), "")
  const begun = beginFinish(c.repo, 7, c.pidFile)
  assert.equal(begun.kind, "run")
  assert.equal(readFileSync(c.pidFile, "utf8"), String(process.pid))
  const second = other(c)
  assert.equal(second.kind, "running")
  assert.equal(readFileSync(c.pidFile, "utf8"), String(process.pid))
  if (begun.kind === "run") assert.equal(rerunOrRelease(c.repo, 7, c.pidFile, begun.claim), false)
  assert.equal(existsSync(c.pidFile), false)
  assert.equal(existsSync(String(claimFile(c.repo, "finish", 7))), false)
})

finishTest("재실행과 최초 실행 모두 회차를 바꾸기 전까지 다시 돌기 표시를 남긴다", (t) => {
  const c = setup(t)
  const begun = beginFinish(c.repo, 7, c.pidFile)
  assert.equal(begun.kind, "run")
  if (begun.kind !== "run") return
  askRerun(c.repo, 7)
  assert.equal(rerunOrRelease(c.repo, 7, c.pidFile, begun.claim), true)
  assert.equal(existsSync(c.marker), true)
  assert.ok(takeRerun(c.repo, 7))
  assert.equal(readFileSync(c.pidFile, "utf8"), String(process.pid))
  assert.equal(existsSync(String(claimFile(c.repo, "finish", 7))), true)
  assert.equal(rerunOrRelease(c.repo, 7, c.pidFile, begun.claim), false)
  // 표시를 둔 채 새로 시작하면 그 표시를 유지한다
  askRerun(c.repo, 7)
  const again = beginFinish(c.repo, 7, c.pidFile)
  assert.equal(again.kind, "run")
  assert.equal(existsSync(c.marker), true)
  assert.ok(takeRerun(c.repo, 7))
  if (again.kind === "run") rerunOrRelease(c.repo, 7, c.pidFile, again.claim)
})

// orch followup done 이 pid 가 살아 있는 것을 보고 표시만 남겼는데, 그때 마무리는 이미 마지막 표시 확인을 지난 순서
finishTest("놓기 직전에 들어온 표시는 놓은 뒤의 확인에서 보고 실행권을 다시 잡아 돈다", (t) => {
  const c = setup(t)
  const begun = beginFinish(c.repo, 7, c.pidFile)
  if (begun.kind !== "run") return assert.fail(begun.kind)
  assert.equal(rerunOrRelease(c.repo, 7, c.pidFile, begun.claim), false)
  askRerun(c.repo, 7)
  const again = retakeForRerun(c.repo, 7, c.pidFile)
  assert.equal(again.kind, "rerun")
  assert.equal(existsSync(c.marker), true)
  assert.ok(takeRerun(c.repo, 7))
  assert.equal(readFileSync(c.pidFile, "utf8"), String(process.pid))
  if (again.kind === "rerun") assert.equal(rerunOrRelease(c.repo, 7, c.pidFile, again.claim), false)
  assert.equal(retakeForRerun(c.repo, 7, c.pidFile).kind, "done")
  assert.equal(existsSync(c.pidFile), false)
})

// 리뷰의 순서: 앞 마무리가 pid 파일을 놓은 뒤 새 마무리가 pid 를 쓰고, 앞 마무리의 끝내기가 이어 돈다
finishTest("끝나는 마무리가 놓은 뒤 새 마무리가 시작하면, 끝나는 쪽은 새 마무리의 pid 파일과 그 마무리에게 온 표시를 건드리지 않는다", (t) => {
  const c = setup(t)
  const begun = beginFinish(c.repo, 7, c.pidFile)
  if (begun.kind !== "run") return assert.fail(begun.kind)
  assert.equal(rerunOrRelease(c.repo, 7, c.pidFile, begun.claim), false)
  const fresh = other(c)
  assert.equal(fresh.kind, "run")
  assert.equal(readFileSync(c.pidFile, "utf8"), String(process.pid))
  // 새 마무리가 도는 동안 들어온 요청이다. 끝나는 쪽이 가져가면 새 마무리가 끝날 때 보지 못한다
  askRerun(c.repo, 7)
  assert.equal(retakeForRerun(c.repo, 7, c.pidFile).kind, "done")
  assert.equal(readFileSync(c.pidFile, "utf8"), String(process.pid))
  assert.equal(existsSync(String(claimFile(c.repo, "finish", 7))), true)
  assert.equal(existsSync(c.marker), true)
})

// 리뷰의 순서: 끝나는 마무리가 아직 쥐고 있을 때 followup done 이 새 마무리를 띄운다
finishTest("끝나는 마무리가 아직 쥐고 있을 때 띄운 마무리는 시작하지 못하지만, 남은 표시를 끝나는 쪽이 놓은 뒤 가져가 한 번 더 돈다", (t) => {
  const c = setup(t)
  const begun = beginFinish(c.repo, 7, c.pidFile)
  if (begun.kind !== "run") return assert.fail(begun.kind)
  // followup done: 표시를 쓰고 새 마무리를 띄운다. 새 마무리는 실행권을 잡지 못해 표시를 둔 채 끝난다
  askRerun(c.repo, 7)
  const late = other(c)
  assert.equal(late.kind, "running")
  assert.equal(existsSync(c.marker), true)
  assert.equal(rerunOrRelease(c.repo, 7, c.pidFile, begun.claim), true)
  assert.ok(takeRerun(c.repo, 7))
  assert.equal(rerunOrRelease(c.repo, 7, c.pidFile, begun.claim), false)
})

// PR 568 리뷰: 로그 폴더를 따로 준 마무리와 followup done 이 서로 다른 자리의 표시를 봤다
finishTest("다시 돌기 표시는 pid 파일의 폴더와 상관없이 저장소와 PR 번호로 정한 한 자리에 있고, 한쪽만 가져간다", (t) => {
  const c = setup(t)
  const elsewhere = join(c.repo, "custom-logs", "finish-7.pid")
  const begun = beginFinish(c.repo, "07", elsewhere)
  if (begun.kind !== "run") return assert.fail(begun.kind)
  askRerun(c.repo, 7)
  assert.equal(String(rerunFile(c.repo, "007")), c.marker)
  assert.equal(existsSync(c.marker), true)
  assert.equal(rerunOrRelease(c.repo, 7, elsewhere, begun.claim), true)
  assert.equal(takeRerun(c.repo, 7), true)
  assert.equal(takeRerun(c.repo, 7), false)
  assert.equal(rerunOrRelease(c.repo, 7, elsewhere, begun.claim), false)
})

function seedRound(repo: string) {
  const round = startRoutingRound(repo, 7, "queue", "abc")
  assert.ok(round)
  const proof = { ...round, host: "git.example.com", slug: "o/r", merge: "a".repeat(40), dispatch: "ctx_w", ended: true as const }
  saveRetry(repo, proof)
  const retry = routingRetry(repo, 7)
  assert.ok(retry)
  return retry
}

finishTest("다시 돌기 요청을 처리하기 전에 잠금이 막히면 전 회차의 증거를 쓰지 않고 새 회차가 시작돼야 요청을 치운다", (t) => {
  const { repo, marker } = setup(t)
  const previous = seedRound(repo)
  askRerun(repo, 7)
  withRoutingRound(repo, 7, () => {
    assert.throws(() => startRoutingRound(repo, 7, "rerun", "def"), /잠금/)
    assert.equal(currentRound(repo, 7), previous.round)
    assert.equal(routingRetry(repo, 7), null)
    assert.ok(existsSync(marker))
  })
  const next = startRoutingRound(repo, 7, "rerun", "def")
  assert.ok(next)
  assert.notEqual(next.round, previous.round)
  assert.equal(existsSync(marker), false)
  saveRetry(repo, previous)
  assert.equal(routingRetry(repo, 7), null)
  const newer = { ...previous, ...next }
  saveRetry(repo, newer)
  withRoutingRound(repo, 7, () => clearRetry(repo, previous))
  assert.deepEqual(routingRetry(repo, 7), newer)
})

finishTest("다른 직접 실행의 요청은 남겨 두고 종료한 호출의 표시만 회차 교체 뒤 치운다", (t) => {
  const { repo, marker } = setup(t)
  seedRound(repo)
  const active = marker + ".start-" + process.pid + "-abc"
  const stale = marker + ".start-2147483646-abc"
  writeFileSync(active, "")
  writeFileSync(stale, "")
  assert.equal(routingRetry(repo, 7), null)
  startRoutingRound(repo, 7, "direct", "def")
  assert.ok(existsSync(active))
  assert.equal(existsSync(stale), false)
  assert.equal(routingPending(repo, 7), true)
})

finishTest("회차 교체만 실패하면 이전 후보를 없애고 기존 시작 표시로 보호한다", (t) => {
  const { repo } = setup(t)
  const previous = seedRound(repo)
  const file = join(repo, ".orch/state/routing-retry/7.json")
  mkdirSync(file + "." + process.pid + ".tmp")
  assert.equal(startRoutingRound(repo, 7, "direct", "abc"), null)
  assert.equal(existsSync(file), false)
  assert.ok(Number.isFinite(routingStart(repo, 7)))
  saveRetry(repo, previous)
  assert.equal(routingRetry(repo, 7), null)
})

finishTest("시작 표시 저장 실패와 후보 손상 뒤에도 회차의 시작 시각은 유지하고 시각도 손상되면 보류한다", (t) => {
  const { repo } = setup(t)
  mkdirSync(join(repo, ".orch/state/finish-started/7"), { recursive: true })
  const round = startRoutingRound(repo, 7, "direct", "abc")
  assert.ok(round)
  assert.equal(routingStart(repo, 7), Date.parse(round.startedAt))
  const file = join(repo, ".orch/state/routing-retry/7.json")
  writeFileSync(file, JSON.stringify({ ...round, ended: "true" }))
  assert.equal(routingRetry(repo, 7), null)
  assert.equal(routingStart(repo, 7), Date.parse(round.startedAt))
  writeFileSync(file, "{")
  assert.equal(routingStart(repo, 7), Infinity)
})
