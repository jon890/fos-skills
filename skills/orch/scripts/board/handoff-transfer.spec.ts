// 맥 사이 인계(board/board-handoff.ts)의 보내기, 받기, 회신을 두 맥의 git 메모리 가짜, GitHub 메모리 모델, 가짜 orca 로 끝까지 본다.
// 준비 도구는 handoff-world.ts 에 있다. 분배 확장, 주소 변경, 되돌리기는 handoff-*.spec.ts 의 다른 파일이 본다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { writeBoard } from "../lib/board/board-file.ts"
import { boardSteps } from "../lib/board/board.ts"
import { pathOf } from "../lib/paths.ts"
import { mergedOps } from "../lib/board/board-ops.ts"
import { stagesOf } from "../core/milestones.ts"
import { describe, test, type TestContext } from "node:test"
import { claimBody, parseMarker } from "../lib/distribution/claims.ts"
import { cloudRecords, editCloudRecords } from "../lib/cloud/records.ts"
import { issuesFile, syncIssues } from "../lib/board/issues.ts"
import { cloudRow } from "../../tests/helpers/cloud-world.ts"
import { captured, handoffEnv, sendHandoff } from "./board-handoff.ts"
import {
  formatAddress,
  formatMessage,
  formatReturnFailed,
  lockFile,
  parseAddress,
  parseMessage,
  parseReturnFailed,
  readRecords,
  writeRecord,
  remoteSender,
  summaryProblem,
} from "../lib/distribution/handoff-records.ts"
import { setRepoCoordinator } from "../lib/distribution/multi-mac-policy.ts"
import { claimMarker, ISSUE, KEY } from "../../tests/helpers/claims-data.ts"
import {
  A,
  B,
  SUMMARY,
  asMac,
  world,
  handoff,
  send,
  syncB,
  syncA,
  items,
  issue,
  box,
  ok,
  holder,
  gitIn,
  giveBack,
  handedOver,
  byEnvironment,
  type Mac,
  type World,
  rawBox,
} from "../../tests/helpers/handoff-world.ts"

describe("맥 사이 인계", () => {
  test("보내기, 받기, 회신, 원본 정리가 이어지고 다시 돌려도 바뀌지 않는다", async () => {
    const w = world()
    const sent = await send(w)
    ok(sent)
    assert.match(String(sent.stdout), /^HANDOFF-SENT feat-a ho-\S+ mac-b$/m)
    const id = /HANDOFF-SENT feat-a (\S+)/.exec(String(sent.stdout))![1]
    assert.equal(items(w.a)[0].handoff, id, "송신 보드에 원본과 인계 대기가 보인다")
    assert.equal(holder(w).pending?.to, B.id, "이슈에 받는 맥을 적은 넘김 댓글이 있다")
    assert.equal(box(w).length, 1)

    const received = await syncB(w)
    ok(received)
    assert.match(String(received.stdout), /^HANDOFF-RECEIVED issue-7 /m)
    const got = items(w.b).find((row) => row.id === "issue-7")!
    assert.equal(got.issue, ISSUE)
    assert.equal(got.title, "두 맥 인계")
    assert.equal(got.status, "wait")
    assert.equal(got.claim, "맡음: jon890 / 회사 맥")
    assert.equal(got.handoff, undefined, "회신 뒤 수신 대기를 푼다")
    assert.equal(holder(w).holder?.mac, B.id)
    assert.equal(items(w.a).length, 1, "회신을 처리하기 전에는 원본이 남는다")

    const done = await syncA(w)
    ok(done)
    assert.match(String(done.stdout), /^HANDOFF-DONE feat-a \S+ 원본 항목을 내렸다$/m)
    assert.equal(items(w.a).length, 0)

    // 재시작 뒤 같은 확인을 반복해도 항목과 댓글이 늘지 않는다
    const comments = issue(w).comments.length
    ok(await syncB(w))
    ok(await syncA(w))
    assert.equal(items(w.b).length, 1)
    assert.equal(issue(w).comments.length, comments)
  })

  test("미커밋 변경, push 하지 않은 커밋, GitHub 에 없는 브랜치는 보내지 않는다", async () => {
    const w = world()
    writeFileSync(join(w.worktree, "dirty.txt"), "x")
    let done = await send(w)
    assert.equal(done.status, 1)
    assert.match(String(done.stdout), /커밋하지 않은 변경/)
    rmSync(join(w.worktree, "dirty.txt"))
    gitIn(w, w.worktree, "commit", "-q", "--allow-empty", "-m", "local")
    done = await send(w)
    assert.equal(done.status, 1)
    assert.match(String(done.stdout), /로컬 끝\(\w+\)이 GitHub 브랜치 끝/)
    // GitHub 에 없는데 로컬 브랜치만 있으면 push 하지 않은 일이다. 로컬에도 없으면 브랜치 없는 인계다(아래 테스트)
    gitIn(w, w.a.repo, "branch", "feat/none")
    writeFileSync(w.a.board, JSON.stringify({ items: [{ ...items(w.a)[0], branch: "feat/none" }] }))
    done = await send(w)
    assert.match(String(done.stdout), /GitHub 에 feat\/none 브랜치가 없다/)
    assert.equal(box(w).length, 0)
    assert.equal(issue(w).comments.length, 1, "거절하면 넘김 댓글도 달지 않는다")
    assert.equal(readRecords(w.a.repo).length, 0)
  })

  test("워크트리를 지운 브랜치에 push 하지 않은 로컬 커밋이 남았으면 보내지 않는다", async () => {
    const w = world()
    gitIn(w, w.worktree, "commit", "-q", "--allow-empty", "-m", "local only")
    gitIn(w, w.a.repo, "worktree", "remove", "--force", w.worktree)
    const done = await send(w)
    assert.equal(done.status, 1)
    assert.match(String(done.stdout), /로컬 끝\(\w+\)이 GitHub 브랜치 끝/)
  })

  test("받는 맥이 이슈 제목을 읽지 못해도 이슈 번호로 항목을 올리고 인계를 이어 간다", async () => {
    const w = world()
    ok(await send(w))
    writeFileSync(w.gh, JSON.stringify({ ...JSON.parse(readFileSync(w.gh, "utf8")), fail: ["--jq .title"] }))
    const done = await syncB(w)
    ok(done)
    assert.match(String(done.stdout), /HANDOFF-RECEIVED issue-7/)
    assert.equal(items(w.b)[0].title, "이슈 #7")
  })

  test("이 맥이 맡지 않았거나 일하는 worker 가 있거나 등록하지 않은 상대면 보내지 않는다", async () => {
    const w = world()
    writeFileSync(w.a.board, JSON.stringify({ items: [{ ...items(w.a)[0], workers: [{ worktree: "wt-x", role: "impl", status: "working" }] }] }))
    assert.match(String((await send(w)).stdout), /일하는 worker\(wt-x\)/)
    writeFileSync(w.a.board, JSON.stringify({ items: [{ ...items(w.a)[0], workers: [] }] }))
    const state = JSON.parse(readFileSync(w.gh, "utf8"))
    state.issues[KEY].comments = [{ id: 1, ...claimMarker("jon890", B) }]
    writeFileSync(w.gh, JSON.stringify(state))
    assert.match(String((await send(w)).stdout), /이 맥이 맡은 이슈가 아니다/)
    assert.match(String((await handoff(w.a, "feat-a", "--on", "mac-z", "--summary", SUMMARY)).stdout), /등록한 상대\(mac-b\)가 아니다/)
  })

  test("전송이 실패하면 원본과 기록을 남기고 같은 명령으로 같은 인계를 다시 보낸다", async () => {
    const w = world()
    const failed = await send(w, { FAKE_ORCA_FAIL: "1" })
    assert.equal(failed.status, 1)
    assert.match(String(failed.stdout), /보내지 못했다.*원본과 기록은 남았다/)
    const [record] = readRecords(w.a.repo)
    assert.equal(record.state, "recorded")
    assert.equal(items(w.a)[0].handoff, record.id)
    const retried = await send(w, {}, "다른 요약")
    ok(retried)
    assert.match(String(retried.stdout), new RegExp(`HANDOFF-SENT feat-a ${record.id} `))
    assert.equal(issue(w).comments.filter((c) => parseMarker(c.body)?.kind === "handoff").length, 1, "넘김 댓글을 다시 달지 않는다")
    assert.equal(parseMessage(box(w)[0].subject, box(w)[0].body)?.summary, SUMMARY, "재시도는 같은 본문을 쓴다")
  })

  test("같은 이슈의 다른 항목은 앞 인계가 끝나기 전에 넘기지 않는다", async () => {
    const w = world()
    const [first] = items(w.a)
    writeFileSync(w.a.board, JSON.stringify({ items: [first, { ...first, id: "feat-b", title: "둘째 일" }] }))
    ok(await send(w))
    const other = await handoff(w.a, "feat-b", "--on", B.environment, "--summary", "둘째 일의 요약이다.")
    assert.equal(other.status, 1, String(other.stdout))
    assert.match(String(other.stdout), new RegExp(`^HANDOFF-REFUSED 같은 이슈의 인계 ho-\\S+ 가 다른 항목\\(${first.id}\\)으로 진행 중이다`, "m"))
    assert.equal(items(w.a)[1].handoff, undefined)
    assert.equal(box(w).length, 1)
  })

  test("같은 인계가 다시 오면 항목을 더하지 않고 회신을 다시 보낸다", async () => {
    const w = world()
    ok(await send(w))
    ok(await syncB(w))
    ok(await send(w))
    const again = await syncB(w)
    ok(again)
    assert.match(String(again.stdout), /HANDOFF-RECEIVED issue-7/)
    assert.equal(items(w.b).length, 1)
    assert.equal(box(w).filter((m) => m.to === A.environment).length, 2)
    assert.equal(issue(w).comments.filter((c) => parseMarker(c.body)?.kind === "claim").length, 2, "받는 맥의 맡음은 한 번만 단다")
  })

  test("받는 맥이 맡지 못하면 수신 항목을 작업 대기로 두고 다음 sync 에서 이어 간다", async () => {
    const w = world()
    ok(await send(w))
    const ghState = JSON.parse(readFileSync(w.gh, "utf8"))
    ghState.fail = ['-f body=<!-- orch-claim v1 {"kind":"claim"']
    writeFileSync(w.gh, JSON.stringify(ghState))
    const waiting = await syncB(w)
    ok(waiting)
    assert.match(String(waiting.stdout), /HANDOFF-WAIT issue-7 /)
    assert.equal(items(w.b)[0].status, "wait")
    assert.equal(items(w.b)[0].handoff, readRecords(w.a.repo)[0].id, "맡기 전에는 받는 중으로 남는다")
    assert.equal(items(w.a).length, 1, "송신 원본도 남는다")
    writeFileSync(w.gh, JSON.stringify({ ...JSON.parse(readFileSync(w.gh, "utf8")), fail: [] }))
    const resumed = await syncB(w)
    ok(resumed)
    assert.match(String(resumed.stdout), /HANDOFF-RECEIVED issue-7/)
    ok(await syncA(w))
    assert.equal(items(w.a).length, 0)
  })

  test("회신이 와도 받는 맥의 맡음이 보이지 않으면 원본을 내리지 않는다", async () => {
    const w = world()
    ok(await send(w))
    const [record] = readRecords(w.a.repo)
    // 받는 맥이 맡음 없이 회신만 보낸 것처럼 우편함에 회신을 넣는다
    const { subject, body } = formatMessage({ kind: "reply", id: record.id, issue: ISSUE, branch: "feat/x", commit: record.commit, from: B.id, to: A.id, summary: "" })
    const mail = JSON.parse(readFileSync(w.box, "utf8"))
    mail.messages.push({ id: "msg_x", to: A.environment, from_handle: `${B.coordinator} on ${B.device}`, subject, body, sequence: 99 })
    writeFileSync(w.box, JSON.stringify(mail))
    const done = await syncA(w)
    ok(done)
    assert.match(String(done.stdout), /HANDOFF-WAIT feat-a 회신은 왔지만/)
    assert.equal(items(w.a).length, 1)
  })

  test("늦은 회신 사이 원본 항목이 바뀌었으면 지우지 않는다", async () => {
    const w = world()
    ok(await send(w))
    ok(await syncB(w))
    writeFileSync(w.a.board, JSON.stringify({ items: [{ ...items(w.a)[0], handoff: "ho-20990101000000-zzzz" }] }))
    const done = await syncA(w)
    ok(done)
    assert.match(String(done.stdout), /HANDOFF-DONE feat-a \S+ 원본 항목이 바뀌어 남겼다/)
    assert.equal(items(w.a).length, 1)
  })

  test("등록하지 않은 코디네이터가 보낸 인계는 처리하지 않는다", async () => {
    const w = world()
    ok(await send(w))
    const mail = JSON.parse(readFileSync(w.box, "utf8"))
    mail.messages[0].from_handle = `term_stranger on ${A.device}`
    writeFileSync(w.box, JSON.stringify(mail))
    const done = await syncB(w)
    ok(done)
    assert.match(String(done.stdout), /HANDOFF-SKIP msg_1 보낸 쪽\(term_stranger on DEVICE-A\)이 이 저장소에 등록한 상대 코디네이터가 아니다/)
    assert.equal(items(w.b).length, 0)
  })

  test("단계 없는 인계를 받으면 기본 단계를 넣어, 작업 중으로 바꾸고 머지까지 마무리할 수 있다", async () => {
    const w = world()
    ok(await send(w))
    ok(await syncB(w))
    const got = items(w.b).find((row) => row.id === "issue-7")!
    assert.equal(got.stages, "merge=1")
    assert.deepEqual(
      got.details.filter((line: { text: string }) => /^\d+\./.test(line.text)),
      [{ text: "1. PR 머지", done: false }],
    )
    await asMac(w, w.b, () => {
      assert.equal(writeBoard(w.b.board, [{ kind: "set", id: "issue-7", status: "doing", fields: { pr: "9" } }]).code, 0, "doing 항목에 진행률이 있다")
      const item = items(w.b)[0]
      const merged = mergedOps(item, boardSteps("issue-7", w.b.board)!, stagesOf(item)!, "9", "merge", { last: true, doneAfter: null, note: null })
      assert.equal(merged.done, true)
      assert.equal(writeBoard(w.b.board, merged.ops).code, 0)
    })
    assert.equal(items(w.b)[0].status, "done")
  })

  test("받는 저장소에 board.steps 가 있으면 그 단계를 넣는다", async () => {
    const w = world()
    const config = await asMac(w, w.b, () => pathOf("config", w.b.repo))
    mkdirSync(dirname(config), { recursive: true })
    writeFileSync(config, JSON.stringify({ board: { steps: ["[pr] PR", "[merge] 머지"] } }))
    ok(await send(w))
    ok(await syncB(w))
    assert.equal(items(w.b)[0].stages, "pr=1,merge=2")
  })

  test("상대 등록이 틀려 거절한 인계는 읽은 것으로 적지 않고, 알림은 한 번만 내며, 설정을 고치고 다시 --sync 하면 한 번 처리한다", async () => {
    const w = world()
    ok(await send(w))
    const mail = JSON.parse(readFileSync(w.box, "utf8"))
    mail.messages[0].from_handle = `term_new on ${A.device}`
    writeFileSync(w.box, JSON.stringify(mail))
    assert.match(String((await syncB(w)).stdout), /HANDOFF-SKIP msg_1 /)
    const again = await syncB(w)
    ok(again)
    assert.doesNotMatch(String(again.stdout), /HANDOFF-SKIP/, "설정이 그대로면 알림을 되풀이하지 않는다")
    assert.match(String(again.stdout), /^HANDOFF-SYNC 0$/m)
    await asMac(w, w.b, () => assert.ok(setRepoCoordinator(w.b.repo, A.id, "term_new")))
    const fixed = await syncB(w)
    ok(fixed)
    assert.match(String(fixed.stdout), /^HANDOFF-RECEIVED issue-7 /m)
    assert.equal(items(w.b).length, 1)
    assert.match(String((await syncB(w)).stdout), /^HANDOFF-SYNC 0$/m, "받은 뒤에는 다시 처리하지 않는다")
  })

  test("보류했던 메시지가 설정을 고친 뒤 다른 이유로 끝 거절되면 그 이유를 알린다", async () => {
    const w = world()
    ok(await send(w))
    const mail = JSON.parse(readFileSync(w.box, "utf8"))
    mail.messages[0].from_handle = `term_new on ${A.device}`
    mail.messages[0].body = mail.messages[0].body.replace(ISSUE, "https://github.com/other/repo/issues/7")
    writeFileSync(w.box, JSON.stringify(mail))
    assert.match(String((await syncB(w)).stdout), /HANDOFF-SKIP msg_1 보낸 쪽/)
    await asMac(w, w.b, () => assert.ok(setRepoCoordinator(w.b.repo, A.id, "term_new")))
    assert.match(String((await syncB(w)).stdout), /HANDOFF-SKIP msg_1 이슈 저장소\(other\/repo\)/)
  })

  test("옛 seen.json 에 적힌 메시지는 그대로 읽은 것으로 본다", async () => {
    const w = world()
    ok(await send(w))
    const dir = await asMac(w, w.b, () => dirname(lockFile(w.b.repo)))
    writeFileSync(join(dir, "seen.json"), JSON.stringify(["msg_1"]) + "\n")
    const done = await syncB(w)
    ok(done)
    assert.match(String(done.stdout), /^HANDOFF-SYNC 0$/m)
    assert.equal(items(w.b).length, 0)
  })

  test("보낸 쪽이 등록한 코디네이터 handle 과 같아도 다른 맥 표시가 없으면 로컬 메시지로 보고 처리하지 않는다", async () => {
    const w = world()
    ok(await send(w))
    const mail = JSON.parse(readFileSync(w.box, "utf8"))
    mail.messages[0].from_handle = A.coordinator
    writeFileSync(w.box, JSON.stringify(mail))
    const done = await syncB(w)
    ok(done)
    assert.match(String(done.stdout), /HANDOFF-SKIP msg_1 보낸 쪽\(term_aaaa\)이 다른 맥에서 온 메시지가 아니다/)
    assert.equal(items(w.b).length, 0)
  })
})

// 띄우기 대기 목록에 이 항목의 띄우기를 넣는다. 목록의 꼴은 lib/launch/launch-queue.ts 의 LaunchWait 다
const waitFile = (mac: Mac) => join(mac.repo, ".orch", "queue", "launch-wait.json")
const waits = (mac: Mac): string[] => (JSON.parse(readFileSync(waitFile(mac), "utf8")) as Array<{ id: string }>).map((row) => row.id)

function enqueue(mac: Mac, rows: Array<{ id: string; item: string } & Record<string, unknown>>): void {
  mkdirSync(dirname(waitFile(mac)), { recursive: true })
  writeFileSync(
    waitFile(mac),
    JSON.stringify(
      rows.map((row) => ({ command: "launch", spec: join(mac.repo, `${row.id}.md`), args: ["--spec", `${row.id}.md`], cwd: mac.repo, registeredAt: Date.now(), notifiedAt: null, ...row })),
    ),
  )
}

describe("직접 넘긴 기능의 띄우기 대기 항목", () => {
  test("보내면 그 기능의 대기 항목만 지워, 자리가 나도 보낸 맥에서 다시 띄우지 않는다", async () => {
    const w = world()
    enqueue(w.a, [
      { id: "w1", item: "feat-a" },
      { id: "w2", item: "feat-b" },
      { id: "w3", item: "feat-a", claimedAt: Date.now() },
    ])
    ok(await send(w))
    assert.deepEqual(waits(w.a), ["w2", "w3"], "다른 기능의 항목과 이미 띄우는 중인 항목은 둔다")
  })

  test("준비만 했거나 거절됐으면 대기 항목을 남긴다", async () => {
    const w = world()
    enqueue(w.a, [{ id: "w1", item: "feat-a" }])
    ok(await handoff(w.a, "feat-a", "--prepare", "--on", B.environment))
    assert.deepEqual(waits(w.a), ["w1"])
    ok(await handoff(w.a, "feat-a", "--prepare", "--cancel"))
    assert.deepEqual(waits(w.a), ["w1"])
    writeFileSync(join(w.worktree, "dirty.txt"), "x")
    assert.equal((await send(w)).status, 1)
    assert.deepEqual(waits(w.a), ["w1"])
  })

  test("전송에 실패하면 대기 항목을 남기고, 다시 보내 성공하면 지운다", async () => {
    const w = world()
    enqueue(w.a, [{ id: "w1", item: "feat-a" }])
    assert.equal((await send(w, { FAKE_ORCA_FAIL: "1" })).status, 1)
    assert.deepEqual(waits(w.a), ["w1"])
    ok(await send(w))
    assert.deepEqual(waits(w.a), [])
  })

  test("받은 기능을 되돌려 보내도 대기 항목을 지운다", async () => {
    const w = await handedOver()
    enqueue(w.b, [{ id: "w1", item: "issue-7" }])
    writeFileSync(w.b.board, JSON.stringify({ items: [{ ...items(w.b)[0], workers: [] }] }))
    ok(await giveBack(w))
    assert.deepEqual(waits(w.b), [])
  })

  test("항목이 흡수한 기능의 대기 항목도 지운다", async () => {
    const w = world()
    writeFileSync(w.a.board, JSON.stringify({ items: [{ ...items(w.a)[0], absorbed: ["feat-old"] }] }))
    enqueue(w.a, [{ id: "w1", item: "feat-old" }])
    ok(await send(w))
    assert.deepEqual(waits(w.a), [])
  })

  test("맥의 가져오기 요청으로 되돌려 보내도 대기 항목을 지운다", async () => {
    const w = await handedOver()
    byEnvironment(w)
    writeFileSync(w.b.board, JSON.stringify({ items: [{ ...items(w.b)[0], workers: [] }] }))
    enqueue(w.b, [{ id: "w1", item: "issue-7" }])
    ok(await handoff(w.a, "--pull", readRecords(w.a.repo)[0].id))
    const back = await syncB(w)
    ok(back)
    assert.match(String(back.stdout), /^HANDOFF-SENT issue-7 /m)
    assert.deepEqual(waits(w.b), [])
  })

  test("전송 실패로 알았지만 상대에게 닿았으면, 회신을 받을 때 넘기기 전에 등록한 대기 항목을 지운다", async () => {
    const w = world()
    const before = Date.now() - 60_000
    writeFileSync(w.a.board, JSON.stringify({ items: [{ ...items(w.a)[0], absorbed: ["feat-old"] }] }))
    enqueue(w.a, [
      { id: "w0", item: "feat-old", registeredAt: before },
      { id: "w1", item: "feat-a", registeredAt: before },
      { id: "w2", item: "feat-b", registeredAt: before },
      { id: "w3", item: "feat-a", registeredAt: Date.now() + 60_000 },
      { id: "w4", item: "feat-a", registeredAt: before, claimedAt: Date.now() },
    ])
    const key = w.a.env.ORCA!
    const orca = w.orca.get(key)!
    w.orca.set(key, (argv, env) => {
      const done = orca(argv, env)
      return argv[1] === "send" ? { code: 1, stdout: "", stderr: "시간 초과", timedOut: true } : done
    })
    assert.equal((await send(w)).status, 1)
    w.orca.set(key, orca)
    assert.deepEqual(waits(w.a), ["w0", "w1", "w2", "w3", "w4"])
    ok(await syncB(w))
    assert.match(String((await syncA(w)).stdout), /^HANDOFF-DONE feat-a /m)
    assert.deepEqual(waits(w.a), ["w2", "w3", "w4"], "인계 뒤에 새로 등록한 항목과 이미 띄우는 중인 항목은 둔다")
  })

  test("대기 목록을 읽지 못해도 --sync 는 이유를 내고 끝까지 돈다", async () => {
    const w = world()
    mkdirSync(dirname(waitFile(w.a)), { recursive: true })
    ok(await send(w))
    ok(await syncB(w))
    writeFileSync(waitFile(w.a), "{")
    const done = await syncA(w)
    ok(done)
    assert.match(String(done.stdout), /^HANDOFF-DONE feat-a /m)
    assert.match(String(done.stdout), /^HANDOFF-WAIT .*띄우기 대기 목록을 읽지 못했다/m)
  })
})

describe("인계 본문의 보낸 맥과 받는 맥", () => {
  // 우편함의 마지막 메시지 본문에서 한 줄을 바꾼다
  const rewrite = (w: World, from: string, to: string) => {
    const mail = JSON.parse(readFileSync(w.box, "utf8"))
    const last = mail.messages.at(-1)
    assert.ok(last.body.includes(`\n${from}\n`))
    last.body = last.body.replace(`\n${from}\n`, `\n${to}\n`)
    writeFileSync(w.box, JSON.stringify(mail))
  }

  test("인계 요청의 from 이 등록한 상대가 아니면 보류하고 한 번만 알리며, 맞으면 받는다", async () => {
    const w = world()
    ok(await send(w))
    rewrite(w, `from: ${A.id}`, "from: env-x")
    const held = await syncB(w)
    ok(held)
    assert.match(String(held.stdout), /^HANDOFF-SKIP msg_1 .*env-x/m)
    assert.equal(items(w.b).length, 0)
    assert.equal(holder(w).pending?.to, B.id, "이슈를 맡지 않는다")
    const again = await syncB(w)
    assert.doesNotMatch(String(again.stdout), /HANDOFF-SKIP/)
    assert.match(String(again.stdout), /^HANDOFF-SYNC 0$/m)
    rewrite(w, "from: env-x", `from: ${A.id}`)
    assert.match(String((await syncB(w)).stdout), /^HANDOFF-RECEIVED issue-7 /m)
  })

  test("회신의 to 가 이 맥이 아니면 보류하고 한 번만 알리며, 맞으면 원본을 내린다", async () => {
    const w = world()
    ok(await send(w))
    ok(await syncB(w))
    rewrite(w, `to: ${A.id}`, "to: env-x")
    const held = await syncA(w)
    ok(held)
    assert.match(String(held.stdout), /^HANDOFF-SKIP msg_2 .*env-x/m)
    assert.equal(items(w.a).length, 1, "원본을 내리지 않는다")
    const again = await syncA(w)
    assert.doesNotMatch(String(again.stdout), /HANDOFF-SKIP/)
    assert.match(String(again.stdout), /^HANDOFF-SYNC 0$/m)
    rewrite(w, "to: env-x", `to: ${A.id}`)
    assert.match(String((await syncA(w)).stdout), /^HANDOFF-DONE feat-a /m)
    assert.equal(items(w.a).length, 0)
  })
})

describe("인계 메시지와 요약", () => {
  test("주소 변경과 되돌림 실패 메시지 꼴을 쓰고 다시 읽으며, 틀린 꼴은 버린다", async () => {
    const address = { from: "env-b", to: "env-a", coordinator: "term_new-1" }
    const a = formatAddress(address)
    assert.equal(a.subject, "[orch 주소 변경] env-b")
    assert.deepEqual(parseAddress(a.subject, a.body), address)
    assert.equal(parseAddress(a.subject, a.body.replace("term_new-1", "run:abc")), null, "터미널 handle 이 아닌 주소는 받지 않는다")
    assert.equal(parseAddress("[orch 주소 변경] env-c", a.body), null, "제목과 본문의 보낸 맥이 다르면 버린다")
    const failed = { id: "ho-20261206000000-abcd", from: "env-b", to: "env-a", reason: "private-words" as const }
    const f = formatReturnFailed(failed)
    assert.deepEqual(parseReturnFailed(f.subject, f.body), failed)
    assert.equal(parseReturnFailed(f.subject, f.body.replace("private-words", "아무 글")), null, "정해 둔 이유 낱말만 받는다")
  })

  test("메시지 꼴을 쓰고 다시 읽는다", async () => {
    const m = { kind: "request" as const, id: "ho-20261206000000-abcd", issue: ISSUE, branch: "feat/x", commit: "a".repeat(40), from: A.id, to: B.id, summary: SUMMARY }
    const { subject, body } = formatMessage(m)
    assert.equal(subject, "[orch 인계] ho-20261206000000-abcd")
    assert.deepEqual(parseMessage(subject, body), m)
    assert.equal(parseMessage("[orch 인계 회신] ho-20261206000000-abcd", body), null, "제목과 본문의 종류가 다르면 버린다")
  })

  test("지시서 본문은 요약 구분 줄과 따로 오가고, 칸이 깨지면 메시지를 버린다", async () => {
    const spec = "---\nloop: {none: 테스트}\n---\n# 제목\n\n본문에 --- 줄이 있다.\n"
    const m = { kind: "request" as const, id: "ho-20261206000000-abcd", issue: ISSUE, branch: "feat/x", commit: "a".repeat(40), from: A.id, to: B.id, summary: SUMMARY, specs: [spec] }
    const { subject, body } = formatMessage(m)
    assert.equal(body.includes(spec), false, "지시서 원문은 본문에 그대로 들어가지 않는다")
    assert.deepEqual(parseMessage(subject, body), m)
    assert.equal(parseMessage(subject, body.replace(/specs: \S+/, "specs: !!!")), null, "specs 칸이 문자열 배열이 아니면 버린다")
  })

  test("PR 줄의 번호와 머지 여부는 요약과 따로 오가고, 칸이 깨지면 메시지를 버린다", async () => {
    const rows = [
      { number: 1, pr: 11, merged: true },
      { number: 2, pr: 12, merged: false },
    ]
    const m = { kind: "request" as const, id: "ho-20261206000000-abcd", issue: ISSUE, branch: "feat/x", commit: "a".repeat(40), from: A.id, to: B.id, summary: SUMMARY, rows }
    const { subject, body } = formatMessage(m)
    assert.equal(body.includes('"merged"'), false, "PR 줄 원문은 본문에 그대로 들어가지 않는다")
    assert.equal(body.includes("/Users"), false)
    assert.deepEqual(parseMessage(subject, body), m)
    assert.equal(parseMessage(subject, body.replace(/pr_rows: \S+/, "pr_rows: !!!")), null, "pr_rows 칸이 줄 목록이 아니면 버린다")
  })

  test("다른 맥 메시지의 보낸 쪽을 터미널과 장치 이름으로 나누고, 접미어가 없거나 꼴이 틀리면 로컬로 본다", async () => {
    assert.deepEqual(remoteSender("term_615 on work-mac-01"), { terminal: "term_615", device: "work-mac-01" })
    assert.deepEqual(remoteSender("term_x on Kim's MacBook Pro"), { terminal: "term_x", device: "Kim's MacBook Pro" }, "장치 이름의 공백은 장치 이름에 남긴다")
    assert.deepEqual(remoteSender("term_x on a on b"), { terminal: "term_x", device: "a on b" })
    for (const local of ["term_x", "", undefined, " term_x on A", "term_x  on A", "term_x on "]) assert.equal(remoteSender(local), null, `로컬 꼴: ${JSON.stringify(local)}`)
  })

  test("요약은 한 문단 500자 이하이고 코드, 경로, 비공개 낱말을 넣지 않는다", async () => {
    const words = [{ word: "secretword", line: 1 }]
    assert.equal(summaryProblem(SUMMARY, words), null)
    assert.match(summaryProblem("가".repeat(501), words) ?? "", /500자 이하/)
    assert.match(summaryProblem("첫 문단\n\n둘째 문단", words) ?? "", /한 문단/)
    assert.match(summaryProblem("`npm test` 를 고쳤다", words) ?? "", /코드/)
    assert.match(summaryProblem("설정은 /Users/me/x 에 있다", words) ?? "", /파일 경로/)
    assert.match(summaryProblem("SecretWord 를 고쳤다", words) ?? "", /비공개 낱말/)
  })
})

const setItem = (mac: Mac, change: Record<string, unknown>) => writeFileSync(mac.board, JSON.stringify({ items: [{ ...items(mac)[0], ...change }] }))
const unattended = (mac: Mac) => writeFileSync(mac.env.ORCH_MACHINE_CONFIG!, JSON.stringify({ machine: { unattended: true } }))

function setComments(w: World, comments: Array<{ login: string; body: string }>): void {
  const state = JSON.parse(readFileSync(w.gh, "utf8"))
  state.issues[KEY].comments = comments.map((comment, at) => ({ id: at + 1, ...comment }))
  writeFileSync(w.gh, JSON.stringify(state))
}

const handOver = (from: typeof A, to: string, id: string) => ({ login: "jon890", body: claimBody({ kind: "handoff", mac: from.id, name: from.name, to, handoff: id }, "jon890") })

// 맞는 git 명령만 실패로 답한다. 나머지는 메모리 git 이 답한다
function failGit(t: TestContext, w: World, matches: (args: string[]) => boolean): void {
  const run = w.git.run
  t.mock.method(w.git, "run", function (this: typeof w.git, args: string[], call?: Parameters<typeof run>[1]) {
    return matches(args) ? { code: 128, stdout: "", stderr: "fatal: 가짜 실패\n" } : run.call(this, args, call)
  })
}

describe("보내기 전에 거절하는 조건", () => {
  // 거절하면 기록도 댓글도 메시지도 남지 않아 이 맥에서 이어서 일할 수 있다
  const cases: Array<{ name: string; prepare?: (w: World, t: TestContext) => void; args?: string[]; env?: (w: World) => NodeJS.ProcessEnv; why: RegExp }> = [
    { name: "보드에 없는 항목", args: ["none", "--on", B.environment, "--summary", SUMMARY], why: /보드에 항목이 없다: none$/m },
    { name: "이슈 칸이 빈 항목", prepare: (w) => setItem(w.a, { issue: "" }), why: /feat-a 에 이슈 링크가 없다/ },
    { name: "이슈 칸이 글이 아닌 항목", prepare: (w) => setItem(w.a, { issue: 7 }), why: /feat-a 에 이슈 링크가 없다/ },
    { name: "이슈 주소가 틀린 항목", prepare: (w) => setItem(w.a, { issue: "이슈-7" }), why: /이슈 저장소\(이슈-7\)가/ },
    {
      name: "이슈가 다른 저장소의 것인 항목",
      prepare: (w) => setItem(w.a, { issue: "https://github.com/jon890/other/issues/7" }),
      why: /이슈 저장소\(jon890\/other\)가 이 저장소의 origin\(jon890\/fos-skills\)과 다르다/,
    },
    { name: "origin 을 읽지 못하는 저장소", prepare: (w, t) => failGit(t, w, (args) => args.includes("remote")), why: /origin\(읽지 못함\)과 다르다/ },
    { name: "요약이 없는 첫 인계", args: ["feat-a", "--on", B.environment], why: /--summary 로 지금까지 한 일과/ },
    { name: "요약에 비공개 낱말이 있는 인계", args: ["feat-a", "--on", B.environment, "--summary", "secretword 를 고쳤다"], why: /인계 요약에 비공개 낱말이 있다/ },
    {
      name: "사람 없는 인스턴스에 비공개 낱말 목록이 없는 인계",
      prepare: (w) => unattended(w.a),
      env: (w) => ({ ORCH_PRIVATE_WORDS: join(w.root, "no-words.txt") }),
      why: /사람 없는 인스턴스인데 비공개 낱말 목록이 없어/,
    },
    {
      name: "이 맥이 이미 다른 맥에 넘기는 중인 이슈",
      prepare: (w) => setComments(w, [claimMarker("jon890", A), handOver(A, "env-c", "ho-20261224000000-abcd")]),
      why: /이 맥이 맡은 이슈가 아니다\(넘기는 중/,
    },
    { name: "GitHub 브랜치를 읽지 못한 항목", prepare: (w, t) => failGit(t, w, (args) => args.includes("ls-remote")), why: /GitHub 브랜치를 읽지 못했다: fatal/ },
    { name: "워크트리 목록을 읽지 못한 항목", prepare: (w, t) => failGit(t, w, (args) => args.includes("worktree")), why: /워크트리 목록을 읽지 못해 보내지 않는다/ },
    { name: "워크트리 상태를 읽지 못한 항목", prepare: (w, t) => failGit(t, w, (args) => args.includes("status")), why: /커밋하지 않은 변경이 있거나 상태를 읽지 못했다/ },
  ]
  for (const { name, prepare, args, env, why } of cases)
    test(`보내지 않고 이유를 알린다: ${name}`, async (t) => {
      const w = world()
      prepare?.(w, t)
      const comments = issue(w).comments.length
      const from = { ...w.a, env: { ...w.a.env, ...env?.(w) } }
      const done = await handoff(from, ...(args ?? ["feat-a", "--on", B.environment, "--summary", SUMMARY]))
      assert.equal(done.status, 1, `${done.stdout}${done.stderr}`)
      assert.match(String(done.stdout), /^HANDOFF-REFUSED /m)
      assert.match(String(done.stdout), why)
      assert.deepEqual([box(w).length, issue(w).comments.length, readRecords(w.a.repo).length], [0, comments, 0])
    })
})

describe("보내기를 막지 않는 조건", () => {
  test("워크트리를 지웠고 로컬 브랜치가 GitHub 와 같으면 저장소가 다른 커밋을 열고 있어도 보낸다", async () => {
    const w = world()
    gitIn(w, w.a.repo, "worktree", "remove", "--force", w.worktree)
    ok(await send(w))
    assert.equal(readRecords(w.a.repo)[0].branch, "feat/x")
  })

  test("사람이 있는 맥은 비공개 낱말 목록이 없어도 보낸다", async () => {
    const w = world()
    ok(await send(w, { ORCH_PRIVATE_WORDS: join(w.root, "no-words.txt") }))
  })

  test("다른 기능의 클라우드 작업은 보내기를 막지 않고, 흡수한 기능의 끝난 기록만 이 항목의 것으로 고친다", async () => {
    const w = world()
    setItem(w.a, { absorbed: ["feat-old"] })
    const cloud = (id: string, state: "running" | "ended", item: string | null) => cloudRow(id, w.a.repo, { state, item })
    await asMac(w, w.a, () => editCloudRecords(w.a.repo, (rows) => void rows.push(cloud("c1", "running", "feat-b"), cloud("c2", "ended", "feat-old"), cloud("c3", "ended", null))))
    ok(await send(w))
    assert.deepEqual(
      (await asMac(w, w.a, () => cloudRecords(w.a.repo))).map((row) => row.item),
      ["feat-b", "feat-a", null],
    )
  })

  test("앞 인계의 항목이 보드에서 사라졌으면 같은 이슈의 항목으로 이어 보낸다", async () => {
    const w = world()
    assert.equal((await send(w, { FAKE_ORCA_FAIL: "1" })).status, 1)
    const [{ id, state }] = readRecords(w.a.repo)
    assert.equal(state, "recorded")
    writeFileSync(w.a.board, JSON.stringify({ items: [{ ...items(w.a)[0], id: "feat-c" }] }))
    const again = await handoff(w.a, "feat-c", "--on", B.environment)
    ok(again)
    assert.match(String(again.stdout), new RegExp(`^HANDOFF-SENT feat-c ${id} mac-b$`, "m"))
  })
})

describe("앞 인계를 이어 보낼 때", () => {
  test("요약을 바꿔 다시 보내도 앞 인계의 본문을 보내고 그 사실을 알린다", async () => {
    const w = world()
    assert.equal((await send(w, { FAKE_ORCA_FAIL: "1" })).status, 1)
    const same = await send(w)
    ok(same)
    assert.doesNotMatch(String(same.stdout), /HANDOFF-WAIT/)
    const changed = await send(w, {}, "바꾼 요약이다.")
    ok(changed)
    assert.match(String(changed.stdout), /^HANDOFF-WAIT ho-\S+ 앞 인계의 본문으로 다시 보낸다$/m)
    assert.ok(box(w).at(-1)!.body.endsWith(SUMMARY))
  })

  test("그 사이 이슈를 다른 맥이 맡았거나 받은 맥이 또 넘기는 중이면 기록만 남기고 보내지 않는다", async () => {
    for (const later of [
      (id: string) => [claimMarker("jon890", A), handOver(A, B.id, id), claimMarker("jon890", B, { handoff: id }), handOver(B, "env-c", "ho-20261224000000-abcd")],
      () => [claimMarker("jon890", { id: "env-c", name: "셋째 맥" })],
    ]) {
      const w = world()
      assert.equal((await send(w, { FAKE_ORCA_FAIL: "1" })).status, 1)
      const [{ id }] = readRecords(w.a.repo)
      setComments(w, later(id))
      const done = await send(w)
      assert.equal(done.status, 1)
      assert.match(String(done.stdout), new RegExp(`^HANDOFF-REFUSED 넘김 댓글을 달지 못했다: .*인계 기록 ${id} 는 남았다$`, "m"))
      assert.deepEqual([box(w).length, readRecords(w.a.repo)[0].state], [0, "recorded"])
    }
  })

  test("보내지 못한 인계는 --sync 를 돌려도 대기 항목을 지우지 않고, 보낸 인계는 회신 전에도 남은 대기 항목을 지운다", async () => {
    const w = world()
    const registeredAt = Date.now() - 60_000
    const rows = [
      { id: "w1", item: "feat-a", registeredAt },
      { id: "w2", item: "feat-a", registeredAt, outcome: { at: 1, code: 1 } },
      { id: "w3", item: undefined as unknown as string, registeredAt },
    ]
    enqueue(w.a, rows)
    assert.equal((await send(w, { FAKE_ORCA_FAIL: "1" })).status, 1)
    ok(await syncA(w))
    assert.deepEqual(waits(w.a), ["w1", "w2", "w3"])
    ok(await send(w))
    enqueue(w.a, rows)
    ok(await syncA(w))
    assert.deepEqual(waits(w.a), ["w2", "w3"], "이미 끝난 줄과 항목을 모르는 줄은 둔다")
  })
})

describe("루프가 넘기는 인계", () => {
  const auto = (w: World) => asMac(w, w.a, () => captured(() => sendHandoff(handoffEnv(w.a.repo, w.a.board), "feat-a", B.environment, SUMMARY, { auto: true })).value)

  test("사람이 단 준비 표시가 있으면 넘기지 않고 표시를 그대로 둔다", async () => {
    const w = world()
    ok(await handoff(w.a, "feat-a", "--prepare", "--on", B.environment))
    await assert.rejects(auto(w), /사람이 단 인계 준비 표시 ho-\S+ 가 있어 루프가 넘기지 않는다/)
    assert.deepEqual([readRecords(w.a.repo)[0].state, box(w).length], ["preparing", 0])
  })
})

test("이슈를 바꾸고 첫 틱 전에 인계로 내린 항목의 옛 이슈는 닫지 않는다", async () => {
  const w = world()
  const old = "jon890/fos-skills#8"
  const gh = JSON.parse(readFileSync(w.gh, "utf8"))
  gh.issues[old] = { title: "옛 이슈", state: "open", comments: [], assignees: [] }
  gh.repos = { "jon890/fos-skills": { visibility: "public", owner: "jon890", default_branch: "main" } }
  writeFileSync(w.gh, JSON.stringify(gh))
  const now = new Date().toISOString()
  await asMac(w, w.a, () =>
    issuesFile(w.a.repo).write((path) => {
      mkdirSync(dirname(path), { recursive: true })
      const record = {
        item: "feat-a",
        feature: null,
        issue: "https://github.com/jon890/fos-skills/issues/8",
        token: null,
        state: "linked",
        reason: null,
        missing: 0,
        project: "none",
        request: null,
        linkedAt: now,
        createdAt: now,
        updatedAt: now,
      }
      writeFileSync(path, JSON.stringify({ baseline: {}, items: { "feat-a": record }, closures: {} }))
    }),
  )
  ok(await send(w))
  ok(await syncB(w))
  const done = await syncA(w)
  ok(done)
  assert.match(String(done.stdout), /^ISSUE-DETACHED feat-a: 보드의 이슈가 \S+\/8 에서 \S+ 로 바뀌었다/m)
  assert.match(String(done.stdout), /^HANDOFF-DONE feat-a \S+ 원본 항목을 내렸다$/m)
  for (let n = 0; n < 3; n += 1) assert.deepEqual(await asMac(w, w.a, () => syncIssues(w.a.repo)), [])
  const state = JSON.parse(readFileSync(w.gh, "utf8")).issues[old]
  assert.deepEqual([state.state, state.comments], ["open", []])
})

test("이슈가 업무 관리에서 온 것이면 그 사실을 함께 보내고, 이슈 기록이 다른 이슈의 것이면 출처를 적지 않는다", async () => {
  for (const [linked, source] of [
    [ISSUE, "task"],
    ["https://github.com/jon890/fos-skills/issues/8", undefined],
  ] as const) {
    const w = world()
    await asMac(w, w.a, () =>
      issuesFile(w.a.repo).write((path) => {
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, JSON.stringify({ version: 1, items: { "feat-a": { issue: linked, source: "task" } } }))
      }),
    )
    ok(await send(w))
    assert.equal(parseMessage(box(w)[0].subject, box(w)[0].body)?.issueSource, source)
  }
})

describe("인계를 받는 조건", () => {
  const received = (w: World) => readRecords(w.b.repo).find((r) => r.role === "receive")
  const deliverAgain = async (w: World) => ok(await send(w))

  test("받는 맥에 같은 번호의 항목이 있으면 겹치지 않는 이름으로 올린다", async () => {
    const w = world()
    writeFileSync(w.b.board, JSON.stringify({ items: ["issue-7", "issue-7-2"].map((id) => ({ id, title: "다른 저장소의 일", status: "wait" })) }))
    ok(await send(w))
    ok(await syncB(w))
    assert.deepEqual(
      items(w.b).map((item) => [item.id, item.issue]),
      [
        ["issue-7", undefined],
        ["issue-7-2", undefined],
        ["issue-7-3", ISSUE],
      ],
    )
    assert.equal(received(w)?.returned, undefined, "처음 받은 기능은 되돌아온 것으로 적지 않는다")
  })

  test("이 저장소의 origin 을 읽지 못하면 메시지를 버리지 않고 다음 --sync 에서 받는다", async (t) => {
    const w = world()
    ok(await send(w))
    failGit(t, w, (args) => args.includes("remote"))
    await syncB(w)
    assert.equal(received(w), undefined)
    t.mock.restoreAll()
    assert.match(String((await syncB(w)).stdout), /^HANDOFF-RECEIVED issue-7 /m)
  })

  test("같은 이슈의 항목에서 worker 가 일하는 동안은 받지 않고, 끝나면 제목을 바꾸지 않고 그 항목에 받는다", async () => {
    const w = world()
    ok(await send(w))
    const mine = { id: "mine", title: "내가 정한 제목", status: "wait", issue: ISSUE }
    const worker = (status: string) => writeFileSync(w.b.board, JSON.stringify({ items: [{ ...mine, workers: [{ role: "impl", worktree: "wt", status }] }] }))
    worker("working")
    assert.match(String((await syncB(w)).stdout), /^HANDOFF-WAIT mine 같은 이슈를 이 맥에서 이미 작업 중이라 받지 않았다/m)
    assert.equal(received(w), undefined)
    worker("done")
    assert.match(String((await syncB(w)).stdout), /^HANDOFF-RECEIVED mine /m)
    assert.deepEqual(
      items(w.b).map((item) => item.title),
      ["내가 정한 제목"],
    )
  })

  test("항목만 올리고 기록을 남기지 못했으면 그 항목에 이어 받는다", async () => {
    const w = world()
    ok(await send(w))
    writeFileSync(w.b.board, JSON.stringify({ items: [{ id: "issue-7", title: "두 맥 인계", status: "wait", issue: ISSUE, handoff: readRecords(w.a.repo)[0].id }] }))
    assert.match(String((await syncB(w)).stdout), /^HANDOFF-RECEIVED issue-7 /m)
    assert.equal(items(w.b).length, 1)
  })

  test("받은 적이 있거나 다른 이슈를 넘긴 기록, 준비 표시만 있으면 되돌아온 기능으로 적지 않는다", async () => {
    const w = world()
    ok(await send(w))
    const [sent] = readRecords(w.a.repo)
    const peer = { id: A.id, environment: A.environment, coordinator: A.coordinator }
    await asMac(w, w.b, () => {
      writeRecord(w.b.repo, { ...sent, peer, id: "ho-20261224000000-aaaa", role: "receive", state: "replied" })
      writeRecord(w.b.repo, { ...sent, peer, id: "ho-20261224000000-bbbb", state: "preparing" })
      writeRecord(w.b.repo, { ...sent, peer, id: "ho-20261224000000-cccc", issue: ISSUE.replace(/7$/, "8") })
    })
    ok(await syncB(w))
    assert.equal(readRecords(w.b.repo).find((r) => r.id === sent.id)?.returned, undefined)
  })

  test("원본 항목의 인계 표시가 이 맥이 보낸 인계가 아니거나 이슈의 넘김 댓글이 이 요청의 것이 아니면 받지 않는다", async () => {
    const forge = (w: World, change: { to?: string; id?: string }) => {
      const comment = issue(w).comments.at(-1)!
      const marker = parseMarker(comment.body)!
      setComments(w, [...issue(w).comments.slice(0, -1), { ...comment, body: claimBody({ ...marker, to: change.to ?? marker.to, handoff: change.id ?? marker.handoff }, comment.login) }])
    }
    const ghost = "ho-20261224000000-zzzz"
    for (const [mark, change] of [
      [ghost, {}],
      ["sent", { to: "env-c" }],
      ["sent", { id: ghost }],
    ] as const) {
      const w = await handedOver()
      const [sent] = readRecords(w.a.repo)
      await asMac(w, w.a, () => writeRecord(w.a.repo, { ...sent, state: "sent" }))
      const handoffId = mark === "sent" ? sent.id : mark
      writeFileSync(w.a.board, JSON.stringify({ items: [{ id: "feat-a", title: "두 맥 인계", status: "wait", issue: ISSUE, handoff: handoffId }] }))
      ok(await giveBack(w))
      forge(w, change)
      assert.match(String((await syncA(w)).stdout), new RegExp(`^HANDOFF-WAIT feat-a 같은 이슈의 다른 인계\\(${handoffId}\\)가 진행 중이라 받지 않았다`, "m"))
      assert.equal(items(w.a)[0].handoff, handoffId)
    }
  })

  test("맡기를 기다리던 인계는 메시지가 받은편지함에서 밀려나거나 항목이 지워져도 다음 --sync 가 이어 가고, 질문 전달만 볼 때는 이어 가지 않는다", async () => {
    const w = world()
    ok(await send(w))
    const { comments } = issue(w)
    setComments(w, comments.slice(0, -1))
    assert.match(String((await syncB(w)).stdout), /^HANDOFF-WAIT issue-7 맡음 댓글을 달지 못해/m)
    setComments(w, comments)
    writeFileSync(w.box, JSON.stringify({ ...rawBox(w), messages: [] }))
    writeFileSync(w.b.board, JSON.stringify({ items: [] }))
    ok(await handoff(w.b, "--sync", "--run", "run_b", "--relay-only"))
    assert.equal(received(w)?.state, "registered")
    assert.match(String((await syncB(w)).stdout), /^HANDOFF-RECEIVED issue-7 /m)
    assert.deepEqual([items(w.b)[0].id, items(w.b)[0].title], ["issue-7", "두 맥 인계"])
    assert.equal(rawBox(w).messages.length, 1)
    assert.equal(String((await syncB(w)).stdout), "HANDOFF-SYNC 0\n", "끝난 인계는 다시 회신하지 않는다")
    assert.equal(rawBox(w).messages.length, 1)
  })

  test("메시지 없이 이어 가는 회신은 지금 등록한 주소로, 등록에서 빠진 상대면 받을 때의 주소로 보낸다", async () => {
    const C = { id: "env-c", environment: "mac-c", coordinator: "term_cccc" }
    const moved = { id: A.id, environment: A.environment, coordinator: "term_a_new" }
    for (const [peers, target] of [
      [[C, moved], "term_a_new"],
      [[C], A.coordinator],
    ] as const) {
      const w = world()
      ok(await send(w))
      const stuck = await syncB(w, { FAKE_ORCA_FAIL: "1" })
      assert.match(String(stuck.stdout), /^HANDOFF-WAIT issue-7 회신을 보내지 못했다/m)
      assert.equal(received(w)?.state, "claimed")
      writeFileSync(w.box, JSON.stringify({ ...rawBox(w), messages: [] }))
      writeFileSync(join(w.b.repo, ".orch", "peer-boundary.json"), JSON.stringify({ version: 1, peers }))
      assert.match(String((await syncB(w)).stdout), /^HANDOFF-RECEIVED issue-7 /m)
      assert.equal(rawBox(w).messages.at(-1)?.target, target)
    }
  })

  test("받기를 마친 인계가 다시 와도 지운 항목을 되살리거나 되돌리려고 단 새 인계 표시를 지우지 않는다", async () => {
    const w = world()
    ok(await send(w))
    ok(await syncB(w))
    writeFileSync(w.b.board, JSON.stringify({ items: [{ ...items(w.b)[0], handoff: "ho-20261224000000-abcd" }] }))
    await deliverAgain(w)
    ok(await syncB(w))
    assert.equal(items(w.b)[0].handoff, "ho-20261224000000-abcd")
    writeFileSync(w.b.board, JSON.stringify({ items: [] }))
    await deliverAgain(w)
    ok(await syncB(w))
    assert.deepEqual(items(w.b), [])
  })
})
