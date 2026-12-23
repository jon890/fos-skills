// 클라우드 작업 상자의 자료(bin/cloud-sessions.ts)와 한 줄의 글을 본다.
//
// 실행: node --test extensions/work-board/tests/cloud-sessions.spec.ts

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { cloudRow } from "../../../skills/orch/tests/helpers/cloud-world.ts"
import { inProcess } from "../../../skills/orch/tests/helpers/in-process.ts"
import { repoRunner } from "../../../skills/orch/tests/helpers/repo-git.ts"
import { main } from "../bin/cloud-sessions.ts"
import { clockOf, cloudText, parseCloudView } from "../hooks/register.js"

let repo: string
beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "board-cloud-")))
  mkdirSync(join(repo, ".git"))
  mkdirSync(join(repo, ".orch/state"), { recursive: true })
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

const write = (text: string) => writeFileSync(join(repo, ".orch/state/cloud-sessions.json"), text)
const view = async () => {
  const done = await inProcess(async () => main(["--repo", repo]), { cwd: repo, runner: repoRunner, env: { ORCH_DIR: undefined } })
  assert.equal(done.code, 0, done.stderr)
  return parseCloudView(done.stdout)
}

test("끝나지 않은 클라우드 작업만 시작한 순서로 내고, 기록이 없는 저장소는 빈 목록이다", async () => {
  assert.deepEqual(await view(), { sessions: [], error: null })
  const url = "https://claude.ai/code/session_TEST"
  write(
    JSON.stringify([
      cloudRow("late", repo, { state: "running", startedAt: 2000 }),
      cloudRow("early", repo, { state: "pr-open", startedAt: 1000, url, pr: 7 }),
      cloudRow("done", repo, { state: "ended" }),
    ]),
  )
  const got = await view()
  assert.deepEqual(
    got.sessions.map((row: { id: string }) => row.id),
    ["early", "late"],
  )
  assert.deepEqual(got.sessions[0], { id: "early", title: "early 작업", state: "pr-open", startedAt: "1970-01-01T00:00:01.000Z", url, pr: 7 })
})

test("기록이 깨졌으면 빈 목록과 구별되게 이유를 낸다", async () => {
  write("[{")
  assert.match((await view()).error, /읽지 못했다/)
  assert.throws(() => parseCloudView("{}"), /형식이 달라요/)
})

test("한 줄에는 제목, 상태, 시작 시각, PR 이 있다", () => {
  const startedAt = "2026-12-24T01:02:00.000Z"
  assert.equal(cloudText({ id: "a", title: "오타 고치기", state: "running", startedAt, pr: null }), `오타 고치기  ·  작업 중  ·  ${clockOf(startedAt)} 시작`)
  assert.equal(cloudText({ id: "a", title: "오타 고치기", state: "overdue", startedAt: "", pr: null }), "오타 고치기  ·  기한 지남")
  assert.equal(cloudText({ id: "a", title: "오타 고치기", state: "pr-open", startedAt: "", pr: 7 }), "오타 고치기  ·  PR 열림  ·  PR #7")
})
