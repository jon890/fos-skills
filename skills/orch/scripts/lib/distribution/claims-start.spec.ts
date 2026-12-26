// worker 를 띄우기 전의 맡음 확인(lib/launch/claim-start.ts, lib/distribution/claims.ts 의 startCheck)을 대역 gh 로 본다.

import assert from "node:assert/strict"
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { after, describe, test } from "node:test"
import { claimBody, startCheck } from "./claims.ts"
import { writeRecord } from "./handoff-records.ts"
import { claimStartRefusal as startRefusal, issueStartRefusal } from "../launch/claim-start.ts"
import { withGitHub } from "../github/port.ts"
import type { LaunchRetry } from "../launch/launch-retry.ts"
import { FileIssuesGitHub } from "../../../tests/fixtures/issues-github.ts"
import type { MemoryFailure, MemoryMethod } from "../../../tests/fixtures/github-memory-model.ts"
import { claimFixture, claimMarker, inClaim, ISSUE, ME, PEER } from "../../../tests/helpers/claims-fixture.ts"
import { POLICY } from "../../../tests/fixtures/multi-mac.ts"

const claimStartRefusal = (repo: string, id: string) => startRefusal(repo, id, { out: (line) => void process.stdout.write(`${line}\n`), err: (line) => void process.stderr.write(`${line}\n`) })

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

// 판정은 이 프로세스에서 돌아 환경 변수를 잠시 바꾼다
async function refusal(...args: Parameters<typeof claimFixture>): Promise<{ reason: string | null; repo: string; board: string }> {
  const e = claimFixture(...args)
  roots.push(e.root)
  return { reason: await inClaim(e, () => claimStartRefusal(e.repo, "feat-a")), repo: e.repo, board: e.board }
}

describe("worker 시작 전 맡음 확인", () => {
  test("다른 저장소 띄우기가 설정의 보드 경로를 읽음", async () => {
    // 그 저장소 설정이 옛 .omc 보드를 가리키는데 보드는 .orch/board.json 에 있다
    const e = claimFixture()
    roots.push(e.root)
    writeFileSync(join(e.repo, ".orch", "config.json"), JSON.stringify({ finish: { board: ".omc/board.json" } }))
    const write = process.stderr.write
    let stderr = ""
    process.stderr.write = ((chunk: string) => {
      stderr += chunk
      return true
    }) as typeof process.stderr.write
    let reason: string | null
    try {
      reason = await inClaim(e, () => claimStartRefusal(e.repo, "feat-a"))
    } finally {
      process.stderr.write = write
    }
    assert.match(reason ?? "", /orch board claim feat-a/, "보드를 읽어 맡음을 확인한다")
    assert.doesNotMatch(stderr, /보드를 읽지 못해/)
    assert.match(stderr, /finish\.board\(\.omc\/board\.json\)에 파일이 없어 .*\.orch\/board\.json 를 읽는다/)
  })

  test("이 맥이 맡은 이슈면 시작한다", async () => {
    assert.equal((await refusal([claimMarker("jon890", ME)])).reason, null)
  })

  test("이슈를 연결하지 않은 항목은 확인 없이 시작한다", async () => {
    assert.equal((await refusal([], {}, { issue: undefined })).reason, null)
    assert.equal((await refusal([], {}, null)).reason, null, "보드에 항목이 없어도 지금처럼 시작한다")
  })

  test("항목이 없거나 이슈 칸이 빈 항목은 이슈를 조회하지 않고 시작하고, 이슈 칸이 틀린 항목은 시작하지 않는다", async () => {
    const e = claimFixture([claimMarker("jon890", PEER)])
    roots.push(e.root)
    await inClaim(e, () => {
      for (const item of [undefined, { id: "feat-a" }, { id: "feat-a", issue: "" }]) assert.equal(startCheck(e.repo, item).ok, true, JSON.stringify(item))
      for (const issue of [null, "업무 7", ISSUE]) assert.equal(startCheck(e.repo, { id: "feat-a", issue }).ok, false, String(issue))
    })
  })

  test("상대 맥이 맡은 이슈면 시작하지 않고 맡은 쪽을 알린다", async () => {
    const { reason } = await refusal([claimMarker("jon890", PEER)])
    assert.match(reason ?? "", /맡지 않았다\(맡음: jon890 \/ 회사 맥\)/)
  })

  test("맡은 쪽이 없으면 맡겠다고 알린 뒤 시작하라고 안내한다", async () => {
    assert.match((await refusal()).reason ?? "", /orch board claim feat-a/)
  })

  test("넘기는 중이면 시작하지 않는다", async () => {
    const handoff = { login: "jon890", body: claimBody({ kind: "handoff", mac: ME.id, name: ME.name, to: PEER.id, toName: PEER.name, handoff: "ho-20261206000000-abcd" }, "jon890") }
    assert.match((await refusal([claimMarker("jon890", ME), handoff])).reason ?? "", /넘기는 중/)
  })

  test("시작 전 확인이 보드의 맡은 쪽 표시를 이슈에 맞춘다", async () => {
    const { board } = await refusal([claimMarker("jon890", PEER)], {}, { claim: "맡음: jon890 / 개인 맥" })
    assert.equal(JSON.parse(readFileSync(board, "utf8")).items[0].claim, "맡음: jon890 / 회사 맥")
  })

  test("작성자 권한 조회가 404 가 아닌 이유로 실패하면 맡은 쪽 없음으로 보지 않고 시작하지 않는다", async () => {
    assert.match((await refusal([claimMarker("jon890", ME)], { fail: ["/permission"] })).reason ?? "", /권한을 확인하지 못했다/)
  })

  test("이슈 조회에 실패하면 시작하지 않는다", async () => {
    assert.match((await refusal([claimMarker("jon890", ME)], { fail: ["/comments"] })).reason ?? "", /확인하지 못해 시작하지 않는다/)
  })

  test("이슈가 없는 항목도 인계 준비 표시가 있으면 보류하고, 표시가 없으면 맡음 확인 없이 시작한다", async () => {
    const e = claimFixture([], {}, { issue: undefined })
    roots.push(e.root)
    await inClaim(e, async () => {
      assert.equal(await claimStartRefusal(e.repo, "feat-a"), null)
      writeRecord(e.repo, {
        version: 1,
        id: "ho-20261207000000-abcd",
        role: "send",
        state: "preparing",
        issue: "",
        item: "feat-a",
        peer: { id: PEER.id, environment: "peer-mac", coordinator: "term_peer" },
        branch: "",
        commit: "",
        summary: "",
        messages: [],
        updatedAt: "",
      })
      assert.match((await claimStartRefusal(e.repo, "feat-a")) ?? "", /인계\(ho-20261207000000-abcd\)를 준비하는 중이라 새 작업을 보류한다/)
    })
  })

  test("끝나지 않은 인계 기록이 있으면 이 맥이 맡았어도 보류한다", async () => {
    const e = claimFixture([claimMarker("jon890", ME)])
    roots.push(e.root)
    await inClaim(e, async () => {
      writeRecord(e.repo, {
        version: 1,
        id: "ho-20261206000000-abcd",
        role: "receive",
        state: "claimed",
        issue: ISSUE,
        item: "feat-a",
        peer: { id: PEER.id, environment: "peer-mac", coordinator: "term_peer" },
        branch: "feat/x",
        commit: "a".repeat(40),
        summary: "요약",
        messages: [],
        updatedAt: "",
      })
      assert.match((await claimStartRefusal(e.repo, "feat-a")) ?? "", /인계\(ho-20261206000000-abcd\)가 끝나지 않아/)
    })
  })
})

describe("이슈를 읽지 못한 거절의 다시 시도", () => {
  // 거절 글과, 띄우기가 대기 작업을 남길 때 쓰는 원인을 함께 받는다. prepare 는 판정 전에 준비 상태를 바꾼다
  async function judged(
    comments: Parameters<typeof claimFixture>[0],
    opts: { item?: Record<string, unknown>; fail?: [MemoryMethod, MemoryFailure]; prepare?: (e: ReturnType<typeof claimFixture>) => void } = {},
  ): Promise<{ reason: string; retry: LaunchRetry | null }> {
    const e = claimFixture(comments, {}, opts.item)
    roots.push(e.root)
    opts.prepare?.(e)
    let retry: LaunchRetry | null = null
    const reason = await inClaim(e, () => {
      const memory = new FileIssuesGitHub(e.state)
      if (opts.fail) memory.failNext(...opts.fail)
      return withGitHub(memory, () => startRefusal(e.repo, "feat-a", { out: () => {}, err: () => {}, retry: (cause) => void (retry = cause) }))
    })
    assert.ok(reason, "시작을 거절한다")
    return { reason, retry }
  }
  const mine = [claimMarker("jon890", ME)]

  for (const [name, method] of [
    ["댓글", "issues.comments"],
    ["로그인 계정", "repos.currentUser"],
    ["작성자 권한", "repos.permissionText"],
  ] as const) {
    test(`${name} 조회가 시간을 넘기면 네트워크 문제로 다시 시도하고 거절 글에 원인을 적는다`, async () => {
      const { reason, retry } = await judged(mine, { fail: [method, { kind: "timeout" }] })
      assert.match(reason, /: 제한 시간 안에 답하지 않았다$/)
      assert.deepEqual(retry, { cause: "network", reason })
    })
  }

  test("연결 실패는 지금처럼 네트워크 문제로 다시 시도한다", async () => {
    const { retry } = await judged(mine, { fail: ["issues.comments", { kind: "offline" }] })
    assert.equal(retry?.cause, "network")
  })

  const handoff = { login: "jon890", body: claimBody({ kind: "handoff", mac: ME.id, name: ME.name, to: PEER.id, toName: PEER.name, handoff: "ho-20261206000000-abcd" }, "jon890") }
  for (const [name, comments, opts, text] of [
    ["다른 쪽이 맡은 이슈는", [claimMarker("jon890", PEER)], {}, /맡지 않았다\(맡음: /],
    ["넘기는 중인 이슈는", [...mine, handoff], {}, /넘기는 중/],
    ["꼴이 틀린 이슈 링크는", mine, { item: { issue: "https://github.com/jon890/fos-skills/pull/7" } }, /이슈 링크가 없거나 꼴이 틀렸다/],
    ["self 칸이 없는 머신 정책은", mine, { prepare: (e) => writeFileSync(e.env.ORCH_MULTI_MAC_POLICY!, JSON.stringify({ ...POLICY, self: undefined })) }, /self 칸/],
    ["인증 거절은", mine, { fail: ["repos.currentUser", { kind: "exit", stderr: "gh: Bad credentials (HTTP 401)\n" }] }, /HTTP 401/],
  ] as Array<[string, Parameters<typeof judged>[0], Parameters<typeof judged>[1], RegExp]>) {
    test(`${name} 다시 시도하지 않는다`, async () => {
      const { reason, retry } = await judged(comments, opts)
      assert.match(reason, text)
      assert.equal(retry, null)
    })
  }
})

describe("보드 항목 없이 이슈만 있는 요청의 맡음 확인", () => {
  const given = { id: "ho-20261207000000-abcd", role: "send", state: "done", item: "feat-a", issue: ISSUE } as Parameters<typeof writeRecord>[1]
  const held = async (mac: typeof ME | null, record: typeof given | null, issue = ISSUE) => {
    const e = claimFixture(mac ? [claimMarker("jon890", mac)] : [], {}, null)
    roots.push(e.root)
    return inClaim(e, () => {
      if (record) writeRecord(e.repo, record)
      return issueStartRefusal(e.repo, issue)
    })
  }

  test("다른 맥이 맡고 있으면 막고, 넘겼다가 이 맥이 다시 맡았거나 아무도 맡지 않았으면 시작한다", async () => {
    assert.match((await held(PEER, given)) ?? "", /맡지 않았다\(맡음: jon890 \/ 회사 맥\)/)
    assert.equal(await held(ME, given), null)
    assert.equal(await held(null, given), null)
  })

  test("그 이슈의 인계가 끝나지 않았으면 주소의 대소문자가 달라도 막는다", async () => {
    assert.match((await held(ME, { ...given, state: "sent" }, ISSUE.replace("jon890", "Jon890"))) ?? "", /인계\(ho-20261207000000-abcd\)가 끝나지 않아/)
  })

  test("인계를 쓴 적이 없는 저장소는 이슈를 읽지 않고 시작한다", async () => {
    assert.equal(await held(PEER, null), null)
  })
})
