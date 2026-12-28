// 보드 새로 고침이 이슈를 고치는 동안만 맡는 짧은 맡음과, 맡는 함수의 잠금(lib/distribution/claims.ts)을 대역 GitHub 로 본다.
// 설계: docs/features/board/board-refresh/design.md 의 「맡은 쪽이 없는 이슈」
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { test } from "node:test"
import { claimFixture, claimMarker, inClaim, ISSUE, KEY, ME, PEER, type ClaimFixture } from "../../../tests/helpers/claims-fixture.ts"
import { main as boardClaim } from "../../board/board-claim.ts"
import { ownedPrs, peerPrFilter } from "../../loop/pr-ownership.ts"
import { REPO_CONFIG } from "../../../tests/fixtures/multi-mac.ts"
import { locked } from "../flock.ts"
import { repoConfigPath } from "./multi-mac-policy.ts"
import { claimContext, claimIssue, formalClaims, handOverIssue, issueClaimLock, judgeClaims, parseMarker, readClaims, releaseIssue, startCheck, type IssueComment } from "./claims.ts"

const writers = () => true
const short = (mac = ME, id = 1): IssueComment => ({ id, ...claimMarker("jon890", mac, { short: "t1" }) })
const formal = (mac = ME, id = 2): IssueComment => ({ id, ...claimMarker("jon890", mac) })
const comments = (f: ClaimFixture) => JSON.parse(readFileSync(f.state, "utf8")).issues[KEY].comments as IssueComment[]
const item = { id: "feat-a", issue: ISSUE }

test("짧은 맡음 칸을 모르는 옛 버전도 그 댓글을 맡음으로 읽고 양보한다", () => {
  // 옛 버전은 모르는 칸을 보지 않는다. 칸을 지운 댓글로 판정하면 옛 버전의 판정과 같다
  const old = [short(ME, 1), formal(PEER, 2)].map((c) => ({ ...c, body: c.body.replace(',"short":"t1"', "") }))
  const state = judgeClaims(old, writers)
  assert.equal(state.holder?.mac, ME.id)
  assert.deepEqual(
    state.lost.map((one) => one.comment),
    [2],
  )
})

test("이 컴퓨터의 짧은 맡음은 맡은 쪽 없음이고, 다른 컴퓨터의 짧은 맡음은 맡음이다", () => {
  const self = { login: "jon890", mac: ME.id }
  assert.equal(formalClaims(judgeClaims([short(ME)], writers), self).holder, null)
  assert.equal(formalClaims(judgeClaims([short(PEER)], writers), self).holder?.mac, PEER.id)
  // 같은 쪽의 정식 맡음이 뒤에 있으면 짧은 맡음을 지워도 남는 그 댓글이 맡음이다
  const both = judgeClaims([short(ME, 1), formal(ME, 2)], writers)
  assert.deepEqual([both.short, both.holderComment], [undefined, 2])
})

test("짧은 맡음이 없는 이슈의 판정은 앞과 같다", () => {
  const cases: IssueComment[][] = [
    [],
    [formal(ME)],
    [formal(PEER)],
    [formal(PEER, 1), formal(ME, 2)],
    [formal(ME, 1), { id: 2, ...claimMarker("jon890", ME, { kind: "handoff", to: PEER.id, handoff: "h1" }) }],
    [formal(ME, 1), { id: 2, ...claimMarker("jon890", ME, { kind: "release" }) }],
  ]
  for (const one of cases) {
    const state = judgeClaims(one, writers)
    assert.deepEqual(formalClaims(state, { login: "jon890", mac: ME.id }), state)
    assert.ok(!("short" in state))
  }
})

test("넘기는 중인 이슈에 단 짧은 맡음은 넘김을 받은 것이 되지 않는다", () => {
  const handoff = { id: 2, ...claimMarker("jon890", PEER, { kind: "handoff", to: ME.id, handoff: "h1" }) }
  const state = judgeClaims([formal(PEER, 1), handoff, short(ME, 3)], writers)
  assert.equal(state.pending?.to, ME.id)
  assert.equal(state.lost[0].comment, 3)
})

test("죽은 회차가 남긴 짧은 맡음으로는 worker 를 띄우거나, 넘기거나, 놓지 못한다", async () => {
  const f = claimFixture([short()])
  await inClaim(f, () => {
    const started = startCheck(f.repo, item)
    assert.ok(!started.ok && /orch board claim feat-a/.test(started.reason))
    assert.equal(handOverIssue(claimContext(f.repo, ISSUE), PEER, "h1").ok, false)
    assert.equal(releaseIssue(claimContext(f.repo, ISSUE)).ok, false)
  })
  assert.equal(comments(f).length, 1)
})

test("정식으로 맡은 이슈는 전처럼 worker 를 띄우고 넘길 수 있다", async () => {
  const f = claimFixture([formal()])
  await inClaim(f, () => {
    assert.equal(startCheck(f.repo, item).ok, true)
    assert.equal(handOverIssue(claimContext(f.repo, ISSUE), PEER, "h1").ok, true)
  })
})

test("같은 컴퓨터가 맡으면 짧은 맡음 댓글이 정식 맡음으로 바뀌고 새 댓글은 늘지 않는다", async () => {
  const f = claimFixture([short()])
  const done = await inClaim(f, () => claimIssue(claimContext(f.repo, ISSUE)))
  assert.equal(done.ok, true)
  const [only, ...rest] = comments(f)
  assert.deepEqual([rest.length, parseMarker(only.body)?.short, only.id], [0, undefined, 1])
  assert.equal((await inClaim(f, () => readClaims(claimContext(f.repo, ISSUE)))).state.holder?.mac, ME.id)
})

test("다른 컴퓨터의 짧은 맡음이 달린 이슈는 맡지 못하고 그 댓글을 고치지 않는다", async () => {
  const f = claimFixture([short(PEER)])
  assert.equal((await inClaim(f, () => claimIssue(claimContext(f.repo, ISSUE)))).ok, false)
  assert.equal(parseMarker(comments(f)[0].body)?.short, "t1")
})

test("맡음 명령은 이슈의 맡음 잠금이 풀릴 때까지 기다린 뒤 맡는다", async () => {
  const f = claimFixture([])
  await inClaim(f, async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const holding = locked(issueClaimLock(KEY), () => held)
    const claiming = boardClaim(["claim", "feat-a", "--repo", f.repo])
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(comments(f).length, 0)
    release()
    await holding
    assert.equal(await claiming, 0)
  })
  assert.equal(comments(f).length, 1)
})

test("보드에 브랜치가 있는 PR 은 정식으로 맡았을 때만 이 컴퓨터가 맡는다", async () => {
  for (const [marker, owned] of [
    [formal(), 1],
    [short(), 0],
    [formal(PEER), 0],
  ] as const) {
    const f = claimFixture([marker], {}, { branch: "feat/a" })
    const got = await inClaim(f, () => {
      const file = repoConfigPath(f.repo)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, JSON.stringify(REPO_CONFIG))
      return ownedPrs([{ number: 5, branch: "feat/a" }], peerPrFilter(f.repo))
    })
    assert.deepEqual([got.owned.length, got.errors], [owned, []])
  }
})
