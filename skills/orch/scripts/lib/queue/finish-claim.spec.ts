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

finishTest("시작하면 pid 를 쓰고 앞선 다시 돌기 표시를 지운다. 도는 동안 다른 마무리는 시작하지 못하고 pid 파일도 건드리지 못한다", (t) => {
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

finishTest("시작할 때 있던 표시는 지금 실행이 대신하므로 지우고, 도는 중에 들어온 표시는 끝날 때 가져가 한 번 더 돈다", (t) => {
  const c = setup(t)
  const begun = beginFinish(c.repo, 7, c.pidFile)
  assert.equal(begun.kind, "run")
  if (begun.kind !== "run") return
  askRerun(c.repo, 7)
  assert.equal(rerunOrRelease(c.repo, 7, c.pidFile, begun.claim), true)
  assert.equal(existsSync(c.marker), false)
  assert.equal(readFileSync(c.pidFile, "utf8"), String(process.pid))
  assert.equal(existsSync(String(claimFile(c.repo, "finish", 7))), true)
  assert.equal(rerunOrRelease(c.repo, 7, c.pidFile, begun.claim), false)
  // 표시를 둔 채 새로 시작하면 그 표시를 지운다
  askRerun(c.repo, 7)
  const again = beginFinish(c.repo, 7, c.pidFile)
  assert.equal(again.kind, "run")
  assert.equal(existsSync(c.marker), false)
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
  assert.equal(existsSync(c.marker), false)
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
  assert.equal(takeRerun(c.repo, 7), false)
  assert.equal(rerunOrRelease(c.repo, 7, elsewhere, begun.claim), false)
})
