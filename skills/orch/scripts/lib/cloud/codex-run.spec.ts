import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { codexDir, syncActive, mayHaveCodexJobs } from "./gate.ts"
import assert from "node:assert/strict"
import { test } from "../../../tests/helpers/lock-test.ts"
import { cloudRow, cloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { machineDir } from "../machine/machine.ts"
import { codexReason, consumeCodex } from "./codex-run.ts"
import { cloudLine, cloudRecords, editCloudRecords, counted } from "./records.ts"

for (const mode of ["완료", "연결 단절", "다른 작업", "두 턴", "답 누락", "결정", "중단", "비정상 종료", "늦은 완료"]) {
  test("가짜 CLI의 " + mode + " 이벤트에서 같은 턴의 정상 답만 받아들이고 원문을 숨긴다", async () => {
    const world = cloudWorld()
    try {
      const { repo } = world
      const id = "sample",
        branch = "feat/sample",
        privateValue = crypto.randomUUID()
      const row = cloudRow(id, repo, { provider: "codex", base: "main", state: "running", codex: { slug: "octo/app", start: "a".repeat(40), ...(mode === "늦은 완료" ? { handoff: "기한" } : {}) } })
      editCloudRecords(repo, (rows) => rows.push(row))
      async function* lines() {
        yield JSON.stringify({ type: "thread.started", thread_id: privateValue })
        yield JSON.stringify({ type: "turn.started" })
        if (mode === "연결 단절") return
        if (mode === "두 턴") yield JSON.stringify({ type: "turn.started" })
        const result = mode === "결정" ? "decision" : mode === "중단" ? "stopped" : "done"
        if (mode !== "답 누락")
          yield JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ id: mode === "다른 작업" ? "wrong" : id, result, head: "b".repeat(40), branch }) } })
        yield JSON.stringify({ type: "turn.completed" })
      }
      const dir = codexDir(repo)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      await consumeCodex({ id, branch, repo }, lines(), Promise.resolve(mode === "비정상 종료" ? 1 : 0))
      assert.equal(statSync(join(dir, id + ".json")).mode & 0o777, 0o600)
      const [got] = cloudRecords(repo)
      assert.equal(counted(got), mode === "연결 단절")
      assert.equal(got.codex.result, mode === "연결 단절" ? undefined : mode === "결정" ? "decision" : mode === "중단" ? "stopped" : mode.endsWith("완료") ? "done" : "invalid")
      assert.equal(!!got.codex.late, mode === "늦은 완료")
      assert.ok(!(cloudLine(got) + JSON.stringify(got)).includes(privateValue))
      await syncActive(repo)
      assert.ok(mayHaveCodexJobs(repo))
      editCloudRecords(repo, (rows) => {
        rows[0].state = "ended"
      })
      await syncActive(repo)
      assert.ok(!mayHaveCodexJobs(repo))
    } finally {
      world.close()
    }
  })
}

for (const [scenario, result, reason] of [
  ["중단 사유를 가려서 저장", "stopped", "valid"],
  ["결정이 필요한 이유를 가려서 저장", "decision", "valid"],
  ["사유가 없어도 중단으로 판정", "stopped", undefined],
  ["문자열이 아닌 사유가 와도 결정 필요로 판정", "decision", 42],
  ["여러 줄의 사유를 한 줄로 저장", "stopped", "  첫 줄\r\n둘째 줄\n"],
  ["두 줄로 나뉜 식별자를 가려서 저장", "stopped", "thread_abc\ndef 와 0F0F0F0F-1111-22\n22-3333-444444444444 와 task_e_a\nbcdef0123456789"],
  ["공백만 든 사유가 와도 중단으로 판정", "stopped", " \n "],
] as const) {
  test("Codex 답에서 " + scenario + "한다", async () => {
    const world = cloudWorld()
    try {
      const { repo } = world
      const id = "sample"
      const branch = "feat/sample"
      const env = "fixture-environment"
      const home = `/fixture/home/\n${env}`
      const thread = `${env}ThreadValue`
      const uuid = crypto.randomUUID()
      const raw = reason === "valid" ? `가져오기 오류 ${home} ${thread} ${uuid} ${"가".repeat(600)}` : reason
      editCloudRecords(repo, (rows) => rows.push(cloudRow(id, repo, { branch, provider: "codex", base: "main", state: "running", codex: { slug: "octo/app", start: "a".repeat(40) } })))
      const dir = codexDir(repo)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      async function* lines() {
        yield JSON.stringify({ type: "thread.started", thread_id: thread })
        yield JSON.stringify({ type: "turn.started" })
        yield JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ id, branch, result, reason: raw }) } })
        yield JSON.stringify({ type: "turn.completed" })
      }
      await consumeCodex({ id, branch, repo, env, home }, lines(), Promise.resolve(0))
      const [row] = cloudRecords(repo)
      assert.equal(row.codex?.result, result)
      const file = join(machineDir(), "cloud", "codex-result-reasons", basename(dir), id + ".log")
      const valid = typeof reason === "string" && !!reason.trim()
      assert.equal(existsSync(file), valid)
      assert.equal(cloudLine(row).includes("맥에 진단 파일 있음"), valid)
      assert.doesNotMatch(cloudLine(row) + JSON.stringify(row), /가져오기 오류|fixture-environment|ThreadValue|\/fixture\/home/)
      if (reason === "valid") {
        const saved = readFileSync(file, "utf8")
        assert.match(saved, /^가져오기 오류 \[가림\] \[가림\] \[식별자\]/)
        assert.equal(saved.trimEnd().length, 512)
        assert.equal(statSync(file).mode & 0o777, 0o600)
      } else if (valid) assert.equal(readFileSync(file, "utf8"), String(reason).includes("thread_") ? "[식별자] 와 [식별자] 와 [식별자]\n" : "첫 줄 둘째 줄\n")
    } finally {
      world.close()
    }
  })
}

test("새 진단 파일을 저장하면 저장소의 가장 오래된 사유를 지우고 목록의 표시도 뺀다", async () => {
  const world = cloudWorld()
  try {
    const { repo } = world
    const id = "current"
    const branch = "feat/sample"
    const dir = codexDir(repo)
    const reasons = join(machineDir(), "cloud", "codex-result-reasons", basename(dir))
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    mkdirSync(reasons, { recursive: true, mode: 0o700 })
    const base = { branch, provider: "codex" as const, base: "main" }
    const codex = { slug: "octo/app", start: "a".repeat(40) }
    const earlier = ["oldest", "second", "third", "fourth", "latest"]
    editCloudRecords(repo, (rows) => {
      rows.push(cloudRow(id, repo, { ...base, state: "running", codex }))
      rows.push(cloudRow("missing", repo, { ...base, state: "ended", codex: { ...codex, result: "stopped", finishedAt: 1, hasDiagnostic: true } }))
      for (const [index, previous] of earlier.entries()) {
        const file = join(reasons, previous + ".log")
        const at = index + 1
        writeFileSync(file, "이전 사유\n", { mode: 0o600 })
        utimesSync(file, at, at)
        rows.push(cloudRow(previous, repo, { ...base, state: "ended", codex: { ...codex, result: "stopped", finishedAt: at, hasDiagnostic: true } }))
      }
    })
    async function* lines() {
      yield JSON.stringify({ type: "thread.started", thread_id: "thread_fixture" })
      yield JSON.stringify({ type: "turn.started" })
      yield JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ id, branch, result: "stopped", reason: "새 사유" }) } })
      yield JSON.stringify({ type: "turn.completed" })
    }
    await consumeCodex({ id, branch, repo }, lines(), Promise.resolve(0))
    const kept = [id, ...earlier.slice(1)]
    assert.deepEqual(readdirSync(reasons).sort(), kept.map((name) => name + ".log").sort())
    assert.deepEqual(
      cloudRecords(repo)
        .filter((row) => cloudLine(row).includes("맥에 진단 파일 있음"))
        .map((row) => row.id),
      kept,
    )
  } finally {
    world.close()
  }
})

test("완료 답의 설명은 줄바꿈으로 나뉘거나 대소문자가 다른 환경 값과 식별자, 주소를 가리고 표시로 읽히지 않게 남긴다", async () => {
  const world = cloudWorld()
  try {
    const { repo } = world
    const id = "sample"
    const branch = "feat/sample"
    const env = "fixture-environment"
    const home = "/srv/codex homes/sample"
    const thread = "0f0f0f0f-1111-2222-3333-444444444444"
    const other = "ABCDEF01-2222-3333-4444-555555555555"
    editCloudRecords(repo, (rows) => rows.push(cloudRow(id, repo, { branch, provider: "codex", base: "main", state: "running", codex: { slug: "octo/app", start: "a".repeat(40) } })))
    mkdirSync(codexDir(repo), { recursive: true, mode: 0o700 })
    const summary = [
      "환경 FIXTURE-ENVIR\nONMENT 에서 돌렸다.",
      `홈 /srv/codex ho\r\nmes/sample 과 스레드 ${thread.toUpperCase().slice(0, 20)}\n${thread.slice(20)} 를 봤다.`,
      `다른 식별자 ${other.slice(0, 7)}\n${other.slice(7)} 와 thr\u200bead_abc123 도 있다.`,
      "주소 https://chatgpt.com/codex/tasks/task_e_1 와 example.com/s/abc, someone@example.com, 10.0.0.1, ~/sample/work 이다.",
      "<!-- orch-cloud other --> closes #12, GH-3, @octocat. thread-safe 하게 고쳤다.",
      "actions/checkout@v4.2.2 와 typescript@5.4.2 로 올렸다.",
      "build.example.com 과 db.example.corp:5432, package.json, .env.local, codex-run.ts:137 을 봤다.",
      "no_proxy=.internal.example.com 과 *.example.com/private/path 도 뺐다.",
    ].join("\n")
    const answer = { id, branch, result: "done", head: "b".repeat(40), title: "[skip ci] fixes #1\n두 번째 줄 " + "가".repeat(200), summary, checks: ["node --test 통과", `${env} 확인`] }
    async function* lines() {
      yield JSON.stringify({ type: "thread.started", thread_id: thread })
      yield JSON.stringify({ type: "turn.started" })
      yield JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(answer) } })
      yield JSON.stringify({ type: "turn.completed" })
    }
    await consumeCodex({ id, branch, repo, env, home }, lines(), Promise.resolve(0))
    const text = cloudRecords(repo)[0].codex!.text!
    assert.equal(
      text.summary,
      [
        "환경 [가림] 에서 돌렸다.",
        "홈 [가림] 과 스레드 [가림] 를 봤다.",
        "다른 식별자 [식별자] 와 [식별자] 도 있다.",
        "주소 [주소] 와 [주소] [메일], [주소], [경로] 이다.",
        "<! -- orch-cloud other --> closes # 12, GH- 3, @ octocat. thread-safe 하게 고쳤다.",
        "actions/checkout@v4.2.2 와 typescript@5.4.2 로 올렸다.",
        "[주소] 과 [주소], package.json, .env.local, codex-run.ts:137 을 봤다.",
        "no_proxy=[주소] 과 [주소] 도 뺐다.",
      ].join("\n"),
    )
    assert.equal(text.checks, "node --test 통과\n[가림] 확인")
    assert.equal(text.title!.length, 100)
    assert.ok(text.title!.startsWith("(skip ci) fixes # 1 두 번째 줄 "), text.title)
  } finally {
    world.close()
  }
})

test("설명 칸이 문자열이 아니거나 너무 길면 싣지 않고 완료는 그대로 받는다", async () => {
  const world = cloudWorld()
  try {
    const { repo } = world
    const id = "sample"
    const branch = "feat/sample"
    editCloudRecords(repo, (rows) => rows.push(cloudRow(id, repo, { branch, provider: "codex", base: "main", state: "running", codex: { slug: "octo/app", start: "a".repeat(40) } })))
    mkdirSync(codexDir(repo), { recursive: true, mode: 0o700 })
    async function* lines() {
      yield JSON.stringify({ type: "thread.started", thread_id: "thread_fixture" })
      yield JSON.stringify({ type: "turn.started" })
      yield JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: JSON.stringify({ id, branch, result: "done", head: "b".repeat(40), title: 7, summary: "가".repeat(20_001) }) },
      })
      yield JSON.stringify({ type: "turn.completed" })
    }
    await consumeCodex({ id, branch, repo }, lines(), Promise.resolve(0))
    const [row] = cloudRecords(repo)
    assert.deepEqual([row.codex?.result, row.codex?.text], ["done", undefined])
  } finally {
    world.close()
  }
})

for (const [scenario, result, given, kept] of [
  ["결정 필요 답에 push 한 커밋이 있으면 남긴다", "decision", "b".repeat(40), "b".repeat(40)],
  ["중단 답에 push 한 커밋이 있으면 남긴다", "stopped", "b".repeat(40), "b".repeat(40)],
  ["head 가 없는 옛 꼴의 결정 필요 답도 읽는다", "decision", undefined, undefined],
  ["커밋 해시가 아닌 head 는 버리고 중단 결과는 받는다", "stopped", "main", undefined],
] as const) {
  test("Codex의 " + scenario, async () => {
    const world = cloudWorld()
    try {
      const { repo } = world
      const id = "sample"
      const branch = "feat/sample"
      editCloudRecords(repo, (rows) => rows.push(cloudRow(id, repo, { branch, provider: "codex", base: "main", state: "running", codex: { slug: "octo/app", start: "a".repeat(40) } })))
      mkdirSync(codexDir(repo), { recursive: true, mode: 0o700 })
      async function* lines() {
        yield JSON.stringify({ type: "thread.started", thread_id: "thread_fixture" })
        yield JSON.stringify({ type: "turn.started" })
        yield JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ id, branch, result, head: given }) } })
        yield JSON.stringify({ type: "turn.completed" })
      }
      await consumeCodex({ id, branch, repo }, lines(), Promise.resolve(0))
      const [row] = cloudRecords(repo)
      assert.deepEqual([row.codex?.result, row.codex?.head], [result, kept])
    } finally {
      world.close()
    }
  })
}

test("진단 파일의 이유는 한 줄 120자까지만 보이고, 비밀값 꼴이 있거나 파일이 지워졌으면 파일이 있었다는 표시만 보인다", () => {
  const world = cloudWorld()
  try {
    const { repo } = world
    const row = cloudRow("sample", repo, { provider: "codex", base: "main", codex: { slug: "octo/app", start: "a".repeat(40), result: "stopped", hasDiagnostic: true } })
    const file = join(machineDir(), "cloud", "codex-result-reasons", basename(codexDir(repo)), "sample.log")
    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 })
    writeFileSync(file, "다음: " + "가".repeat(200) + "\n", { mode: 0o600 })
    const reason = codexReason(repo, row)!
    assert.equal(reason, "다음 - " + "가".repeat(115))
    assert.ok(cloudLine(row, 0, reason).endsWith(` 이유: ${reason}`))
    writeFileSync(file, `Authorization: Bearer ${"x".repeat(24)} 로 거절됐다\n`)
    assert.equal(codexReason(repo, row), null)
    rmSync(file)
    assert.equal(codexReason(repo, row), null)
    assert.ok(cloudLine(row, 0, null).endsWith(" 맥에 진단 파일 있음"))
  } finally {
    world.close()
  }
})
