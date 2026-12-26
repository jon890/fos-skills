// 이슈의 맡음 댓글 판정(lib/distribution/claims.ts)과 orch board claim, unclaim(board/board-claim.ts)을 대역 gh 로 본다.

import assert from "node:assert/strict"
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { after, describe, test } from "node:test"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { claimBody, claimContext, claimIssue, claimText, handOverIssue, judgeClaims, parseIssueUrl, parseMarker, readClaims, syncClaim, type IssueComment, type Marker } from "./claims.ts"
import { readRecords, writeRecord, type HandoffRecord } from "./handoff-records.ts"
import { claimChip } from "../../../../../extensions/work-board/hooks/register.js"
import { claimFixture, claimMarker, inClaim, ISSUE, KEY, ME, PEER, withClaimPorts } from "../../../tests/helpers/claims-fixture.ts"
import { callMain } from "../../../tests/fixtures/in-process.ts"
import { main as orch } from "../../../bin/orch.ts"
import { freshReference, throughEntry } from "../../../tests/helpers/entry-start.ts"
import { POLICY } from "../../../tests/fixtures/multi-mac.ts"

const SCRIPT = fileURLToPath(new URL("../../board/board-claim.ts", import.meta.url))

let seq = 1
const comment = (login: string, marker: Marker): IssueComment => ({ id: seq++, login, body: claimBody(marker, login) })
const claim = (login: string, mac: { id: string; name: string }, extra: Partial<Marker> = {}) => ({ ...claimMarker(login, mac, extra), id: seq++ })
const writers = (login: string) => login !== "outsider"

describe("맡음 판정", () => {
  test("맡음 댓글이 없으면 맡은 쪽 없음이다", () => {
    const state = judgeClaims([{ id: 1, login: "jon890", body: "그냥 댓글" }], writers)
    assert.equal(state.holder, null)
    assert.equal(claimText(state), "맡은 쪽 없음")
  })

  test("처음 맡음이 맡은 쪽이고 거의 동시의 두 번째 맡음은 진다", () => {
    const first = claim("jon890", PEER)
    const second = claim("jon890", ME)
    // 차례는 댓글 id 로 정한다. 배열 순서가 뒤바뀌어도 같은 답이다
    const state = judgeClaims([second, first], writers)
    assert.equal(state.holder?.mac, PEER.id)
    assert.deepEqual(
      state.lost.map((l) => l.comment),
      [second.id],
    )
    assert.equal(claimText(state), "맡음: jon890 / 회사 맥")
  })

  test("쓰기 권한이 없는 작성자의 맡음은 세지 않는다", () => {
    const state = judgeClaims([claim("outsider", PEER), claim("jon890", ME)], writers)
    assert.equal(state.holder?.mac, ME.id)
  })

  test("놓음 뒤에는 맡은 쪽이 없고 다음 맡음이 맡은 쪽이 된다", () => {
    const comments = [claim("jon890", PEER), comment("jon890", { kind: "release", mac: PEER.id, name: PEER.name })]
    assert.equal(judgeClaims(comments, writers).holder, null)
    const again = judgeClaims([...comments, claim("jon890", ME)], writers)
    assert.equal(again.holder?.mac, ME.id)
  })

  test("맡지 않은 쪽의 놓음과 넘김은 무시한다", () => {
    const state = judgeClaims([claim("jon890", PEER), comment("jon890", { kind: "release", mac: ME.id }), comment("jon890", { kind: "handoff", mac: ME.id, to: ME.id, handoff: "h1" })], writers)
    assert.equal(state.holder?.mac, PEER.id)
    assert.equal(state.pending, null)
  })

  test("넘기는 중에는 받는 맥의 맡음만 유효하고 다른 맡음은 진다", () => {
    const base = [claim("jon890", PEER), comment("jon890", { kind: "handoff", mac: PEER.id, name: PEER.name, to: ME.id, toName: ME.name, handoff: "h1" })]
    const pending = judgeClaims([...base, claim("jon890", PEER)], writers)
    assert.equal(claimText(pending), "넘기는 중: 회사 맥 → 개인 맥")
    assert.equal(pending.lost.length, 1, "넘긴 쪽이 다시 맡아도 진다")
    const wrongId = judgeClaims([...base, claim("jon890", ME, { handoff: "h0" })], writers)
    assert.ok(wrongId.pending, "다른 인계 번호의 맡음은 넘김을 끝내지 않는다")
    const done = judgeClaims([...base, claim("jon890", ME, { handoff: "h1" })], writers)
    assert.equal(done.pending, null)
    assert.equal(done.holder?.mac, ME.id)
  })

  test("넘기는 중에는 넘긴 쪽이 놓아도 받는 맥만 맡을 수 있고, 맡은 쪽이 거듭 맡은 댓글은 진 맡음이 아니다", () => {
    const base = [claim("jon890", ME), claim("jon890", ME)]
    assert.deepEqual(judgeClaims(base, writers).lost, [])
    const handoff = comment("jon890", { kind: "handoff", mac: ME.id, name: ME.name, to: PEER.id, toName: PEER.name, handoff: "h1" })
    const released = judgeClaims([...base, handoff, comment("jon890", { kind: "release", mac: ME.id }), claim("jon890", ME)], writers)
    assert.deepEqual([claimText(released), released.holder?.mac, released.lost.length], ["넘기는 중: 개인 맥 → 회사 맥", ME.id, 1])
  })

  test("받는 맥의 맡음은 인계 번호를 적지 않아도 넘김을 끝내고, 넘기는 중에 온 다른 넘김은 받는 쪽을 바꾸지 않는다", () => {
    const base = [claim("jon890", PEER), comment("jon890", { kind: "handoff", mac: PEER.id, to: ME.id, handoff: "h1" })]
    const taken = judgeClaims([...base, claim("jon890", ME)], writers)
    assert.deepEqual([taken.pending, taken.holder?.mac], [null, ME.id])
    const again = judgeClaims([...base, comment("jon890", { kind: "handoff", mac: PEER.id, to: "env-other", handoff: "h2" })], writers)
    assert.deepEqual([again.pending?.to, again.pending?.handoff], [ME.id, "h1"])
  })

  test("맥 id 가 같아도 계정이 다르면 다른 쪽이고, 계정의 대소문자는 가리지 않는다", () => {
    const release = (login: string) => comment(login, { kind: "release", mac: ME.id })
    assert.equal(judgeClaims([claim("jon890", ME), release("teammate")], writers).holder?.login, "jon890")
    assert.equal(judgeClaims([claim("Jon890", ME), release("jon890")], writers).holder, null)
    assert.equal(judgeClaims([claim("jon890", ME), release("JON890")], writers).holder, null)
  })

  test("양보 표시가 있는 맡음은 판정에서 빠진다", () => {
    const state = judgeClaims([claim("jon890", ME, { yield: true }), claim("jon890", PEER)], writers)
    assert.equal(state.holder?.mac, PEER.id)
  })

  test("댓글 꼴과 이슈 주소를 읽는다", () => {
    assert.equal(parseMarker('<!-- orch-claim v1 {"kind":"steal","mac":"x"} -->'), null, "모르는 kind 는 무시한다")
    assert.equal(parseMarker('<!-- orch-claim v1 {"kind":"handoff","mac":"x"} -->'), null, "넘김은 받는 맥과 인계 번호가 필요하다")
    assert.equal(parseMarker('<!-- orch-claim v1 {"kind":"handoff","mac":"x","to":"y"} -->'), null)
    assert.equal(parseMarker('<!-- orch-claim v1 {"kind":"handoff","mac":"x","handoff":"h1"} -->'), null)
    for (const mac of ["", ',"mac":" "', ',"mac":7']) assert.equal(parseMarker(`<!-- orch-claim v1 {"kind":"claim"${mac}} -->`), null, "맡은 맥을 알 수 없으면 무시한다")
    assert.equal(parseIssueUrl(7), null)
    assert.deepEqual(parseIssueUrl(` ${ISSUE}\n`), { repo: "jon890/fos-skills", number: 7, url: ISSUE })
    assert.equal(parseMarker('앞글\n<!-- orch-claim v1 {"kind":"claim","mac":"x"} -->'), null, "표시는 첫 줄이어야 한다")
    assert.deepEqual(parseIssueUrl(ISSUE), { repo: "jon890/fos-skills", number: 7, url: ISSUE })
    assert.equal(parseIssueUrl("https://github.com/jon890/fos-skills/pull/7"), null)
  })

  test("창의 칩은 이슈가 있는 항목에만 맡은 쪽을 그린다", () => {
    assert.equal(claimChip({ id: "a" }), null)
    assert.deepEqual(claimChip({ id: "a", issue: ISSUE }), { tag: "이슈 #7", label: "맡은 쪽 확인 전", href: ISSUE })
    assert.equal(claimChip({ id: "a", issue: ISSUE, claim: "맡은 쪽 없음" })?.label, "맡은 쪽 없음")
  })
})

// ---- 명령 ----

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})
const setup = (...args: Parameters<typeof claimFixture>) => {
  const e = claimFixture(...args)
  roots.push(e.root)
  return e
}

// 맡음 명령의 main 을 같은 프로세스에서 부른다. GitHub 는 상태 파일의 메모리 모델이다
const runClaim = (e: Env, ...args: string[]) => withClaimPorts(e, () => callMain(SCRIPT, [...args, "--repo", e.repo, "--board", e.board], { cwd: e.repo, env: e.env }))
const ghState = (e: Env) => JSON.parse(readFileSync(e.state, "utf8"))
const boardItem = (e: Env) => JSON.parse(readFileSync(e.board, "utf8")).items[0]

describe("orch board claim, unclaim", () => {
  test("맡은 쪽이 없으면 맡음 댓글과 담당자를 달고 보드에 맡은 쪽을 보인다", async () => {
    const e = setup()
    const done = await runClaim(e, "claim", "feat-a")
    assert.equal(done.status, 0, done.stdout + done.stderr)
    assert.match(done.stdout, /^CLAIM feat-a 맡음: jon890 \/ 개인 맥$/m)
    const issue = ghState(e).issues[KEY]
    assert.equal(issue.comments.length, 1)
    assert.equal(parseMarker(issue.comments[0].body)?.mac, ME.id)
    assert.deepEqual(issue.assignees, ["jon890"])
    assert.equal(boardItem(e).claim, "맡음: jon890 / 개인 맥")
  })

  test("이미 맡은 쪽이 다시 맡으면 댓글 없이 성공한다", async () => {
    const e = setup([claim("jon890", ME)])
    const done = await runClaim(e, "claim", "feat-a")
    assert.equal(done.status, 0, done.stdout + done.stderr)
    assert.match(done.stdout, /이미 맡았다/)
    assert.equal(ghState(e).issues[KEY].comments.length, 1)
  })

  test("담당자 변경만 실패한 맡음과 놓음은 다시 부르면 담당자를 맞춘다", async () => {
    const e = setup()
    const fail = (list: string[]) => writeFileSync(e.state, JSON.stringify({ ...ghState(e), fail: list }))
    for (const [action, assignees] of [
      ["claim", ["jon890"]],
      ["unclaim", []],
    ] as const) {
      fail(["assignee"])
      assert.equal((await runClaim(e, action, "feat-a")).status, 1)
      fail([])
      const again = await runClaim(e, action, "feat-a")
      assert.equal(again.status, 0, `${action}: ${again.stdout}${again.stderr}`)
      assert.deepEqual(ghState(e).issues[KEY].assignees, assignees, action)
    }
    assert.equal(ghState(e).issues[KEY].comments.length, 2, "댓글은 한 번씩만 단다")
  })

  test("다른 쪽이 맡은 이슈면 실패하고 지금 맡은 쪽을 알린다", async () => {
    const e = setup([claim("jon890", PEER)])
    const done = await runClaim(e, "claim", "feat-a")
    assert.equal(done.status, 1)
    assert.match(done.stdout, /^CLAIM-REFUSED feat-a .*회사 맥/m)
    assert.equal(ghState(e).issues[KEY].comments.length, 1, "댓글을 달지 않는다")
    assert.equal(boardItem(e).claim, "맡음: jon890 / 회사 맥")
  })

  test("거의 동시에 맡아 지면 자기 댓글에 양보를 적고 실패한다", async () => {
    // 내 댓글보다 먼저 상대의 맡음이 달린다
    const racer = claimBody({ kind: "claim", mac: PEER.id, name: PEER.name }, "jon890")
    const e = setup([], { inject: [{ login: "jon890", body: racer }] })
    const done = await runClaim(e, "claim", "feat-a")
    assert.equal(done.status, 1, done.stdout)
    assert.match(done.stdout, /양보했다/)
    const comments = ghState(e).issues[KEY].comments
    assert.equal(parseMarker(comments[1].body)?.yield, true)
    assert.match(comments[1].body, /양보한다/)
    assert.deepEqual(ghState(e).issues[KEY].assignees, [], "진 쪽은 담당자를 더하지 않는다")
    assert.equal(judgeClaims(comments, () => true).holder?.mac, PEER.id, "양쪽이 같은 쪽을 맡은 쪽으로 본다")
  })

  test("보드 표시가 이슈와 다르면 이슈 값으로 고치고 차이를 알린다", async () => {
    const e = setup([claim("jon890", PEER)], {}, { claim: "맡음: jon890 / 개인 맥" })
    const done = await runClaim(e, "claim", "feat-a", "--check")
    assert.equal(done.status, 0, done.stderr)
    assert.match(done.stdout, /^CLAIM-DIFF feat-a 보드 "맡음: jon890 \/ 개인 맥" → 이슈 "맡음: jon890 \/ 회사 맥"$/m)
    assert.equal(boardItem(e).claim, "맡음: jon890 / 회사 맥")
    assert.equal(ghState(e).issues[KEY].comments.length, 1, "--check 는 댓글을 달지 않는다")
  })

  test("보드 파일에 쓰지 못하면 맡은 쪽 표시를 맞췄다고 하지 않는다", () => {
    const e = setup()
    assert.throws(() => withClaimPorts(e, () => syncClaim(join(e.root, "none", "board.json"), "feat-a", {}, { holder: null, pending: null })), /보드 표시를 고치지 못했다/)
  })

  test("놓으면 놓음 댓글을 달고 담당자에서 빠지며 보드에 맡은 쪽 없음이 보인다", async () => {
    const e = setup([claim("jon890", ME)])
    const done = await runClaim(e, "unclaim", "feat-a")
    assert.equal(done.status, 0, done.stdout + done.stderr)
    assert.equal(boardItem(e).claim, "맡은 쪽 없음")
    const issue = ghState(e).issues[KEY]
    assert.equal(parseMarker(issue.comments.at(-1).body)?.kind, "release")
  })

  test("맡지 않은 이슈는 놓지 못한다", async () => {
    const e = setup([claim("jon890", PEER)])
    assert.equal((await runClaim(e, "unclaim", "feat-a")).status, 1)
  })

  const toPeer = () => comment("jon890", { kind: "handoff", mac: ME.id, name: ME.name, to: PEER.id, toName: PEER.name, handoff: "h1" })
  for (const [name, action] of [
    ["다시 맡지 않는다", "claim"],
    ["놓지 않는다", "unclaim"],
  ] as const)
    test(`이 맥이 넘기는 중인 이슈는 ${name}`, async () => {
      const e = setup([claim("jon890", ME), toPeer()])
      const done = await runClaim(e, action, "feat-a")
      assert.equal(done.status, 1, done.stdout)
      assert.match(done.stdout, /^CLAIM-REFUSED feat-a 넘기는 중: 개인 맥 → 회사 맥/)
      assert.equal(ghState(e).issues[KEY].comments.length, 2, "댓글을 달지 않는다")
    })

  test("협업자가 아니어서 권한 조회가 404 인 작성자의 맡음은 세지 않고 맡는다", async () => {
    const e = setup([claim("stranger", PEER)])
    const done = await runClaim(e, "claim", "feat-a")
    assert.equal(done.status, 0, done.stdout + done.stderr)
    assert.equal(boardItem(e).claim, "맡음: jon890 / 개인 맥")
  })

  test("쓰기 권한이 있는 작성자의 맡음만 세고, 읽기와 분류 권한은 세지 않는다", async () => {
    for (const [permission, holder] of [
      ["admin", PEER.id],
      ["maintain", PEER.id],
      ["write", PEER.id],
      ["triage", undefined],
      ["read", undefined],
    ] as const) {
      const e = setup([claim("teammate", PEER)], { permissions: { jon890: "admin", teammate: permission } })
      assert.equal(await inClaim(e, () => readClaims(claimContext(e.repo, ISSUE)).state.holder?.mac), holder, permission)
    }
  })

  test("로그인한 계정을 읽지 못하면 맡음을 판정하지 않는다", async () => {
    const e = setup([], { login: "" })
    await assert.rejects(
      inClaim(e, () => claimContext(e.repo, ISSUE)),
      /gh 로그인 계정을 읽지 못했다/,
    )
  })

  test("이 맥으로 넘어오는 이슈는 그 인계 번호로만 맡고, 맡음 댓글에 번호를 적는다", async () => {
    const toMe = () => comment("jon890", { kind: "handoff", mac: PEER.id, name: PEER.name, to: ME.id, toName: ME.name, handoff: "h1" })
    for (const [handoff, ok] of [
      ["h2", false],
      ["h1", true],
      [undefined, true],
    ] as const) {
      const e = setup([claim("jon890", PEER), toMe()])
      const done = await inClaim(e, () => claimIssue(claimContext(e.repo, ISSUE), handoff))
      const comments = ghState(e).issues[KEY].comments
      assert.deepEqual([done.ok, comments.length], [ok, ok ? 3 : 2], String(handoff))
      if (ok) assert.deepEqual([parseMarker(comments[2].body)?.handoff, done.state.holder?.mac], [handoff, ME.id])
    }
  })

  test("맡은 쪽이 아니면 넘기지 못하고 댓글을 달지 않는다", async () => {
    for (const comments of [[], [claim("jon890", PEER)]]) {
      const e = setup(comments)
      assert.equal((await inClaim(e, () => handOverIssue(claimContext(e.repo, ISSUE), PEER, "h1"))).ok, false)
      assert.equal(ghState(e).issues[KEY].comments.length, comments.length)
    }
  })

  test("이미 있는 넘김 댓글은 번호와 받는 맥과 넘긴 쪽이 모두 같을 때만 같은 인계로 본다", async () => {
    const other = { id: "env-other", name: "다른 맥" }
    const cases = [
      ["같은 인계", ME, "h1", PEER, true],
      ["다른 번호", ME, "h2", PEER, false],
      ["다른 받는 맥", ME, "h1", other, false],
      ["상대가 넘긴 것", other, "h1", PEER, false],
    ] as const
    for (const [name, from, handoff, to, ok] of cases) {
      const e = setup([claim("jon890", from), comment("jon890", { kind: "handoff", mac: from.id, name: from.name, to: PEER.id, toName: PEER.name, handoff: "h1" })])
      const done = await inClaim(e, () => handOverIssue(claimContext(e.repo, ISSUE), to, handoff))
      assert.equal(done.ok, ok, name)
      assert.equal(ghState(e).issues[KEY].comments.length, 2, name)
    }
  })

  test("맡으면 그 이슈로 보낸 인계의 검증 기록을 이 맥이 다시 적게 한다. 이미 맡고 있었으면 회신까지 끝난 인계만 그렇게 한다", async () => {
    const base: HandoffRecord = {
      version: 1,
      id: "",
      role: "send",
      state: "done",
      issue: ISSUE,
      item: "feat-a",
      peer: { id: PEER.id, environment: "peer-mac", coordinator: "term_peer" },
      branch: "",
      commit: "",
      summary: "요약",
      messages: [],
      verificationTargets: [{ branch: "feat/a", prs: [] }],
      updatedAt: "",
    }
    const records: Array<[string, Partial<HandoffRecord>]> = [
      ["done", {}],
      ["sent", { state: "sent" }],
      ["received", { role: "receive" }],
      ["number", { issue: `${ISSUE}7` }],
      ["repo", { issue: ISSUE.replace("fos-skills", "other") }],
    ]
    for (const [comments, want] of [
      [[claim("jon890", ME)], ["number", "received", "repo", "sent"]],
      [[], ["number", "received", "repo"]],
    ] as const) {
      const e = setup([...comments])
      const kept = await inClaim(e, () => {
        for (const [id, patch] of records) writeRecord(e.repo, { ...base, id: `ho-20260101000000-${id}`, ...patch })
        assert.equal(claimIssue(claimContext(e.repo, ISSUE)).ok, true)
        return readRecords(e.repo).flatMap((r) => (r.verificationTargets ? [r.id.split("-")[2]] : []))
      })
      assert.deepEqual(kept.sort(), want)
    }
  })

  test("이슈 조회가 실패하면 판정하지 않고 실패한다", async () => {
    const e = setup([], { fail: ["/comments"] })
    const done = await runClaim(e, "claim", "feat-a")
    assert.equal(done.status, 1)
    assert.match(done.stdout, /CLAIM-REFUSED feat-a gh api/)
  })

  test("머신 정책에 self 가 없으면 설정 안내를 낸다", async () => {
    const e = setup()
    writeFileSync(e.env.ORCH_MULTI_MAC_POLICY!, JSON.stringify(POLICY))
    const done = await runClaim(e, "claim", "feat-a")
    assert.equal(done.status, 1)
    assert.match(done.stdout, /self 칸/)
  })
})

test("진입점은 맡기와 놓기를 보드 맡음 명령의 서로 다른 동작으로 전달한다", async () => {
  const e = setup()
  freshReference(join(e.repo, ".orch"))
  const claim = await throughEntry((start) => orch(["board", "claim", "feat-a"], start), e.repo)
  const unclaim = await throughEntry((start) => orch(["board", "unclaim", "feat-a"], start), e.repo)
  assert.deepEqual(
    claim.started.map(({ script, args }) => ({ script, args })),
    [{ script: "board/board-claim.ts", args: ["claim", "feat-a"] }],
  )
  assert.deepEqual(
    unclaim.started.map(({ script, args }) => ({ script, args })),
    [{ script: "board/board-claim.ts", args: ["unclaim", "feat-a"] }],
  )
})
