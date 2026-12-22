// launched.ts 의 최신순. 수정 시각이 같으면 dispatch id 가 큰 쪽이 앞이라, 디렉터리 읽기 순서와 상관없이 같은 결과가 나온다.
import assert from "node:assert/strict"
import { utimesSync } from "node:fs"
import { join } from "node:path"
import { beforeEach } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { test } from "../../../tests/helpers/command-test.ts"
import { allLaunches, latestTaskLaunch, recordLaunch } from "./launched.ts"

let repo: string
beforeEach((t) => {
  repo = tempDir("launched-order-", t)
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.GIT_CEILING_DIRECTORIES = repo
})

const put = (dispatch: string, task: string, at: Date) => {
  recordLaunch(repo, { dispatch, task, terminal: "term_w", worktree: repo, run: "run_x" })
  utimesSync(join(repo, ".orch", "state", "launched-workers", `${dispatch}.json`), at, at)
}

test("수정 시각이 같으면 dispatch id 가 큰 기록을 최신으로 본다", () => {
  const same = new Date(1_700_000_000_000)
  // 만든 순서와 id 순서를 어긋나게 둬서 디렉터리 순서나 만든 순서로는 통과하지 못한다
  put("ctx_b", "task_1", same)
  put("ctx_c", "task_1", same)
  put("ctx_a", "task_1", same)
  assert.deepEqual(
    allLaunches(repo).map((l) => l.dispatch),
    ["ctx_c", "ctx_b", "ctx_a"],
  )
})

test("수정 시각이 다르면 dispatch id 와 상관없이 시각이 늦은 기록이 앞이다", () => {
  put("ctx_z", "task_1", new Date(1_700_000_000_000))
  put("ctx_a", "task_1", new Date(1_700_000_060_000))
  assert.deepEqual(
    allLaunches(repo).map((l) => l.dispatch),
    ["ctx_a", "ctx_z"],
  )
})

test("같은 Task 의 가장 최근 기록도 수정 시각이 같으면 dispatch id 가 큰 쪽이다", () => {
  const same = new Date(1_700_000_000_000)
  put("ctx_b", "task_1", same)
  put("ctx_c", "task_1", same)
  put("ctx_a", "task_1", same)
  put("ctx_z", "task_2", same)
  assert.equal(latestTaskLaunch(repo, "task_1")?.dispatch, "ctx_c")
})
