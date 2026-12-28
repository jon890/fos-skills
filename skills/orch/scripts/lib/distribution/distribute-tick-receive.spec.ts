// 받는 인스턴스의 루프, 되돌아온 기능, 사람 없는 인스턴스에 넘기는 기준을 본다. 준비 도구는 distribute-tick-world.ts 에 있다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { KEY } from "../../../tests/helpers/claims-fixture.ts"
import { formatRelay } from "../../core/relay.ts"
import { distributeTick, relaySyncTick } from "./distribute.ts"
import { parseMessage, readRecords } from "./handoff-records.ts"
import { readSpecFiles } from "../pr/last-pr.ts"
import { readSpecFrontmatter } from "../spec/spec-frontmatter.ts"
import {
  A,
  B,
  MIN,
  T0,
  FOLDER,
  SLUG,
  world,
  gitA,
  tick,
  waitFile,
  waits,
  enqueue,
  items,
  setItems,
  box,
  ghState,
  ledger,
  kinds,
  syncB,
  handoff,
  onMac,
  patchGh,
} from "../../../tests/helpers/distribute-tick-world.ts"
import type { World } from "../../../tests/helpers/distribute-tick-world.ts"

describe("받은 기능과 사람 없는 인스턴스", () => {
  // 맥 B 도 분배를 켜고 맥 A 를 후보로 둔다
  const enableB = (w: World) => {
    writeFileSync(join(w.b.repo, ".orch", "config.json"), JSON.stringify({ distribute: { enabled: true } }))
    writeFileSync(w.b.machineConfig, JSON.stringify({ distribute: { instances: [{ id: A.id }] } }))
  }

  test("받는 인스턴스의 루프는 받은 기능을 보드에 올리고 알리며, 넘겨받은 기능을 다시 넘기지 않는다", async () => {
    const w = world()
    enableB(w)
    enqueue(w.a, "w1", "feat-a")
    await tick(w.a, 10)
    const received = await tick(w.b, 11)
    assert.deepEqual(kinds(received), ["HANDOFF-RECEIVED"])
    assert.match(received.notices[0].text, /^issue-7 ho-/)
    assert.equal(items(w.b)[0].id, "issue-7")
    // 받은 기능을 이 인스턴스가 자기 대기 목록에서 오래 기다려도 원래 맥으로 되넘기지 않는다
    enqueue(w.b, "b1", "issue-7", 12)
    const held = await tick(w.b, 40)
    assert.deepEqual(kinds(held), ["DISTRIBUTE-HELD"])
    assert.match(held.notices[0].text, /^issue-7 received 다른 인스턴스에서 넘겨받은/)
    assert.equal(box(w).filter((m) => m.to === A.environment && m.subject.startsWith("[orch 인계] ")).length, 0)
  })

  // 우편함의 마지막 메시지를 고친다
  const editMail = (w: World, change: (mail: { subject: string; body: string; from_handle: string }) => void) => {
    const mail = JSON.parse(readFileSync(w.box, "utf8"))
    change(mail.messages.at(-1))
    writeFileSync(w.box, JSON.stringify(mail))
  }

  test("등록하지 않은 상대라 보류한 인계는 코디네이터에게 한 번만 알리고, 고치면 받는다", async () => {
    const w = world()
    enableB(w)
    enqueue(w.a, "w1", "feat-a")
    await tick(w.a, 10)
    let from = ""
    editMail(w, (mail) => {
      from = mail.from_handle
      mail.from_handle = "term_stranger on DEVICE-X"
    })
    const held = await tick(w.b, 11)
    assert.deepEqual(kinds(held), ["HANDOFF-SKIP"])
    assert.match(held.notices[0].text, /^msg_\d+ 보낸 쪽\(term_stranger on DEVICE-X\)이 이 저장소에 등록한 상대 코디네이터가 아니다$/)
    assert.deepEqual((await tick(w.b, 12)).notices, [], "틱마다 되풀이하지 않는다")
    editMail(w, (mail) => void (mail.from_handle = from))
    assert.deepEqual(kinds(await tick(w.b, 13)), ["HANDOFF-RECEIVED"])
  })

  test("인계보다 가져오기 요청이 먼저 처리되면 저절로 풀리므로 상대 등록을 고치라고 알리지 않고, 다음 틱에 이어서 처리한다", async () => {
    const w = world()
    enableB(w)
    enqueue(w.a, "w1", "feat-a")
    await tick(w.a, 10)
    const { id } = readRecords(w.a.repo)[0]
    const mail = JSON.parse(readFileSync(w.box, "utf8"))
    const request = mail.messages.at(-1)
    mail.messages.push({ ...request, id: "msg_pull", sequence: request.sequence + 1, ...formatRelay({ type: "pull", id, from: A.id, to: B.id }) })
    writeFileSync(w.box, JSON.stringify(mail))
    // GitHub 에 닿지 않는 틱은 인계 요청을 미루고 질문 전달 메시지만 본다
    const log: string[] = []
    const offline = () => onMac(w.b, () => relaySyncTick(w.b.repo, "run_main", { now: () => T0 + 11 * MIN, offline: true }, (line) => void log.push(line)))
    assert.deepEqual(await offline(), [])
    assert.deepEqual(await offline(), [])
    assert.equal(log.filter((line) => line.startsWith(`HANDOFF-WAIT ${id} `)).length, 1, log.join("\n"))
    assert.deepEqual(kinds(await tick(w.b, 12)).slice(0, 2), ["HANDOFF-RECEIVED", "HANDOFF-PULL-RECEIVED"])
  })

  test("다시 봐도 같아 끝낸 메시지는 기록에만 남기고 코디네이터에게 알리지 않는다", async () => {
    const w = world()
    enableB(w)
    enqueue(w.a, "w1", "feat-a")
    await tick(w.a, 10)
    editMail(w, (mail) => void (mail.body = "깨진 본문"))
    const skipped = await tick(w.b, 11)
    assert.deepEqual(skipped.notices, [])
    assert.ok(
      skipped.log.some((line) => /^HANDOFF-SKIP msg_\d+ 인계 메시지의 꼴이 틀렸다$/.test(line)),
      skipped.log.join("\n"),
    )
  })

  test("넘길 인스턴스를 적지 않은 받기 전용 인스턴스도 받은 기능을 보드에 올리고, 자기 대기 기능은 넘기지 않는다", async () => {
    const w = world()
    writeFileSync(join(w.b.repo, ".orch", "config.json"), JSON.stringify({ distribute: { enabled: true } }))
    writeFileSync(w.b.machineConfig, JSON.stringify({}))
    enqueue(w.a, "w1", "feat-a")
    await tick(w.a, 10)
    const received = await tick(w.b, 11)
    assert.deepEqual(kinds(received), ["HANDOFF-RECEIVED"])
    assert.equal(items(w.b)[0].id, "issue-7")
    enqueue(w.b, "b1", "issue-7", 12)
    assert.deepEqual((await tick(w.b, 40)).notices, [])
  })

  test("받은 기능이 있는 채 코디네이터 터미널이 바뀌면 틱이 넘긴 맥에 새 주소를 한 번 알리고, 보내지 못하면 다시 보내며, 이슈가 닫혔으면 알리지 않는다", async () => {
    const w = world()
    enqueue(w.a, "w1", "feat-a")
    await tick(w.a, 10)
    await syncB(w)
    const told = async (terminal: string, minutes: number, extra: NodeJS.ProcessEnv = {}) => {
      const done = await tick(w.b, minutes, { ORCA_TERMINAL_HANDLE: terminal, FAKE_ORCA_SELF: terminal, ...extra })
      return [done.notices.filter((n) => n.kind.startsWith("ADDRESS")).map((n) => n.text.split(" ").slice(0, 2).join(" ")), done.log.filter((line) => line.startsWith("ADDRESS-NOTICE-FAIL ")).length]
    }
    assert.deepEqual(await told("term_b_new", 11, { FAKE_ORCA_FAIL: "1" }), [[], 1], "보내지 못한 것은 기록에만 남긴다")
    assert.deepEqual(await told("term_b_new", 12), [["env-a term_b_new"], 0])
    assert.deepEqual(await told("term_b_new", 13), [[], 0])
    patchGh(w, (state) => {
      state.issues[KEY].state = "closed"
    })
    assert.deepEqual(await told("term_b_2", 14), [[], 0])
  })

  test("되돌아온 기능은 되돌아온 뒤 새로 등록한 띄우기도 다시 넘기지 않는다", async () => {
    const w = world()
    enqueue(w.a, "w1", "feat-a")
    await tick(w.a, 10)
    await syncB(w)
    await tick(w.a, 11)
    // 받는 맥이 질문이 생겨 같은 기능을 되돌린다
    const back = await handoff(w.b, "issue-7", "--on", A.environment, "--summary", "질문이 생겨 되돌린다.")
    assert.equal(back.status, 0, back.stdout + back.stderr)
    const returned = await tick(w.a, 12)
    assert.deepEqual(kinds(returned), ["HANDOFF-RECEIVED"])
    assert.equal(ledger(w.a)[0].endReason, "returned", "되돌아온 기능은 넘긴 수에서 뺀다")
    const returnedAt = (Date.parse(readRecords(w.a.repo).find((r) => r.role === "receive")!.recordedAt!) - T0) / MIN
    // 되돌아오기 전에 등록해 둔 띄우기는 다시 넘기지 않는다
    enqueue(w.a, "old", "issue-7", returnedAt - 1)
    assert.match((await tick(w.a, returnedAt + 20)).notices[0].text, /^issue-7 received 사용자가 가져온 기능이라/)
    // 되돌아오는 일은 사용자가 가져온 때뿐이라 새로 띄운 등록도 다시 넘기지 않는다(PR4, 설계 DECISION19)
    writeFileSync(waitFile(w.a), "[]")
    await syncB(w)
    const before = box(w).length
    enqueue(w.a, "new", "issue-7", returnedAt + 1)
    const again = await tick(w.a, returnedAt + 30)
    assert.deepEqual(kinds(again), ["DISTRIBUTE-HELD"], JSON.stringify(again))
    assert.match(again.notices[0].text, /^issue-7 received /)
    assert.equal(
      box(w).filter((m) => m.subject.startsWith("[orch 인계] ")).length,
      box(w)
        .slice(0, before)
        .filter((m) => m.subject.startsWith("[orch 인계] ")).length,
      "인계를 새로 보내지 않는다",
    )
  })

  test("사람 없는 인스턴스에도 스펙 확인 전 기능을 넘기고 요약에는 기준 브랜치 스펙의 목표를 붙인다", async () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    setItems(w.a, [{ ...items(w.a)[0], feature: FOLDER }])
    mkdirSync(join(w.a.repo, FOLDER), { recursive: true })
    // 스펙을 아직 확인하지 않았고 기술 설계도 없다
    writeFileSync(join(w.a.repo, FOLDER, "spec.md"), "# 기능 A\n\n## 목표\n\n목표 첫 문장이다. 둘째 문장이다.\n")
    gitA(w, w.a.repo, "add", FOLDER)
    gitA(w, w.a.repo, "commit", "-q", "-m", "spec")
    gitA(w, w.a.repo, "push", "-q", "origin", "HEAD:refs/heads/main")
    enqueue(w.a, "w1", "feat-a", 0, { stage: "implementation 1/1" })
    const sent = await tick(w.a, 10)
    assert.deepEqual(kinds(sent), ["DISTRIBUTED"], JSON.stringify(sent))
    assert.doesNotMatch(JSON.stringify(sent), /needs-decision/)
    assert.match(box(w)[0].body, /다음 단계 implementation 1\/1\. 목표 첫 문장이다\. 둘째 문장이다\.$/, "요약에 스펙 목표의 앞 두 문장을 붙인다")
  })

  test("사람 없는 인스턴스에도 다음 단계가 기술 설계인 기능을 넘긴다", async () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    enqueue(w.a, "w1", "feat-a", 0, { stage: "technical-design" })
    assert.deepEqual(kinds(await tick(w.a, 10)), ["DISTRIBUTED"])
    assert.equal(box(w).length, 1)
  })

  const specText = (loop: string, body: string) =>
    [
      "---",
      "version: 1",
      "kind: work",
      "branch: fix/small",
      "common: spec-common.md",
      "worker: {agent: claude, model: claude-opus-5-5, effort: medium, row: impl-explore, reason: 테스트}",
      "board: {none: 테스트}",
      loop,
      "permissions: []",
      "---",
      body,
      "",
    ].join("\n")

  test("loop none 지시서는 사람 없는 인스턴스로 넘긴다", async () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    const text = specText("loop: {none: 테스트}", "작은 고침 본문이다.")
    writeFileSync(join(w.a.repo, "w1.md"), text)
    enqueue(w.a, "w1", "feat-a")
    const done = await tick(w.a, 10)
    assert.deepEqual(kinds(done), ["DISTRIBUTED"], JSON.stringify(done))
    const [record] = readRecords(w.a.repo)
    assert.deepEqual(parseMessage(box(w)[0].subject, box(w)[0].body)?.specs, [text])
    const received = await syncB(w)
    assert.match(String(received.stdout), /HANDOFF-RECEIVED/)
    const savedPath = join(w.b.repo, ".orch", "specs", `spec-handoff-${record.id}.md`)
    assert.equal(readFileSync(savedPath, "utf8"), text)
    assert.equal(
      readSpecFiles(join(w.b.repo, ".orch", "specs")).files.some((file) => file.path === savedPath),
      true,
      "상주 루프가 읽는 spec- 이름이다",
    )
  })

  test("넘길 지시서에 공개용 칸이 있으면 새로 만드는 이슈에 그 글을 쓰고, 이슈에 지시서의 본문을 옮기지 않는다", async () => {
    const w = world()
    setItems(w.a, [{ id: "feat-a", title: "이슈 없는 일", status: "wait" }])
    writeFileSync(join(w.a.repo, "w1.md"), specText("loop: {none: 테스트}\npublic: {summary: 저장이 멈추지 않는다., done: [큰 파일도 저장된다]}", "작은 고침 본문이다."))
    enqueue(w.a, "w1", "feat-a")
    assert.deepEqual(kinds(await tick(w.a, 10)), ["DISTRIBUTED"])
    const bodies = Object.values(ghState(w).issues).map(({ body }) => body ?? "")
    assert.ok(
      bodies.some((body) => /^저장이 멈추지 않는다\.\n\n끝나는 조건:\n\n- \[ \] 큰 파일도 저장된다\n\n<!-- orch-issue [\w-]+ -->$/.test(body)),
      JSON.stringify(bodies),
    )
  })

  for (const [name, blank] of [
    ["틀의 자리표시만 남긴", 'public: {summary: "{{무엇이 달라지는지}}", done: ["{{끝나는 조건}}"]}'],
    ["형식 검사가 거절하게 비운", 'public: {summary: "", done: []}'],
  ] as const)
    test(`이슈를 만들지 못한 뒤 공개용 칸을 ${name} 지시서를 넘기면, 칸이 없는 지시서와 함께여도 앞에 적은 글을 이슈에 쓰지 않는다`, async () => {
      const w = world()
      setItems(w.a, [{ id: "feat-a", title: "이슈 없는 일", status: "wait" }])
      const write = (head: string) => writeFileSync(join(w.a.repo, "w1.md"), specText(`loop: {none: 테스트}\n${head}`, "작은 고침 본문이다."))
      const fail = (texts: string[]) => patchGh(w, (state) => void Object.assign(state, { fail: texts }))
      write("public: {summary: 저장이 멈추지 않는다., done: [큰 파일도 저장된다]}")
      writeFileSync(join(w.a.repo, "w2.md"), specText("loop: {none: 테스트}", "다른 고침 본문이다."))
      enqueue(w.a, "w1", "feat-a")
      enqueue(w.a, "w2", "feat-a")
      fail(["issue create"])
      await tick(w.a, 10)
      const saved = readFileSync(join(w.a.repo, ".orch", "state", "issues.json"), "utf8")
      assert.match(saved, /저장이 멈추지 않는다/)
      fail([])
      write(blank)
      assert.deepEqual(kinds(await tick(w.a, 11)), ["DISTRIBUTED"])
      const bodies = Object.values(ghState(w).issues).map(({ body }) => body ?? "")
      assert.ok(
        bodies.some((body) => /^<!-- orch-issue [\w-]+ -->$/.test(body)),
        JSON.stringify(bodies),
      )
      assert.doesNotMatch(bodies.join("\n"), /저장이 멈추지|큰 파일도/)
    })

  test("사람 없는 인스턴스에도 기능 루프 지시서의 스펙 단계를 지시서 본문과 함께 넘긴다", async () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    const text = specText("loop: {new: true, stages: spec}", "기능 루프 본문이다.")
    writeFileSync(join(w.a.repo, "w1.md"), text)
    enqueue(w.a, "w1", "feat-a", 0, { stage: "spec" })
    assert.deepEqual(kinds(await tick(w.a, 10)), ["DISTRIBUTED"])
    assert.deepEqual(parseMessage(box(w)[0].subject, box(w)[0].body)?.specs, [text])
  })

  test("지시서를 읽지 못해도 사람 없는 인스턴스에 본문 없이 넘긴다", async () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    enqueue(w.a, "w1", "feat-a", 0, { stage: "implementation 1/1" })
    assert.deepEqual(kinds(await tick(w.a, 10)), ["DISTRIBUTED"])
    assert.equal(parseMessage(box(w)[0].subject, box(w)[0].body)?.specs, undefined)
  })

  // 클라우드에서만 시작하는 띄우기의 대기 항목과 지시서
  const onlyText = () => specText("loop: {none: 테스트}\ncloud: only", "클라우드 환경을 잰다.")
  for (const [name, content] of [
    ["없으면", null],
    ["비어 있으면", ""],
    ["형식이 틀리면", "---\nversion: 1\ncloud: 모름\n---\n본문\n"],
  ] as const) {
    test(`클라우드에서만 시작하는 작업의 지시서가 ${name} 넘기지 않고 이유를 남기며 한 번만 알리고, 되살리면 본문과 함께 넘긴다`, async () => {
      const w = world()
      const file = join(w.a.repo, "w1.md")
      if (content !== null) writeFileSync(file, content)
      enqueue(w.a, "w1", "feat-a", 0, { cloudOnly: true })
      const held = await tick(w.a, 10)
      assert.deepEqual(kinds(held), ["DISTRIBUTE-HELD"], JSON.stringify(held))
      assert.match(held.notices[0].text, /^feat-a only-spec /)
      assert.match(String((waits(w.a)[0] as Record<string, unknown>).distributeNote), /^only-spec .*넘기지 않는다/)
      assert.deepEqual((await tick(w.a, 11)).notices, [], "같은 이유는 다시 알리지 않는다")
      assert.deepEqual([box(w).length, ledger(w.a)], [0, []], "인계도 예약도 남기지 않는다")
      writeFileSync(file, onlyText())
      assert.deepEqual(kinds(await tick(w.a, 12)), ["DISTRIBUTED"])
      assert.deepEqual(parseMessage(box(w)[0].subject, box(w)[0].body)?.specs, [onlyText()])
    })
  }

  test("같은 기능의 다른 지시서를 읽지 못해 본문이 모두 빠질 때도 클라우드에서만 시작하는 작업은 넘기지 않는다", async () => {
    const w = world()
    writeFileSync(join(w.a.repo, "w1.md"), onlyText())
    enqueue(w.a, "w1", "feat-a", 0, { cloudOnly: true })
    enqueue(w.a, "w2", "feat-a", 0)
    const held = await tick(w.a, 10)
    assert.deepEqual([kinds(held), box(w).length], [["DISTRIBUTE-HELD"], 0])
    assert.match(held.notices[0].text, /^feat-a only-spec /)
  })

  test("지시서를 잃은 것을 대기열 단계가 이미 알렸으면 분배는 이유만 남기고 다시 알리지 않는다", async () => {
    const w = world()
    enqueue(w.a, "w1", "feat-a", 0, { cloudOnly: true, cloudSpecLost: true })
    assert.deepEqual([(await tick(w.a, 10)).notices, box(w).length], [[], 0])
    assert.match(String((waits(w.a)[0] as Record<string, unknown>).distributeNote), /^only-spec /)
  })

  test("클라우드에서만 시작하는 작업의 표시가 남으면, 같은 기능의 다른 지시서에 형식이 없거나 지시서가 없는 대기 항목이 있어도 본문과 함께 넘긴다", async () => {
    const w = world()
    writeFileSync(join(w.a.repo, "w1.md"), onlyText())
    writeFileSync(join(w.a.repo, "w2.md"), "형식 없이 쓴 글이다.\n")
    enqueue(w.a, "w1", "feat-a", 0, { cloudOnly: true })
    enqueue(w.a, "w2", "feat-a", 0)
    enqueue(w.a, "w3", "feat-a", 0, { spec: null })
    enqueue(w.a, "w4", "feat-a", 0, { spec: "" })
    assert.deepEqual(kinds(await tick(w.a, 10)), ["DISTRIBUTED"])
    assert.deepEqual(parseMessage(box(w)[0].subject, box(w)[0].body)?.specs, [onlyText(), "형식 없이 쓴 글이다.\n"])
  })

  test("지시서 가운데 하나라도 읽지 못하면 읽은 것만 보내지 않고 본문 없이 넘긴다", async () => {
    const w = world()
    writeFileSync(join(w.a.repo, "w1.md"), specText("loop: {none: 테스트}", "읽은 본문이다."))
    enqueue(w.a, "w1", "feat-a")
    enqueue(w.a, "w2", "feat-a")
    assert.deepEqual(kinds(await tick(w.a, 10)), ["DISTRIBUTED"])
    assert.equal(parseMessage(box(w)[0].subject, box(w)[0].body)?.specs, undefined)
  })

  test("기준 브랜치 스펙의 목표에 비공개 낱말이 있으면 목표를 빼고 고정 문장만 보낸다", async () => {
    const w = world()
    mkdirSync(join(w.a.repo, FOLDER), { recursive: true })
    writeFileSync(join(w.a.repo, FOLDER, "spec.md"), "# 기능\n\n## 목표\n\nsecretword 와 연동한다.\n")
    gitA(w, w.a.repo, "add", FOLDER)
    gitA(w, w.a.repo, "commit", "-q", "-m", "spec")
    gitA(w, w.a.repo, "push", "-q", "origin", "HEAD:refs/heads/main")
    gitA(w, w.a.repo, "fetch", "-q", "origin")
    setItems(w.a, [{ ...items(w.a)[0], feature: FOLDER }])
    enqueue(w.a, "w1", "feat-a")
    assert.deepEqual(kinds(await tick(w.a, 10)), ["DISTRIBUTED"])
    assert.match(box(w)[0].body, /\n---\n자동 인계: 이 맥 대기 10분\. 다음 단계 미정\.$/)
  })

  test("클라우드에 먼저 보내 보는 작업은 지시서를 읽지 못해도 지금처럼 본문 없이 넘긴다", async () => {
    const w = world()
    enqueue(w.a, "w1", "feat-a", 0, { cloud: { key: null, issue: null } })
    assert.deepEqual(kinds(await tick(w.a, 10)), ["DISTRIBUTED"])
    assert.equal(parseMessage(box(w)[0].subject, box(w)[0].body)?.specs, undefined)
  })

  test("인계 메시지에 지시서 본문이 들어가고 이슈 본문에는 들어가지 않는다", async () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    setItems(w.a, [{ id: "feat-b", title: "이슈 없는 기능", status: "wait" }])
    const sentence = "이 문장은 지시서에만 있다"
    const text = specText("loop: {none: 테스트}", sentence)
    writeFileSync(join(w.a.repo, "w1.md"), text)
    enqueue(w.a, "w1", "feat-b")
    const done = await tick(w.a, 10)
    assert.deepEqual(kinds(done), ["DISTRIBUTED"], JSON.stringify(done))
    const mail = box(w)[0]
    assert.equal(mail.body.includes(sentence), false)
    assert.deepEqual(parseMessage(mail.subject, mail.body)?.specs, [text])
    assert.deepEqual(readRecords(w.a.repo)[0].specs, [text])
    assert.equal((ghState(w).issues[`${SLUG}#8`].body ?? "").includes(sentence), false)
  })

  test("받은 지시서는 보드 항목과 공통 지시서 경로를 받는 쪽에 맞춘다", async () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    const senderCommon = "/Users/sender/repo/.orch/specs/spec-common.md"
    const text = [
      "---",
      "version: 1",
      "kind: work",
      "branch: fix/small",
      `common: ${senderCommon}`,
      "worker: {agent: claude, model: claude-opus-5-5, effort: medium, row: impl-explore, reason: 테스트}",
      "board: {id: feat-a}",
      "loop: {none: 테스트}",
      "permissions: []",
      "---",
      "작은 고침 본문이다.",
      "",
    ].join("\n")
    writeFileSync(join(w.a.repo, "w1.md"), text)
    enqueue(w.a, "w1", "feat-a")
    const done = await tick(w.a, 10)
    assert.deepEqual(kinds(done), ["DISTRIBUTED"], JSON.stringify(done))
    const [record] = readRecords(w.a.repo)
    assert.deepEqual(parseMessage(box(w)[0].subject, box(w)[0].body)?.specs, [text], "메시지에는 보낸 원문을 둔다")
    const received = await syncB(w)
    assert.match(String(received.stdout), /HANDOFF-RECEIVED/)
    const savedPath = join(w.b.repo, ".orch", "specs", `spec-handoff-${record.id}.md`)
    const saved = readFileSync(savedPath, "utf8")
    const read = readSpecFrontmatter(saved)
    assert.equal(read.format, "frontmatter", saved)
    if (read.format !== "frontmatter") return
    assert.equal(read.meta.board.id, "issue-7", "받은 보드 항목에 worker 가 붙게 id 를 바꾼다")
    assert.equal(read.meta.common, join(w.b.repo, ".orch", "specs", "spec-common.md"))
    assert.match(saved, /작은 고침 본문이다/)
    assert.equal(saved.includes(senderCommon), false)
    assert.equal(saved.includes("feat-a"), false)
  })

  const publishFeature = (w: World, folder: string, design: string) => {
    const spec = ["# 기능", "", "확인: 2026-12-10", "", "## 목표", "", "목표 문장이다.", "", "## 요구사항과 인수 조건", "", "| ID | 내용 |", "| --- | --- |", "| REQ1 | 한다 |", ""].join("\n")
    mkdirSync(join(w.a.repo, folder), { recursive: true })
    writeFileSync(join(w.a.repo, folder, "spec.md"), spec)
    writeFileSync(join(w.a.repo, folder, "design.md"), design)
    gitA(w, w.a.repo, "add", folder)
    gitA(w, w.a.repo, "commit", "-q", "-m", "feature")
    gitA(w, w.a.repo, "push", "-q", "origin", "HEAD:refs/heads/main")
    const rows = items(w.a)
    rows[0].feature = folder
    setItems(w.a, rows)
  }
  const featureSpec = (folder: string, board = "board: {id: feat-a, pr_row: 1}", stage = "implementation 1/1") =>
    [
      "---",
      "version: 1",
      "kind: work",
      "branch: fix/small",
      "common: spec-common.md",
      "worker: {agent: claude, model: claude-opus-5-5, effort: medium, row: impl-explore, reason: 테스트}",
      board,
      `loop: {spec: ${folder}/spec.md, stages: "${stage}"}`,
      "permissions: []",
      "---",
      "기능 구현 본문이다.",
      "",
    ].join("\n")

  test("받은 기능 지시서의 PR 줄은 기준 브랜치 설계 표로 받는 항목에 만든다", async () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    const folder = "docs/features/retarget-pr"
    publishFeature(w, folder, ["# 설계", "", "## PR 나눔", "", "| 번호 | 이름 | 맡는 요구사항 | 앞 PR |", "| --- | --- | --- | --- |", "| 1 | 구현 | REQ1 | - |", ""].join("\n"))
    writeFileSync(join(w.a.repo, "w1.md"), featureSpec(folder))
    enqueue(w.a, "w1", "feat-a", 0, { stage: "implementation 1/1" })
    const done = await tick(w.a, 10)
    assert.deepEqual(kinds(done), ["DISTRIBUTED"], JSON.stringify(done))
    const received = await syncB(w)
    assert.match(String(received.stdout), /HANDOFF-RECEIVED/)
    assert.match(String(received.stdout), /HANDOFF-PR-ROWS issue-7 설계의 PR 나눔 표로 PR 줄 1 을 맞췄다/)
    const row = items(w.b)[0]
    const rows = row["pr-rows"] as Array<{ number: number }>
    assert.equal(
      rows.some((one) => one.number === 1),
      true,
      JSON.stringify(row["pr-rows"]),
    )
    const saved = readFileSync(join(w.b.repo, ".orch", "specs", `spec-handoff-${readRecords(w.a.repo)[0].id}.md`), "utf8")
    const read = readSpecFrontmatter(saved)
    assert.equal(read.format, "frontmatter", saved)
    if (read.format === "frontmatter") assert.equal(read.meta.board.pr_row, 1)
  })

  test("설계에 PR 나눔 표가 없으면 받은 지시서의 PR 줄을 뺀다", async () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    const folder = "docs/features/retarget-pr"
    publishFeature(w, folder, "# 설계\n\n## 구조\n\n표가 없다.\n")
    writeFileSync(join(w.a.repo, "w1.md"), featureSpec(folder))
    enqueue(w.a, "w1", "feat-a", 0, { stage: "implementation 1/1" })
    const done = await tick(w.a, 10)
    assert.deepEqual(kinds(done), ["DISTRIBUTED"], JSON.stringify(done))
    const received = await syncB(w)
    assert.match(String(received.stdout), /설계에 PR 나눔 표가 없다/)
    const saved = readFileSync(join(w.b.repo, ".orch", "specs", `spec-handoff-${readRecords(w.a.repo)[0].id}.md`), "utf8")
    const read = readSpecFrontmatter(saved)
    assert.equal(read.format, "frontmatter", saved)
    if (read.format === "frontmatter") assert.equal(read.meta.board.pr_row, undefined)
  })

  test("앞 PR이 이미 머지된 기능 인계는 받은 항목의 그 줄을 머지로 적는다", async () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    const folder = "docs/features/retarget-pr"
    publishFeature(w, folder, ["# 설계", "", "## PR 나눔", "", "| 번호 | 이름 | 맡는 요구사항 | 앞 PR |", "| --- | --- | --- | --- |", "| 1 | 앞 | REQ1 | - |", "| 2 | 뒤 | REQ1 | 1 |", ""].join("\n"))
    writeFileSync(join(w.a.repo, "w1.md"), featureSpec(folder, "board: {id: feat-a, pr_row: 2}", "implementation 2/2"))
    const sender = items(w.a)
    sender[0]["pr-rows"] = [
      { id: "r1", number: 1, name: "앞", requirements: ["REQ1"], after: [], status: "머지됨", prs: [{ repo: "/Users/sender/repo", number: 11, merged: true }] },
      { id: "r2", number: 2, name: "뒤", requirements: ["REQ1"], after: ["r1"], status: "계획 전", prs: [{ repo: "/Users/sender/repo", number: 12 }] },
    ]
    setItems(w.a, sender)
    enqueue(w.a, "w1", "feat-a", 0, { stage: "implementation 2/2" })
    const done = await tick(w.a, 10)
    assert.deepEqual(kinds(done), ["DISTRIBUTED"], JSON.stringify(done))
    const mail = box(w)[0]
    const message = parseMessage(mail.subject, mail.body)
    assert.deepEqual(message?.rows, [
      { number: 1, pr: 11, merged: true },
      { number: 2, pr: 12, merged: false },
    ])
    assert.equal(mail.body.includes("/Users/sender"), false, "보낸 쪽 경로는 메시지에 없다")
    assert.equal(mail.body.includes('"merged"'), false, "PR 줄 원문은 본문에 그대로 없다")
    const received = await syncB(w)
    assert.match(String(received.stdout), /HANDOFF-PR-ROWS issue-7 설계의 PR 나눔 표로 PR 줄 2 을 맞췄다/)
    const row = items(w.b)[0]
    const rows = row["pr-rows"] as Array<{ number: number; status: string; prs: Array<{ repo: string; number: number; merged?: boolean }> }>
    const first = rows.find((one) => one.number === 1)
    const second = rows.find((one) => one.number === 2)
    assert.deepEqual(first?.prs, [{ repo: "", number: 11, merged: true }])
    assert.equal(first?.status, "머지됨")
    assert.deepEqual(second?.prs, [{ repo: "", number: 12 }])
    assert.notEqual(second?.status, "머지됨")
    assert.notEqual(row.status, "done", "뒤 줄이 열려 있으면 항목을 끝내지 않는다")
  })

  test("PR 나눔 표가 없는 verify 지시서는 받은 항목에 그 단계 줄을 만든다", async () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    const folder = "docs/features/retarget-stage"
    publishFeature(w, folder, "# 설계\n\n## 구조\n\n표가 없다.\n")
    writeFileSync(join(w.a.repo, "w1.md"), featureSpec(folder, "board: {id: feat-a}", "verify"))
    enqueue(w.a, "w1", "feat-a", 0, { stage: "verify" })
    const done = await tick(w.a, 10)
    assert.deepEqual(kinds(done), ["DISTRIBUTED"], JSON.stringify(done))
    const received = await syncB(w)
    assert.match(String(received.stdout), /HANDOFF-STAGE issue-7 기능 단계 verify 줄을 만들었다/)
    const details = items(w.b)[0].details as Array<{ text: string }>
    assert.equal(
      details.some((line) => line.text.includes("기능 verify")),
      true,
      JSON.stringify(details),
    )
  })

  test("표에 없는 PR 줄의 verify 지시서는 줄을 뺀 뒤에도 기능 단계 줄을 남긴다", async () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    const folder = "docs/features/retarget-stage"
    publishFeature(w, folder, ["# 설계", "", "## PR 나눔", "", "| 번호 | 이름 | 맡는 요구사항 | 앞 PR |", "| --- | --- | --- | --- |", "| 1 | 구현 | REQ1 | - |", ""].join("\n"))
    writeFileSync(join(w.a.repo, "w1.md"), featureSpec(folder, "board: {id: feat-a, pr_row: 2}", "verify"))
    enqueue(w.a, "w1", "feat-a", 0, { stage: "verify" })
    const done = await tick(w.a, 10)
    assert.deepEqual(kinds(done), ["DISTRIBUTED"], JSON.stringify(done))
    const received = await syncB(w)
    assert.match(String(received.stdout), /표에 PR 줄 2 이 없다/)
    assert.match(String(received.stdout), /HANDOFF-STAGE issue-7 기능 단계 verify 줄을 만들었다/)
    const saved = readFileSync(join(w.b.repo, ".orch", "specs", `spec-handoff-${readRecords(w.a.repo)[0].id}.md`), "utf8")
    const read = readSpecFrontmatter(saved)
    assert.equal(read.format, "frontmatter", saved)
    if (read.format === "frontmatter") assert.equal(read.meta.board.pr_row, undefined)
    const row = items(w.b)[0]
    const details = row.details as Array<{ text: string }>
    assert.equal(
      details.some((line) => line.text.includes("기능 verify")),
      true,
      JSON.stringify(details),
    )
    const rows = row["pr-rows"] as Array<{ number: number }>
    assert.equal(
      rows.some((one) => one.number === 1),
      true,
      JSON.stringify(row["pr-rows"]),
    )
  })

  test("비공개 낱말이 든 지시서는 넘기지 않는다", async () => {
    for (const unattended of [true, false]) {
      const w = world()
      if (unattended) writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
      writeFileSync(join(w.a.repo, "w1.md"), specText("loop: {none: 테스트}", "본문에 secretword 가 있다."))
      enqueue(w.a, "w1", "feat-a")
      const held = await tick(w.a, 10)
      assert.deepEqual(kinds(held), ["DISTRIBUTE-HELD"], JSON.stringify(held))
      assert.match(held.notices[0].text, /^feat-a private-words /)
      assert.doesNotMatch(held.notices[0].text, /secretword/i)
      assert.equal(box(w).length, 0)
      assert.deepEqual(ledger(w.a), [])
      assert.deepEqual((await tick(w.a, 11)).notices, [])
    }
  })

  test("지시서 본문이 저장소 밖 파일이나 orch 폴더의 파일(상대 경로 포함)을 가리키면 넘기지 않고 한 번만 알린다", async () => {
    const cases = (w: World) => {
      const outside = join(w.root, "notes.md")
      writeFileSync(outside, "저장소 밖 근거\n")
      mkdirSync(join(w.a.repo, ".orch", "handoff"), { recursive: true })
      const orch = join(w.a.repo, ".orch", "handoff", "evidence.md")
      writeFileSync(orch, "orch 폴더 근거\n")
      mkdirSync(join(w.a.repo, ".orch", "data", "feat-a"), { recursive: true })
      writeFileSync(join(w.a.repo, ".orch", "data", "feat-a", "plan.md"), "계획\n")
      return [outside, orch, ".orch/data/feat-a/plan.md"]
    }
    for (const index of [0, 1, 2]) {
      const w = world()
      const target = cases(w)[index]
      writeFileSync(join(w.a.repo, "w1.md"), specText("loop: {none: 테스트}", `근거는 ${target} 에 있다.`))
      enqueue(w.a, "w1", "feat-a")
      const held = await tick(w.a, 10)
      assert.deepEqual(kinds(held), ["DISTRIBUTE-HELD"], JSON.stringify(held))
      assert.match(held.notices[0].text, /^feat-a local-file /)
      assert.ok(held.notices[0].text.includes(target), held.notices[0].text)
      assert.equal(box(w).length, 0, "인계를 보내지 않는다")
      assert.deepEqual(ledger(w.a), [], "넘김 장부에 예약하지 않는다")
      assert.deepEqual((await tick(w.a, 11)).notices, [], "같은 이유는 다시 알리지 않는다")
    }
  })

  for (const [name, ref, held] of [
    ["홈 폴더의 파일을 가리키면", "~/notes.md", true],
    ["git 이 무시하는 저장소 안 파일을 가리키면", "local/notes.md", true],
    ["없는 파일만 가리키면", "~/none.md 와 /tmp/none-here.md", false],
    ["홈과 임시 폴더 밖의 시스템 파일만 가리키면", process.execPath, false],
  ] as const)
    test(`지시서 본문이 ${name} ${held ? "넘기지 않는다" : "그대로 넘긴다"}. 상대 경로는 루프가 도는 폴더가 아니라 저장소에서 찾는다`, async () => {
      const w = world()
      const home = join(w.root, "home")
      mkdirSync(home)
      mkdirSync(join(w.a.repo, "local"))
      for (const file of [join(home, "notes.md"), join(w.a.repo, "local", "notes.md")]) writeFileSync(file, "근거\n")
      writeFileSync(join(w.a.repo, ".gitignore"), "local/\n")
      writeFileSync(join(w.a.repo, "w1.md"), specText("loop: {none: 테스트}", `근거는 ${ref} 에 있다.`))
      enqueue(w.a, "w1", "feat-a")
      const run = (HOME: string, minutes: number) =>
        onMac(
          w.a,
          () => {
            process.chdir(w.root)
            return distributeTick(w.a.repo, "run_main", { now: () => T0 + minutes * MIN })
          },
          { HOME },
        )
      const [notice] = await run(held ? home : join(w.root, "no-home"), 10)
      assert.match(notice.text, held ? /^feat-a local-file / : /^feat-a env-b /)
    })

  test("지시서 본문이 git 이 무시하지 않는 저장소 안 파일만 가리키면 그대로 넘긴다", async () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    writeFileSync(join(w.a.repo, "tracked.md"), "저장소 안 근거\n")
    writeFileSync(join(w.a.repo, "w1.md"), specText("loop: {none: 테스트}", `근거는 ${join(w.a.repo, "tracked.md")} 와 tracked.md, ./tracked.md 에 있다.`))
    enqueue(w.a, "w1", "feat-a")
    assert.deepEqual(kinds(await tick(w.a, 10)), ["DISTRIBUTED"])
  })
})
