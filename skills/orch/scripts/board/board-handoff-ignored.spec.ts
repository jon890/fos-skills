// `orch board ignore` 로 항목에서 제외한 PR 이 인계로 항목이 다른 맥에 가거나 돌아와도 제외된 채 남는지 본다. 준비 도구는 handoff-world.ts 에 있다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { asMac, box, gitIn, giveBack, handedOver, handoff, items, ok, rawBox, send, SUMMARY, syncA, syncB, world, type Mac, type World } from "../../tests/helpers/handoff-world.ts"
import { followStateFile, peekFollowState, setRecord, updateFollowState } from "../lib/board/board-follow-state.ts"
import { boardWriteSeam } from "../lib/board/board-file.ts"
import { ignoredPrs, releaseIgnored } from "../lib/board/board-unmatched.ts"
import { parseMessage, readRecords, writeRecord } from "../lib/distribution/handoff-records.ts"
import { withGitHub } from "../lib/github/port.ts"
import { followTick } from "./board-follow.ts"

const FEATURE = "docs/features/demo"

const ignore = (w: World, mac: Mac, id: string, pr: string) =>
  asMac(w, mac, () => updateFollowState(mac.repo, (state) => setRecord(state, id, pr, { state: "ignored", mergedAt: "", stages: [], notified: null })))

const ignored = (w: World, mac: Mac, id: string) => asMac(w, mac, () => [...ignoredPrs(mac.repo, items(mac).find((item) => item.id === id) as { id: string })])

// 연결 기록 파일의 글을 직접 쓴다
const store = (w: World, mac: Mac, text: string) =>
  asMac(w, mac, () =>
    followStateFile(mac.repo).write((path) => {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, text)
    }),
  )

// 메시지 상자의 마지막 메시지 본문을 고친다. 다른 버전이 보낸 메시지를 만든다
function editLast(w: World, edit: (body: string) => string): void {
  const raw = rawBox(w)
  const last = raw.messages.at(-1)!
  last.body = edit(last.body)
  writeFileSync(w.box, JSON.stringify(raw))
}

test("제외한 PR 이 넘긴 뒤 머지돼도 받은 맥이 그 항목에 붙이지 않는다", async () => {
  const w = world()
  await ignore(w, w.a, "feat-a", "12")
  ok(await send(w))
  ok(await syncB(w))
  // followTick 은 링크를 푼 저장소 경로와 비교한다. macOS 의 임시 폴더는 링크다
  const feature = { feature: FEATURE, "feature-repo": realpathSync(w.b.repo) }
  writeFileSync(w.b.board, JSON.stringify({ items: items(w.b).map((item) => ({ ...item, ...feature, details: [{ text: "1. 기능 technical-design", done: false }] })) }))
  const github = new MemoryGitHub()
  const lines: string[] = []
  const tick = () => asMac(w, w.b, () => withGitHub(github, () => followTick({ repo: w.b.repo, board: w.b.board, run: "run_b", send: () => {}, out: (line) => lines.push(line) })))
  gitIn(w, w.b.repo, "fetch", "-q", "origin")
  await tick()
  // 제외한 12 와 제외하지 않은 13 이 같은 기능의 설계를 머지한다. 13 은 이 맥이 PR 을 따라가고 있음을 보인다
  for (const number of [12, 13]) {
    mkdirSync(join(w.a.repo, FEATURE), { recursive: true })
    writeFileSync(join(w.a.repo, FEATURE, "design.md"), `# 설계 ${number}\n`)
    gitIn(w, w.a.repo, "add", FEATURE)
    gitIn(w, w.a.repo, "commit", "-q", "-m", `설계 (#${number})`)
    gitIn(w, w.a.repo, "push", "-q", "origin", "HEAD:refs/heads/main")
    github.state.prs[String(number)] = {
      number,
      state: "MERGED",
      baseRefName: "main",
      mergedAt: new Date(Date.now() + 60_000).toISOString(),
      mergeCommit: { oid: gitIn(w, w.a.repo, "rev-parse", "HEAD").trim() },
      headRefName: `design-${number}`,
      body: "",
      commits: [{ messageHeadline: "설계" }],
    }
    await tick()
  }
  assert.match(lines.join("\n"), /PR #13 /, "받은 맥이 이 항목의 PR 을 따라가지 않아 12 를 확인하지 못한다")
  assert.doesNotMatch(lines.join("\n"), /PR #12 /)
})

test("돌려받은 항목에 보낸 맥과 받은 맥에서 제외한 PR 이 모두 남는다", async () => {
  const w = await handedOver({ prepare: (made) => ignore(made, made.a, "feat-a", "12") })
  assert.deepEqual(await ignored(w, w.b, "issue-7"), ["12"])
  await ignore(w, w.b, "issue-7", "13")
  ok(await giveBack(w))
  ok(await syncA(w))
  assert.deepEqual(await ignored(w, w.a, "issue-7"), ["12", "13"])
})

test("제외한 PR 칸을 모르는 버전도 메시지를 읽고, 칸이 없거나 값이 틀린 메시지도 받는다", async () => {
  // parseMessage 는 이 칸을 모른다. 옛 버전이 읽는 결과와 같다
  const w = world()
  await ignore(w, w.a, "feat-a", "12")
  ok(await send(w))
  const { subject, body } = box(w).at(-1)!
  assert.match(body, /^orch-handoff v1\n[^]*\nignored_prs: 12\n---\n/)
  assert.equal(parseMessage(subject, body)?.summary, SUMMARY)
  for (const [line, expected] of [
    ["", []],
    ["ignored_prs: x,0,-3,14\n", ["14"]],
  ] as const) {
    const old = world()
    await ignore(old, old.a, "feat-a", "12")
    ok(await send(old))
    editLast(old, (text) => text.replace("ignored_prs: 12\n", line))
    const received = await syncB(old)
    ok(received)
    assert.match(String(received.stdout), /^HANDOFF-RECEIVED issue-7 /m)
    assert.deepEqual(await ignored(old, old.b, "issue-7"), expected)
  }
})

test("받은 맥이 제외를 푼 PR 은 같은 인계가 다시 와도 다시 제외하지 않는다", async () => {
  const w = world()
  await ignore(w, w.a, "feat-a", "12")
  ok(await send(w))
  ok(await syncB(w))
  assert.equal(await asMac(w, w.b, () => releaseIgnored(w.b.repo, "issue-7", "12")), true)
  ok(await send(w))
  assert.match(String((await syncB(w)).stdout), /^HANDOFF-RECEIVED issue-7 /m)
  assert.deepEqual(await ignored(w, w.b, "issue-7"), [])
})

test("자동 반영을 되돌린 뒤 제외한 PR 도 함께 넘긴다", async () => {
  const w = world()
  writeFileSync(w.a.board, JSON.stringify({ items: items(w.a).map((item) => ({ ...item, "auto-undone": ["12"] })) }))
  await ignore(w, w.a, "feat-a", "12")
  ok(await send(w))
  ok(await syncB(w))
  assert.deepEqual(await ignored(w, w.b, "issue-7"), ["12"])
})

test("받은 맥에 있던 항목의 merged-pr 에서도 제외한 PR 만 뺀다", async () => {
  const w = world()
  await ignore(w, w.a, "feat-a", "12")
  writeFileSync(
    w.b.board,
    JSON.stringify({
      items: [
        { id: "other", title: "다른 일", status: "wait", "merged-pr": "12, 21" },
        { id: "mine", title: "먼저 있던 항목", status: "wait", issue: items(w.a)[0].issue, "merged-pr": "11, 12" },
      ],
    }),
  )
  await asMac(w, w.b, () => updateFollowState(w.b.repo, (state) => setRecord(state, "mine", "12", { state: "linked", mergedAt: "", stages: [], notified: null })))
  ok(await send(w))
  ok(await syncB(w))
  assert.deepEqual(await ignored(w, w.b, "mine"), ["12"])
  assert.deepEqual(
    items(w.b).map((item) => String(item["merged-pr"])),
    ["12, 21", "11"],
    "다른 항목의 칸을 읽거나 고치지 않는다",
  )
})

test("받은 맥이 제외를 풀고 되돌리면 회신을 처리하지 않은 넘긴 맥에서도 풀린다", async () => {
  const w = world()
  await ignore(w, w.a, "feat-a", "12")
  await ignore(w, w.a, "feat-a", "13")
  ok(await send(w))
  ok(await syncB(w))
  assert.equal(await asMac(w, w.b, () => releaseIgnored(w.b.repo, "issue-7", "12")), true)
  ok(await giveBack(w))
  assert.match(String((await syncA(w)).stdout), /^HANDOFF-RECEIVED feat-a /m)
  assert.deepEqual(await ignored(w, w.a, "feat-a"), ["13"])
})

test("되돌아온 항목에서는 보낼 때 함께 보낸 번호만 풀고, 칸이 없거나 값이 틀리거나 보낸 번호를 모르면 풀지 않는다", async () => {
  for (const { line = "ignored_prs: -\n", forget = false, expected } of [
    { expected: ["13"] },
    { line: "", expected: ["12", "13"] },
    { line: "ignored_prs: x\n", expected: ["12", "13"] },
    { forget: true, expected: ["12", "13"] },
  ]) {
    const w = await handedOver({ prepare: (made) => ignore(made, made.a, "feat-a", "12") })
    assert.equal(await asMac(w, w.b, () => releaseIgnored(w.b.repo, "issue-7", "12")), true)
    // 되돌아온 기능이 쓸 항목 id 에 남아 있는 기록. 12 는 보낸 번호이고 13 은 보낸 적이 없다
    for (const pr of ["12", "13"]) await ignore(w, w.a, "issue-7", pr)
    await asMac(w, w.a, () => updateFollowState(w.a.repo, (state) => setRecord(state, "issue-7", "14", { state: "linked", mergedAt: "", stages: [], notified: null })))
    if (forget) for (const record of readRecords(w.a.repo)) writeRecord(w.a.repo, { ...record, ignoredSent: undefined })
    ok(await giveBack(w))
    assert.match(rawBox(w).messages.at(-1)!.body, /^ignored_prs: -$/m)
    editLast(w, (text) => text.replace("ignored_prs: -\n", line))
    assert.match(String((await syncA(w)).stdout), /^HANDOFF-RECEIVED issue-7 /m)
    assert.deepEqual(await ignored(w, w.a, "issue-7"), expected)
    assert.equal((await asMac(w, w.a, () => peekFollowState(w.a.repo))).prs["issue-7"]["14"].state, "linked")
  }
})

test("넘긴 뒤 넘긴 맥에서 더 제외한 PR 은 되돌아올 때 남는다. 다시 보낸 메시지를 받은 맥이 보기 전에 되돌려도 같다", async () => {
  for (const { again, seen, back } of [
    { again: false, seen: false, back: "12" },
    { again: true, seen: false, back: "12" },
    { again: true, seen: true, back: "12,13" },
  ]) {
    const w = world()
    await ignore(w, w.a, "feat-a", "12")
    ok(await send(w))
    ok(await syncB(w))
    await ignore(w, w.a, "feat-a", "13")
    if (again) ok(await send(w))
    if (seen) ok(await syncB(w))
    ok(await giveBack(w))
    assert.match(rawBox(w).messages.at(-1)!.body, new RegExp(`^ignored_prs: ${back}$`, "m"))
    assert.match(String((await syncA(w)).stdout), /^HANDOFF-RECEIVED feat-a /m)
    assert.deepEqual(await ignored(w, w.a, "feat-a"), ["12", "13"])
  }
})

test("받기 전에 쌓인 같은 인계의 메시지에서 더해진 제외 번호도 적는다", async () => {
  const w = world()
  await ignore(w, w.a, "feat-a", "12")
  ok(await send(w))
  await ignore(w, w.a, "feat-a", "14")
  ok(await send(w))
  ok(await syncB(w))
  assert.deepEqual(await ignored(w, w.b, "issue-7"), ["12", "14"])
})

test("맡지 못한 동안 다시 온 인계에서는 새 번호만 더하고, 그 사이 푼 번호는 되살리지 않는다", async () => {
  const w = world()
  await ignore(w, w.a, "feat-a", "12")
  ok(await send(w))
  const state = readFileSync(w.gh, "utf8")
  const hidden = JSON.parse(state)
  for (const issue of Object.values(hidden.issues) as Array<{ comments: unknown[] }>) issue.comments.pop()
  writeFileSync(w.gh, JSON.stringify(hidden))
  assert.match(String((await syncB(w)).stdout), /^HANDOFF-WAIT issue-7 맡음 댓글을 달지 못해/m)
  assert.equal(await asMac(w, w.b, () => releaseIgnored(w.b.repo, "issue-7", "12")), true)
  writeFileSync(w.gh, state)
  await ignore(w, w.a, "feat-a", "14")
  ok(await send(w))
  assert.match(String((await syncB(w)).stdout), /^HANDOFF-RECEIVED issue-7 /m)
  assert.deepEqual(await ignored(w, w.b, "issue-7"), ["14"])
})

test("되돌아온 인계가 다시 와도 그 사이 사용자가 다시 제외한 PR 을 풀지 않는다", async () => {
  const w = await handedOver({ prepare: (made) => ignore(made, made.a, "feat-a", "12") })
  assert.equal(await asMac(w, w.b, () => releaseIgnored(w.b.repo, "issue-7", "12")), true)
  ok(await giveBack(w))
  ok(await syncA(w))
  await ignore(w, w.a, "issue-7", "12")
  ok(await giveBack(w))
  assert.match(rawBox(w).messages.at(-1)!.body, /^ignored_prs: -$/m)
  ok(await syncA(w))
  assert.deepEqual(await ignored(w, w.a, "issue-7"), ["12"])
})

test("받은 맥이 제외 목록을 적지 않는 옛 버전으로 맡았으면 업데이트한 뒤 되돌려도 넘긴 맥의 제외를 풀지 않는다", async () => {
  const w = world()
  await ignore(w, w.a, "feat-a", "12")
  ok(await send(w))
  ok(await syncB(w))
  await store(w, w.b, "{}")
  for (const record of readRecords(w.b.repo)) writeRecord(w.b.repo, { ...record, ignoredAdopted: undefined })
  ok(await giveBack(w))
  assert.match(String((await syncA(w)).stdout), /^HANDOFF-RECEIVED feat-a /m)
  assert.deepEqual(await ignored(w, w.a, "feat-a"), ["12"])
})

test("맡지 못해 다시 받는 동안 사용자가 제외하거나 푼 것을 메시지의 옛 목록으로 되돌리지 않는다", async () => {
  // 넘김 댓글이 보이지 않으면 맡음에 실패한다
  const whileUnclaimed = async (w: World, mac: Mac, sync: (w: World) => ReturnType<typeof syncB>) => {
    const state = readFileSync(w.gh, "utf8")
    const hidden = JSON.parse(state)
    for (const issue of Object.values(hidden.issues) as Array<{ comments: unknown[] }>) issue.comments.pop()
    writeFileSync(w.gh, JSON.stringify(hidden))
    assert.match(String((await sync(w)).stdout), /^HANDOFF-WAIT issue-7 맡음 댓글을 달지 못해/m)
    assert.deepEqual(await ignored(w, mac, "issue-7"), ["12"])
    await ignore(w, mac, "issue-7", "13")
    assert.equal(await asMac(w, mac, () => releaseIgnored(mac.repo, "issue-7", "12")), true)
    assert.match(String((await sync(w)).stdout), /^HANDOFF-WAIT issue-7 /m)
    assert.deepEqual(await ignored(w, mac, "issue-7"), ["13"])
    writeFileSync(w.gh, state)
    assert.match(String((await sync(w)).stdout), /^HANDOFF-RECEIVED issue-7 /m)
    assert.deepEqual(await ignored(w, mac, "issue-7"), ["13"])
  }
  const first = world()
  await ignore(first, first.a, "feat-a", "12")
  ok(await send(first))
  await whileUnclaimed(first, first.b, syncB)
  const back = await handedOver({ prepare: (made) => ignore(made, made.a, "feat-a", "12") })
  ok(await giveBack(back))
  await whileUnclaimed(back, back.a, syncA)
})

test("받은 맥에 이미 있는 그 PR 의 연결 기록은 머지 시각을 두고 제외로 바꾼다", async () => {
  const w = world()
  await ignore(w, w.a, "feat-a", "12")
  const mergedAt = "2026-12-20T00:00:00Z"
  await asMac(w, w.b, () => updateFollowState(w.b.repo, (state) => setRecord(state, "issue-7", "12", { state: "pending", mergedAt, stages: ["implementation"], notified: null })))
  ok(await send(w))
  ok(await syncB(w))
  assert.deepEqual(await asMac(w, w.b, () => peekFollowState(w.b.repo).prs["issue-7"]["12"]), { state: "ignored", mergedAt, stages: ["implementation"], notified: null })
})

test("연결 기록이 깨졌으면 인계를 시작하지 않고, 준비 표시는 그대로 취소할 수 있다", async () => {
  const w = world()
  await store(w, w.a, "{")
  const refused = await send(w)
  assert.equal(refused.status, 1)
  assert.match(String(refused.stdout), /^HANDOFF-REFUSED 연결 기록을 읽지 못해 feat-a 에서 제외한 PR 을 알 수 없다/m)
  assert.deepEqual([box(w).length, readRecords(w.a.repo).length], [0, 0])
  ok(await handoff(w.a, "feat-a", "--on", "mac-b", "--prepare"))
  assert.equal((await send(w)).status, 1)
  ok(await handoff(w.a, "feat-a", "--prepare", "--cancel"))
})

test("받은 맥의 연결 기록이 깨졌으면 맡지 않았다가 고친 뒤 제외한 PR 과 함께 받는다", async () => {
  const w = world()
  await ignore(w, w.a, "feat-a", "12")
  ok(await send(w))
  await store(w, w.b, "{")
  const waiting = String((await syncB(w)).stdout)
  assert.match(waiting, /^HANDOFF-WAIT ho-/m)
  assert.doesNotMatch(waiting, /HANDOFF-RECEIVED/)
  await store(w, w.b, "{}")
  assert.match(String((await syncB(w)).stdout), /^HANDOFF-RECEIVED issue-7 /m)
  assert.deepEqual(await ignored(w, w.b, "issue-7"), ["12"])
})

test("되돌릴 때 연결 기록이 깨졌으면 worker 를 멈추지 않고 원래 맥에 알리고, 고친 뒤 이어 간다", async () => {
  const w = await handedOver()
  await store(w, w.b, "{")
  const failed = await giveBack(w)
  assert.equal(failed.status, 1)
  assert.match(String(failed.stdout), /^HANDOFF-RETURN-FAILED issue-7 .*연결 기록을 읽지 못해/m)
  assert.equal(rawBox(w).closed, undefined, "worker 터미널을 닫지 않는다")
  assert.equal(
    readRecords(w.b.repo).some((record) => record.role === "send"),
    false,
    "준비 표시를 남기지 않는다",
  )
  assert.match(String((await syncA(w)).stdout), /^HANDOFF-RETURN-FAILED feat-a /m)
  await store(w, w.b, "{}")
  assert.match(String((await syncB(w)).stdout), /^HANDOFF-SENT issue-7 /m)
})

test("되돌아온 인계를 맡지 못한 동안 새 번호와 함께 다시 와도 그 사이 다시 제외한 PR 을 풀지 않는다", async () => {
  const w = await handedOver({ prepare: (made) => ignore(made, made.a, "feat-a", "12") })
  assert.equal(await asMac(w, w.b, () => releaseIgnored(w.b.repo, "issue-7", "12")), true)
  ok(await giveBack(w))
  const state = readFileSync(w.gh, "utf8")
  const hidden = JSON.parse(state)
  for (const issue of Object.values(hidden.issues) as Array<{ comments: unknown[] }>) issue.comments.pop()
  writeFileSync(w.gh, JSON.stringify(hidden))
  assert.match(String((await syncA(w)).stdout), /^HANDOFF-WAIT issue-7 맡음 댓글을 달지 못해/m)
  writeFileSync(w.gh, state)
  await ignore(w, w.a, "issue-7", "12")
  await ignore(w, w.b, "issue-7", "14")
  // 새 번호가 든 메시지를 앞 메시지보다 먼저 처리하게 한다. 앞 메시지가 남아 있으면 그 메시지로 이미 맡는다
  writeFileSync(w.box, JSON.stringify({ ...rawBox(w), messages: [] }))
  ok(await giveBack(w))
  assert.match(String((await syncA(w)).stdout), /^HANDOFF-RECEIVED issue-7 /m)
  assert.deepEqual(await ignored(w, w.a, "issue-7"), ["12", "14"])
})

test("제외 목록을 적지 않는 옛 버전이 이미 맡은 인계는 업데이트한 뒤 다시 와도 이 맥의 제외를 풀지 않는다", async () => {
  const w = await handedOver({ prepare: (made) => ignore(made, made.a, "feat-a", "12") })
  assert.equal(await asMac(w, w.b, () => releaseIgnored(w.b.repo, "issue-7", "12")), true)
  ok(await giveBack(w))
  ok(await syncA(w))
  const received = readRecords(w.a.repo).find((record) => record.role === "receive")!
  writeRecord(w.a.repo, { ...received, ignoredAdopted: undefined })
  await ignore(w, w.a, "issue-7", "12")
  ok(await giveBack(w))
  ok(await syncA(w))
  assert.deepEqual(await ignored(w, w.a, "issue-7"), ["12"])
})

test("같은 인계가 여러 번 와도 앞에서 적은 번호를 기억해 그 사이 푼 PR 을 다시 제외하지 않는다", async () => {
  const w = world()
  await ignore(w, w.a, "feat-a", "12")
  ok(await send(w))
  ok(await syncB(w))
  await ignore(w, w.a, "feat-a", "14")
  ok(await send(w))
  ok(await syncB(w))
  assert.equal(await asMac(w, w.b, () => releaseIgnored(w.b.repo, "issue-7", "12")), true)
  ok(await send(w))
  ok(await syncB(w))
  assert.deepEqual(await ignored(w, w.b, "issue-7"), ["14"])
})

test("다른 이슈나 다른 상대에게서 받은 옛 버전의 인계가 있어도 처음 넘기는 목록을 전부로 보낸다", async () => {
  const w = world()
  const base = { version: 1 as const, role: "receive" as const, state: "replied" as const, item: "x", branch: "", commit: "", summary: "", messages: [], updatedAt: "" }
  const peer = { id: "env-b", environment: "mac-b", coordinator: "term_bbbb" }
  const issue = String(items(w.a)[0].issue)
  await asMac(w, w.a, () => {
    writeRecord(w.a.repo, { ...base, id: "ho-20261224000000-aaaa", issue: issue.replace(/7$/, "8"), peer })
    writeRecord(w.a.repo, { ...base, id: "ho-20261224000000-bbbb", issue, peer: { ...peer, id: "env-c" } })
  })
  await ignore(w, w.a, "feat-a", "12")
  ok(await send(w))
  assert.match(box(w).at(-1)!.body, /^ignored_prs: 12$/m)
})

test("다시 보내기 전에 제외를 푼 PR 은 함께 보낸 번호로 기억하지 않는다", async () => {
  const w = world()
  await ignore(w, w.a, "feat-a", "12")
  await ignore(w, w.a, "feat-a", "13")
  assert.equal((await send(w, { FAKE_ORCA_FAIL: "1" })).status, 1)
  assert.equal(await asMac(w, w.a, () => releaseIgnored(w.a.repo, "feat-a", "12")), true)
  ok(await send(w))
  assert.deepEqual(readRecords(w.a.repo)[0].ignoredSent, ["13"])
  // 보낸 번호를 적지 않은 옛 기록은 다시 보내도 적지 않는다
  await asMac(w, w.a, () => writeRecord(w.a.repo, { ...readRecords(w.a.repo)[0], ignoredSent: undefined }))
  ok(await send(w))
  assert.equal(readRecords(w.a.repo)[0].ignoredSent, undefined)
})

test("받은 항목의 merged-pr 에서 제외한 PR 을 빼지 못하면 맡지 않고, 다음 --sync 가 다시 한다", async () => {
  const w = world()
  await ignore(w, w.a, "feat-a", "12")
  writeFileSync(w.b.board, JSON.stringify({ items: [{ id: "mine", title: "먼저 있던 항목", status: "wait", issue: items(w.a)[0].issue, "merged-pr": "11, 12" }] }))
  ok(await send(w))
  boardWriteSeam.before = (_file, plan) => (typeof plan === "function" ? { ok: false, refusal: { kind: "invalid", message: "거절" }, warnings: [] } : undefined)
  try {
    assert.match(String((await syncB(w)).stdout), /^HANDOFF-WAIT .*제외한 PR 을 merged-pr 칸에서 빼지 못했다/m)
  } finally {
    delete boardWriteSeam.before
  }
  assert.equal(readRecords(w.b.repo)[0].state, "registered")
  assert.match(String((await syncB(w)).stdout), /^HANDOFF-RECEIVED mine /m)
  assert.equal(String(items(w.b)[0]["merged-pr"]), "11")
})
