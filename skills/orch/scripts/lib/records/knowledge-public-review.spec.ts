// 받는 쪽 공개 처리의 수신 검증, 주제별 원고, 원고 확인과 게시 승인(lib/records/knowledge-public-review.ts)을 본다(스펙 REQ1, REQ2, REQ3, REQ5, REQ6, REQ8).
// 카드, 미리보기, 보낸 쪽 고정본은 가짜 포트다. 저장소 위치를 묻는 git 만 repo-git.ts 의 가짜가 답한다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test as nodeTest } from "node:test"
import type { Approval } from "../../core/approvals.ts"
import { candidatesHash, docPath, type Payload, type PayloadCandidate, payloadBody, renderDoc } from "../../core/knowledge-public.ts"
import type { RequestRecord } from "../coordinator/requests.ts"
import { withRun } from "../proc.ts"
import { repoRunner } from "../../../tests/helpers/repo-git.ts"
import type { PublicFile } from "./knowledge-public-read.ts"
import { approveOne, buildDraft, cardAll, cardId, confirmDraft, draftAll, publicTick, receive, type ReviewPorts, shortId, withOverrides } from "./knowledge-public-review.ts"
import { emptyStore, readStore, registerRequest, updateStore } from "./knowledge-public-store.ts"

let sandbox: string
let repo: string
let sender: string
beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "kp-review-")))
  repo = join(sandbox, "fos-skills")
  sender = join(sandbox, "notes")
  for (const dir of [repo, sender]) mkdirSync(join(dir, ".git"), { recursive: true })
})
afterEach(() => rmSync(sandbox, { recursive: true, force: true }))

const refuse = () => ({ code: 127, stdout: "", stderr: "refused", timedOut: false })
const test = (name: string, body: () => void | Promise<void>) => nodeTest(name, () => withRun((argv, opts) => repoRunner(argv, opts, refuse), body))

const LINK = "https://example.com/docs/review 공식 문서"
const cand = (id: string, over: Partial<PayloadCandidate> = {}): PayloadCandidate => ({
  id,
  layer: "공개",
  topic: "Codex 리뷰 설정",
  kind: "새 사실",
  fix: "",
  facts: [{ date: "2026-12-16", fact: "리뷰 설정은 저장소 Settings 의 Code review 메뉴에 있다", source: LINK }],
  ...over,
})
function payload(candidates: PayloadCandidate[], run = "run_s"): Payload {
  return { kind: "orch-knowledge-public", version: 1, bundle: "2026-12-16", deliveryId: "knowledge-public-2026-12-16-1", source: { repo: sender, run }, candidates, hash: candidatesHash(candidates) }
}
function record(p: Payload, over: Partial<RequestRecord> = {}): RequestRecord {
  return {
    id: "R7",
    number: 7,
    repo,
    title: "지식 묶음",
    body: payloadBody(p),
    state: "sent",
    reason: null,
    from: { repo: sender, run: "run_s", terminal: null },
    to_run: "run_main",
    created_at: "2026-12-16T00:00:00Z",
    updated_at: "2026-12-16T00:00:00Z",
    ack_notice_at: null,
    board: { to: "r7", from: null, pending: [] },
    history: [],
    delivery_id: "knowledge-public-2026-12-16-1",
    ...over,
  }
}
const day = (p: Payload) => ({ deliveryId: p.deliveryId, destination: "fos-skills", hash: p.hash, candidates: p.candidates })

test("허용 목록, 출처, 보낸 쪽 승인 고정본이 모두 맞는 공개 층 후보만 받는다", () => {
  const p = payload([cand("a"), cand("b", { layer: "회사" })])
  const ok = receive(record(p), { sources: ["notes"], snapshot: day(p), store: emptyStore() })
  assert.equal(ok.verdict.action, "registered")
  assert.deepEqual(ok.excluded, { b: { status: "excluded", note: "공개 층 후보가 아니다" } })
  const cases: Array<[Parameters<typeof receive>[1] | null, Partial<RequestRecord>, string, string]> = [
    [{ sources: null, snapshot: day(p), store: emptyStore() }, {}, "held", "받는 쪽 허용 목록(knowledge.public_sources)이 없다"],
    [{ sources: ["other"], snapshot: day(p), store: emptyStore() }, {}, "rejected", "공개 지식을 받도록 허용하지 않은 송신 저장소다"],
    [{ sources: ["notes"], snapshot: day(p), store: emptyStore() }, { from: { repo: sender, run: "run_other", terminal: null } }, "rejected", "요청 기록의 출처와 공개 데이터의 출처가 다르다"],
    [{ sources: ["notes"], snapshot: null, store: emptyStore() }, {}, "rejected", "보낸 쪽 승인 고정본과 공개 데이터가 다르다"],
    [{ sources: ["notes"], snapshot: "error", store: emptyStore() }, {}, "held", "보낸 쪽 승인 고정본을 읽지 못했다"],
    [{ sources: ["notes"], snapshot: day(p), store: emptyStore() }, { body: "# 일반 요청 본문" }, "held", "공개 데이터 블록이 없다"],
  ]
  for (const [input, over, action, reason] of cases) {
    const got = receive(record(p, over), input!)
    assert.deepEqual(got.verdict, { action, reason }, reason)
  }
  const forged = payloadBody(p).replace("Code review 메뉴", "다른 메뉴")
  assert.deepEqual(
    receive(record(p, { body: forged }), { sources: ["notes"], snapshot: day(p), store: emptyStore() }).verdict,
    { action: "held", reason: "공개 데이터 지문이 맞지 않는다" },
    "본문의 원고를 바꾼 요청은 받지 않는다",
  )
  assert.equal(receive(record(p), { sources: [sender], snapshot: day(p), store: emptyStore() }).verdict.action, "registered", "절대경로로도 허용한다")
})

const file = (key: string, over: Partial<{ context: string[]; evidence: string[]; verified: string | null; topic: string }> = {}): PublicFile => {
  const doc = {
    topic: over.topic ?? "Codex 리뷰 설정",
    verified: over.verified === undefined ? "2026-12-01" : over.verified,
    context: over.context ?? ["리뷰 설정은 저장소 Settings 의 Code review 메뉴에 있다"],
    evidence: over.evidence ?? [LINK],
  }
  return { path: docPath(key), key, text: renderDoc(doc), doc, verified: doc.verified }
}
const BASE = "c".repeat(40)

test("새 주제는 새 문서를, 같은 주제의 정정은 기존 쪽을 갱신하고, 같은 본문과 근거는 기존 문서 링크로 닫는다", () => {
  const fresh = buildDraft([cand("a", { topic: "새 도구 설정" })], { commit: BASE, files: [] }, new Map())
  assert.deepEqual(
    fresh.draft.topics.map((t) => [t.path, t.action]),
    [["docs/knowledge/public/새-도구-설정.md", "change"]],
  )
  const fix = buildDraft([cand("b", { facts: [{ date: "2026-12-16", fact: "조직 설정으로 옮겨졌다", source: LINK }] })], { commit: BASE, files: [file("codex-리뷰")] }, new Map())
  assert.deepEqual(
    fix.draft.topics.map((t) => [t.path, t.action]),
    [["docs/knowledge/public/codex-리뷰.md", "change"]],
    "같은 주제의 기존 키를 그대로 쓴다",
  )
  assert.match(fix.draft.files[0].text, /조직 설정으로 옮겨졌다/)
  const same = buildDraft(
    [cand("c", { facts: [{ date: "2026-12-20", fact: "리뷰 설정은 저장소 Settings 의 Code review 메뉴에 있다", source: LINK }] })],
    { commit: BASE, files: [file("codex-리뷰")] },
    new Map(),
  )
  assert.deepEqual(
    same.draft.topics.map((t) => [t.action, t.note]),
    [["existing", `docs/knowledge/public/codex-리뷰.md@${BASE.slice(0, 12)}`]],
    "날짜만 다른 같은 원고는 새 변경을 만들지 않는다",
  )
  assert.equal(same.draft.files.length, 0)
})

test("고친 본문을 얹은 원고도 기준 브랜치가 같은 문서를 바꾸면 해시가 바뀌어 다시 확인과 승인을 받는다", () => {
  const fact = [cand("b", { facts: [{ date: "2026-12-16", fact: "조직 설정으로 옮겨졌다", source: LINK }] })]
  const edited = { [docPath("codex-리뷰")]: renderDoc({ topic: "Codex 리뷰 설정", verified: "2026-12-16", context: ["조직 설정으로 옮겨졌다"], evidence: [LINK] }) }
  const before = withOverrides(buildDraft(fact, { commit: BASE, files: [file("codex-리뷰")] }, new Map()), edited)
  const moved = withOverrides(buildDraft(fact, { commit: "d".repeat(40), files: [file("codex-리뷰", { context: ["다른 묶음이 먼저 넣은 사실"] })] }, new Map()), edited)
  assert.equal(before.draft.files[0].text, moved.draft.files[0].text, "고친 본문은 그대로다")
  assert.notEqual(before.draft.hash, moved.draft.hash)
})

test("같은 주제의 열린 공개 PR 이 있으면 그 결과를 기다린다", () => {
  const got = buildDraft([cand("a")], { commit: BASE, files: [file("codex-리뷰")] }, new Map([[docPath("codex-리뷰"), "https://github.com/o/r/pull/3"]]))
  assert.deepEqual(
    got.draft.topics.map((t) => [t.action, t.note]),
    [["wait", "https://github.com/o/r/pull/3"]],
  )
})

test("기본 브랜치에 같은 경로의 문서가 있는데 꼴을 읽지 못하면 덮어쓰지 않고 기다린다", () => {
  const broken: PublicFile = { ...file("codex-리뷰-설정"), text: "# 꼴이 깨진 문서\n", doc: null, verified: null }
  const got = buildDraft([cand("a")], { commit: BASE, files: [broken] }, new Map())
  assert.deepEqual(got.draft.files, [])
  assert.deepEqual(
    got.draft.topics.map((t) => t.action),
    ["wait"],
  )
  assert.match(got.draft.topics[0].note, /문서 꼴을 읽지 못했다/)
})

test("공개 검사에 걸린 후보와 원본 문서 후보만 값 없는 사유로 닫고 나머지로 원고를 만든다", () => {
  const got = buildDraft(
    [
      cand("ok"),
      cand("secret", { facts: [{ date: "2026-12-16", fact: "담당 메일 fake.person@example.com", source: LINK }] }),
      cand("repo", { facts: [{ date: "2026-12-16", fact: "저장소 규칙", source: "원본 문서: docs/flow.md" }] }),
      cand("stale", { kind: "기존 쪽 고침", fix: docPath("codex-리뷰"), facts: [{ date: "2026-12-16", fact: "마지막 확인 2025-01-01, 기준 365일", source: "실측 2026-12-16, x 의 검색 결과" }] }),
    ],
    { commit: BASE, files: [] },
    new Map(),
  )
  assert.deepEqual(
    got.closed.map((c) => [c.id, c.result.note]),
    [
      ["secret", "공개 검사: 비밀값 꼴(email)"],
      ["repo", "원본 문서 docs/flow.md 에서 관리한다"],
      ["stale", "다시 확인한 근거가 없다. 공개 화면에서 다시 확인한 날짜와 방법을 새 사실로 보낸다"],
    ],
  )
  assert.doesNotMatch(JSON.stringify(got), /fake\.person/)
  assert.deepEqual(
    got.draft.topics.map((t) => t.candidates),
    [["ok"]],
  )
})

// past 는 새 카드로 바뀐 옛 카드다. 열려 있던 카드만 replaced 가 되고 답한 카드는 그 답을 갖는다
type CardState = { approval: Approval | null; adds: number; consumed: number[]; past?: Approval[] }

function ports(card: CardState, over: Partial<ReviewPorts> = {}): ReviewPorts {
  return {
    base: () => ({ ok: true, commit: BASE, branch: "main", files: [] }),
    snapshot: () => null,
    preview: ({ html }) => (writeFileSync(html, `<html>${card.adds}</html>`), null),
    addCard: async ({ id, title, preview, ifLatest }) => {
      const { latestRefusal, previewSha } = await import("../board/approvals.ts")
      const entries = [...(card.past ?? []), ...(card.approval ? [card.approval] : [])]
      const refusal = ifLatest === undefined ? null : latestRefusal({ seq: card.adds, entries }, id, ifLatest)
      if (refusal !== null) return { error: refusal, skipped: true }
      card.adds += 1
      const version = card.adds
      if (card.approval) card.past = [...(card.past ?? []), card.approval.state === "open" ? { ...card.approval, state: "replaced" } : card.approval]
      card.approval = {
        id,
        version,
        kind: "post",
        title,
        state: "open",
        run: "run_main",
        terminal: null,
        preview: { path: preview, sha256: previewSha(preview)! },
        item: null,
        step: null,
        then: null,
        real: null,
        command: null,
        links: [],
        createdAt: "",
        closedAt: null,
        press: null,
        note: null,
        reason: null,
      }
      return { version }
    },
    card: () => card.approval,
    cards: () => [...(card.past ?? []), ...(card.approval ? [card.approval] : [])],
    cancel: async (_id, reason) => {
      if (card.approval?.state !== "open") return "열린 대기가 없다"
      card.approval = { ...card.approval, state: "cancelled", reason }
      return null
    },
    consume: async (_id, version) => {
      card.consumed.push(version)
      if (card.approval) card.approval = { ...card.approval, state: "used" }
      return { ok: true }
    },
    answer: () => ({ ok: true }),
    ...over,
  }
}

const ctx = () => ({ repo, main: "run_main", today: "2026-12-16", now: "2026-12-16T00:00:00Z" })

test("사람 확인 전에는 카드를 만들지 않고, 확인 뒤 카드 버전과 미리보기 해시를 원고에 묶어 승인 전에는 게시하지 않는다", async () => {
  updateStore(repo, (s) => registerRequest(s, { number: 7, payload: payload([cand("a", { topic: "새 도구 설정" })]), excluded: {} }))
  const key = Object.keys(readStore(repo).bundles)[0]
  const lines: string[] = []
  draftAll(ctx(), { ok: true, commit: BASE, branch: "main", files: [] }, lines)
  assert.match(lines[0], new RegExp(`^KNOWLEDGE-PUBLIC-REVIEW ${shortId(key)} v1 `))
  const card: CardState = { approval: null, adds: 0, consumed: [] }
  await cardAll(ctx(), ports(card), lines)
  assert.equal(card.adds, 0, "원고 확인이 없으면 카드를 만들지 않는다")
  assert.deepEqual(confirmDraft(repo, shortId(key), { by: "원고 확인 담당", note: "공식 문서 링크를 열어 확인했고 개인 정보와 설정 값이 없다" }, "2026-12-16T01:00:00Z"), {
    ok: true,
    line: `KNOWLEDGE-PUBLIC-CONFIRMED ${shortId(key)} v1`,
  })
  await cardAll(ctx(), ports(card), lines)
  assert.equal(card.adds, 1)
  assert.deepEqual(readStore(repo).bundles[key].draft?.card?.id, cardId(key))
  assert.deepEqual(await approveOne(ctx(), ports(card), key), { action: "wait", why: "카드가 open 상태다" }, "답이 없으면 기다린다")
  assert.equal(readStore(repo).bundles[key].publish, null)
  card.approval = { ...card.approval!, state: "approved" }
  const step = await approveOne(ctx(), ports(card), key)
  assert.equal(step.action, "go")
  assert.equal(readStore(repo).bundles[key].publish?.state, "ready")
  assert.deepEqual(card.consumed, [1])
})

test("승인 소비 직후 끊겼다가 다시 돌면 같은 버전과 미리보기 해시를 확인해 같은 작업만 잇는다", async () => {
  updateStore(repo, (s) => registerRequest(s, { number: 7, payload: payload([cand("a", { topic: "새 도구 설정" })]), excluded: {} }))
  const key = Object.keys(readStore(repo).bundles)[0]
  draftAll(ctx(), { ok: true, commit: BASE, branch: "main", files: [] }, [])
  confirmDraft(repo, shortId(key), { by: "원고 확인 담당", note: "공식 문서를 확인했다" }, "2026-12-16T01:00:00Z")
  const card: CardState = { approval: null, adds: 0, consumed: [] }
  await cardAll(ctx(), ports(card), [])
  card.approval = { ...card.approval!, state: "approved" }
  // 소비는 됐지만 기록 직전에 끊긴 경우
  const crash = ports(card, { consume: async () => ((card.approval = { ...card.approval!, state: "used" }), { ok: false, reason: "끊김" }) })
  assert.equal((await approveOne(ctx(), crash, key)).action, "wait")
  assert.equal(readStore(repo).bundles[key].publish?.state, "reserved", "소비 전에 예정 게시를 적었다")
  assert.equal((await approveOne(ctx(), ports(card), key)).action, "go", "이미 쓴 같은 버전의 승인으로 잇는다")
})

test("미리보기나 카드 버전이 원고와 다르면 승인으로 보지 않는다", async () => {
  updateStore(repo, (s) => registerRequest(s, { number: 7, payload: payload([cand("a", { topic: "새 도구 설정" })]), excluded: {} }))
  const key = Object.keys(readStore(repo).bundles)[0]
  draftAll(ctx(), { ok: true, commit: BASE, branch: "main", files: [] }, [])
  confirmDraft(repo, shortId(key), { by: "원고 확인 담당", note: "공식 문서를 확인했다" }, "2026-12-16T01:00:00Z")
  const card: CardState = { approval: null, adds: 0, consumed: [] }
  await cardAll(ctx(), ports(card), [])
  const before = readStore(repo)
  card.approval = { ...card.approval!, state: "approved", version: 9 }
  assert.equal((await approveOne(ctx(), ports(card), key)).action, "wait")
  updateStore(repo, (s) => void Object.assign(s, before))
  card.approval = { ...card.approval!, version: 1 }
  writeFileSync(card.approval.preview!.path, "<html>바뀐 미리보기</html>")
  assert.equal((await approveOne(ctx(), ports(card), key)).action, "wait")
  assert.deepEqual(card.consumed, [])
})

test("수정 요청은 고친 본문을 다시 검사하고 새 버전으로 확인과 승인을 다시 받는다. 제외한 후보만 닫는다", async () => {
  updateStore(repo, (s) => registerRequest(s, { number: 7, payload: payload([cand("a", { topic: "새 도구 설정" }), cand("b", { topic: "다른 설정" })]), excluded: {} }))
  const key = Object.keys(readStore(repo).bundles)[0]
  const base = { ok: true as const, commit: BASE, branch: "main", files: [] }
  draftAll(ctx(), base, [])
  const path = readStore(repo).bundles[key].draft!.files[0].path
  const edited = renderDoc({ topic: "다른 설정", verified: "2026-12-16", context: ["고친 문장"], evidence: [LINK] })
  assert.equal(confirmDraft(repo, shortId(key), { edit: path, text: edited }, "").ok, true)
  assert.equal(confirmDraft(repo, shortId(key), { exclude: "a", reason: "사용자가 뺐다" }, "").ok, true)
  draftAll(ctx(), base, [])
  const draft = readStore(repo).bundles[key].draft!
  assert.equal(draft.version, 2)
  assert.equal(draft.review, null, "새 버전은 다시 확인받는다")
  assert.deepEqual(
    draft.files.map((f) => f.text),
    [edited],
  )
  assert.deepEqual(readStore(repo).candidates[`${sender}\0a`].result, { status: "excluded", note: "사용자가 뺐다" })
  assert.equal(confirmDraft(repo, shortId(key), { edit: path, text: "# 꼴이 다른 본문" }, "").ok, false)
})

test("승인을 쓰고 push 를 기다리는 묶음의 원고는 고치지 않아 게시와 새 원고가 서로를 기다려 멈추지 않는다", () => {
  updateStore(repo, (s) => registerRequest(s, { number: 7, payload: payload([cand("a", { topic: "새 도구 설정" })]), excluded: {} }))
  const key = Object.keys(readStore(repo).bundles)[0]
  draftAll(ctx(), { ok: true as const, commit: BASE, branch: "main", files: [] }, [])
  const draft = readStore(repo).bundles[key].draft!
  updateStore(repo, (s) => {
    s.bundles[key].publish = { version: draft.version, hash: draft.hash, branch: "knowledge-public/x", baseCommit: BASE, commit: null, pr: null, url: null, state: "ready", mergeCommit: null }
  })
  const edited = renderDoc({ topic: "새 도구 설정", verified: "2026-12-16", context: ["고친 문장"], evidence: [LINK] })
  assert.deepEqual(confirmDraft(repo, shortId(key), { edit: draft.files[0].path, text: edited }, ""), { ok: false, reason: "승인한 버전을 게시하는 중이다. PR 이 열린 뒤 고친다" })
  assert.equal(readStore(repo).bundles[key].draft!.hash, draft.hash, "원고 해시를 비우지 않는다")
})

// 후보를 등록하고 확인, 카드, 승인까지 마친 묶음
async function approvedBundle(card: CardState, candidates: PayloadCandidate[]): Promise<string> {
  updateStore(repo, (s) => registerRequest(s, { number: 7, payload: payload(candidates), excluded: {} }))
  const key = Object.keys(readStore(repo).bundles)[0]
  draftAll(ctx(), { ok: true, commit: BASE, branch: "main", files: [] }, [])
  confirmDraft(repo, shortId(key), { by: "원고 확인 담당", note: "공식 문서를 확인했다" }, "2026-12-16T01:00:00Z")
  await cardAll(ctx(), ports(card), [])
  card.approval = { ...card.approval!, state: "approved" }
  return key
}

for (const how of ["제외", "수정"] as const) {
  test(`${how}한 뒤 새 원고를 만들기 전에는 앞 원고의 승인을 쓰지 않는다`, async () => {
    const card: CardState = { approval: null, adds: 0, consumed: [] }
    const key = await approvedBundle(card, [cand("a", { topic: "뺄 주제" }), cand("b", { topic: "남길 주제" })])
    const file = readStore(repo).bundles[key].draft!.files[0]
    const input = how === "제외" ? { exclude: "a", reason: "사용자가 뺐다" } : { edit: file.path, text: file.text.replace("Code review 메뉴", "Review 메뉴") }
    assert.equal(confirmDraft(repo, shortId(key), input, "").ok, true)
    // 기본 브랜치를 읽지 못해 원고를 다시 만들지 못한 회차
    draftAll(ctx(), { ok: false, error: "시간 한도" }, [])
    assert.equal((await approveOne(ctx(), ports(card), key)).action, "wait")
    assert.deepEqual(card.consumed, [])
    assert.equal(readStore(repo).bundles[key].publish, null)
  })
}

test("새 원고를 만들기 전에는 고치기 전 원고로 카드를 올리지 않는다", async () => {
  updateStore(repo, (s) => registerRequest(s, { number: 7, payload: payload([cand("a", { topic: "뺄 주제" }), cand("b", { topic: "남길 주제" })]), excluded: {} }))
  const key = Object.keys(readStore(repo).bundles)[0]
  draftAll(ctx(), { ok: true, commit: BASE, branch: "main", files: [] }, [])
  confirmDraft(repo, shortId(key), { by: "원고 확인 담당", note: "공식 문서를 확인했다" }, "2026-12-16T01:00:00Z")
  confirmDraft(repo, shortId(key), { exclude: "a", reason: "사용자가 뺐다" }, "")
  const card: CardState = { approval: null, adds: 0, consumed: [] }
  await cardAll(ctx(), ports(card), [])
  assert.equal(card.adds, 0)
})

test("근거 링크의 경로가 공개 검사에 걸리면 그 후보만 닫고 나머지는 카드까지 간다", async () => {
  const url = "https://example.com/docs/wiki.lan/ 공식 문서"
  updateStore(repo, (s) =>
    registerRequest(s, {
      number: 7,
      payload: payload([cand("link", { topic: "로컬 인증서", facts: [{ date: "2026-12-16", fact: "공개 기관이 내주지 않는다", source: url }] }), cand("ok", { topic: "새 도구 설정" })]),
      excluded: {},
    }),
  )
  const key = Object.keys(readStore(repo).bundles)[0]
  draftAll(ctx(), { ok: true, commit: BASE, branch: "main", files: [] }, [])
  assert.deepEqual(readStore(repo).candidates[`${sender}\0link`].result, { status: "excluded", note: "공개 검사: 사내 주소" })
  assert.equal(readStore(repo).candidates[`${sender}\0ok`].result, null)
  confirmDraft(repo, shortId(key), { by: "원고 확인 담당", note: "공식 문서를 확인했다" }, "2026-12-16T01:00:00Z")
  const card: CardState = { approval: null, adds: 0, consumed: [] }
  const lines: string[] = []
  await cardAll(ctx(), ports(card), lines)
  assert.equal(card.adds, 1, lines.join("\n"))
})

test("다른 묶음이 같은 문서를 게시하는 동안에는 승인을 쓰지 않는다", async () => {
  const other = join(sandbox, "blog")
  mkdirSync(join(other, ".git"), { recursive: true })
  const card: CardState = { approval: null, adds: 0, consumed: [] }
  const key = await approvedBundle(card, [cand("a")])
  updateStore(repo, (s) => {
    const from = payload([cand("b", { facts: [{ date: "2026-12-16", fact: "조직 설정이 앞선다", source: LINK }] })])
    registerRequest(s, { number: 8, payload: { ...from, source: { repo: other, run: "run_o" } }, excluded: {} })
    const theirs = Object.values(s.bundles).find((b) => b.key !== key)!
    theirs.draft = { ...s.bundles[key].draft!, card: null }
    theirs.publish = { version: 1, hash: "h", branch: "knowledge-public/x", baseCommit: BASE, commit: null, pr: null, url: null, state: "ready", mergeCommit: null }
  })
  assert.equal((await approveOne(ctx(), ports(card), key)).action, "wait")
  assert.deepEqual(card.consumed, [])
  updateStore(repo, (s) => {
    Object.values(s.bundles).find((b) => b.key !== key)!.publish!.state = "merged"
  })
  assert.equal((await approveOne(ctx(), ports(card), key)).action, "go")
})

test("고친 본문이 있는 문서에서 후보를 빼면 그 본문을 버리고 남은 후보로 다시 만든다", () => {
  const base = { ok: true as const, commit: BASE, branch: "main", files: [] }
  const fact = (text: string) => ({ facts: [{ date: "2026-12-16", fact: text, source: LINK }] })
  updateStore(repo, (s) => registerRequest(s, { number: 7, payload: payload([cand("a", fact("뺄 사실이다")), cand("b", fact("남길 사실이다"))]), excluded: {} }))
  const key = Object.keys(readStore(repo).bundles)[0]
  draftAll(ctx(), base, [])
  const file = readStore(repo).bundles[key].draft!.files[0]
  confirmDraft(repo, shortId(key), { edit: file.path, text: file.text.replace("남길 사실이다", "남길 사실을 다듬었다") }, "")
  draftAll(ctx(), base, [])
  confirmDraft(repo, shortId(key), { exclude: "a", reason: "사용자가 뺐다" }, "")
  draftAll(ctx(), base, [])
  const text = readStore(repo).bundles[key].draft!.files[0].text
  assert.doesNotMatch(text, /뺄 사실이다/)
  assert.match(text, /남길 사실이다/)
})

test("고칠 쪽이 지금 없으면 같은 주제의 기존 문서를 고친다", () => {
  const got = buildDraft(
    [cand("a", { fix: docPath("지운-문서"), facts: [{ date: "2026-12-16", fact: "조직 설정으로 옮겨졌다", source: LINK }] })],
    { commit: BASE, files: [file("codex-리뷰")] },
    new Map(),
  )
  assert.deepEqual(
    got.draft.topics.map((t) => [t.path, t.action]),
    [[docPath("codex-리뷰"), "change"]],
  )
})

test("확인 담당자가 고친 본문이 있는 문서의 후보는 원래 근거 링크 때문에 닫지 않는다", () => {
  const source = "https://example.com/docs/wiki.lan/ 공식 문서"
  updateStore(repo, (s) => {
    registerRequest(s, { number: 7, payload: payload([cand("a", { topic: "로컬 인증서", facts: [{ date: "2026-12-16", fact: "공개 기관이 내주지 않는다", source }] })]), excluded: {} })
    // 옛 버전에서 고쳐 PR 까지 연 묶음은 이 칸을 갖고 있다
    Object.values(s.bundles)[0].overrides = { [docPath("로컬-인증서")]: renderDoc({ topic: "로컬 인증서", verified: "2026-12-16", context: ["공개 기관이 내주지 않는다"], evidence: [LINK] }) }
  })
  draftAll(ctx(), { ok: true, commit: BASE, branch: "main", files: [] }, [])
  assert.equal(readStore(repo).candidates[`${sender}\0a`].result, null)
})

// 확인을 마치고 카드가 열린 묶음. tick 은 상주 루프의 한 회차다. git 은 거절해 게시까지 가지 않는다
async function openCard(candidates: PayloadCandidate[] = [cand("a", { topic: "새 도구 설정" })]) {
  const card: CardState = { approval: null, adds: 0, consumed: [] }
  const key = await approvedBundle(card, candidates)
  card.approval = { ...card.approval!, state: "open" }
  const tick = async (over: Partial<ReviewPorts> = {}) => (await publicTick({ ...ctx(), ports: ports(card, over) })).lines.filter((l) => !l.includes("origin 원격 주소"))
  const answer = (state: Approval["state"], over: Partial<Approval> = {}) => void (card.approval = { ...card.approval!, state, ...over })
  const tamper = () => writeFileSync(card.approval!.preview!.path, "<html>바뀐 미리보기</html>")
  return { card, key, tick, answer, tamper, bundle: () => readStore(repo).bundles[key] }
}

for (const what of ["버전", "미리보기"] as const) {
  test(`카드 ${what} 불일치: 원고와 어긋나면 새 카드를 한 번만 올리고, 새 카드의 승인으로 이어 간다`, async () => {
    const t = await openCard()
    const skew = () => (what === "버전" ? t.answer("open", { version: t.card.approval!.version + 90 }) : t.tamper())
    skew()
    assert.match((await t.tick()).join("\n"), /^KNOWLEDGE-PUBLIC-WAIT \S+ .* 새 카드를 올린다$/)
    assert.match((await t.tick()).join("\n"), /^KNOWLEDGE-PUBLIC-CARD \S+ v2 원고 v1$/)
    assert.deepEqual(await t.tick(), [])
    assert.equal(t.card.adds, 2)
    t.answer("approved")
    await t.tick()
    assert.deepEqual(t.card.consumed, [2])
    assert.equal(t.bundle().publish?.state, "ready")
  })
}

test("새로 올린 카드도 어긋나면 같은 원고로 또 올리지 않고 할 일을 한 번 알린다", async () => {
  const t = await openCard()
  t.tamper()
  await t.tick()
  await t.tick()
  t.tamper()
  assert.match((await t.tick()).join("\n"), /^KNOWLEDGE-PUBLIC-CLOSED \S+ v2 미리보기가 바뀌었다\. .* 다음: orch knowledge public --bundle \S+ --edit /)
  assert.deepEqual(await t.tick(), [])
  assert.equal(t.card.adds, 2)
})

test("새 카드를 올리지 못하면 다음 회차에 다시 올린다", async () => {
  const t = await openCard()
  t.tamper()
  await t.tick()
  for (let i = 0; i < 2; i++) assert.match((await t.tick({ addCard: async () => ({ error: "잠시 실패" }) })).join("\n"), /카드를 올리지 못했다: 잠시 실패/)
  assert.equal(t.card.adds, 1)
  await t.tick()
  assert.equal(t.card.adds, 2)
  assert.equal(t.bundle().draft?.card?.version, 2)
})

test("새 카드를 올리기 전에 옛 카드가 승인돼도 쓰지 않는다. 다시 만든 미리보기가 옛 것과 같아도 그렇다", async () => {
  const t = await openCard()
  const html = "<html>같은 미리보기</html>"
  const preview: ReviewPorts["preview"] = (input) => (writeFileSync(input.html, html), null)
  t.tamper()
  await t.tick()
  t.answer("approved")
  // 미리보기는 다시 만들었지만 카드 올리기가 실패한 회차. 옛 카드의 해시와 파일이 다시 맞는다
  const old = t.card.approval!
  writeFileSync(old.preview!.path, html)
  t.answer("approved", { preview: { path: old.preview!.path, sha256: (await import("../board/approvals.ts")).previewSha(old.preview!.path)! } })
  await t.tick({ preview, addCard: async () => ({ error: "잠시 실패" }) })
  assert.deepEqual(t.card.consumed, [])
  await t.tick({ preview })
  assert.deepEqual(t.card.consumed, [], "새 카드는 아직 승인받지 않았다")
  assert.equal(t.bundle().publish, null)
  t.answer("approved")
  await t.tick({ preview })
  assert.deepEqual(t.card.consumed, [2])
})

test("카드를 읽은 뒤 새 카드로 바뀌었으면 옛 카드의 승인을 쓰지 않는다", async () => {
  const t = await openCard()
  t.answer("approved")
  const swapped = ports(t.card, {
    card: () => {
      updateStore(repo, (s) => void (s.bundles[t.key].draft!.card!.version = 2))
      return t.card.approval
    },
  })
  assert.deepEqual(await approveOne(ctx(), swapped, t.key), { action: "wait", why: "원고가 바뀌었다" })
  assert.deepEqual(t.card.consumed, [])
  assert.equal(t.bundle().publish, null)
})

test("승인을 쓴 직후 끊긴 사이 미리보기가 바뀌면 예정 게시를 되돌리고 새 카드로 다시 승인받는다", async () => {
  const t = await openCard()
  t.answer("approved")
  await t.tick({ consume: async () => (t.answer("used"), { ok: false, reason: "끊김" }) })
  assert.equal(t.bundle().publish?.state, "reserved")
  t.tamper()
  await t.tick()
  assert.equal(t.bundle().publish, null)
  await t.tick()
  assert.equal(t.card.adds, 2)
  assert.equal(t.bundle().publish, null, "앞 카드의 승인으로 게시하지 않는다")
})

for (const [state, over, why] of [
  ["declined", { note: "출처가\n약하다" }, "거절됨: 출처가 약하다"],
  ["cancelled", { reason: "expired" }, "취소됨: expired"],
  ["cancelled", {}, "취소됨: 이유 없음"],
] as const) {
  test(`${why} 카드는 새로 올리지 않고 이유와 명령을 한 번 남긴다. 원고를 고치면 새 버전의 카드가 올라온다`, async () => {
    const t = await openCard()
    t.answer(state, over)
    // 정리가 닫힌 카드의 미리보기를 옮겨도 어긋난 카드로 보지 않는다
    t.tamper()
    const short = shortId(t.key)
    const file = t.bundle().draft!.files[0]
    assert.deepEqual(await t.tick(), [
      `KNOWLEDGE-PUBLIC-CLOSED ${cardId(t.key)} v1 ${why}. 새 카드를 올리지 않는다. 다음: orch knowledge public --bundle ${short} --edit ${file.path} --file <본문 파일> 로 원고를 고친다. ` +
        `후보를 빼려면 orch knowledge public --bundle ${short} --exclude a --reason "<이유>". 새 원고를 확인하면 새 카드가 올라온다`,
    ])
    assert.deepEqual(await t.tick(), [])
    assert.equal(t.card.adds, 1)
    assert.equal(confirmDraft(repo, short, { edit: file.path, text: file.text.replace("Code review 메뉴", "Review 메뉴") }, "").ok, true)
    assert.match((await t.tick()).join("\n"), /^KNOWLEDGE-PUBLIC-REVIEW \S+ v2 /)
    assert.equal(t.card.adds, 1, "새 버전도 확인 전에는 올리지 않는다")
    assert.equal(confirmDraft(repo, short, { by: "원고 확인 담당", note: "공식 문서를 확인했다", version: 2 }, "").ok, true)
    assert.match((await t.tick()).join("\n"), /^KNOWLEDGE-PUBLIC-CARD \S+ v2 원고 v2$/)
    assert.deepEqual(t.card.consumed, [])
  })
}

// 옛 카드에 할 수 있는 답과, 그 답이 로그에 남는 줄
const ANSWERS = [
  ["declined", { note: "공개하지 않는다" }, /^KNOWLEDGE-PUBLIC-CLOSED \S+ v1 거절됨: 공개하지 않는다/],
  ["cancelled", { reason: "거뒀다" }, /^KNOWLEDGE-PUBLIC-CLOSED \S+ v1 취소됨: 거뒀다/],
  ["revise", { note: "제목을 고친다" }, /^KNOWLEDGE-PUBLIC-REVISE \S+ 제목을 고친다$/],
] as const

for (const [state, over, said] of ANSWERS) {
  // 고쳐 달라는 답은 고칠 때까지 회차마다 알린다
  const later = (lines: string[]) => (state === "revise" ? assert.match(lines.join("\n"), said) : assert.deepEqual(lines, []))
  // 카드 기록이 지워진 뒤의 두 회차. 거절과 취소는 이미 할 일을 알렸고, 고쳐 달라는 답은 아직 알리지 않아 한 번 알린다
  const afterErased = async (tick: () => Promise<string[]>) => {
    const next = await tick()
    if (state === "revise") {
      assert.equal(next.length, 1, next.join("\n"))
      assert.match(next[0], /^KNOWLEDGE-PUBLIC-CLOSED \S+ v1 카드 기록이 없다\. 사용자가 카드 v1 에 답했지만 그 내용을 알 수 없다\. .* 다음: orch knowledge public /)
    } else assert.deepEqual(next, [])
    assert.deepEqual(await tick(), [])
  }

  test(`어긋난 카드를 새로 올리기 전에 ${state} 로 답하면 새 카드를 올리지 않는다`, async () => {
    const t = await openCard()
    t.tamper()
    await t.tick()
    t.answer(state, over)
    assert.match((await t.tick()).join("\n"), said)
    later(await t.tick())
    // 닫힌 카드는 7일 뒤 지워진다
    t.card.approval = null
    assert.deepEqual(await t.tick(), [])
    await afterErased(t.tick)
    assert.equal(t.card.adds, 1)
  })

  test(`새 카드의 미리보기를 만드는 동안 ${state} 로 답하면 새 카드를 올리지 않는다`, async () => {
    const t = await openCard()
    t.tamper()
    await t.tick()
    const preview: ReviewPorts["preview"] = (input) => (t.answer(state, over), ports(t.card).preview(input))
    assert.match((await t.tick({ preview })).join("\n"), said)
    later(await t.tick())
    assert.equal(t.card.adds, 1)
  })

  test(`새 카드를 올리는 동안 ${state} 로 답하면 새 카드를 올리지 않고 그 답을 따른다`, async () => {
    const t = await openCard()
    t.tamper()
    await t.tick()
    const addCard: ReviewPorts["addCard"] = (input) => (t.answer(state, over), ports(t.card).addCard(input))
    assert.match((await t.tick({ addCard })).join("\n"), said)
    assert.deepEqual([t.card.approval?.version, t.card.approval?.state], [1, state])
    later(await t.tick())
    // 카드의 기록이 지워져도 다시 올리지 않는다
    t.card.approval = null
    assert.deepEqual(await t.tick(), [])
    await afterErased(t.tick)
    assert.equal(t.card.adds, 1)
  })

  test(`조건 없이 올리던 옛 버전이 ${state} 로 답한 카드 뒤에 남긴 카드를 거두지 못하면 그 승인을 쓰지 않고 다음 회차에 다시 거둔다`, async () => {
    const t = await openCard()
    t.tamper()
    await t.tick()
    t.answer(state, over)
    await ports(t.card).addCard({ id: cardId(t.key), title: t.card.approval!.title, preview: t.card.approval!.preview!.path, then: "" })
    const cancel: ReviewPorts["cancel"] = async () => "worker 판정 실패"
    const first = (await t.tick({ cancel })).join("\n")
    assert.match(first, /카드 v2 를 거두지 못했다: worker 판정 실패/)
    assert.match(first, new RegExp(said.source.slice(1), "m"))
    const open = t.card.approval!
    t.answer("approved")
    await t.tick({ cancel })
    assert.deepEqual(t.card.consumed, [])
    assert.equal(t.bundle().publish, null)
    t.card.approval = open
    await t.tick()
    assert.equal(t.card.approval?.state, "cancelled")
    // 답한 카드의 기록이 먼저 지워져도 거둔 카드를 답으로 보지 않는다
    t.card.past = []
    assert.deepEqual(await t.tick(), [])
    assert.equal(t.card.adds, 2)
  })
}

test("새 카드로 바꿀 차례에 카드 기록이 지워지면 이유와 할 일을 한 번 알리고 새 카드를 올리지 않는다", async () => {
  const t = await openCard()
  t.tamper()
  await t.tick()
  t.card.approval = null
  const log = [...(await t.tick()), ...(await t.tick()), ...(await t.tick()), ...(await t.tick())]
  assert.equal(log.length, 1, log.join("\n"))
  assert.match(log[0], /^KNOWLEDGE-PUBLIC-CLOSED \S+ v1 카드 기록이 없다\. 사용자의 답을 알 수 없다\. 새 카드를 올리지 않는다\. 다음: orch knowledge public --bundle \S+ --edit /)
  assert.equal(t.card.adds, 1)
})

test("거절 신호를 보내지 못해 답이 되돌려지면 새 카드를 다시 올린다", async () => {
  const t = await openCard()
  t.tamper()
  await t.tick()
  t.answer("declined")
  await t.tick()
  t.answer("open")
  await t.tick()
  assert.equal(t.card.adds, 2)
  t.answer("approved")
  await t.tick()
  assert.deepEqual(t.card.consumed, [2])
})

// 묶음 둘. 앞 묶음은 거절했고 뒤 묶음은 승인했다
async function twoBundles() {
  const t = await openCard()
  t.answer("declined", { note: "공개하지 않는다" })
  const other = join(sandbox, "blog")
  mkdirSync(join(other, ".git"), { recursive: true })
  const from = payload([cand("b", { topic: "다른 설정" })])
  updateStore(repo, (s) => registerRequest(s, { number: 8, payload: { ...from, source: { repo: other, run: "run_o" } }, excluded: {} }))
  const key = Object.keys(readStore(repo).bundles).find((k) => k !== t.key)!
  draftAll(ctx(), { ok: true, commit: BASE, branch: "main", files: [] }, [])
  confirmDraft(repo, shortId(key), { by: "원고 확인 담당", note: "공식 문서를 확인했다" }, "2026-12-16T01:00:00Z")
  const second: CardState = { approval: null, adds: 0, consumed: [] }
  await cardAll(ctx(), ports(second), [])
  second.approval = { ...second.approval!, state: "approved" }
  return { t, key, both: { card: (id: string) => (id === cardId(key) ? second.approval : t.card.approval) } }
}

test("한 묶음이 예외로 끝나도 다른 묶음의 거절 이유가 로그에 남고 되풀이하지 않는다", async () => {
  const { t, key, both } = await twoBundles()
  const boom: Partial<ReviewPorts> = {
    ...both,
    consume: async () => {
      throw new Error("승인 파일 오류")
    },
  }
  const first = (await t.tick(boom)).join("\n")
  assert.match(first, /KNOWLEDGE-PUBLIC-CLOSED \S+ v1 거절됨: 공개하지 않는다/)
  assert.ok(first.includes(`KNOWLEDGE-PUBLIC-WAIT ${shortId(key)} 처리하다 오류가 났다: 승인 파일 오류`))
  assert.doesNotMatch((await t.tick(boom)).join("\n"), /KNOWLEDGE-PUBLIC-CLOSED/)
})

test("거절 이유를 로그에 쓰지 못하고 끊기면 다음 회차에 다시 알린다", async () => {
  const t = await openCard()
  t.answer("declined", { note: "공개하지 않는다" })
  const cut = (line: string) => {
    if (line.includes("CLOSED")) throw new Error("끊김")
  }
  await publicTick({ ...ctx(), ports: ports(t.card), log: cut }).catch(() => {})
  assert.match((await t.tick()).join("\n"), /^KNOWLEDGE-PUBLIC-CLOSED /)
  assert.deepEqual(await t.tick(), [])
})

test("뒤 단계가 예외로 끝나도 앞에서 만든 줄은 로그에 남는다", async () => {
  const t = await openCard()
  mkdirSync(join(repo, ".orch/state/requests"), { recursive: true })
  writeFileSync(join(repo, ".orch/state/requests/R9.json"), JSON.stringify(record(payload([cand("z")]), { id: "R9", number: 9, state: "held" })))
  const base: ReviewPorts["base"] = () => {
    throw new Error("끊김")
  }
  const logged: string[] = []
  await assert.rejects(publicTick({ ...ctx(), ports: ports(t.card, { base }), log: (line) => void logged.push(line) }), /끊김/)
  assert.match(logged.join("\n"), /^KNOWLEDGE-PUBLIC-HOLD R9 /)
})

test("거절한 원고에서 후보를 빼면 남은 후보로 새 버전의 카드가 올라온다", async () => {
  const t = await openCard([cand("a", { topic: "뺄 주제" }), cand("b", { topic: "남길 주제" })])
  t.answer("declined", { note: "하나를 뺀다" })
  assert.match((await t.tick()).join("\n"), /--exclude \S+ --reason "<이유>" \((?:a, b|b, a) 가운데 하나\)/)
  assert.equal(confirmDraft(repo, shortId(t.key), { exclude: "a", reason: "사용자가 뺐다" }, "").ok, true)
  await t.tick()
  assert.equal(confirmDraft(repo, shortId(t.key), { by: "원고 확인 담당", note: "공식 문서를 확인했다", version: 2 }, "").ok, true)
  await t.tick()
  assert.equal(t.card.adds, 2)
})

test("열린 PR 의 새 버전을 거절하면 고칠 명령만 안내한다. 게시한 묶음에서는 후보를 뺄 수 없다", async () => {
  const t = await openCard()
  updateStore(repo, (s) => {
    s.bundles[t.key].publish = { version: 0, hash: "앞 버전", branch: "knowledge-public/x", baseCommit: BASE, commit: BASE, pr: 3, url: "u", state: "open", mergeCommit: null }
  })
  t.answer("declined", { note: "앞 버전이 낫다" })
  const step = await approveOne(ctx(), ports(t.card), t.key)
  assert.ok(step.action === "wait" && step.line)
  assert.match(step.line, /--edit /)
  assert.doesNotMatch(step.line, /--exclude/)
  assert.equal(t.bundle().publish?.pr, 3)
})
