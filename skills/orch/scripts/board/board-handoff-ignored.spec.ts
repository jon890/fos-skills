// `orch board ignore` 로 항목에서 제외한 PR 이 인계로 항목이 다른 맥에 가거나 돌아와도 제외된 채 남는지 본다. 준비 도구는 handoff-world.ts 에 있다.
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { asMac, box, gitIn, giveBack, handedOver, items, ok, rawBox, send, SUMMARY, syncA, syncB, world, type Mac, type World } from "../../tests/helpers/handoff-world.ts"
import { followStateFile, peekFollowState, setRecord, updateFollowState } from "../lib/board/board-follow-state.ts"
import { ignoredPrs, releaseIgnored } from "../lib/board/board-unmatched.ts"
import { parseMessage } from "../lib/distribution/handoff-records.ts"
import { withGitHub } from "../lib/github/port.ts"
import { followTick } from "./board-follow.ts"

const FEATURE = "docs/features/demo"

const ignore = (w: World, mac: Mac, id: string, pr: string) =>
  asMac(w, mac, () => updateFollowState(mac.repo, (state) => setRecord(state, id, pr, { state: "ignored", mergedAt: "", stages: [], notified: null })))
const ignored = (w: World, mac: Mac, id: string) => asMac(w, mac, () => [...ignoredPrs(mac.repo, items(mac).find((item) => item.id === id) as { id: string })])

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
  writeFileSync(w.b.board, JSON.stringify({ items: items(w.b).map((item) => ({ ...item, feature: FEATURE, "feature-repo": w.b.repo, details: [{ text: "1. 기능 technical-design", done: false }] })) }))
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
  assert.doesNotMatch(lines.join("\n"), /PR #12 /)
  assert.match(lines.join("\n"), /PR #13 /)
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

test("받은 맥에 이미 있는 그 PR 의 연결 기록은 머지 시각을 두고 제외로 바꾼다", async () => {
  const w = world()
  await ignore(w, w.a, "feat-a", "12")
  const mergedAt = "2026-12-20T00:00:00Z"
  await asMac(w, w.b, () => updateFollowState(w.b.repo, (state) => setRecord(state, "issue-7", "12", { state: "pending", mergedAt, stages: ["implementation"], notified: null })))
  ok(await send(w))
  ok(await syncB(w))
  assert.deepEqual(await asMac(w, w.b, () => peekFollowState(w.b.repo).prs["issue-7"]["12"]), { state: "ignored", mergedAt, stages: ["implementation"], notified: null })
})

test("연결 기록이 깨졌으면 보내지 않고, 받은 맥에서는 맡지 않았다가 고친 뒤 제외한 PR 과 함께 받는다", async () => {
  const w = world()
  const store = (mac: Mac, text: string) =>
    asMac(w, mac, () =>
      followStateFile(mac.repo).write((path) => {
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, text)
      }),
    )
  await store(w.a, "{")
  const refused = await send(w)
  assert.equal(refused.status, 1)
  assert.match(String(refused.stdout), /^HANDOFF-REFUSED 연결 기록을 읽지 못해 feat-a 에서 제외한 PR 을 알 수 없다/m)
  assert.equal(box(w).length, 0)
  await store(w.a, "{}")
  await ignore(w, w.a, "feat-a", "12")
  ok(await send(w))
  await store(w.b, "{")
  const waiting = String((await syncB(w)).stdout)
  assert.match(waiting, /^HANDOFF-WAIT ho-/m)
  assert.doesNotMatch(waiting, /HANDOFF-RECEIVED/)
  await store(w.b, "{}")
  assert.match(String((await syncB(w)).stdout), /^HANDOFF-RECEIVED issue-7 /m)
  assert.deepEqual(await ignored(w, w.b, "issue-7"), ["12"])
})
