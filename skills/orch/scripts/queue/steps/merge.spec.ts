// 머지 직전에 PR 브랜치를 받다가 다른 프로세스와 ref 잠금이 부딪히거나 이름이 같은 태그가 있어도 큐가 PR 을 빼지 않는지 본다.
// GitHub 는 메모리 모델, git 은 가짜가 답한다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { FAKE_GIT } from "../../../tests/fixtures/queue-fake-git.ts"
import { queueIn, shell } from "../../../tests/helpers/queue-world.ts"

const HEAD = "a".repeat(40)
const LOCK_LOST = `error: cannot lock ref 'refs/remotes/origin/feat': is at ${"1".repeat(40)} but expected ${"2".repeat(40)}`

// PR 하나를 머지하는 큐. PR 브랜치를 받는 fetch 는 앞의 failures 번을 stderr 로 끝낸다.
// 원격에 이름이 같은 태그가 있는 것으로 본다. 실제 git 처럼 refs/heads/ 로 받아야 origin/feat 이 PR 의 HEAD 로 옮겨 간다
async function merge(t: TestContext, failures: number, stderr: string) {
  const dir = tempDir("queue-fetch-", t)
  mkdirSync(join(dir, ".orch"))
  writeFileSync(join(dir, ".orch", "config.json"), "{}")
  const stateFile = join(dir, "state.json")
  const tries = join(dir, "fetches.txt")
  const pr = {
    state: "OPEN",
    headRefOid: HEAD,
    headRefName: "feat",
    baseRefName: "main",
    url: "https://git.example.com/owner/repo/pull/1",
    isCrossRepository: false,
    mergeable: "MERGEABLE",
    statusCheckRollup: [{ name: "CI", status: "COMPLETED", conclusion: "SUCCESS" }],
    mergeCommit: { oid: "c".repeat(40) },
  }
  writeFileSync(stateFile, JSON.stringify({ 1: pr }))
  const git = `if (process.argv[2] === 'fetch' && process.argv.at(-1) === 'refs/heads/feat') {
    const files = require('node:fs')
    files.appendFileSync(${JSON.stringify(tries)}, '.')
    if (files.readFileSync(${JSON.stringify(tries)}, 'utf8').length <= ${failures}) {
      files.writeSync(2, ${JSON.stringify(`${stderr}\n`)})
      process.exit(1)
    }
    const state = JSON.parse(files.readFileSync(process.env.FAKE_STATE, 'utf8'))
    files.writeFileSync(process.env.FAKE_STATE, JSON.stringify({ ...state, _remote_head: ${JSON.stringify(HEAD)} }))
  }
  ${FAKE_GIT}`
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FAKE_STATE: stateFile,
    FAKE_LOG: join(dir, "calls.txt"),
    FAKE_REMOTE_HEAD: "b".repeat(40),
    MERGE_QUEUE_FAKE_GIT: "",
    MERGE_QUEUE_SLEEP_SCALE: "0",
    ORCH_GH_CACHE: "0",
  }
  delete env.ORCH_DIR
  delete env.GH
  const done = await queueIn(["--repo", dir, "--threads-cmd", "echo 0", "--no-sweep", "1"], env, { git, bash: shell() })
  return { ...done, fetches: existsSync(tries) ? readFileSync(tries, "utf8").length : 0 }
}

test("PR 브랜치와 이름이 같은 태그가 있어도 머지 직전에 브랜치를 받아 머지한다", async (t) => {
  const r = await merge(t, 0, "")
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.equal(r.fetches, 1)
})

test("머지 직전의 PR 브랜치 fetch 가 ref 잠금 충돌로 실패하면 다시 받아 머지한다", async (t) => {
  const r = await merge(t, 2, LOCK_LOST)
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^QUEUE-DONE$/m)
  assert.equal(r.fetches, 3)
})

test("머지 직전의 PR 브랜치 fetch 가 다른 이유로 실패하면 되풀이하지 않고 멈춘다", async (t) => {
  const r = await merge(t, 1, "fatal: couldn't find remote ref refs/heads/feat")
  assert.match(r.stdout, /1 원격 브랜치 fetch 실패/)
  assert.equal(r.fetches, 1)
})
