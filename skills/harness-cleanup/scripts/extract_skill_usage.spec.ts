// extract_skill_usage 가 호출 수를 잘못 세던 결함의 회귀 테스트. 쓰는 스킬이 안 쓰는 것으로 보이거나 그 반대가 된다.

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { tempDir } from "../../../modules/testkit/temp.ts"
import { run, write } from "../tests/helpers.ts"

type Rec = Record<string, unknown>

const call = (skill: string, ts: string, id: string | undefined, extra: Rec = {}): Rec => ({
  type: "assistant",
  timestamp: ts,
  ...extra,
  message: { model: "m", content: [{ type: "tool_use", id, name: "Skill", input: { skill } }] },
})

const user = (content: unknown, ts: string, extra: Rec = {}): Rec => ({ type: "user", timestamp: ts, ...extra, message: { content } })

// 스킬마다 [calls, main, with_correction, with_interrupt, tool_errors, reinvoked, friction]
function usage(files: Record<string, Rec[]>, ...args: string[]) {
  const base = tempDir("hc-usage-")
  for (const [name, records] of Object.entries(files)) write(join(base, "projects", "-repo", `${name}.jsonl`), records.map((r) => `${JSON.stringify(r)}\n`).join(""))
  const done = run("extract_skill_usage", ["--projects", join(base, "projects"), "--out", join(base, "out"), ...args], { cwd: base })
  assert.equal(done.code, 0, done.stderr)
  const rows = done.stdout.split("\n").slice(2).filter(Boolean)
  const sessions = readFileSync(join(base, "out", "sessions.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { session: string; skills: string[] })
  return { counts: Object.fromEntries(rows.map((row) => [row.split("\t")[0], row.split("\t").slice(1).map(Number)])), sessions }
}

test("--since 의 월일을 한 자리로 적어도 그날 이후의 호출을 센다", () => {
  const files = { a: [call("plan", "2026-12-04T23:59:59Z", "t0"), call("plan", "2026-12-20T00:00:00Z", "t1")] }
  assert.equal(usage(files, "--since", "2026-12-5").counts.plan?.[0], 1)
  assert.equal(usage(files, "--since", "2026-12-05").counts.plan?.[0], 1)
})

test("갈라 나온 세션 파일에 복사된 호출은 한 번만 세고, 세션이 쓴 스킬에는 남긴다", () => {
  const shared = [
    user("첫 요청", "2026-12-20T00:00:00Z", { uuid: "u0" }),
    call("plan", "2026-12-20T00:01:00Z", "t1", { uuid: "u1" }),
    user("<command-name>/spec</command-name>", "2026-12-20T00:02:00Z", { uuid: "u2" }),
  ]
  const { counts, sessions } = usage({ aaaa: shared, bbbb: [...shared, call("verify", "2026-12-20T00:03:00Z", "t2", { uuid: "u3" })] })
  assert.equal(counts.plan[0], 1)
  assert.equal(counts.spec[0], 1)
  assert.equal(counts.verify[0], 1)
  assert.deepEqual(
    sessions.map((s) => s.skills).sort((a, b) => a.length - b.length),
    [
      ["plan", "spec"],
      ["plan", "spec", "verify"],
    ],
  )
})

test("갈라 나온 파일을 먼저 읽어도 정정과 중단이 있던 쪽의 신호를 남긴다", () => {
  const shared = [call("plan", "2026-12-20T00:01:00Z", "t1")]
  const original = [...shared, user("틀렸어, 다시 해", "2026-12-20T00:02:00Z"), user("[Request interrupted by user]", "2026-12-20T00:03:00Z")]
  const fork = [...shared, user("고마워", "2026-12-20T00:02:00Z")]
  for (const files of [
    { aaaa: original, bbbb: fork },
    { aaaa: fork, bbbb: original },
  ])
    assert.deepEqual(usage(files).counts.plan, [1, 1, 1, 1, 0, 0, 6])
})

test("같은 호출이 하위 에이전트 기록에도 있으면 주 세션의 호출로 센다", () => {
  const shared = [call("plan", "2026-12-20T00:01:00Z", "t1")]
  const copied = [...shared, user("[Request interrupted by user]", "2026-12-20T00:03:00Z")]
  assert.deepEqual(usage({ main1: shared, "main1/subagents/agent-x": copied }).counts.plan, [1, 1, 0, 1, 0, 0, 3])
})

test("한 파일에 두 번 실린 슬래시 명령 레코드는 한 번만 센다", () => {
  const slash = user("<command-name>/plan</command-name>", "2026-12-20T00:00:00Z", { uuid: "u1" })
  assert.deepEqual(usage({ a: [slash, slash] }).counts.plan, [1, 1, 0, 0, 0, 0, 0])
})

test("id 가 없는 Skill 호출도 모두 센다", () => {
  const files = { a: [call("plan", "2026-12-20T00:00:00Z", undefined), call("spec", "2026-12-20T00:01:00Z", undefined)] }
  const { counts } = usage(files)
  assert.equal(counts.plan?.[0], 1)
  assert.equal(counts.spec?.[0], 1)
})

test("글 가운데 인용한 명령 표시는 호출이 아니라 사람의 발화다", () => {
  const quoted = "이 기록을 다시 설명해 줘.\n```\n<command-name>/fos-skills:plan</command-name>\n```"
  const { counts, sessions } = usage({ a: [call("spec", "2026-12-20T00:00:00Z", "t1"), user(quoted, "2026-12-20T00:01:00Z")] })
  assert.equal(counts.plan, undefined)
  assert.equal(counts.spec[2], 1)
  assert.equal(sessions.length, 1)
})

test("명령 메시지나 다른 글 조각이 앞에 오는 슬래시 명령은 센다", () => {
  const command = "<command-message>plan</command-message>\n<command-name>/fos-skills:plan</command-name>\n<command-args>x</command-args>"
  const blocks = [
    { type: "text", text: "<system-reminder>안내</system-reminder>" },
    { type: "text", text: command },
  ]
  assert.equal(usage({ a: [user(command, "2026-12-20T00:00:00Z", { uuid: "u1" }), user(blocks, "2026-12-20T00:01:00Z", { uuid: "u2" })] }).counts.plan[0], 2)
})

test("갈라 나온 세션에서 부른 스킬의 표본 id 로 그 세션의 파일을 연다", () => {
  const base = tempDir("hc-usage-")
  const projects = join(base, "projects")
  // 갈라 나온 파일은 앞 세션의 기록을 sessionId 까지 그대로 복사해 담는다
  const shared = [user("첫 요청", "2026-12-20T00:00:00Z", { sessionId: "aaaaaaaa-1" })]
  const own = [call("plan", "2026-12-20T00:01:00Z", "t1", { sessionId: "bbbbbbbb-2" }), user("틀렸어, 갈라진 쪽의 말", "2026-12-20T00:02:00Z", { sessionId: "bbbbbbbb-2" })]
  // 하위 에이전트의 표본은 그것을 띄운 주 세션을 연다
  const agent = [call("spec", "2026-12-20T00:03:00Z", "t2", { sessionId: "aaaaaaaa-1" })]
  const files = { "aaaaaaaa-1": [...shared, user("앞 세션의 말", "2026-12-20T00:01:30Z")], "bbbbbbbb-2": [...shared, ...own], "bbbbbbbb-2/subagents/deep/agent-x": agent }
  for (const [name, records] of Object.entries(files)) write(join(projects, "-repo", `${name}.jsonl`), records.map((r) => `${JSON.stringify(r)}\n`).join(""))

  const samples = run("extract_skill_usage", ["--projects", projects, "--samples", "5"], { cwd: base }).stdout
  for (const skill of ["plan", "spec"]) {
    const id = new RegExp(`^(\\S+)\\t\\S+\\t${skill}\\t`, "m").exec(samples)?.[1] ?? ""
    const out = join(base, `${skill}.txt`)
    const done = run("render_session", [id, "--projects", projects, "--out", out], { cwd: base })
    assert.equal(done.code, 0, done.stderr)
    assert.ok(readFileSync(out, "utf8").includes("갈라진 쪽의 말"), `${skill}: ${id}`)
  }
})
