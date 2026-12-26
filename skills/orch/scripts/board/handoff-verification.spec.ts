// 독립 검증 기록이 맥 사이 인계에서 빠지지 않는지 본다(스펙 docs/features/merge/verify-before-merge/spec.md REQ13). 준비 도구는 handoff-world.ts 에 있다.
// 회신 없음 알림은 lib/distribution/distribute-tick-no-reply.spec.ts 가 본다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe } from "node:test"
import { parseMessageV1 } from "../../tests/fixtures/handoff-parse-v1.ts"
import { addToRecord, assign, fail, merge, pass, putRecord, recordEvents, request } from "../../tests/fixtures/verification-events.ts"
import { asMac, box, giveBack, handedOver, holder, items, ok, pullAsked, rawBox, send, syncA, syncB, world, worldOf, type Mac, type World } from "../../tests/helpers/handoff-world.ts"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { verificationHold } from "../core/verification.ts"
import type { VerificationEvent } from "../core/verifications.schema.ts"
import { claimContext, claimIssue, releaseIssue } from "../lib/distribution/claims.ts"
import { formatMessage, parseMessage, readRecords, writeRecord, type HandoffMessage } from "../lib/distribution/handoff-records.ts"
import { editCloudRecords } from "../lib/cloud/records.ts"
import { recordLaunch } from "../lib/launch/launched.ts"
import { registerVerification, withVerificationLock } from "../lib/verification/store.ts"
import { cloudRow } from "../../tests/helpers/cloud-world.ts"
import { ISSUE } from "../../tests/helpers/claims-data.ts"
import { captured, handoffEnv, sendHandoff } from "./board-handoff.ts"
import { peerPrFilter } from "../loop/pr-ownership.ts"

const HEAD = "a".repeat(40)
const orch = (mac: Mac) => join(mac.repo, ".orch")
const types = (mac: Mac, branch = "feat/x") => recordEvents(orch(mac), branch).map((event) => event.type)
const peers = (mac: Mac, branch: string) => asMac(worldOf(mac), mac, () => peerPrFilter(mac.repo)(1, branch))
const firstLine = (w: World, at = 0) => box(w)[at].body.split("\n")[0]
const sentBranches = (w: World, at = 0) => (parseMessage(box(w)[at].subject, box(w)[at].body)?.verifications ?? []).map((record) => record.branch)
const append = (mac: Mac, branch: string, ...events: VerificationEvent[]) => asMac(worldOf(mac), mac, () => withVerificationLock(mac.repo, branch, (record) => record.append(...events)))
const editItem = (mac: Mac, over: Record<string, unknown>) => writeFileSync(mac.board, JSON.stringify({ items: items(mac).map((item) => ({ ...item, ...over })) }))

function putPulls(w: World, pulls: Record<string, unknown>): void {
  writeFileSync(w.gh, JSON.stringify({ ...JSON.parse(readFileSync(w.gh, "utf8")), pulls }))
}

const prRow = (...prs: Array<Record<string, unknown>>) => ({ "pr-rows": [{ id: "r1", number: 1, name: "앞", requirements: [], after: [], status: "작업 중", prs }] })

describe("검증 기록을 넣어 보낸다", () => {
  test("맡긴 검증이 있으면 v2 메시지에 넣고, 받는 맥은 같은 기록을 저장한 뒤 기능을 맡는다", async () => {
    const w = world()
    const events = [request(1), assign(1), pass(1, HEAD)]
    putRecord(orch(w.a), "feat/x", events)
    ok(await send(w))
    assert.equal(firstLine(w), "orch-handoff v2")
    ok(await syncB(w))
    assert.deepEqual(recordEvents(orch(w.b), "feat/x"), events)
    assert.equal(holder(w).holder?.mac, "env-b")
    ok(await syncA(w))
    assert.equal(readRecords(w.a.repo)[0].state, "done")
  })

  test("기록이 없거나 머지 큐가 적은 merge 사건만 있으면 지금처럼 v1 로 보낸다", async () => {
    const none = world()
    ok(await send(none))
    const merged = world()
    putRecord(orch(merged.a), "feat/x", [merge(1, "attempt"), merge(1, "failed")])
    ok(await send(merged))
    for (const w of [none, merged]) {
      assert.equal(firstLine(w), "orch-handoff v1")
      assert.doesNotMatch(box(w)[0].body, /verifications/)
      assert.ok(parseMessageV1(box(w)[0].subject, box(w)[0].body), "옛 버전도 읽는다")
      ok(await syncB(w))
      assert.deepEqual(types(w.b), [])
    }
  })

  test("항목의 브랜치 말고도 worker 줄, 머지 안 된 PR 줄, 띄우기를 기다리는 지시서의 브랜치 기록을 함께 넣는다", async () => {
    const w = world()
    for (const branch of ["feat/worker", "feat/pr", "feat/wait", "feat/merged", "feat/other"]) putRecord(orch(w.a), branch, [request(null)])
    putPulls(w, { "12": { headRefName: "feat/pr" } })
    editItem(w.a, { workers: [{ role: "impl", worktree: "wt", branch: "feat/worker", status: "done" }], ...prRow({ repo: "", number: 11, merged: true }, { repo: "", number: 12 }) })
    const spec = join(w.root, "wait.md")
    writeFileSync(spec, "# 일\n\n브랜치: `feat/wait`\n")
    mkdirSync(join(orch(w.a), "queue"), { recursive: true })
    writeFileSync(join(orch(w.a), "queue", "launch-wait.json"), JSON.stringify([{ id: "w1", command: "launch", spec, args: [], cwd: w.a.repo, item: "feat-a", registeredAt: 1, notifiedAt: null }]))
    ok(await send(w))
    assert.deepEqual(sentBranches(w).sort(), ["feat/pr", "feat/wait", "feat/worker"])
  })
})

describe("빠질 수 있으면 보내지 않는다", () => {
  const refused = async (w: World, why: RegExp) => {
    const done = await send(w)
    assert.equal(done.status, 1, String(done.stdout))
    assert.match(String(done.stdout), why)
    assert.deepEqual(box(w), [])
    assert.deepEqual(readRecords(w.a.repo), [], "기록이 남지 않아 이 맥에서 이어서 일할 수 있다")
  }

  test("기록이 깨졌거나 PR 줄의 브랜치를 찾지 못하면 멈춘다", async () => {
    const broken = world()
    writeFileSync(putRecord(orch(broken.a), "feat/x", []), "{")
    await refused(broken, /^HANDOFF-REFUSED feat\/x 의 독립 검증 기록을 읽지 못해/m)
    const lookup = world()
    editItem(lookup.a, prRow({ repo: "", number: 12 }))
    await refused(lookup, /^HANDOFF-REFUSED PR 12 의 브랜치를 읽지 못했다/m)
  })

  test("검증 근거에 비공개 낱말이 있으면 멈추고 그 낱말은 출력하지 않는다", async () => {
    const w = world()
    putRecord(orch(w.a), "feat/x", [{ ...request(1), reason: "secretword 때문에" } as VerificationEvent])
    await refused(w, /^HANDOFF-REFUSED feat\/x 의 독립 검증 기록에 비공개 낱말이 있어/m)
    assert.doesNotMatch(String((await send(w)).stdout), /secretword/)
  })

  test("검증을 맡긴 브랜치의 이름에 비공개 낱말이 있으면 가려서 알리고 멈춘다", async () => {
    const w = world()
    editItem(w.a, { workers: [{ role: "impl", worktree: "wt", branch: "feat/secretword", status: "done" }] })
    ok(await send(w))
    const verified = world()
    editItem(verified.a, { workers: [{ role: "impl", worktree: "wt", branch: "feat/secretword", status: "done" }] })
    putRecord(orch(verified.a), "feat/secretword", [request(1)])
    await refused(verified, /^HANDOFF-REFUSED 함께 넘길 브랜치 이름\(feat\/\*\*\*\)에 비공개 낱말이 있어/m)
  })

  test("기다리는 지시서를 읽지 못하면, PR 이 열리기 전에 맡긴 검증이 있을 때만 멈춘다", async () => {
    const w = world()
    mkdirSync(join(orch(w.a), "queue"), { recursive: true })
    writeFileSync(
      join(orch(w.a), "queue", "launch-wait.json"),
      JSON.stringify([{ id: "w1", command: "launch", spec: join(w.root, "none.md"), args: [], cwd: w.a.repo, item: "feat-a", registeredAt: 1, notifiedAt: null }]),
    )
    const file = putRecord(orch(w.a), "feat/wait", [request(null)])
    await refused(w, /^HANDOFF-REFUSED 띄우기를 기다리는 지시서.*feat\/wait/m)
    writeFileSync(file, readFileSync(putRecord(orch(w.a), "feat/wait", [request(3)])))
    ok(await send(w))
  })
})

describe("보낸 뒤의 등록", () => {
  test("보낸 맥은 넘긴 브랜치의 새 검증을 거절하고 merge 사건은 적는다. 받은 맥은 등록한다", async () => {
    const w = world()
    ok(await send(w))
    const add = (event: VerificationEvent) => ({ add: () => [event], prState: () => "OPEN" })
    await assert.rejects(
      asMac(w, w.a, () => registerVerification(w.a.repo, "feat/x", add(request(null)))),
      /feat\/x 는 인계 ho-\S+ 로 mac-b 에 넘겼다/,
    )
    assert.deepEqual(types(w.a), [])
    await append(w.a, "feat/x", merge(1, "attempt"))
    assert.deepEqual(types(w.a), ["merge"])
    ok(await syncB(w))
    await asMac(w, w.b, () => registerVerification(w.b.repo, "feat/x", add(request(null))))
    assert.deepEqual(types(w.b), ["request"])
  })

  test("상대가 놓은 기능을 되돌림 없이 다시 맡으면 이 맥에서 검증을 적을 수 있다", async () => {
    const w = world()
    putRecord(orch(w.a), "feat/x", [request(1)])
    ok(await send(w))
    ok(await syncB(w))
    ok(await syncA(w))
    await assert.rejects(append(w.a, "feat/x", assign(1)), /에 넘겼다/)
    await asMac(w, w.b, () => releaseIssue(claimContext(w.b.repo, ISSUE)))
    assert.equal((await asMac(w, w.a, () => claimIssue(claimContext(w.a.repo, ISSUE)))).ok, true)
    await append(w.a, "feat/x", assign(1))
    assert.deepEqual(types(w.a), ["request", "assign"])
  })

  test("맡음 댓글을 단 직후 담당자 지정이 실패해도, 다시 맡으면 검증을 적을 수 있다", async () => {
    const w = world()
    ok(await send(w))
    ok(await syncB(w))
    ok(await syncA(w))
    await asMac(w, w.b, () => releaseIssue(claimContext(w.b.repo, ISSUE)))
    const patch = (over: Record<string, unknown>) => writeFileSync(w.gh, JSON.stringify({ ...JSON.parse(readFileSync(w.gh, "utf8")), ...over }))
    const claim = () => asMac(w, w.a, () => claimIssue(claimContext(w.a.repo, ISSUE)))
    patch({ fail: ["/assignees"] })
    await assert.rejects(claim())
    patch({ fail: [] })
    assert.equal((await claim()).note, "이미 맡았다")
    await append(w.a, "feat/x", request(1))
    assert.deepEqual(types(w.a), ["request"])
  })

  test("검증 기록을 함께 넘긴 다른 브랜치의 PR 은 보낸 맥이 머지하지 않고 받은 맥이 맡는다", async () => {
    const w = world()
    putRecord(orch(w.a), "feat/x-2", [request(1), pass(1, HEAD)])
    editItem(w.a, {
      workers: [
        { role: "impl", worktree: "wt", branch: "feat/x-2", status: "done" },
        { role: "impl", worktree: "wt3", branch: "feat/x-3", status: "done" },
      ],
    })
    for (const mac of [w.a, w.b]) writeFileSync(join(orch(mac), "config.json"), "{}")
    ok(await send(w))
    ok(await syncB(w))
    const [a, b] = readRecords(w.a.repo).concat(readRecords(w.b.repo))
    assert.deepEqual([a.verifiedBranches, b.verifiedBranches], [["feat/x-2"], ["feat/x-2"]], "검증이 없는 feat/x-3 은 넣지 않는다")
    assert.deepEqual([await peers(w.a, "feat/x-2"), await peers(w.b, "feat/x-2")], [true, false])
    assert.equal(await peers(w.a, "feat/x-3"), true, "검증 없이 넘긴 브랜치도 보낸 맥이 머지하지 않는다")
  })
})

// 검증 없이 넘긴 대표가 아닌 브랜치 feat/x-3. 보낸 맥이 띄운 worker 의 브랜치라, 넘기지 않았으면 보낸 맥의 PR 이다
describe("검증 없이 넘긴 다른 브랜치", () => {
  const row = (branch: string, pr: number | null = null) => ({ role: "impl", worktree: branch.replace("/", "-"), branch, pr, status: "done" })
  async function prepared(...workers: Array<Record<string, unknown>>): Promise<World> {
    const w = world()
    editItem(w.a, { workers })
    for (const mac of [w.a, w.b]) writeFileSync(join(orch(mac), "config.json"), "{}")
    for (const branch of ["feat/x", "feat/x-3", "feat/other"])
      await asMac(w, w.a, () => recordLaunch(w.a.repo, { dispatch: `ctx_${branch.slice(5)}`, terminal: null, worktree: w.a.repo, run: "run_a", branch }))
    return w
  }

  test("넘기는 중이거나 넘긴 뒤에는 상대의 PR 로 보고, 같은 맥의 다른 기능은 그대로 맡는다", async () => {
    const w = await prepared(row("feat/x-3"))
    assert.equal(await peers(w.a, "feat/x-3"), false)
    ok(await send(w))
    assert.equal(await peers(w.a, "feat/x-3"), true, "회신 전")
    ok(await syncB(w))
    ok(await syncA(w))
    assert.equal(readRecords(w.a.repo)[0].state, "done")
    assert.deepEqual([await peers(w.a, "feat/x-3"), await peers(w.a, "feat/other")], [true, false])
  })

  test("기능이 되돌아오면 보낸 맥이 다시 맡는다", async () => {
    const w = await handedOver()
    writeFileSync(join(orch(w.a), "config.json"), "{}")
    await asMac(w, w.a, () => {
      recordLaunch(w.a.repo, { dispatch: "ctx_x3", terminal: null, worktree: w.a.repo, run: "run_a", branch: "feat/x-3" })
      const [record] = readRecords(w.a.repo)
      writeRecord(w.a.repo, {
        ...record,
        verificationTargets: [
          { branch: "feat/x", prs: [] },
          { branch: "feat/x-3", prs: [] },
        ],
      })
    })
    assert.equal(await peers(w.a, "feat/x-3"), true)
    ok(await giveBack(w))
    ok(await syncA(w))
    assert.deepEqual([await peers(w.a, "feat/x-3"), await peers(w.a, "feat/x")], [false, false])
  })

  test("상대가 놓은 기능을 다시 맡거나 보내기가 거절되면 보낸 맥이 맡는다", async () => {
    const w = await prepared(row("feat/x-3"))
    ok(await send(w))
    ok(await syncB(w))
    ok(await syncA(w))
    await asMac(w, w.b, () => releaseIssue(claimContext(w.b.repo, ISSUE)))
    assert.equal((await asMac(w, w.a, () => claimIssue(claimContext(w.a.repo, ISSUE)))).ok, true)
    assert.equal(await peers(w.a, "feat/x-3"), false)

    const refused = await prepared(row("feat/x-3"), { ...row("feat/x-4"), status: "working" })
    assert.equal((await send(refused)).status, 1)
    assert.equal(await peers(refused.a, "feat/x-3"), false)
  })

  test("같은 브랜치의 기록이 여럿이면 가장 최근 것을 따른다", async () => {
    const w = await prepared(row("feat/x-3"))
    ok(await send(w))
    await asMac(w, w.a, () => {
      const [sent] = readRecords(w.a.repo)
      const later = new Date(Date.parse(sent.recordedAt!) + 60_000).toISOString()
      writeRecord(w.a.repo, {
        ...sent,
        id: "ho-20270101000000-abcd",
        role: "receive",
        state: "replied",
        branch: "feat/x-3",
        recordedAt: later,
        verificationTargets: undefined,
        verifiedBranches: undefined,
      })
    })
    assert.equal(await peers(w.a, "feat/x-3"), false)
  })

  test("목록이 없는 옛 기록은 대표 브랜치만 상대의 것으로 본다", async () => {
    const w = await prepared(row("feat/x-3"))
    ok(await send(w))
    await asMac(w, w.a, () => {
      const [sent] = readRecords(w.a.repo)
      writeRecord(w.a.repo, { ...sent, verificationTargets: undefined })
    })
    assert.deepEqual([await peers(w.a, "feat/x"), await peers(w.a, "feat/x-3")], [true, false])
  })

  test("다른 저장소의 PR 을 맡은 worker 의 브랜치는 같은 이름이 있어도 이 저장소의 PR 을 막지 않는다", async () => {
    const w = await prepared(row("feat/x-3", 30))
    editItem(w.a, prRow({ repo: join(w.root, "elsewhere"), number: 30 }))
    ok(await send(w))
    assert.equal(await peers(w.a, "feat/x-3"), false)
  })

  test("아무도 자동으로 맡지 않는 열린 PR 만 번호와 할 일을 한 줄로 알린다", async () => {
    const pulls = {
      "10": { headRefName: "feat/x", state: "OPEN" },
      "12": { headRefName: "feat/x-2", state: "OPEN" },
      "13": { headRefName: "feat/x-3", state: "OPEN" },
      "14": { headRefName: "feat/x-4", state: "MERGED", closedAt: "2026-12-01T00:00:00Z" },
    }
    const w = await prepared(row("feat/x-2"), row("feat/x-3"), row("feat/x-4"))
    putPulls(w, Object.fromEntries(Object.entries(pulls).map(([number, facts]) => [number, { closedAt: null, isCrossRepository: false, ...facts }])))
    putRecord(orch(w.a), "feat/x-2", [request(12)])
    const lines = String((await send(w)).stdout)
      .split("\n")
      .filter((line) => line.startsWith("HANDOFF-UNOWNED "))
    assert.equal(lines.length, 1)
    assert.match(lines[0], /^HANDOFF-UNOWNED ho-\S+ PR 13 은 .*다음: mac-b 에서 그 브랜치의 worker 를 띄우거나 `orch queue merge <PR>`/)
    assert.doesNotMatch(lines[0], /PR 1[024]/)
    const back = await handedOver()
    editItem(back.b, { workers: [row("feat/x-3")] })
    putPulls(back, { "13": { headRefName: "feat/x-3", state: "OPEN", closedAt: null, isCrossRepository: false } })
    assert.match(String((await giveBack(back)).stdout), /^HANDOFF-UNOWNED ho-\S+ PR 13 은 .*mac-a 가 띄운 worker 의 PR 이 아니면.*확인하고/m, "되돌릴 때는 원래 맥이 다시 맡을 수 있다고 알린다")
    const none = await prepared()
    assert.doesNotMatch(String((await send(none)).stdout), /HANDOFF-UNOWNED/)
  })
})

describe("받는 맥의 저장", () => {
  test("이미 받은 인계가 새 검증 기록과 함께 다시 와도 저장하지 못하면 회신하지 않고, 저장하면 넘겨받은 브랜치를 적는다", async () => {
    const w = world()
    ok(await send(w))
    ok(await syncB(w))
    const received = () => readRecords(w.b.repo)[0]
    assert.equal(received().verifiedBranches, undefined)
    putRecord(orch(w.a), "feat/x", [request(1)])
    ok(await send(w))
    writeFileSync(putRecord(orch(w.b), "feat/x", []), "{")
    assert.doesNotMatch(String((await syncB(w)).stdout), /HANDOFF-RECEIVED/)
    putRecord(orch(w.b), "feat/x", [])
    assert.match(String((await syncB(w)).stdout), /^HANDOFF-RECEIVED /m)
    assert.deepEqual([types(w.b), received().verifiedBranches], [["request"], ["feat/x"]])
  })

  test("저장하지 못하면 맡지 않고 처음 한 번 알리며, 고친 뒤 다시 받으면 맡는다", async () => {
    const w = world()
    putRecord(orch(w.a), "feat/x", [request(1)])
    ok(await send(w))
    const file = putRecord(orch(w.b), "feat/x", [])
    writeFileSync(file, "{")
    assert.match(String((await syncB(w)).stdout), /^HANDOFF-VERIFICATION-WAIT ho-\S+ feat\/x 의 독립 검증 기록을 저장하지 못해 맡지 않았다/m)
    assert.match(String((await syncB(w)).stdout), /^HANDOFF-WAIT ho-\S+ feat\/x/m)
    assert.deepEqual([items(w.b), readRecords(w.b.repo)], [[], []])
    assert.notEqual(holder(w).holder?.mac, "env-b")
    putRecord(orch(w.b), "feat/x", [])
    assert.match(String((await syncB(w)).stdout), /^HANDOFF-RECEIVED /m)
    assert.deepEqual(types(w.b), ["request"])
  })

  test("진행 중이던 검증은 중단으로 받고, 같은 메시지를 두 번 받아도 사건이 늘거나 새 담당자가 멈추지 않는다", async () => {
    const w = world()
    putRecord(orch(w.a), "feat/x", [request(1), assign(1)])
    ok(await send(w))
    ok(await syncB(w))
    assert.deepEqual(types(w.b), ["request", "assign", "stopped"])
    assert.equal(verificationHold(recordEvents(orch(w.b), "feat/x"), 1)?.code, "verification-stopped", "받은 맥에서도 그 PR 의 머지를 막는다")
    addToRecord(orch(w.b), "feat/x", assign(1, "r1", "ctx_b"))
    ok(await send(w))
    assert.equal(box(w).filter((message) => message.to === "mac-b").length, 2)
    ok(await syncB(w))
    assert.deepEqual(types(w.b), ["request", "assign", "stopped", "assign"])
  })

  test("되돌아온 기능은 그동안 붙은 사건까지 받고, 원래 맥이 다시 검증을 적는다", async () => {
    const w = await handedOver()
    const passed = [request(1), assign(1), fail(1, HEAD)]
    await append(w.b, "feat/x", ...passed)
    ok(await giveBack(w))
    assert.equal(box(w).at(-1)!.body.split("\n")[0], "orch-handoff v2")
    assert.match(String((await syncA(w)).stdout), /^HANDOFF-RECEIVED /m)
    assert.deepEqual(recordEvents(orch(w.a), "feat/x"), passed)
    await append(w.a, "feat/x", request(1, "r2"))
    assert.equal(types(w.a).length, 4)
    await assert.rejects(append(w.b, "feat/x", request(1, "r3")), /에 넘겼다/)
  })

  test("되돌릴 때 기록을 보낼 수 없으면 worker 를 멈추기 전에 원래 맥에 알린다", async () => {
    const w = await handedOver()
    writeFileSync(putRecord(orch(w.b), "feat/x", []), "{")
    const back = await giveBack(w)
    assert.equal(back.status, 1)
    assert.match(String(back.stdout), /^HANDOFF-RETURN-FAILED issue-7 ho-\S+ 독립 검증 기록을 함께 보낼 수 없다/m)
    assert.equal(rawBox(w).closed, undefined)
    assert.match(String((await syncA(w)).stdout), /독립 검증 기록을 함께 보낼 수 없다/)
  })
})

describe("가져오기 요청의 되돌림", () => {
  test("PR 조회가 한 번 실패해 되돌리지 못하면 한 번 알리고, 다음 --sync 가 이어서 되돌린다", async () => {
    const w = await handedOver()
    editItem(w.b, prRow({ repo: "", number: 12 }))
    pullAsked(w)
    assert.match(String((await syncB(w)).stdout), /^HANDOFF-RETURN-FAILED issue-7 .*PR 12 의 브랜치를 읽지 못했다/m)
    assert.doesNotMatch(String((await syncB(w)).stdout), /HANDOFF-RETURN-FAILED|HANDOFF-SENT/)
    putPulls(w, { "12": { headRefName: "feat/x" } })
    assert.match(String((await syncB(w)).stdout), /^HANDOFF-SENT issue-7 /m)
  })
})

describe("메시지 형식", () => {
  const message = (over: Partial<HandoffMessage> = {}): HandoffMessage => ({
    kind: "request",
    id: "ho-20261201000000-abcd",
    issue: ISSUE,
    from: "env-a",
    to: "env-b",
    branch: "feat/x",
    commit: "a".repeat(40),
    item: "feat-a",
    summary: "요약",
    ...over,
  })
  const read = (m: { subject: string; body: string }) => parseMessage(m.subject, m.body)

  test("옛 버전은 v2 를 버리고, 새 버전은 옛 버전이 보낸 v1 을 그대로 읽는다", () => {
    const v2 = formatMessage(message({ verifications: [{ branch: "feat/x", events: [request(1)] }] }))
    assert.equal(parseMessageV1(v2.subject, v2.body), null)
    assert.equal(read(v2)?.verifications?.length, 1)
    const v1 = formatMessage(message())
    assert.deepEqual(read(v1), parseMessageV1(v1.subject, v1.body))
  })

  test("v2 인데 기록이 없거나 깨졌고, v1 인데 기록이 있으면 버린다", () => {
    const v2 = formatMessage(message({ verifications: [{ branch: "feat/x", events: [request(1)] }] }))
    const field = (value: unknown) => v2.body.replace(/^verifications: .*$/m, `verifications: ${Buffer.from(JSON.stringify(value)).toString("base64url")}`)
    const bodies = [
      v2.body.replace(/^verifications: .*\n/m, ""),
      v2.body.replace("orch-handoff v2", "orch-handoff v1"),
      field([]),
      field([{ version: 2, branch: "feat/x", events: [] }]),
      field([{ version: 1, branch: "feat/x", events: [{ type: "new" }] }]),
      field([{ version: 1, branch: "", events: [] }]),
    ]
    for (const body of bodies) assert.equal(read({ subject: v2.subject, body }), null, body)
  })
})

describe("함께 넘길 브랜치를 고른다", () => {
  const targets = (w: World) => (readRecords(w.a.repo)[0].verificationTargets ?? []).map(({ branch, prs }) => [branch, ...prs])
  const queue = (w: World, rows: Array<Record<string, unknown>>) => {
    mkdirSync(join(orch(w.a), "queue"), { recursive: true })
    writeFileSync(
      join(orch(w.a), "queue", "launch-wait.json"),
      JSON.stringify(rows.map((row, at) => ({ id: `w${at}`, command: "launch", args: [], cwd: w.a.repo, registeredAt: 1, notifiedAt: null, ...row }))),
    )
  }
  const specFile = (w: World, name: string) => {
    const file = join(w.root, `${name}.md`)
    writeFileSync(file, `# 일\n\n브랜치: \`feat/${name}\`\n`)
    return file
  }

  test("이 기능의 worker, 클라우드 세션, 대기 지시서, 함께 넘기는 지시서, PR 줄의 브랜치만 PR 번호와 함께 적는다", async () => {
    const w = world()
    const elsewhere = join(w.root, "elsewhere")
    putPulls(w, { "14": { headRefName: "feat/pr" } })
    putRecord(orch(w.a), "feat/pr", [request(12)])
    editItem(w.a, {
      workers: [
        { role: "impl", worktree: "a", branch: "", status: "done" },
        { role: "impl", worktree: "b", branch: "feat/both", pr: 12, status: "done" },
        { role: "impl", worktree: "c", branch: "feat/away", pr: 31, status: "done" },
      ],
      // 12 는 두 저장소에 다 있다. 이 저장소를 경로로 적은 줄도 이 저장소의 PR 이다
      ...prRow({ repo: "", number: 12 }, { repo: elsewhere, number: 12 }, { repo: elsewhere, number: 31 }, { repo: w.a.repo, number: 14 }, { repo: "", number: 0 }, { repo: "", number: 1.5 }),
    })
    const cloud = (id: string, pr: number, edit: Record<string, unknown>) => cloudRow(id, w.a.repo, { state: "ended", item: "feat-a", branch: `feat/${id}`, pr, prBy: "mark", ...edit })
    await asMac(w, w.a, () => editCloudRecords(w.a.repo, (rows) => void rows.push(cloud("cloud", 21, {}), cloud("cloud-other", 22, { item: "x" }), cloud("cloud-guess", 23, { prBy: "branch" }))))
    queue(w, [
      { item: "feat-a", spec: specFile(w, "wait") },
      { item: "feat-b", spec: specFile(w, "wait-other") },
    ])
    const specs = ["브랜치: `feat/spec`\n", "", "브랜치 줄이 없는 지시서\n"]
    const done = await asMac(w, w.a, () => captured(() => sendHandoff(handoffEnv(w.a.repo, w.a.board), "feat-a", "mac-b", "넘긴다.", { specs })).value)
    assert.equal(done.code, 0)
    assert.deepEqual(targets(w), [["feat/x"], ["feat/both"], ["feat/wait"], ["feat/cloud", 21], ["feat/spec"], ["feat/pr", 12, 14]])
    assert.deepEqual(readRecords(w.a.repo)[0].specs, [specs[0], specs[2]], "빈 지시서는 보내지 않는다")
  })

  test("넘길 브랜치가 없으면 목록을 적지 않고, 검증 기록이 없으면 회신을 기다리는 시각을 적지 않는다", async () => {
    const w = world()
    editItem(w.a, { branch: "" })
    ok(await send(w))
    const [record] = readRecords(w.a.repo)
    assert.deepEqual([record.verificationTargets, record.messageVersion, record.sentAt], [undefined, undefined, undefined])
    const verified = world()
    putRecord(orch(verified.a), "feat/x", [request(1)])
    assert.equal((await send(verified, { FAKE_ORCA_FAIL: "1" })).status, 1)
    assert.deepEqual([readRecords(verified.a.repo)[0].messageVersion, readRecords(verified.a.repo)[0].verifiedBranches], [2, ["feat/x"]], "보내지 못했어도 닿았을 수 있어 적는다")
    ok(await send(verified))
    assert.ok(readRecords(verified.a.repo)[0].sentAt)
  })

  test("다시 보낼 때는 앞에서 고른 브랜치를 쓰고, 목록이 없는 옛 기록이면 지금 항목과 지시서에서 다시 고른다", async () => {
    const w = world()
    putRecord(orch(w.a), "feat/w", [request(1)])
    putRecord(orch(w.a), "feat/spec", [request(2)])
    editItem(w.a, { workers: [{ role: "impl", worktree: "wt", branch: "feat/w", status: "done" }] })
    assert.equal((await send(w, { FAKE_ORCA_FAIL: "1" })).status, 1)
    editItem(w.a, { workers: [] })
    ok(await send(w))
    assert.deepEqual(sentBranches(w), ["feat/w"])
    editItem(w.a, { workers: [{ role: "impl", worktree: "wt", branch: "feat/w", status: "done" }] })
    await asMac(w, w.a, () => writeRecord(w.a.repo, { ...readRecords(w.a.repo)[0], verificationTargets: undefined, specs: ["브랜치: `feat/spec`\n"] }))
    ok(await send(w))
    assert.deepEqual(sentBranches(w, 1), ["feat/w", "feat/spec"])
    assert.deepEqual(targets(w), [["feat/x"], ["feat/w"], ["feat/spec"]])
  })

  test("다른 저장소의 PR 에 독립 검증 기록이 있으면 보내지 않고, 머지 큐가 적은 사건만 있으면 보낸다", async () => {
    const w = world()
    const elsewhere = join(w.root, "elsewhere")
    editItem(w.a, prRow({ repo: elsewhere, number: 30 }))
    putRecord(join(elsewhere, ".orch"), "feat/away", [request(30)])
    const refused = await send(w)
    assert.match(String(refused.stdout), /^HANDOFF-REFUSED 다른 저장소의 PR 30 에 독립 검증 기록이 있다/m)
    assert.deepEqual([box(w).length, readRecords(w.a.repo).length], [0, 0])
    putRecord(join(elsewhere, ".orch"), "feat/away", [merge(30, "attempt")])
    ok(await send(w))
  })

  test("GitHub 가 PR 의 브랜치 이름을 비워 답하면 보내지 않는다", async () => {
    const w = world()
    editItem(w.a, prRow({ repo: "", number: 12 }))
    for (const headRefName of ["", null, 7]) {
      putPulls(w, { "12": { headRefName } })
      assert.match(String((await send(w)).stdout), /^HANDOFF-REFUSED PR 12 의 브랜치를 읽지 못했다/m)
    }
    assert.equal(box(w).length, 0)
  })

  test("포크가 연 같은 이름의 PR 은 맡을 사람이 없다고 알리지 않고, PR 을 읽지 못하면 브랜치로 알린다", async () => {
    const pull = { headRefName: "feat/x-3", state: "OPEN", closedAt: null, isCrossRepository: true }
    for (const [fail, expected] of [
      [[], /^(?![^]*HANDOFF-UNOWNED)/],
      [["pr list"], /^HANDOFF-UNOWNED ho-\S+ feat\/x-3 의 PR\(조회 실패\) 은 .*mac-b 도 자동으로 맡지 않는다/m],
    ] as const) {
      const w = world()
      editItem(w.a, { workers: [{ role: "impl", worktree: "wt", branch: "feat/x-3", status: "done" }] })
      putPulls(w, { "13": pull })
      writeFileSync(w.gh, JSON.stringify({ ...JSON.parse(readFileSync(w.gh, "utf8")), fail }))
      const done = await send(w)
      ok(done)
      assert.match(String(done.stdout), expected)
    }
  })

  test("사람이 다시 보내면 회신 없음을 이번에도 알리게 하고, 루프가 다시 보내면 알린 표시를 둔다", async () => {
    const w = world()
    putRecord(orch(w.a), "feat/x", [request(1)])
    ok(await send(w))
    const noticedAt = "2026-12-24T00:00:00.000Z"
    const mark = () => asMac(w, w.a, () => writeRecord(w.a.repo, { ...readRecords(w.a.repo)[0], noticedAt }))
    await mark()
    await asMac(w, w.a, () => captured(() => sendHandoff(handoffEnv(w.a.repo, w.a.board), "feat-a", "mac-b", undefined, { auto: true })))
    assert.equal(readRecords(w.a.repo)[0].noticedAt, noticedAt)
    ok(await send(w))
    assert.equal(readRecords(w.a.repo)[0].noticedAt, undefined)
  })
})
