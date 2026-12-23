// lib/queue/queue-process.ts 의 머지 큐 판정. 저장소는 `.git` 폴더 하나로 만든 임시 저장소와 그 워크트리다.
// 프로세스를 띄우지 않는다. 주 checkout 을 묻는 git 은 tests/helpers/repo-git.ts 의 가짜가 답한다(lib/proc.ts 의 withRun).
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { withRun } from "../proc.ts"
import type { RunResult } from "../proc.ts"
import { linkedWorktree, repoGit } from "../../../tests/helpers/repo-git.ts"
import { isQueueCommand, repoArgOf, repoQueues } from "./queue-process.ts"
import { turnFile } from "./queue-turn.ts"

let tmp: string
let repo: string
let worktree: string
let other: string

// 가짜가 답하지 않는 명령은 거절로 끝내 테스트가 알게 한다
const refuse = (argv: string[]): RunResult => {
  throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
}
const gitFake = repoGit(refuse)
// 주 checkout 을 묻는 판정은 가짜 git 아래에서 돈다
const gitTest = (name: string, body: () => void) => test(name, () => withRun(gitFake, body))

function init(dir: string): void {
  mkdirSync(join(dir, ".git"), { recursive: true })
}

before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "queue-process-")))
  repo = join(tmp, "repo")
  other = join(tmp, "other repo")
  worktree = join(tmp, "wt")
  init(repo)
  init(other)
  linkedWorktree(repo, worktree)
})
after(() => rmSync(tmp, { recursive: true, force: true }))

describe("isQueueCommand", () => {
  test("큐 스크립트 이름이 든 명령줄은 큐다", () => {
    assert.equal(isQueueCommand("node /p/skills/orch/scripts/queue/merge_queue.ts --repo /r 9"), true)
    assert.equal(isQueueCommand("node merge-with-finish.ts 9"), true)
    assert.equal(isQueueCommand("bash merge-queue.sh 9"), true)
    assert.equal(isQueueCommand("node orch-loop.ts --foreground"), false)
  })

  test("테스트 프로세스는 큐 이름이 들어도 큐가 아니다", () => {
    assert.equal(isQueueCommand("node --test skills/orch/tests/merge-with-finish.spec.ts"), false)
    assert.equal(isQueueCommand("node --test-concurrency=4 --test a.spec.ts b.spec.ts merge_queue.ts"), false)
    assert.equal(isQueueCommand("node /w/skills/orch/tests/merge_queue.spec.ts"), false)
    assert.equal(isQueueCommand("node /w/lib/merge-with-finish.test.ts"), false)
  })
})

describe("repoArgOf", () => {
  gitTest("절대경로 --repo 는 주 checkout 으로 바꾼다. 워크트리도 같은 주 checkout 이다", () => {
    assert.equal(repoArgOf(`node merge_queue.ts --repo ${repo} 9`), repo)
    assert.equal(repoArgOf(`node merge_queue.ts --repo=${worktree} 9`), repo)
  })

  gitTest("공백이 든 폴더는 뒤 낱말을 이어 찾는다", () => {
    assert.equal(repoArgOf(`node merge_queue.ts --repo ${other} --run r 9`), other)
  })

  gitTest("--repo 가 없거나 상대경로이거나 없는 폴더면 null 이다", () => {
    assert.equal(repoArgOf("node merge_queue.ts 9"), null)
    assert.equal(repoArgOf("node merge_queue.ts --repo . 9"), null)
    assert.equal(repoArgOf(`node merge_queue.ts --repo ${join(tmp, "missing")} 9`), null)
  })
})

describe("repoQueues", () => {
  gitTest("같은 저장소의 큐만 고르고, 다른 저장소의 큐와 테스트 프로세스는 뺀다", () => {
    const list = [
      { pid: 1, command: `node merge-with-finish.ts --repo ${worktree} --run r 9` },
      { pid: 2, command: `node merge_queue.ts --repo ${other} 9` },
      { pid: 3, command: `node --test ${repo}/skills/orch/tests/merge_queue.spec.ts --repo ${repo}` },
      { pid: 4, command: "node merge_queue.ts 9" },
      { pid: 5, command: "node orch-loop.ts" },
    ]
    assert.deepEqual(
      repoQueues(list, repo).map((p) => p.pid),
      [1],
    )
    assert.deepEqual(
      repoQueues(list, other).map((p) => p.pid),
      [2],
    )
  })

  gitTest("--repo 가 없어도 이 저장소에 그 pid 의 차례 기록이 있으면 이 저장소의 큐다", () => {
    const file = String(turnFile(repo, 4242))
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(file, JSON.stringify({ pid: 4242, prs: [9], pr: 9, phase: "체크 대기", since: new Date().toISOString(), held: [] }))
    try {
      const list = [{ pid: 4242, command: "node merge_queue.ts 9" }]
      assert.deepEqual(
        repoQueues(list, repo).map((p) => p.pid),
        [4242],
      )
      assert.deepEqual(repoQueues(list, other), [])
    } finally {
      rmSync(file, { force: true })
    }
  })
})
