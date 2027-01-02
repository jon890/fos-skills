import { panelApprovals } from "./panel.ts"
import { executeDecision, collectPanel, panelView } from "../runtime-thread.ts"
import type { Proof } from "../../../../../../modules/work-board/panel.ts"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { test } from "../../../../tests/helpers/repo-path-test.ts"
import { repoGit } from "../../../../tests/helpers/repo-git.ts"
import { confirmation } from "../../../../../../modules/work-board/approval/confirmation.ts"
import { applyAdd, emptyFile } from "../../../core/approvals.ts"
import { previewSha, readApprovals, readSignal, readPressSignal, updateApprovals } from "../../board/approvals.ts"
import { withRun } from "../../proc.ts"
import { FOLDER_DAYS, PREVIEW_GRACE_MS, previewCandidates } from "../../cleanup/folder-retention.ts"
import { readPreview } from "../preview/read.ts"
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
  const messages: Record<string, unknown>[] = []
  const limits: number[] = []
  const sandbox = (work: () => Promise<void>) =>
    withRun(
      repoGit((args) => {
        const ok = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false })
        if (args.includes("inbox")) {
          const limit = Number(args[args.indexOf("--limit") + 1])
          limits.push(limit)
          if (env.response === "offline") return { code: 1, stdout: "", stderr: "", timedOut: true }
          return ok({ messages: env.visible ? messages.slice(0, limit) : [] })
        }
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
  return { root, ref, repos, inspect, window, env, sandbox, messages, limits, path, entry: () => readApprovals(root).entries[0] }
}

test("최신 승인과 322번째로 밀린 승인 모두 같은 신호로 확인하고 다시 보내지 않는다", async (t) => {
  const { root, ref, window, env, sandbox, entry, messages, limits } = await fixture(t)
  await sandbox(async () => {
    const api = window()
    assert.equal((await api.press(ref, approve)).card?.delivery, "confirmed")
    assert.deepEqual(limits, [200])
    const before = entry()
    messages.unshift(...Array.from({ length: 321 }, (_, i) => ({ id: "other" + i })))
    const result = await collectPanel({ root, runs: ["R"] }, "results")
    assert.equal(result.history[0].pendingDelivery, false)
    assert.equal(result.history[0].detail, "전달 확인")
    assert.deepEqual(limits, [200, 200, 1000])
    assert.equal((await api.read(ref, approve)).data?.delivery, "confirmed")
    assert.deepEqual(readSignal(before), { found: true, sender: "human" })
    assert.deepEqual(readSignal({ ...before, press: { ...before.press!, origin: "person" } }), { found: true, sender: "human" })
    assert.equal(readPressSignal(before, "other"), null)
    assert.deepEqual(entry(), before)
    assert.equal(env.sends, 1)
  })
})

test("오래된 신호의 수신처나 누름 번호가 다르거나 미전달 또는 조회 실패면 전달과 실행을 확인하지 않는다", async (t) => {
  const { root, ref, window, env, sandbox, entry, messages, limits } = await fixture(t)
  await sandbox(async () => {
    const api = window()
    await api.press(ref, approve)
    const [signal] = messages
    messages.length = 0
    messages.push(...Array.from({ length: 321 }, (_, i) => ({ id: "other" + i })))
    messages.push({ ...signal, to_handle: "run:other" }, { ...signal, payload: { ...JSON.parse(String(signal.payload)), nonce: "other" } })
    const result = await collectPanel({ root, runs: ["R"] }, "results")
    assert.equal(result.history[0].pendingDelivery, true)
    assert.deepEqual(readSignal(entry()), { found: false })
    env.visible = false
    assert.equal((await api.read(ref, approve)).data?.delivery, "pending")
    env.visible = true
    messages.unshift(signal)
    env.response = "offline"
    limits.length = 0
    assert.equal((await api.read(ref, approve)).data?.delivery, "pending")
    assert.deepEqual(readSignal(entry()), { found: false })
    assert.deepEqual(limits, [200, 200])
    assert.equal(env.sends, 1)
  })
})

test("사용하거나 취소하거나 교체한 승인은 수신함을 조회하지 않고 결과에만 남긴다", async (t) => {
  const { root, ref, window, sandbox, limits } = await fixture(t)
  await sandbox(async () => {
    const api = window()
    await api.press(ref, approve)
    limits.length = 0
    for (const state of ["used", "cancelled", "replaced"] as const) {
      updateApprovals(root, (file) => ({ file: { ...file, entries: [{ ...file.entries[0], state }] }, result: null }))
      const result = await collectPanel({ root, runs: ["R"] }, "results")
      assert.equal(result.history[0].pendingDelivery, false)
      assert.doesNotMatch(result.history[0].detail ?? "", /전달/)
      assert.deepEqual((await api.read(ref, approve)).data, { state, note: null, delivery: null })
    }
    assert.deepEqual(limits, [])
  })
})

test("거절 신호는 반장이 처리한 뒤에만 전달 확인을 멈춘다", async (t) => {
  const { root, ref, window, sandbox, limits, env } = await fixture(t)
  await sandbox(async () => {
    const api = window()
    await api.press(ref, { ...approve, action: "decline" })
    env.visible = false
    assert.equal((await api.read(ref, approve)).data?.delivery, "pending")
    updateApprovals(root, (file, now) => ({ file: { ...file, entries: [{ ...file.entries[0], declineHandledAt: now.toISOString() }] }, result: null }))
    limits.length = 0
    assert.equal((await api.read(ref, approve)).data?.delivery, null)
    assert.deepEqual(limits, [])
  })
})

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

for (const replace of [false, true]) {
  test(replace ? "저장소 이름 변경 전 사본을 수정본과 비교하고 승인한다" : "저장소 이름 변경 전 열린 카드와 원문을 정리에서 보호하고 새 목록에서 승인한다", async (t) => {
    const { root, sandbox, path, env } = await fixture(t)
    const moved = root + "-moved"
    t.after(() => rmSync(moved, { recursive: true, force: true }))
    await sandbox(async () => {
      updateApprovals(root, (file) => {
        const entry = file.entries[0]
        entry.id = "separate"
        archivePreview(root, entry, file)
        return { file: { ...file }, result: null }
      })
      renameSync(root, moved)
      symlinkSync(moved, root, "dir")
      const host = { now: Date.now() + (FOLDER_DAYS + 2) * 86400000, graceMs: PREVIEW_GRACE_MS, folderDays: FOLDER_DAYS }
      const candidates = previewCandidates(join(moved, ".orch/previews"), readApprovals(moved).entries, new Map(), new Set(), host).candidates
      assert.deepEqual(candidates, [])
      const inspect = () => ({ ok: true as const, repos: [{ root: moved, label: "변경", runs: ["R"], access: runtimeAccess(moved) }] })
      const repos = runtimeRepos(async () => inspect())
      const list = await repos.list()
      assert.ok(list.ok)
      const { key, version } = list.repos[0]
      if (replace) {
        const nextPath = path.replace(root, moved)
        writeFileSync(nextPath, "수정")
        updateApprovals(moved, (file, now) => {
          const { id, kind, title, run, terminal, item, step, command, then, real } = file.entries[0]
          const added = applyAdd(file, { id, kind, title, run, terminal, item, step, command, then, real, replace: true, preview: { path: nextPath, sha256: previewSha(nextPath)! } }, now)
          assert.ok("entry" in added)
          archivePreview(moved, added.entry, added.file)
          return { file: added.file, result: null }
        })
        assert.deepEqual(readPreview(moved, "separate", 2), { canApprove: true, kind: "revision", before: "원문", after: "수정" })
      } else {
        assert.deepEqual(readPreview(moved, "separate", 1), { canApprove: true, kind: "new", after: "원문" })
      }
      const api = runtimeApprovals(repos, () => true, inspect)
      const result = await api.press({ key, version }, { ...approve, id: "separate", version: replace ? 2 : 1 })
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(env.sends, 1)
    })
  })
}

test("패널 전용 확인값을 한 번만 받고 새 스레드에서도 같은 창이 연속으로 누른 운영 변경만 승인한다", async (t) => {
  const { ref, repos, inspect, env, sandbox, entry } = await fixture(t, "real")
  await sandbox(async () => {
    const proofs = new Map<string, Proof>()
    const api = panelApprovals(
      repos,
      (panel, proof) => proofs.set(panel, proof),
      (target, input, at, first) => executeDecision(target, input, at, first, inspect),
      () => env.now,
    )
    const click = async (panel: string, id: string, first: string | null) => {
      assert.ok(api.prepare(panel, { ...approve, repo: ref, click: id, first }))
      const proof = proofs.get(panel)!
      assert.equal((await api.press("other", proof)).ok, false)
      const result = await api.press(panel, proof)
      assert.equal((await api.press(panel, proof)).ok, false)
      return result
    }
    assert.equal((await click("a", "1", null)).confirm, true)
    assert.equal((await click("a", "1", "1")).ok, false)
    assert.equal((await click("b", "2", "1")).confirm, true)
    env.now = 10000
    assert.equal((await click("a", "3", "1")).confirm, true)
    assert.equal((await click("a", "4", null)).confirm, true)
    assert.equal(env.sends, 0)
    env.now += 9999
    assert.equal((await click("a", "5", "4")).ok, true)
    assert.equal((await click("b", "6", "2")).ok, false)
    assert.equal(entry().state, "approved")
    assert.equal(env.sends, 1)
  })
})

test("승인 카드의 게시 주소와 명령 인자를 생략하지 않고 제어 문자가 섞이면 승인을 막는다", async (t) => {
  const { root, entry, window, ref, env, sandbox } = await fixture(t)
  const original = entry()
  const file = join(root, ".orch/state/approvals.json")
  const show = async (title: string) => {
    const card = { ...original, title, then: "deploy /live", thenRun: ["deploy", "/live"], links: ["https://example.org/post/42"] }
    writeFileSync(file, JSON.stringify({ seq: 1, entries: [card] }))
    return withRun(
      repoGit(() => ({ code: 1, stdout: "", stderr: "", timedOut: false })),
      async () => {
        const view = await panelView({ root, runs: ["R"] }, Date.now(), { enabled: false, running: false, prs: {}, error: null })
        return view.attention[0]
      },
    )
  }
  const row = await show("공개 /live")
  assert.equal(row.title, "공개 /live")
  assert.match(row.detail!, /deploy \/live/)
  assert.match(row.detail!, /https:\/\/example.org\/post\/42/)
  assert.equal(row.approval?.refusal, undefined)
  const unsafe = await show("공지\u202e제목")
  assert.ok(unsafe.approval?.refusal)
  await sandbox(async () => {
    assert.equal((await window().press(ref, approve)).ok, false)
    assert.equal(env.sends, 0)
  })
})

test("공유 보드 소유자도 선택한 메인과 작업에 속한 승인 결과만 읽는다", async (t) => {
  const { root, entry } = await fixture(t)
  const base = { ...entry(), state: "revise", closedAt: new Date().toISOString() }
  const entries = [
    { ...base, note: "내 수정" },
    { ...base, version: 2, run: "other", note: "다른 저장소 수정" },
    { ...base, version: 3, item: "gone", note: "빠진 항목 수정" },
  ]
  writeFileSync(join(root, ".orch/state/approvals.json"), JSON.stringify({ seq: 3, entries }))
  await withRun(
    repoGit(() => ({ code: 1, stdout: "", stderr: "", timedOut: false })),
    async () => {
      const read = async (runs: string[]) => JSON.stringify(await collectPanel({ root, runs }, "results"))
      const result = await read(["R"])
      assert.match(result, /내 수정/)
      assert.doesNotMatch(result, /다른 저장소 수정|빠진 항목 수정/)
      assert.doesNotMatch(await read([]), /수정/)
    },
  )
})

test("같은 보드와 메인을 쓰는 저장소라도 시안이 속한 곳에서만 카드와 결과를 읽고 결정한다", async (t) => {
  const { root, entry, ref, window, sandbox, env } = await fixture(t)
  const other = realpathSync(mkdtempSync(join(tmpdir(), "shared-board-")))
  t.after(() => rmSync(other, { recursive: true, force: true }))
  for (const dir of [".git", ".orch/previews/demo"]) mkdirSync(join(other, dir), { recursive: true })
  const board = join(root, ".orch/board.json")
  writeFileSync(board, JSON.stringify({ items: [] }))
  writeFileSync(join(other, ".orch/config.json"), JSON.stringify({ finish: { board } }))
  const path = join(other, ".orch/previews/demo/post.md")
  writeFileSync(path, "원래 저장소 글")
  const card = { ...entry(), title: "원래 저장소 제목", then: "deploy /live", links: ["https://example.org/private"], preview: { path, sha256: previewSha(path)! } }
  const file = join(root, ".orch/state/approvals.json")
  const save = (preview: typeof card.preview | null) =>
    writeFileSync(
      file,
      JSON.stringify({
        seq: 2,
        entries: [
          { ...card, preview, version: 1, state: "revise", note: "수정 비공개", closedAt: new Date().toISOString() },
          { ...card, preview, version: 2 },
        ],
      }),
    )
  const view = async (repo: string) =>
    withRun(
      repoGit(() => ({ code: 1, stdout: "", stderr: "", timedOut: false })),
      async () => {
        const target = { root: repo, runs: ["R"] }
        return JSON.stringify([await collectPanel(target, "results"), await panelView(target, Date.now(), { enabled: false, running: false, prs: {}, error: null })])
      },
    )
  save(card.preview)
  const local = await view(other)
  assert.match(local, /원래 저장소 글/)
  assert.match(local, /수정 비공개/)
  assert.doesNotMatch(await view(root), /원래 저장소|deploy|example.org|수정 비공개/)
  await sandbox(async () => {
    for (const preview of [card.preview, null]) {
      save(preview)
      assert.equal((await window().read(ref, { id: "demo", version: 2 })).data, null)
      for (const action of ["approve", "revise", "decline"] as const) {
        assert.equal((await window().press(ref, { ...revise, version: 2, action })).ok, false)
        assert.equal(readApprovals(root).entries[1].state, "open")
      }
    }
    assert.equal(env.sends, 0)
    save(card.preview)
    const access = runtimeAccess(other)
    const inspect = () => ({ ok: true as const, repos: [{ root: other, runs: ["R"], label: "원래", access }] })
    const repos = runtimeRepos(async () => inspect())
    const list = await repos.list()
    assert.ok(list.ok)
    const { key, version } = list.repos[0]
    for (const [action, state] of [
      ["approve", "approved"],
      ["revise", "revise"],
      ["decline", "declined"],
    ] as const) {
      save(card.preview)
      const result = await runtimeApprovals(repos, () => true, inspect).press({ key, version }, { ...revise, version: 2, action })
      assert.ok(result.ok, JSON.stringify(result))
      assert.equal(readApprovals(root).entries[1].state, state)
    }
    assert.equal(env.sends, 3)
  })
})

test("시안 없는 직접 실행 명령은 선택한 저장소의 작업과 메인이 맞을 때만 글로 보이고 어떤 결정도 받지 않는다", async (t) => {
  const { root, entry, ref, window, sandbox, env } = await fixture(t)
  const original = entry()
  const board = join(root, ".orch/board.json")
  writeFileSync(
    board,
    JSON.stringify({
      items: [
        { id: "here", title: "현재 작업", status: "doing" },
        { id: "other", title: "다른 작업", status: "doing", "feature-repo": root + "-other" },
      ],
    }),
  )
  const command = { ...original, kind: "command", preview: null, command: "git status", item: "here", then: "숨긴 후속", links: ["https://example.org/private"] }
  const entries = [
    command,
    { ...command, id: "other", version: 2, item: "other", command: "외부 명령" },
    { ...command, id: "unknown", version: 3, item: null, command: "불명 명령" },
    { ...command, id: "other-run", version: 4, run: "S", command: "다른 실행 명령" },
  ]
  writeFileSync(join(root, ".orch/state/approvals.json"), JSON.stringify({ seq: 4, entries }))
  const view = await withRun(
    repoGit(() => ({ code: 1, stdout: "", stderr: "", timedOut: false })),
    () => panelView({ root, runs: ["R"] }, Date.now(), { enabled: false, running: false, prs: {}, error: null }),
  )
  const row = view.attention.find((line) => line.detail === "git status")
  assert.ok(row)
  assert.equal(row.label, "직접 할 일")
  assert.equal(row.approval, undefined)
  assert.equal(row.card, undefined)
  assert.doesNotMatch(JSON.stringify(view), /외부 명령|불명 명령|다른 실행 명령|숨긴 후속|example.org/)
  await sandbox(async () => {
    for (const action of ["approve", "revise", "decline"] as const) assert.equal((await window().press(ref, { ...revise, action })).ok, false)
    assert.equal(env.sends, 0)
    assert.equal(entry().state, "open")
  })
})
