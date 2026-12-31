import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { test } from "../../../../tests/helpers/repo-path-test.ts"
import { repoGit } from "../../../../tests/helpers/repo-git.ts"
import { confirmation } from "../../../../../../modules/work-board/approval/confirmation.ts"
import { applyAdd, emptyFile } from "../../../core/approvals.ts"
import { previewSha, readApprovals, updateApprovals } from "../../board/approvals.ts"
import { withRun } from "../../proc.ts"
import { archivePreview } from "../preview/archive.ts"
import { runtimeAccess } from "../runtime-source.ts"
import { runtimeRepos } from "../runtime-repos.ts"
import { runtimeApprovals } from "./runtime.ts"

const approve = { id: "demo", version: 1, action: "approve" as const, note: null, click: "first" }
const revise = { ...approve, action: "revise" as const, note: "제목 수정", click: "other" }

async function fixture(t: TestContext, kind: "post" | "real" = "post", body = "원문") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "runtime-approval-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of [".git", ".orch/state", ".orch/previews/demo"]) mkdirSync(join(root, dir), { recursive: true })
  const path = join(root, ".orch/previews/demo/body.md")
  writeFileSync(path, body)
  const real = kind === "real" ? { target: "격리", change: "수정", rollback: "복원" } : null
  const { file } = applyAdd(
    emptyFile(),
    { kind, real, id: "demo", title: "제목", run: "R", terminal: "author", preview: { path, sha256: previewSha(path)! }, item: null, step: null, command: null, then: null },
    new Date(),
  )
  writeFileSync(join(root, ".orch/state/approvals.json"), JSON.stringify(file))
  const access = runtimeAccess(root)
  const env = { locked: false, runs: ["R"], allowed: true, sends: 0, now: 0, response: "ok", visible: true, trusted: true }
  const inspect = () => ({
    locked: (env.locked ||= existsSync(join(root, ".orch/state/approvals.json.lock"))),
    ok: true as const,
    repos: [{ root, label: "저장소", runs: env.runs, access: env.allowed ? access : null }],
  })
  const repos = runtimeRepos(async () => inspect())
  const list = await repos.list()
  assert.ok(list.ok)
  const { key, version } = list.repos[0]
  const ref = { key, version }
  const window = () =>
    runtimeApprovals(
      repos,
      () => env.trusted,
      inspect,
      () => env.now,
    )
  const messages: unknown[] = []
  const sandbox = (work: () => Promise<void>) =>
    withRun(
      repoGit((args) => {
        const ok = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false })
        if (args.includes("inbox")) return ok({ messages: env.visible ? messages : [] })
        assert.ok(args.includes("send"), args.join(" "))
        env.sends++
        const arg = (key: string) => args[args.indexOf(key) + 1]
        assert.equal(arg("--to"), "run:R")
        if (env.response === "reject") return { ...ok({}), stdout: JSON.stringify({ ok: false, error: { code: "rejected" } }) }
        messages.push({ id: "m", subject: arg("--subject"), type: arg("--type"), from_handle: "human", to_handle: arg("--to"), payload: arg("--payload") })
        if (env.response === "lost") return { code: 1, stdout: "", stderr: "", timedOut: true }
        return ok({ message: { id: "m" } })
      }),
      work,
    )
  return { root, ref, window, env, sandbox, path, entry: () => readApprovals(root).entries[0] }
}

test("승인과 수정이 겹쳐도 두 창이 첫 답을 다시 읽고 신호는 한 번만 보낸다", async (t) => {
  const { ref, window, env, sandbox, entry } = await fixture(t)
  await sandbox(async () => {
    const results = await Promise.all([window().press(ref, revise), window().press(ref, approve)])
    assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results))
    assert.equal(env.sends, 1)
    for (const result of results) assert.deepEqual(result.card, { state: entry().state, note: entry().note, delivery: "confirmed" })
  })
})

test("운영 변경은 같은 창에서 10초 안에 따로 누른 두 클릭만 인정한다", async (t) => {
  const { ref, window, env, sandbox } = await fixture(t, "real")
  await sandbox(async () => {
    const a = window()
    const b = window()
    const click = (id: string) => a.press(ref, { ...approve, click: id })
    assert.equal((await click("1")).confirm, true)
    env.now = 9000
    assert.equal((await click("1")).ok, false)
    assert.equal((await b.press(ref, approve)).confirm, true)
    env.now = 10000
    assert.equal((await click("2")).confirm, true)
    a.reset()
    assert.equal((await click("3")).confirm, true)
    assert.equal((await click("1")).ok, false)
    assert.equal(env.sends, 0)
    env.now += 9999
    assert.equal((await click("4")).ok, true)
    assert.equal(env.sends, 1)
  })
})

test("저장소나 카드 버전이 바뀌면 이전 클릭을 이어 쓰지 않는다", () => {
  const c = confirmation()
  for (const [i, card] of ["A1", "B1", "A1", "A2"].entries()) assert.equal(c.press(card, i, true), "confirm")
})

test("승인 경로와 권한, 원래 반장을 확인하지 못하면 기록하지 않는다", async (t) => {
  const { ref, window, env, sandbox, entry } = await fixture(t)
  await sandbox(async () => {
    const api = window()
    const late = api.press(ref, approve)
    api.reset()
    assert.equal((await late).ok, false)
    assert.equal((await api.press(ref, { ...approve, run: "지정" })).ok, false)
    env.trusted = false
    assert.equal((await api.press(ref, approve)).ok, false)
    env.trusted = true
    env.allowed = false
    assert.equal((await api.press(ref, { ...approve, click: "denied" })).ok, false)
    env.allowed = true
    env.runs = ["new"]
    assert.equal((await api.press(ref, { ...approve, click: "other" })).ok, false)

    assert.equal(entry().state, "open")
    assert.equal(env.sends, 0)
  })
})

test("응답과 메일함 조회가 모두 끊겨도 다른 답을 막고 재연결 뒤 같은 신호를 찾는다", async (t) => {
  const { ref, window, env, sandbox, entry } = await fixture(t)
  await sandbox(async () => {
    env.response = "lost"
    env.visible = false
    const result = await window().press(ref, approve)
    assert.equal(result.ok, false)
    assert.equal(result.card?.delivery, "pending")
    assert.equal((await window().press(ref, revise)).ok, false)
    env.visible = true
    assert.deepEqual((await window().read(ref, approve)).data, { state: "approved", note: null, delivery: "confirmed" })
    assert.equal(entry().state, "approved")
    assert.equal(env.sends, 1)
  })
})

test("발송 거절이 확실할 때만 다시 열고 수정 신호 응답을 잃으면 메일함으로 확인한다", async (t) => {
  const { ref, window, env, sandbox, entry } = await fixture(t)
  await sandbox(async () => {
    env.response = "reject"
    assert.equal((await window().press(ref, approve)).ok, false)
    assert.equal(entry().state, "open")
    env.response = "lost"
    assert.equal((await window().press(ref, revise)).ok, true)
    assert.equal(entry().state, "revise")
  })
})

for (const changed of [true, false]) {
  test(changed ? "해시가 달라진 원문은 승인하지 않는다" : "변경 전만 있는 시안은 승인을 막고 수정 요청은 보낸다", async (t) => {
    const { ref, window, env, sandbox, path, entry } = await fixture(t, "post", "# 변경 전\n글")
    await sandbox(async () => {
      if (changed) writeFileSync(path, "바뀐 글")
      const api = window()
      const result = await api.press(ref, approve)
      assert.match(result.reason, changed ? /보관/ : /전후/)
      assert.equal(entry().state, "open")
      assert.equal(env.sends, 0)
      assert.equal((await api.press(ref, revise)).ok, true)
    })
  })
}

test("저장소 조회 중 재접속해도 취소된 클릭 번호로 운영 변경을 확정할 수 없다", async (t) => {
  const { ref, window, env, sandbox, entry } = await fixture(t, "real")
  await sandbox(async () => {
    const api = window()
    const late = api.press(ref, approve)
    api.reset()
    assert.equal((await late).ok, false)
    assert.equal((await api.press(ref, { ...approve, click: "new" })).confirm, true)
    assert.equal((await api.press(ref, approve)).ok, false)
    assert.equal(entry().state, "open")
    assert.equal(env.sends, 0)
    assert.equal((await api.press(ref, { ...approve, click: "next" })).ok, true)
  })
})

test("발송 영수증이 먼저 오면 수신 확인을 기다리고 재조회로 도착을 확인한다", async (t) => {
  const { ref, window, env, sandbox } = await fixture(t)
  await sandbox(async () => {
    const api = window()
    env.visible = false
    const result = await api.press(ref, approve)
    assert.equal(result.ok, true)
    assert.equal(result.messageId, "m")
    assert.equal(result.card?.delivery, "pending")
    env.visible = true
    assert.equal((await api.read(ref, approve)).data?.delivery, "confirmed")
    assert.equal(env.sends, 1)
  })
})

test("수정본이 올라온 뒤에도 이전 버전의 답과 도착 여부를 읽고 예전 버튼은 거절한다", async (t) => {
  const { ref, window, env, sandbox, root } = await fixture(t)
  await sandbox(async () => {
    assert.equal((await window().press(ref, revise)).ok, true)
    updateApprovals(root, (file, now) => {
      const { id, kind, title, run, terminal, preview, item, step, command, then, real } = file.entries[0]
      return { file: applyAdd(file, { id, kind, title, run, terminal, preview, item, step, command, then, real }, now).file, result: null }
    })
    const answer = await window().read(ref, revise)
    assert.equal(answer.data?.state, "revise")
    assert.equal(answer.data?.delivery, "confirmed")
    assert.equal((await window().press(ref, approve)).ok, false)
    assert.equal(env.sends, 1)
  })
})

test("승인 기록을 잠근 동안 전체 저장소와 반장 목록을 조회하지 않는다", async (t) => {
  const { ref, window, env, sandbox } = await fixture(t)
  await sandbox(async () => {
    assert.equal((await window().press(ref, approve)).ok, true)
    assert.equal(env.locked, false)
  })
})

test("버전별 사본이 온전해도 실행에 쓸 원문이 달라지면 승인하지 않는다", async (t) => {
  const { root, ref, window, env, sandbox, path, entry } = await fixture(t)
  await sandbox(async () => {
    updateApprovals(root, (file) => {
      archivePreview(root, file.entries[0], file)
      return { file: { ...file }, result: null }
    })
    writeFileSync(path, "변경")
    assert.equal((await window().press(ref, approve)).ok, false)
    assert.equal(entry().state, "open")
    assert.equal(env.sends, 0)
  })
})

test("이름을 바꾼 저장소의 옛 루트가 같은 저장소를 가리키면 등록 때처럼 원문을 검사한다", async (t) => {
  const { root, ref, window, env, sandbox, path } = await fixture(t)
  const old = root + "-old"
  symlinkSync(root, old, "dir")
  t.after(() => rmSync(old, { force: true }))
  await sandbox(async () => {
    updateApprovals(root, (file) => {
      const entry = file.entries[0]
      entry.preview!.path = path.replace(root, old)
      archivePreview(root, entry, file)
      return { file: { ...file }, result: null }
    })
    const result = await window().press(ref, approve)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(env.sends, 1)
  })
})
