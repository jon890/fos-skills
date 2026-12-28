// 클라우드 작업 상자의 자료(bin/cloud-sessions.ts)와 한 줄의 글을 본다.
//
// 실행: node --test extensions/work-board/tests/cloud-sessions.spec.ts

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { cloudRow, cloudSpec, waitRow } from "../../../skills/orch/tests/helpers/cloud-world.ts"
import { inProcess } from "../../../skills/orch/tests/helpers/in-process.ts"
import { repoRunner } from "../../../skills/orch/tests/helpers/repo-git.ts"
import { main } from "../bin/cloud-sessions.ts"
import { clockOf, cloudText, cloudWaitText, parseCloudView } from "../hooks/register.js"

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

test("끝나지 않은 클라우드 작업만 보드 항목과 함께 시작한 순서로 내고, 기록이 없는 저장소는 빈 목록이다", async () => {
  assert.deepEqual(await view(), { sessions: [], waits: [], error: null })
  const url = "https://claude.ai/code/session_TEST"
  write(
    JSON.stringify([
      cloudRow("late", repo, { state: "running", startedAt: 2000, item: null }),
      cloudRow("early", repo, { state: "pr-open", startedAt: 1000, item: "req-example", url, pr: 7 }),
      cloudRow("done", repo, { state: "ended", item: "req-other" }),
    ]),
  )
  const got = await view()
  assert.deepEqual(
    got.sessions.map((row: { id: string }) => row.id),
    ["early", "late"],
  )
  assert.deepEqual(got.sessions[0], { id: "early", item: "req-example", title: "early 작업", state: "pr-open", startedAt: "1970-01-01T00:00:01.000Z", url, pr: 7 })
  assert.equal(got.sessions[1].item, null)
})

test("고치라고 보냈는지와 더 보내지 않기로 했는지를 문제마다 내고, 보내지 못했거나 오래된 기록은 고치는 중이라고 하지 않는다", async () => {
  const minute = 60_000
  const at = Date.now() - 5 * minute
  const sent = { head: "a", count: 1, at, outcome: "sent", result: "보냄" }
  const problems = {
    sent: { ci: sent, conflict: sent },
    stuck: { ci: { ...sent, count: 2, told: true } },
    failed: { ci: { ...sent, outcome: "failed" }, conflict: { ...sent, outcome: "unknown" } },
    // 루프가 멈춘 저장소의 기록은 갱신되지 않는다
    stale: { ci: { ...sent, at: Date.now() - 121 * minute } },
    // 보낸 뒤에 세션이 고칠 것이 아니라고 판단했다
    passed: { ci: sent },
    review: { review: { ...sent, outcome: "failed", reported: true } },
    none: undefined,
  }
  const pass = { ci: { head: "a", at, mark: "", why: "main 에서도 같은 워크플로가 실패한다" } }
  write(
    JSON.stringify(
      Object.entries(problems).map(([id, held], i) =>
        cloudRow(id, repo, { state: "pr-open", startedAt: i, pr: i + 1, ...(held ? { problems: held as never } : {}), ...(id === "passed" ? { passes: pass } : {}) }),
      ),
    ),
  )
  const iso = new Date(at).toISOString()
  assert.deepEqual(Object.fromEntries((await view()).sessions.map((row: { id: string; problems?: object }) => [row.id, row.problems])), {
    sent: { ci: { state: "sent", at: iso, head: "a" }, conflict: { state: "sent", at: iso, head: "a" } },
    stuck: { ci: { state: "stuck", at: iso, head: "a" } },
    failed: undefined,
    stale: undefined,
    passed: undefined,
    review: { review: { state: "stuck", at: iso, head: "a" } },
    none: undefined,
  })
})

test("세션이 새 커밋을 올린 뒤에도 풀리지 않아 막힘으로 정했으면, 지시를 보낸 커밋이 아니라 막힘으로 정한 커밋을 낸다", async () => {
  const at = Date.now() - 5 * 60_000
  const told = { head: "sent-at", count: 2, at, outcome: "sent", result: "보냄", told: true }
  const passes = { ci: { head: "stuck-at", at, mark: "", why: "두 번 보낸 뒤에도 남아 메인에게 알렸다" } }
  write(
    JSON.stringify([
      cloudRow("moved", repo, { state: "pr-open", startedAt: 0, pr: 1, problems: { ci: { ...told, toldHead: "stuck-at" } } as never, passes: { ci: { ...passes.ci, head: "later" } } }),
      // toldHead 를 적기 전의 기록
      cloudRow("old", repo, { state: "pr-open", startedAt: 0, pr: 3, problems: { ci: told } as never, passes }),
      cloudRow("plain", repo, { state: "pr-open", startedAt: 1, pr: 2, problems: { ci: told } as never }),
    ]),
  )
  const heads = (await view()).sessions.map((row: { problems: { ci: { head: string } } }) => row.problems.ci.head)
  assert.deepEqual(heads, ["stuck-at", "stuck-at", "sent-at"])
})

test("기한이 지난 작업에는 기한이 지난 시각이나 그 뒤 글을 보내거나 새 커밋이 온 시각을, 되돌리는 작업에는 끝난 시각을 낸다", async () => {
  const minute = 60_000
  const nudge = { at: 900 * minute, result: "보냄" }
  write(
    JSON.stringify([
      cloudRow("fine", repo, { state: "running", startedAt: 0, launchedAt: 0 }),
      cloudRow("late", repo, { state: "overdue", startedAt: 0, launchedAt: 10 * minute }),
      cloudRow("nudged", repo, { state: "overdue", startedAt: 1, launchedAt: 10 * minute, nudge }),
      cloudRow("pushed", repo, { state: "overdue", startedAt: 1, launchedAt: 10 * minute, nudge, branchHead: { sha: "a", at: 950 * minute } }),
      cloudRow("back", repo, { state: "ended", startedAt: 2, endedAt: 30 * minute, returning: true }),
    ]),
  )
  const since = Object.fromEntries((await view()).sessions.map((row: { id: string; lateSince?: string }) => [row.id, row.lateSince]))
  assert.equal(since.fine, undefined)
  assert.ok(Date.parse(since.late as string) > 10 * minute, "시작한 시각이 아니라 기한이 지난 시각이다")
  assert.ok(Date.parse(since.late as string) < nudge.at)
  assert.equal(since.nudged, new Date(nudge.at).toISOString())
  assert.equal(since.pushed, new Date(950 * minute).toISOString())
  assert.equal(since.back, new Date(30 * minute).toISOString())
})

test("기록이 깨졌으면 빈 목록과 구별되게 이유를 낸다", async () => {
  write("[{")
  assert.match((await view()).error, /읽지 못했다/)
  assert.throws(() => parseCloudView("{}"), /형식이 달라요/)
})

test("클라우드에서 시작하기를 기다리는 작업을 제목과 이유와 함께 등록한 순서로 낸다. 맥으로 되돌아왔거나 결과가 붙은 작업은 뺀다", async () => {
  mkdirSync(join(repo, ".orch/queue"), { recursive: true })
  const cloud = { key: null, issue: null }
  const rows = [
    waitRow("later", repo, { cloud, registeredAt: 2, spec: cloudSpec(repo, "later"), cloudBlocked: "동시 수가 찼다" }),
    waitRow("held", repo, { cloud, registeredAt: 1, spec: cloudSpec(repo, "held"), cloudBlocked: "동시 수가 찼다", prHold: "열린 PR 이 상한이다" }),
    waitRow("fresh", repo, { cloud, registeredAt: 3 }),
    waitRow("mac", repo, { cloudReturned: "세션이 없다" }),
    waitRow("told", repo, { cloud, outcome: { kind: "LAUNCH-WAIT-FAILED", text: "" } }),
    waitRow("run", repo, { cloud }),
  ]
  writeFileSync(join(repo, ".orch/queue/launch-wait.json"), JSON.stringify(rows))
  write(JSON.stringify([cloudRow("run", repo, { state: "running" })]))
  const got = await view()
  assert.deepEqual(got.waits, [
    { id: "held", title: "held 작업", reason: "열린 PR 이 상한이다" },
    { id: "later", title: "later 작업", reason: "동시 수가 찼다" },
    { id: "fresh", title: "fresh.md", reason: null },
  ])
  assert.equal(got.sessions.length, 1)
  assert.deepEqual(got.waits.slice(1).map(cloudWaitText), ["later 작업  ·  시작 대기  ·  동시 수가 찼다", "fresh.md  ·  시작 대기  ·  다음 확인을 기다려요"])
  write("[{")
  const broken = await view()
  assert.match(broken.error, /읽지 못했다/)
  assert.equal(broken.waits.length, 4, "기록을 읽지 못해도 기다리는 작업은 보인다")
})

test("한 줄에는 제목, 상태, 시작 시각, PR 이 있다", () => {
  const startedAt = "2026-12-24T01:02:00.000Z"
  assert.equal(cloudText({ id: "a", title: "오타 고치기", state: "running", startedAt, pr: null }), `오타 고치기  ·  작업 중  ·  ${clockOf(startedAt)} 시작`)
  assert.equal(cloudText({ id: "a", title: "오타 고치기", state: "overdue", startedAt: "", pr: null }), "오타 고치기  ·  기한 지남")
  assert.equal(cloudText({ id: "a", title: "오타 고치기", state: "pr-open", startedAt: "", pr: 7 }), "오타 고치기  ·  PR 열림  ·  PR #7")
})
