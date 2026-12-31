import assert from "node:assert/strict"
import { test } from "node:test"
import {
  applyAdd,
  applyCancel,
  applyExpire,
  applyPress,
  applyRan,
  applyUsed,
  checkVerdict,
  COMMAND_STEP_HINT,
  commandStepRefusal,
  emptyFile,
  formatLine,
  latest,
  pickGrants,
  pressExpired,
  previousCard,
  prune,
  revertPress,
  RUN_GRANT_MS,
  runGrant,
  signalMatches,
  validateAdd,
  waitedText,
} from "./approvals.ts"
import { parseFile, type Approval, type ApprovalKind } from "./approvals.schema.ts"
import type { AddInput, CheckFacts } from "./approvals.ts"
const now = new Date("2026-11-10T12:00:00Z")

function input(kind: ApprovalKind = "post"): AddInput {
  return {
    id: "demo",
    kind,
    title: "제목",
    run: "R",
    terminal: "term_c",
    preview: kind === "command" ? null : { path: "/preview", sha256: "hash" },
    item: "item",
    step: 2,
    then: null,
    real: { target: "대상", change: "변경", rollback: "복구" },
    command: "echo yes",
  }
}

function approved(): Approval {
  return { ...added(emptyFile()).entry, state: "approved", closedAt: now.toISOString(), press: { action: "approve", terminal: "term_c", origin: "human", at: now.toISOString(), nonce: "nonce" } }
}

const facts = (): CheckFacts => ({ askedVersion: null, previewSha: "hash", message: { found: true, sender: "term_c" }, workers: { ok: true, workerHandles: new Set() } })

function added(file: ReturnType<typeof emptyFile>, value: AddInput = input(), at = now) {
  const result = applyAdd(file, value, at)
  if ("error" in result) throw new Error(`종류가 달라 거절됐다: ${result.openKind}`)
  return result
}

test("외부 게시의 현재 버전만 거절하고 공백을 걷은 이유와 누름을 이력에 남긴다", () => {
  const request = { id: "demo", version: 1, action: "decline" as const, terminal: "term_person", origin: "person", nonce: "n", note: "  게시 보류  " }
  const open = added(emptyFile()).file
  assert.equal(parseFile(JSON.stringify(open)).entries[0].declineHandledAt, undefined)
  const declined = applyPress(open, request, now)
  assert.ok("entry" in declined)
  assert.equal(declined.entry.note, "게시 보류")
  assert.equal(declined.entry.closedAt, now.toISOString())
  assert.equal(parseFile(JSON.stringify(declined.file)).entries[0].state, "declined")
  assert.deepEqual(applyUsed(declined.file, "demo", 1, "n", now), { reason: "보내지 않음" })
  assert.deepEqual(applyPress(declined.file, request, now), { refusal: "다른 창에서 이미 눌렀어요" })
  assert.deepEqual(applyPress(open, { ...request, version: 2 }, now), { refusal: "내용이 바뀌었어요" })
  for (const kind of ["spec", "step", "real", "command"] as const) {
    assert.deepEqual(applyPress(added(emptyFile(), input(kind)).file, request, now), { refusal: "외부 게시만 거절할 수 있어요" })
  }
  const blank = applyPress(open, { ...request, note: " \n " }, now)
  assert.ok("entry" in blank)
  assert.equal(blank.entry.note, null)
  assert.deepEqual(revertPress(blank.file, "demo", 1, "n"), { file: open })
  blank.entry.declineHandledAt = now.toISOString()
  assert.deepEqual(revertPress(blank.file, "demo", 1, "n"), { skipped: true })
  assert.equal(prune(declined.file, new Date(now.getTime() + 7 * 86_400_000)).entries.length, 1)
  assert.equal(prune(declined.file, new Date(now.getTime() + 7 * 86_400_000 + 1)).entries.length, 0)
})
test("종류별 필수 칸을 모두 알리고 command 는 미리보기 없이 받는다", () => {
  for (const kind of ["post", "spec", "step", "real", "command"] as const) {
    assert.deepEqual(validateAdd(input(kind)), { ok: true })
    const bad = input(kind)
    const key = kind === "command" ? "command" : "preview"
    bad[key] = null
    const result = validateAdd(bad)
    assert.ok(!result.ok && "missing" in result && result.missing.includes(key))
  }
  assert.deepEqual(validateAdd({ ...input("real"), real: null }), { ok: false, missing: ["target", "change", "rollback"] })
  assert.deepEqual(validateAdd({ ...input("step"), item: null, step: null }), { ok: false, missing: ["item", "step"] })
  assert.equal(validateAdd({ ...input(), kind: "other" as ApprovalKind }).ok, false)
  assert.deepEqual(validateAdd({ ...input(), kind: "" as ApprovalKind, title: "" }), { ok: false, missing: ["title", "kind"] })
})
test("열린 대기만 바꾸고 keep-open 은 버전과 파일을 그대로 둔다", () => {
  const a = added(emptyFile())
  const kept = added(a.file, { ...input(), keepOpen: true })
  assert.equal(kept.file, a.file)
  assert.equal(kept.kept, true)
  const b = added(a.file)
  assert.equal(b.replaced, true)
  assert.deepEqual(
    b.file.entries.map((e) => e.state),
    ["replaced", "open"],
  )
  const done = { ...a.entry, state: "revise" as const }
  const c = added({ seq: 1, entries: [done] })
  assert.equal(c.replaced, false)
  assert.equal(c.file.entries[0].state, "revise")
  assert.equal(added(emptyFile(), { ...input(), keepOpen: true }).kept, false)
})
test("다른 종류의 열린 대기는 파일을 그대로 두고 같은 종류만 바꾼다", () => {
  const real = added(emptyFile(), input("real"))
  const blocked = applyAdd(real.file, input("post"), now)
  assert.ok("error" in blocked)
  assert.equal(blocked.error, "kind")
  assert.equal(blocked.openKind, "real")
  assert.equal(blocked.file, real.file)
  const kept = added(real.file, { ...input("post"), keepOpen: true })
  assert.equal(kept.kept, true)
  assert.equal(kept.entry.kind, "real")
  const same = added(real.file, input("real"))
  assert.equal(same.replaced, true)
  assert.equal(same.entry.kind, "real")
  const forced = added(real.file, { ...input("post"), replaceKind: true })
  assert.equal(forced.replaced, true)
  assert.equal(forced.entry.kind, "post")
  assert.equal(forced.file.entries[0].state, "replaced")
  assert.equal(forced.file.entries[0].kind, "real")
})
test("취소는 열린 대기만 닫고 정리 뒤에도 버전은 늘어난다", () => {
  const a = added(emptyFile(), input(), new Date("2026-11-01T12:00:00Z"))
  const cancelled = applyCancel(a.file, "demo", "chat", new Date("2026-11-01T12:00:00Z"))
  assert.ok("file" in cancelled)
  const pruned = prune(cancelled.file, now)
  assert.equal(pruned.entries.length, 0)
  assert.equal(added(pruned).entry.version, 2)
  assert.deepEqual(applyCancel({ seq: 1, entries: [approved()] }, "demo", null, now), { error: "열린 대기가 없다" })
  assert.deepEqual(applyCancel(emptyFile(), "none", null, now), { error: "열린 대기가 없다" })
})
test("check 는 상태부터 검사하고 각 거절 이유와 통과를 구분한다", () => {
  const a = approved()
  assert.deepEqual(checkVerdict(a, facts()), { ok: true })
  const cases: [Approval | null, CheckFacts, string][] = [
    [null, facts(), "기록 없음"],
    [{ ...a, state: "open" }, facts(), "아직 누르지 않음"],
    [{ ...a, state: "used" }, facts(), "이미 사용함"],
    [{ ...a, state: "revise" }, facts(), "고쳐 달라"],
    [{ ...a, state: "cancelled" }, facts(), "취소됨"],
    [a, { ...facts(), previewSha: null }, "미리보기가 바뀜"],
    [a, { ...facts(), askedVersion: 9 }, "버전이 다름"],
    [a, { ...facts(), message: { found: false } }, "신호를 읽지 못함"],
    [a, { ...facts(), workers: { ok: false } }, "신호를 읽지 못함"],
    [a, { ...facts(), workers: { ok: true, workerHandles: new Set(["term_c"]) } }, "worker 가 보냄"],
  ]
  for (const [entry, f, reason] of cases) assert.deepEqual(checkVerdict(entry, f), { ok: false, reason })
  assert.deepEqual(checkVerdict({ ...a, state: "open" }, { ...facts(), message: { found: true, sender: "worker" } }), { ok: false, reason: "아직 누르지 않음" })
  assert.deepEqual(checkVerdict({ ...a, terminal: "worker" }, { ...facts(), workers: { ok: true, workerHandles: new Set(["worker"]) } }), { ok: false, reason: "worker 가 보냄" })
  assert.deepEqual(checkVerdict({ ...a, press: { ...a.press!, terminal: null } }, { ...facts(), message: { found: true, sender: "" } }), { ok: true })
})
test("신호는 nonce 와 버전을 확인하고 한 번만 쓴다", () => {
  const a = approved()
  const payload = { source: "board-approval", action: "approve", id: "demo", version: 1, nonce: "nonce" }
  assert.equal(signalMatches(payload, a), true)
  for (const change of [{ nonce: "other" }, { version: 2 }]) assert.equal(signalMatches({ ...payload, ...change }, a), false)
  const file = { seq: 1, entries: [a] }
  const used = applyUsed(file, "demo", 1, "nonce", now)
  assert.ok("file" in used)
  assert.deepEqual(applyUsed(used.file, "demo", 1, "nonce", now), { reason: "이미 사용함" })
  const newer = added(file)
  assert.deepEqual(applyUsed(newer.file, "demo", 1, "nonce", now), { reason: "아직 누르지 않음" })
  assert.equal(newer.file.entries[0].state, "approved")
  assert.equal(latest(newer.file, "demo")?.version, 2)
})
test("7일 정리는 끝난 기록에만 적용하고 출력 시간 경계를 지킨다", () => {
  const a = approved()
  const file = {
    seq: 3,
    entries: [
      { ...a, closedAt: "2026-11-02T12:00:00Z" },
      { ...a, version: 2, closedAt: "2026-11-04T12:00:00Z" },
      { ...a, version: 3, state: "open" as const, createdAt: "2026-11-09T06:00:00Z", closedAt: null },
    ],
  }
  assert.deepEqual(
    prune(file, now).entries.map((e) => e.version),
    [2, 3],
  )
  for (const [minutes, value] of [
    [59, "59분"],
    [61, "1시간"],
    [1500, "1일"],
    [2880, "2일"],
  ] as const) {
    const createdAt = new Date(now.getTime() - minutes * 60000).toISOString()
    assert.equal(waitedText(createdAt, now), value)
    assert.equal(formatLine({ ...a, state: "open", createdAt }, now, false), `APPROVAL demo post ${value} 제목`)
  }
  assert.equal(formatLine(a, now, true), "APPROVAL demo post approved v1 제목")
})
test("파일 꼴과 버전 중복을 확인한다", () => {
  assert.deepEqual(parseFile(""), emptyFile())
  const file = { seq: 1, entries: [approved()] }
  assert.deepEqual(parseFile(JSON.stringify(file)), file)
  for (const bad of ["{", "{}", JSON.stringify({ ...file, seq: 0 }), JSON.stringify({ seq: 1, entries: [approved(), approved()] })]) assert.throws(() => parseFile(bad))
})
test("command 카드의 명령이 한글로 시작하거나 한글 문장이면 사람 단계로 안내하고 명령 꼴이면 받는다", () => {
  for (const sentence of ["다른 맥에서 배포 스크립트를 돌려 주세요", "확인", "  로그인 해 주세요", '"배포 확인해 주세요"', "?? 배포 확인 부탁"]) {
    assert.equal(commandStepRefusal(sentence), COMMAND_STEP_HINT, sentence)
    assert.deepEqual(validateAdd({ ...input("command"), command: sentence }), { ok: false, error: COMMAND_STEP_HINT })
  }
  for (const command of ["gcloud auth login", 'gh pr comment 3 --body "확인했습니다"', "FOO=1 ./deploy.sh 운영", "~/bin/sync", "node scripts/x.ts"]) {
    assert.equal(commandStepRefusal(command), null, command)
    assert.deepEqual(validateAdd({ ...input("command"), command }), { ok: true })
  }
  // 다른 종류의 command 칸은 보지 않는다
  assert.deepEqual(validateAdd({ ...input("post"), command: "배포 확인해 주세요" }), { ok: true })
})
test("링크는 https 주소만 받고 저장 기록과 목록 줄에 남긴다", () => {
  assert.deepEqual(validateAdd({ ...input(), links: ["https://github.com/o/r/pull/1", "https://example.com/a?b=1"] }), { ok: true })
  for (const bad of ["http://example.com", "javascript:alert(1)", "github.com/o/r", "https://"]) {
    const result = validateAdd({ ...input(), links: ["https://ok.example", bad] })
    assert.ok(!result.ok && "error" in result && result.error.includes(bad), bad)
  }
  const entry = added(emptyFile(), { ...input(), links: ["https://github.com/o/r/pull/1", "https://example.com/b"] }).entry
  assert.deepEqual(entry.links, ["https://github.com/o/r/pull/1", "https://example.com/b"])
  assert.equal(formatLine(entry, now, false), "APPROVAL demo post 0분 제목 https://github.com/o/r/pull/1 https://example.com/b")
  assert.deepEqual(added(emptyFile()).entry.links, [])
})
test("링크 칸이 없는 옛 승인 파일은 빈 링크 목록으로 읽고 꼴이 틀린 링크 칸은 거절한다", () => {
  const { links: _links, ...old } = approved()
  const parsed = parseFile(JSON.stringify({ seq: 1, entries: [old] }))
  assert.deepEqual(parsed.entries[0]?.links, [])
  assert.throws(() => parseFile(JSON.stringify({ seq: 1, entries: [{ ...old, links: "https://x.example" }] })))
  assert.throws(() => parseFile(JSON.stringify({ seq: 1, entries: [{ ...old, links: [3] }] })))
})
test("누른 지 기한이 지난 승인됨과 고쳐 달라 카드만 expired 이유로 닫고 닫힌 시각은 누른 시각 그대로 두며 기한은 하루보다 짧지 않다", () => {
  const day = 86400000
  const pressedAt = (days: number) => new Date(now.getTime() - days * day).toISOString()
  const card = (version: number, state: Approval["state"], days: number): Approval => ({
    ...approved(),
    id: `c${version}`,
    version,
    state,
    closedAt: pressedAt(days),
    press: { action: state === "revise" ? "revise" : "approve", terminal: null, origin: "human", at: pressedAt(days), nonce: "n" },
  })
  const file = {
    seq: 6,
    entries: [card(1, "approved", 4), card(2, "revise", 3.1), card(3, "approved", 0.5), card(4, "used", 9), card(5, "cancelled", 9), { ...card(6, "open", 9), press: null, closedAt: null }],
  }
  assert.deepEqual(
    file.entries.map((e) => pressExpired(e, now.getTime(), 3)),
    [true, true, false, false, false, false],
  )
  const all = applyExpire(file, now, 3)
  assert.deepEqual(
    all.expired.map((e) => e.id),
    ["c1", "c2"],
  )
  assert.deepEqual(
    all.file.entries.map((e) => [e.state, e.reason]),
    [
      ["cancelled", "expired"],
      ["cancelled", "expired"],
      ["approved", null],
      ["used", null],
      ["cancelled", null],
      ["open", null],
    ],
  )
  assert.equal(all.file.entries[0].closedAt, pressedAt(4))
  const only = applyExpire(file, now, 3, new Set(["c2@2", "c3@3"]))
  assert.deepEqual(
    only.expired.map((e) => e.id),
    ["c2"],
  )
  assert.equal(applyExpire(file, now, 3, new Set(["c1@9"])).expired.length, 0)
  // folder_days 가 0 이어도 누른 지 하루 안 된 카드는 닫지 않는다
  assert.equal(pressExpired(file.entries[2], now.getTime(), 0), false)
})

test("따옴표 안에 공백이 있는 환경 변수, 변수로 시작하는 명령, 묶은 명령은 한글 인자가 있어도 명령이다", () => {
  for (const command of [
    'MSG="배포 승인 요청" ./deploy.sh',
    "MSG='배포 승인 요청' A=1 node x.ts",
    'MSG=x \\\n./d.sh "운영 배포 확인"',
    '$HOME/bin/deploy.sh "운영 배포 확인"',
    '"$HOME/bin/deploy.sh" "운영 배포 확인"',
    '${BIN}/deploy.sh "운영 배포 확인"',
    '(cd /x && git commit -m "문서 고침 완료")',
    '{ git commit -m "문서 고침 완료"; }',
  ])
    assert.equal(commandStepRefusal(command), null, command)
  for (const sentence of [
    'MSG="배포" 스크립트를 돌려 주세요',
    "(배포 확인해 주세요)",
    "$ 배포 스크립트를 돌려 주세요",
    "{ 배포 확인해 주세요 }",
    "(SSH 접속 후 배포해 주세요)",
    '(Vercel "배포 확인" 클릭)',
    "{ GitHub 에서 머지해 주세요 }",
    "$HOME 폴더를 정리해 주세요",
    "${BIN} 값을 바꿔 주세요",
  ])
    assert.equal(commandStepRefusal(sentence), COMMAND_STEP_HINT, sentence)
})

test("같은 id 로 다시 올린 뒤 남은 앞 기록은 기한이 지나도 끝난 상태 그대로 두고 최신 기록만 만료로 닫는다", () => {
  const pressedAt = new Date(now.getTime() - 4 * 86400000).toISOString()
  const revised: Approval = { ...approved(), version: 1, state: "revise", closedAt: pressedAt, press: { action: "revise", terminal: null, origin: "human", at: pressedAt, nonce: "n" } }
  const again: Approval = { ...revised, version: 2, state: "open", closedAt: null, press: null }
  const reopened = applyExpire({ seq: 2, entries: [revised, again] }, now, 3)
  assert.deepEqual(reopened.expired, [])
  assert.deepEqual(
    reopened.file.entries.map((e) => [e.version, e.state, e.reason]),
    [
      [1, "revise", null],
      [2, "open", null],
    ],
  )
  const pressedAgain = applyExpire({ seq: 2, entries: [revised, { ...revised, version: 2, state: "approved" }] }, now, 3)
  assert.deepEqual(
    pressedAgain.file.entries.map((e) => [e.version, e.state, e.reason]),
    [
      [1, "revise", null],
      [2, "cancelled", "expired"],
    ],
  )
})

const sendCall = (...rest: string[]) => ({ shape: ["chat", "send"], env: [], words: ["chat", "send", ...rest], literal: 2 + rest.length })
const usedFor = (id: string, version: number, thenRun: string[]): Approval => ({ ...approved(), id, version, state: "used", thenRun })

test("명령 실행에 쓸 수 있는 승인은 check 를 통과했거나 채팅 승인으로 닫은 최신 기록이고, 하루가 지나면 만료된다", () => {
  const at = (entry: Approval, when = now) => runGrant({ seq: 1, entries: [entry] }, entry, when)
  const used = usedFor("demo", 1, ["chat", "send", "1"])
  assert.equal(at(used), "ready")
  assert.equal(at({ ...used, state: "cancelled", reason: "chat" }), "ready")
  for (const reason of [null, "expired", "declined"]) assert.equal(at({ ...used, state: "cancelled", reason }), "refused")
  for (const state of ["revise", "declined", "replaced"] as const) assert.equal(at({ ...used, state }), "refused")
  assert.equal(at({ ...used, state: "open", closedAt: null }), "waiting")
  assert.equal(at({ ...used, state: "approved" }), "unchecked")
  assert.equal(at({ ...used, ranAt: now.toISOString() }), "ran")
  assert.equal(at(used, new Date(now.getTime() + RUN_GRANT_MS)), "ready")
  assert.equal(at(used, new Date(now.getTime() + RUN_GRANT_MS + 1)), "expired")
  assert.equal(runGrant({ seq: 2, entries: [used, { ...used, version: 2, state: "open" }] }, used, now), "refused")
})
test("승인 하나는 명령 하나에만 쓰고, 넓은 승인보다 앞부분이 긴 승인을 먼저 쓴다", () => {
  const wide = usedFor("wide", 1, ["chat", "send", "1"])
  const narrow = usedFor("narrow", 2, ["chat", "send", "1", "a"])
  const file = { seq: 2, entries: [wide, narrow] }
  const all = () => true
  const both = pickGrants(file, [sendCall("1", "a"), sendCall("1", "b")], now, all)
  assert.ok("entries" in both)
  assert.deepEqual(both.entries, [narrow, wide])
  const missing = pickGrants(file, [sendCall("1", "b"), sendCall("1", "c")], now, all)
  assert.deepEqual(missing, { missing: sendCall("1", "c") })
  assert.ok("missing" in pickGrants(file, [sendCall("1", "b")], now, ({ id }) => id !== "wide"))
  const ran = parseFile(JSON.stringify(applyRan(file, [wide], now)))
  assert.deepEqual(
    ran.entries.map((entry) => entry.ranAt),
    [now.toISOString(), undefined],
  )
})
test("묶은 명령의 꼴이 틀린 승인 파일은 읽지 않는다", () => {
  const entry = usedFor("demo", 1, ["chat", "send", "1"])
  for (const patch of [{ thenRun: "chat send" }, { thenRun: [] }, { thenRun: [1] }, { ranAt: "어제" }])
    assert.throws(() => parseFile(JSON.stringify({ seq: 1, entries: [{ ...entry, ...patch }] })), JSON.stringify(patch))
})

test("다른 카드가 사이에 올라와도 같은 카드의 직전 버전을 찾는다", () => {
  const first = added(emptyFile())
  const other = added(first.file, { ...input(), id: "other" })
  const next = added(other.file)
  assert.equal(previousCard(next.file, next.entry)?.version, first.entry.version)
  assert.equal(previousCard(next.file, first.entry), null)
})

test("승인 상태라도 수정 요청 기록을 실행 근거로 쓰지 않는다", () => {
  const entry = approved()
  entry.press!.action = "revise"
  assert.equal(checkVerdict(entry, facts()).ok, false)
  assert.deepEqual(applyUsed({ seq: 1, entries: [entry] }, "demo", 1, "nonce", now), { reason: "신호를 읽지 못함" })
})
