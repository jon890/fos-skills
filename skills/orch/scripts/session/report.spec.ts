// 세션 마무리 보고의 열린 PR 한도 안내가 보드의 조회 한도(PR_LIMIT)를 따르는지 본다. 프로세스를 띄우지 않는다.
// 다른 묶음의 규칙은 session-report.spec.ts 가 본다.

import assert from "node:assert/strict"
import { dirname } from "node:path"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { PR_LIMIT } from "../../../../extensions/work-board/bin/github.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { withGitTop } from "../../../../modules/work-board/path.ts"
import { real } from "../lib/fs.ts"
import { withRun } from "../lib/proc.ts"
import { readReport } from "./report.ts"

async function openPrs(count: number): Promise<string[]> {
  const repo = real(tempDir("report-pr-limit-"))
  const keys = ["GH", "ORCH_DIR", "GIT_CEILING_DIRECTORIES"]
  const saved = keys.map((key) => process.env[key])
  process.env.GH = "gh"
  delete process.env.ORCH_DIR
  process.env.GIT_CEILING_DIRECTORIES = dirname(repo)
  const prs = Array.from({ length: count }, (_, i) => ({
    number: i + 1,
    title: `PR ${i + 1}`,
    isDraft: false,
    mergeStateStatus: "CLEAN",
    headRefName: `feat/${i + 1}`,
    statusCheckRollup: [],
    author: { login: "me" },
  }))
  try {
    const got = await withGitTop(
      () => repo,
      () =>
        withRun(
          (argv) => (argv[0] === "gh" ? { code: 0, stdout: JSON.stringify(prs), stderr: "", timedOut: false } : { code: 128, stdout: "", stderr: "가짜", timedOut: false }),
          () => readReport(repo, { repos: () => [{ name: "here", path: repo }] }),
        ),
    )
    return got.find((one) => one.title === "열린 PR")!.items
  } finally {
    keys.forEach((key, i) => {
      if (saved[i] === undefined) delete process.env[key]
      else process.env[key] = saved[i]
    })
  }
}

test("열린 PR 이 38개면 모두 보고하고 한도 안내를 붙이지 않는다", async () => {
  const items = await openPrs(38)
  assert.equal(items.length, 38)
  assert.ok(!items.some((item) => item.includes("한도")))
})

test("열린 PR 이 한도만큼 오면 보드와 같은 한도 100개까지만 보였다는 줄을 덧붙인다", async () => {
  assert.equal(PR_LIMIT, 100)
  const items = await openPrs(100)
  assert.equal(items.length, 101)
  assert.match(items[100], /^보드와 같은 한도 100개까지만 보였다/)
})
