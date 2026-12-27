import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { codexDir, syncActive, mayHaveCodexJobs } from "./gate.ts"
import assert from "node:assert/strict"
import { test } from "../../../tests/helpers/lock-test.ts"
import { cloudRow, cloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { machineDir } from "../machine/machine.ts"
import { consumeCodex } from "./codex-run.ts"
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
      } else if (valid) assert.equal(readFileSync(file, "utf8"), "첫 줄 둘째 줄\n")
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
