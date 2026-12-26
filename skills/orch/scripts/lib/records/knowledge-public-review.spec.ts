// 받는 쪽 공개 처리의 수신 검증, 주제별 원고, 원고 확인과 게시 승인(lib/records/knowledge-public-review.ts)을 본다(스펙 REQ1, REQ2, REQ3, REQ5, REQ6, REQ8).
// 카드, 미리보기, 보낸 쪽 고정본은 가짜 포트다. 저장소 위치를 묻는 git 만 repo-git.ts 의 가짜가 답한다. 프로세스를 띄우지 않는다.
import "../../../tests/helpers/session-env.ts"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, mock, test as nodeTest } from "node:test"
import type { Approval } from "../../core/approvals.ts"
import { candidatesHash, docPath, parseDoc, type Payload, type PayloadCandidate, payloadBody, renderDoc } from "../../core/knowledge-public.ts"
import { approvalsFile } from "../board/approvals.ts"
import type { RequestRecord } from "../coordinator/requests.ts"
import { withRun } from "../proc.ts"
import { repoRunner } from "../../../tests/helpers/repo-git.ts"
import { PREVIEW_GRACE_MS, previewCandidates } from "../cleanup/folder-retention.ts"
import { publicDataDir, type PublicFile } from "./knowledge-public-read.ts"
import {
  approveOne,
  buildDraft,
  cardAll,
  cardId,
  confirmDraft,
  contribution,
  draftAll,
  openPrPaths,
  previewMarkdown,
  publicTick,
  receive,
  receiveAll,
  type ReviewPorts,
  shortId,
  withOverrides,
} from "./knowledge-public-review.ts"
import { emptyStore, type Publish, readStore, registerRequest, type StoredBundle, updateStore } from "./knowledge-public-store.ts"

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

// 기본 브랜치의 문서를 사람이 GitHub 화면에서 고친 것. 읽기는 filesAt 처럼 느슨하게 한다
const edited = (key: string, change: (text: string) => string): PublicFile => {
  const text = change(file(key).text)
  const doc = parseDoc(text)
  return { ...file(key), text, doc, verified: doc?.verified ?? null }
}

const NEW_FACT = cand("a", { facts: [{ date: "2026-12-16", fact: "조직 설정으로 옮겨졌다", source: LINK }] })

test("기본 브랜치 문서에 사람이 더한 글이 있으면 덮어쓰지 않고, 그 줄을 이유로 적어 기다린다", () => {
  for (const [what, change, line] of [
    ["다른 절", (t: string) => `${t}\n## 주의\n\n조직 설정이 앞선다.\n`, 15],
    ["문단", (t: string) => t.replace("## 근거", "조직 설정이 앞선다.\n\n## 근거"), 11],
    ["들여 쓴 목록", (t: string) => t.replace("\n\n## 근거", "\n  - 조직 설정이 앞선다\n\n## 근거"), 10],
    ["머리의 다른 칸", (t: string) => t.replace("---\n# ", "담당: 문서 모임\n---\n# "), 4],
    ["주제와 다른 제목", (t: string) => t.replace("# Codex 리뷰 설정", "# 다른 제목"), 5],
    ["날짜 뒤에 적은 글", (t: string) => t.replace("2026-12-01", "2026-12-01 (화면이 곧 바뀐다)"), 3],
    ["날짜 칸에 적은 글", (t: string) => t.replace("2026-12-01", "다음 달에 다시 본다"), 3],
    ["본문에 적은 마지막 확인", (t: string) => `${t}마지막 확인: 다음 달에 다시 본다\n`, 14],
  ] as const) {
    const got = buildDraft([NEW_FACT], { commit: BASE, files: [edited("codex-리뷰", change)] }, new Map())
    assert.deepEqual([got.draft.files, got.closed], [[], []], what)
    assert.deepEqual(
      got.draft.topics.map((t) => [t.action, t.candidates, t.note]),
      [["wait", ["a"], `${docPath("codex-리뷰")}@${BASE.slice(0, 12)} 정해진 꼴에 없는 글이 ${line}줄에 있다`]],
      what,
    )
  }
})

test("사람이 더한 글이 있는 문서라도 이미 든 사실이 다시 오면 쓸 내용이 없어 기다리지 않고 닫는다", () => {
  const added = edited("codex-리뷰", (t) => `${t}\n## 주의\n\n조직 설정이 앞선다.\n`)
  const again = cand("a", { facts: [{ date: "2026-12-20", fact: "리뷰 설정은 저장소 Settings 의 Code review 메뉴에 있다", source: LINK }] })
  const got = buildDraft([again], { commit: BASE, files: [added] }, new Map())
  assert.deepEqual([got.draft.files, got.closed], [[], []])
  assert.deepEqual(
    got.draft.topics.map((t) => [t.action, t.note]),
    [["existing", `${docPath("codex-리뷰")}@${BASE.slice(0, 12)}`]],
  )
})

test("빈 줄만 다르거나 확인 날짜를 읽을 수 없는 문서는 잃을 글이 없어 기다리지 않고 고친다", () => {
  for (const change of [
    (t: string) => t.replace("## 근거\n", "\n## 근거\n\n"),
    (t: string) => t.replace(/\n/g, "\r\n"),
    (t: string) => t.replace("2026-12-01", "모름"),
    (t: string) => t.replace("2026-12-01", "2026-02-30"),
    (t: string) => t.replace("마지막 확인: 2026-12-01\n", ""),
  ]) {
    const got = buildDraft([NEW_FACT], { commit: BASE, files: [edited("codex-리뷰", change)] }, new Map())
    assert.deepEqual(
      got.draft.topics.map((t) => t.action),
      ["change"],
    )
    assert.match(got.draft.files[0].text, /마지막 확인: 2026-12-16\n[^]*Code review 메뉴에 있다\n- 조직 설정으로 옮겨졌다/)
  }
})

test("문서가 고쳐지기를 기다리는 까닭과 할 일을 로그에 한 번 알리고, 고쳐지면 원고를 만든다", async () => {
  updateStore(repo, (s) => registerRequest(s, { number: 7, payload: payload([NEW_FACT]), excluded: {} }))
  const card: CardState = { approval: null, adds: 0, consumed: [] }
  const tick = async (commit: string, files: PublicFile[]) => {
    const got = await publicTick({ ...ctx(), ports: ports(card, { base: () => ({ ok: true, commit, branch: "main", files }) }) })
    return got.lines.filter((l) => !l.includes("origin 원격 주소"))
  }
  const short = shortId(Object.keys(readStore(repo).bundles)[0])
  const added = edited("codex-리뷰", (t) => `${t}\n## 주의\n\n조직 설정이 앞선다.\n`)
  const first = await tick(BASE, [added])
  assert.equal(first.length, 1, first.join("\n"))
  assert.match(first[0], new RegExp(`^KNOWLEDGE-PUBLIC-WAIT ${short} ${docPath("codex-리뷰")} 정해진 꼴에 없는 글이 15줄에 있다\\. 덮어쓰지 않고 고칠 때까지 기다린다\\. 다음: .*PR 로 고친다`))
  assert.doesNotMatch(first[0], /앞선다/, "문서의 글은 옮기지 않는다")
  assert.deepEqual(await tick("d".repeat(40), [added]), [], "커밋만 바뀌면 다시 알리지 않는다")
  const unread = await tick(BASE, [{ ...added, text: "# 꼴이 깨진 문서\n", doc: null, verified: null, key: "codex-리뷰-설정", path: docPath("codex-리뷰-설정") }])
  assert.match(unread.join("\n"), /^KNOWLEDGE-PUBLIC-WAIT \S+ \S+ 문서 꼴을 읽지 못했다\. .*고칠 때까지 기다린다/)
  assert.match((await tick(BASE, [file("codex-리뷰")])).join("\n"), /^KNOWLEDGE-PUBLIC-REVIEW /)
})

test("기다리는 까닭을 로그에 쓰지 못하고 끊기면 다음 회차에 다시 알린다", async () => {
  updateStore(repo, (s) => registerRequest(s, { number: 7, payload: payload([NEW_FACT]), excluded: {} }))
  const files = [edited("codex-리뷰", (t) => `${t}\n## 주의\n`)]
  const over = ports({ approval: null, adds: 0, consumed: [] }, { base: () => ({ ...MAIN, files }) })
  const cut = (line: string) => {
    if (line.includes("정해진 꼴에 없는 글")) throw new Error("끊김")
  }
  const waits = async () => (await publicTick({ ...ctx(), ports: over })).lines.filter((l) => l.includes("정해진 꼴에 없는 글")).length
  await publicTick({ ...ctx(), ports: over, log: cut })
  assert.equal(await waits(), 1)
  assert.equal(await waits(), 0)
})

// 해시를 붙이지 않던 이름으로 만든 원고와 그 원고의 고친 본문
function oldDraft(topics: string[]) {
  const open = topics.map((topic, i) => cand(`c${i}`, { topic }))
  const t = drafted(open)
  const path = docPath("c-빌드")
  const text = renderDoc({ topic: topics[0], verified: "2026-12-16", context: ["사람이 고친 문장"], evidence: [LINK] })
  t.edit((b) => {
    b.draft!.topics = [{ key: "c-빌드", topic: topics[0], path, candidates: open.map((c) => c.id), action: "change", note: "" }]
    b.draft!.files = [{ path, text }]
    b.draft!.hash = "옛 원고의 지문"
    b.overrides = { [path]: text }
  })
  const tick = async (files: PublicFile[] = []) => (await publicTick({ ...ctx(), ports: ports(t.card, { base: () => ({ ...MAIN, files }) }) })).lines.filter((l) => l.includes("고친 본문을"))
  return { ...t, path, text, tick }
}

// 알림 한 줄이 가리키는, 원고에서 뺀 고친 본문의 파일
const savedEdit = (line: string) => (/그 본문은 (\S+) 에 있다\. 다음: .*--edit/.exec(line) ?? [])[1]

test("문서 이름이 바뀌거나 주제가 나뉘면 고친 본문을 새 원고에 쓰지 않고, 파일로 남겨 한 번 알린다", async () => {
  for (const topics of [["C++ 빌드"], ["C++ 빌드", "C# 빌드"]]) {
    updateStore(repo, (s) => void Object.assign(s, emptyStore()))
    const t = oldDraft(topics)
    const lines = await t.tick()
    assert.equal(lines.length, 1, lines.join("\n"))
    assert.equal(readFileSync(savedEdit(lines[0]), "utf8"), t.text)
    assert.equal(t.bundle().draft!.files.length, topics.length)
    for (const f of t.bundle().draft!.files) assert.ok(f.path !== t.path && !f.text.includes("사람이 고친 문장"), f.path)
    assert.deepEqual([await t.tick(), t.bundle().overrides, t.bundle().lostEdits], [[], {}, undefined])
  }
})

test("고칠 문서가 지워져 두 후보가 한 문서로 모이면, 앞서 고친 본문이 다른 후보의 사실을 덮지 않는다", async () => {
  const old = file("옛-문서", { topic: "옛 주제" })
  const fact = (id: string, text: string, fix = "") => cand(id, { topic: "새 주제", fix, facts: [{ date: "2026-12-16", fact: text, source: LINK }] })
  updateStore(repo, (s) => registerRequest(s, { number: 7, payload: payload([fact("one", "첫째 사실", old.path), fact("two", "둘째 사실")]), excluded: {} }))
  const [key] = Object.keys(readStore(repo).bundles)
  draftAll(ctx(), { ...MAIN, files: [old] }, [])
  const text = renderDoc({ topic: "옛 주제", verified: "2026-12-16", context: ["사람이 고친 문장"], evidence: [LINK] })
  assert.equal(confirmDraft(repo, shortId(key), { edit: old.path, text }, "").ok, true)
  const { lines } = await publicTick({ ...ctx(), ports: ports({ approval: null, adds: 0, consumed: [] }) })
  const { draft } = readStore(repo).bundles[key]
  assert.deepEqual(
    draft!.files.map((f) => f.path),
    [docPath("새-주제")],
  )
  for (const part of ["첫째 사실", "둘째 사실"]) assert.ok(draft!.files[0].text.includes(part), part)
  assert.equal(readFileSync(savedEdit(lines.find((l) => l.includes("고친 본문을"))!), "utf8"), text)
})

test("남긴 본문은 승인 카드의 미리보기 정리에 걸리지 않고, 같은 문서의 앞 본문을 덮지 않는다", async () => {
  const t = oldDraft(["C++ 빌드"])
  const previews = join(repo, ".orch", "previews")
  const shown = join(previews, cardId(t.key), "v1.html")
  mkdirSync(join(shown, ".."), { recursive: true })
  writeFileSync(shown, "<html></html>")
  t.edit((b) => void (b.lostEdits = [{ path: t.path, text: "먼저 남긴 본문\n" }]))
  const saved = (await t.tick()).map(savedEdit)
  assert.deepEqual(
    saved.map((f) => readFileSync(f, "utf8")),
    ["먼저 남긴 본문\n", t.text],
  )
  const now = Date.parse("2026-12-16T02:00:00Z")
  const card = { id: cardId(t.key), version: 1, kind: "post", state: "declined", closedAt: "2026-12-16T01:00:00Z", preview: { path: shown, sha256: "" } } as unknown as Approval
  const { candidates } = previewCandidates(previews, [card], new Map(), new Set(), { now, graceMs: PREVIEW_GRACE_MS, folderDays: 7 })
  assert.deepEqual(
    candidates.map((c) => [c.rel, c.reason]),
    [[cardId(t.key), "approval-closed"]],
  )
  for (const f of saved) assert.ok(!f.startsWith(candidates[0].path), f)
})

test("한 묶음의 고친 본문을 쓰지 못해도 다른 묶음은 이어 가고, 쓸 수 있게 되면 알린다", async () => {
  const t = oldDraft(["C++ 빌드"])
  const other = { ...payload([cand("z", { topic: "다른 묶음의 주제" })]), bundle: "2026-12-17" }
  updateStore(repo, (s) => registerRequest(s, { number: 8, payload: other, excluded: {} }))
  const blocked = join(publicDataDir(repo), "edits")
  writeFileSync(blocked, "폴더 자리에 있는 파일")
  const tick = async () => (await publicTick({ ...ctx(), ports: ports(t.card) })).lines
  assert.match((await tick()).join("\n"), /처리하다 오류가 났다: EEXIST/)
  const short = shortId(Object.keys(readStore(repo).bundles).find((k) => k !== t.key)!)
  assert.equal(confirmDraft(repo, short, { by: "원고 확인 담당", note: "공식 문서를 확인했다" }, "2026-12-16T01:00:00Z").ok, true)
  assert.match((await tick()).join("\n"), /처리하다 오류가 났다: EEXIST/)
  assert.equal(t.card.adds, 1, "다른 묶음의 카드는 올라간다")
  assert.deepEqual(t.bundle().lostEdits, [{ path: t.path, text: t.text }])
  rmSync(blocked)
  assert.equal(readFileSync(savedEdit((await tick()).find((l) => l.includes("고친 본문을"))!), "utf8"), t.text)
})

test("고친 본문을 알리기 전에 끊기고 후보가 모두 닫혔어도 다음 회차에 알린다", async () => {
  const t = oldDraft(["C++ 빌드"])
  updateStore(repo, (s) => {
    const b = s.bundles[t.key]
    Object.assign(b, { overrides: {}, lostEdits: [{ path: t.path, text: t.text }] })
    for (const c of Object.values(s.candidates)) c.result = { status: "excluded", note: "뺐다" }
  })
  const [line, ...rest] = await t.tick()
  assert.deepEqual([readFileSync(savedEdit(line), "utf8"), rest, await t.tick()], [t.text, [], []])
})

test("알리는 사이 다른 회차가 더한 고친 본문은 지우지 않고 다음 회차에 알린다", async () => {
  const t = oldDraft(["C++ 빌드"])
  const later = { path: t.path, text: "그 사이 더한 본문\n" }
  const log = (line: string) => {
    if (line.includes("고친 본문을")) t.edit((b) => void (b.lostEdits = [...(b.lostEdits ?? []), later]))
  }
  await publicTick({ ...ctx(), ports: ports(t.card), log })
  assert.deepEqual(t.bundle().lostEdits, [later])
  assert.equal(readFileSync(savedEdit((await t.tick())[0]), "utf8"), later.text)
})

test("승인 카드의 미리보기는 열린 PR 과 고칠 문서 가운데 무엇을 기다리는지 나눠 적는다", () => {
  const files = [edited("codex-리뷰", (t) => `${t}\n## 주의\n`)]
  const got = buildDraft([NEW_FACT, cand("b", { topic: "기다리는 주제" })], { commit: BASE, files }, new Map([[docPath("기다리는-주제"), "https://github.com/o/r/pull/3"]]))
  const shown = previewMarkdown({ ...got.draft, version: 1, review: null, card: null })
  assert.match(shown, /- Codex 리뷰 설정: 문서를 고칠 때까지 기다린다 \S+ 정해진 꼴에 없는 글이 15줄에 있다/)
  assert.match(shown, /- 기다리는 주제: 열린 PR 을 기다린다 https/)
})

const topicFact = (id: string, topic: string) => cand(id, { topic, facts: [{ date: "2026-12-16", fact: `${topic} 의 사실`, source: LINK }] })
const byPath = (built: ReturnType<typeof buildDraft>) => Object.fromEntries(built.draft.topics.map((t) => [t.path, t.candidates]))

test("기호만 다른 주제와 앞부분이 같은 긴 주제는 저마다 제 문서로 가고, 후보의 순서나 수가 달라도 이름이 같다", () => {
  const long = "아주 긴 주제 ".repeat(12)
  for (const [a, b] of [
    ["C++ 빌드", "C# 빌드"],
    ["C 빌드", "C++ 빌드"],
    [`${long}앞`, `${long}뒤`],
  ]) {
    const both = buildDraft([topicFact("a", a), topicFact("b", b)], { commit: BASE, files: [] }, new Map())
    assert.equal(both.draft.files.length, 2, `${a} | ${b}`)
    for (const f of both.draft.files) assert.equal(f.text.split("\n").filter((l) => l.endsWith(" 의 사실")).length, 1, f.path)
    assert.deepEqual(byPath(buildDraft([topicFact("b", b), topicFact("a", a)], { commit: BASE, files: [] }, new Map())), byPath(both))
    const [alone] = Object.entries(byPath(buildDraft([topicFact("b", b)], { commit: BASE, files: [] }, new Map())))
    assert.deepEqual(byPath(both)[alone[0]], ["b"])
  }
})

test("다른 주제의 기존 문서가 이름을 쓰고 있으면 새 문서를 만들고, 기존 문서의 이름은 바꾸지 않는다", () => {
  const build = (key: string, have: string, want: string) => buildDraft([topicFact("a", want)], { commit: BASE, files: [file(key, { topic: have })] }, new Map()).draft
  for (const [key, have, want] of [
    ["c", "C", "C++"],
    ["c", "C++", "C"],
    ["c-빌드", "C# 빌드", "C++ 빌드"],
  ]) {
    const draft = build(key, have, want)
    assert.equal(draft.files.length, 1)
    assert.notEqual(draft.files[0].path, docPath(key), `${have} | ${want}`)
    assert.doesNotMatch(draft.files[0].text, /Code review/)
  }
  for (const [key, have, want] of [
    ["c-빌드", "C++ 빌드", "c++  빌드"],
    ["c-빌드", "C++ 빌드", "C++빌드"],
    ["codex-리뷰-설정", "Codex 리뷰 설정", "Codex/리뷰-설정"],
    ["아무-이름", "Codex 리뷰 설정", "Codex 리뷰(설정)"],
  ])
    assert.deepEqual(
      build(key, have, want).files.map((f) => f.path),
      [docPath(key)],
      `${have} | ${want}`,
    )
})

test("표기만 다른 문서 둘이 함께 있으면 주제가 똑같은 문서를 고친다", () => {
  const files = [file("가", { topic: "Codex/리뷰 설정" }), file("나", { topic: "Codex 리뷰 설정" })]
  for (const [topic, key] of [
    ["codex  리뷰 설정", "나"],
    ["Codex/리뷰 설정", "가"],
  ])
    for (const order of [files, files.toReversed()]) assert.deepEqual(Object.keys(byPath(buildDraft([topicFact("a", topic)], { commit: BASE, files: order }, new Map()))), [docPath(key)], topic)
})

test("표기만 다른 두 후보는 한 문서로 모으고, 예전 이름의 읽지 못한 문서가 있으면 새 문서를 만들지 않고 기다린다", () => {
  const same = buildDraft([topicFact("a", "C++ 빌드"), topicFact("b", "`c++` 빌드")], { commit: BASE, files: [] }, new Map())
  assert.deepEqual(Object.values(byPath(same)), [["a", "b"]])
  const unread: PublicFile = { ...file("c-빌드"), text: "# 꼴이 깨진 문서\n", doc: null, verified: null }
  const got = buildDraft([topicFact("a", "C++ 빌드")], { commit: BASE, files: [unread] }, new Map())
  assert.deepEqual(
    got.draft.topics.map((t) => [t.path, t.action]),
    [[docPath("c-빌드"), "wait"]],
  )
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
    const cleared = await t.tick()
    assert.equal(t.card.approval?.state, "cancelled")
    // 거둔 카드는 거두지 못했다고 알리지 않는다
    assert.equal(cleared.filter((l) => l.includes("거두지 못했다") || l.includes("오류가 났다")).length, 0, cleared.join("\n"))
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

// ── 받기 ──

test("이미 받은 요청과 출처가 다른 요청, 승인 고정본과 다른 공개 데이터는 등록하지 않는다", () => {
  const p = payload([cand("a")])
  const input = { sources: ["notes"], snapshot: day(p), store: emptyStore() }
  const store = emptyStore()
  registerRequest(store, { number: 7, payload: p, excluded: {} })
  assert.deepEqual(receive(record(p), { ...input, store }), { verdict: { action: "known" }, payload: null, excluded: {} })
  const origin = { action: "rejected", reason: "요청 기록의 출처와 공개 데이터의 출처가 다르다" }
  assert.deepEqual(receive(record(p, { delivery_id: "knowledge-public-2026-12-16-2" }), input).verdict, origin, "전달 번호가 다르다")
  assert.deepEqual(receive(record(p, { from: { repo: join(sandbox, "blog"), run: "run_s", terminal: null } }), { ...input, sources: ["blog"] }).verdict, origin, "허용한 저장소가 남의 묶음을 보냈다")
  for (const over of [{ hash: "다른 지문" }, { deliveryId: "knowledge-public-2026-12-16-2" }]) {
    assert.deepEqual(receive(record(p), { ...input, snapshot: { ...day(p), ...over } }).verdict, { action: "rejected", reason: "보낸 쪽 승인 고정본과 공개 데이터가 다르다" })
  }
})

// 받기 단계만 돌리고 줄과 보낸 답을 돌려준다
function receiveOnce(records: RequestRecord[], over: Partial<ReviewPorts> = {}) {
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ knowledge: { public_sources: ["notes"] } }))
  const lines: string[] = []
  const answers: unknown[][] = []
  receiveAll(ctx(), ports({ approval: null, adds: 0, consumed: [] }, { answer: (number, action, reason) => (answers.push([number, action, reason]), { ok: true }), ...over }), records, lines)
  return { lines, answers }
}

test("공개 요청이 아니거나 닫혔거나 다른 저장소가 받은 요청에는 답하지 않는다", () => {
  const p = payload([cand("a")])
  const snapshot = () => day(p)
  const got = receiveOnce([record(p, { delivery_id: "approval" }), record(p, { state: "done" }), record(p, { repo: join(sandbox, "other") })], { snapshot })
  assert.deepEqual(got, { lines: [], answers: [] })
  assert.deepEqual(readStore(repo), emptyStore())
})

test("보낸 쪽 고정본을 읽지 못한 요청은 거절하지 않고 보류한다. 보류했다는 답은 한 번만 보낸다", () => {
  const p = payload([cand("a")])
  const snapshot = () => {
    throw new Error("권한이 없다")
  }
  const why = "보낸 쪽 승인 고정본을 읽지 못했다"
  assert.deepEqual(receiveOnce([record(p)], { snapshot }), { lines: [`KNOWLEDGE-PUBLIC-HOLD R7 ${why}`], answers: [[7, "hold", why]] })
  assert.deepEqual(receiveOnce([record(p, { state: "held" })], { snapshot }), { lines: [`KNOWLEDGE-PUBLIC-HOLD R7 ${why}`], answers: [] })
})

test("거절한 요청은 이유를 답하고 알린다. 답을 남기지 못했으면 그렇게 알린다", () => {
  const p = payload([cand("a")])
  const why = "보낸 쪽 승인 고정본과 공개 데이터가 다르다"
  assert.deepEqual(receiveOnce([record(p)]), { lines: [`KNOWLEDGE-PUBLIC-REJECT R7 ${why}`], answers: [[7, "reject", why]] })
  assert.deepEqual(receiveOnce([record(p)], { answer: () => ({ ok: false, line: "REQUEST-LOCKED R7" }) }).lines, ["KNOWLEDGE-PUBLIC-REJECT-FAIL R7 REQUEST-LOCKED R7"])
  assert.deepEqual(readStore(repo), emptyStore())
})

test("받은 요청은 아직 답하지 않았을 때만 받았다고 답한다", () => {
  const p = payload([cand("a")])
  const snapshot = () => day(p)
  assert.deepEqual(receiveOnce([record(p)], { snapshot }).answers, [[7, "accept", "공개 지식 처리로 받았다"]])
  const later = { ...payload([cand("b")]), bundle: "2026-12-17", deliveryId: "knowledge-public-2026-12-17-1" }
  const again = receiveOnce([record(later, { id: "R8", number: 8, state: "accepted", delivery_id: later.deliveryId })], { snapshot: () => day(later) })
  assert.deepEqual(again.answers, [])
  assert.match(again.lines.join("\n"), /^KNOWLEDGE-PUBLIC-RECEIVED R8 /)
})

// ── 원고 ──

// localeCompare 가 그 언어 설정에서처럼 비교하게 하고 부른다. 실행한 환경의 언어 설정과 관계없이 두 언어를 견준다
function inLocale<T>(locale: string, body: () => T): T {
  const { compare } = new Intl.Collator(locale)
  const saved = mock.method(String.prototype, "localeCompare", function (this: string, that: string) {
    return compare(String(this), that)
  })
  try {
    return body()
  } finally {
    saved.mock.restore()
  }
}

test("언어 설정이 바뀌어도 내용이 같은 원고는 새 버전이 되지 않아 남긴 확인과 카드가 그대로다", async () => {
  // 영어 설정은 영문을, 한국어 설정은 한글을 앞에 둔다
  const topics = ["새 도구 설정", "Codex 리뷰 설정", "배포 알림 설정"]
  updateStore(repo, (s) => registerRequest(s, { number: 7, payload: payload(topics.map((topic, i) => cand(`c${i}`, { topic }))), excluded: {} }))
  const key = Object.keys(readStore(repo).bundles)[0]
  const draft = () => readStore(repo).bundles[key].draft!
  inLocale("en-US", () => draftAll(ctx(), MAIN, []))
  assert.deepEqual(
    draft().files.map((f) => f.path),
    ["codex-리뷰-설정", "배포-알림-설정", "새-도구-설정"].map(docPath),
  )
  confirmDraft(repo, shortId(key), { by: "원고 확인 담당", note: "공식 문서를 확인했다" }, "2026-12-16T01:00:00Z")
  await cardAll(ctx(), ports({ approval: null, adds: 0, consumed: [] }), [])
  const before = draft()
  assert.ok(before.review && before.card)
  const lines: string[] = []
  inLocale("ko-KR", () => draftAll(ctx(), MAIN, lines))
  assert.deepEqual([draft(), lines], [before, []])
})

test("고침 후보와 새 사실은 제 문서에만 더하고, 다시 확인한 사실이 함께 온 오래된 쪽 표시는 본문에 넣지 않는다", () => {
  const files = [file("다른-문서", { topic: "다른 주제" }), file("리뷰-설정", { topic: "리뷰 설정" })]
  const stale = { date: "2026-12-16", fact: "마지막 확인 2025-01-01, 기준 365일", source: "실측 2026-12-16, x 의 검색 결과" }
  const moved = { date: "2026-12-16", fact: "조직 설정으로 옮겨졌다", source: LINK }
  const got = buildDraft([cand("fix", { topic: "리뷰 메뉴 위치", fix: docPath("리뷰-설정"), facts: [stale, moved] }), cand("new", { topic: "새 도구 설정" })], { commit: BASE, files }, new Map())
  assert.deepEqual(got.closed, [])
  assert.deepEqual(
    got.draft.topics.map((t) => [t.path, t.topic, t.candidates]),
    [
      [docPath("리뷰-설정"), "리뷰 설정", ["fix"]],
      [docPath("새-도구-설정"), "새 도구 설정", ["new"]],
    ],
  )
  const text = got.draft.files[0].text
  assert.match(text, /^# 리뷰 설정$/m)
  assert.match(text, /조직 설정으로 옮겨졌다/)
  assert.doesNotMatch(text, /기준 365일/)
})

test("출처가 빈 사실은 빈 근거를 만들지 않는다", () => {
  const facts = [
    { date: "2026-12-16", fact: "출처가 있는 사실", source: LINK },
    { date: "2026-12-16", fact: "이어지는 사실", source: " " },
  ]
  assert.deepEqual(contribution(cand("a", { facts })).evidence, [{ text: LINK, date: "2026-12-16" }])
})

test("기존 문서와 확인 날짜가 같아도 새 사실이 있으면 이미 반영한 것으로 닫지 않는다", () => {
  const got = buildDraft(
    [cand("a", { facts: [{ date: "2026-12-16", fact: "조직 설정으로 옮겨졌다", source: LINK }] })],
    { commit: BASE, files: [file("codex-리뷰", { verified: "2026-12-16" })] },
    new Map(),
  )
  assert.deepEqual(
    got.draft.topics.map((t) => t.action),
    ["change"],
  )
})

test("기존 문서와 합친 글이 공개 검사에 걸리면 그 문서를 원고에 넣지 않고 후보를 이유와 함께 닫는다", () => {
  const got = buildDraft(
    [cand("a", { facts: [{ date: "2026-12-16", fact: "조직 설정으로 옮겨졌다", source: LINK }] })],
    { commit: BASE, files: [file("codex-리뷰", { context: ["담당 메일 fake.person@example.com"] })] },
    new Map(),
  )
  assert.deepEqual([got.draft.files, got.draft.topics], [[], []])
  assert.deepEqual(got.closed, [{ id: "a", result: { status: "excluded", note: "공개 검사: 비밀값 꼴(email)" } }])
})

test("PR 본문에는 바꾸는 문서만 적고, 카드의 미리보기에는 게시하지 않는 주제와 까닭을 따로 적는다", () => {
  const got = buildDraft(
    [cand("a", { topic: "새 도구 설정" }), cand("b", { topic: "리뷰 설정" }), cand("c", { topic: "기다리는 주제" })],
    { commit: BASE, files: [file("리뷰-설정", { topic: "리뷰 설정" })] },
    new Map([[docPath("기다리는-주제"), "https://github.com/o/r/pull/3"]]),
  )
  assert.deepEqual(
    got.draft.body.split("\n").filter((l) => l.startsWith("- ")),
    [`- \`${docPath("새-도구-설정")}\`: 새 도구 설정`],
  )
  const kept = (topics = got.draft.topics) => previewMarkdown({ ...got.draft, topics, version: 1, review: null, card: null }).split("\n## 게시하지 않는 주제\n\n")
  assert.deepEqual(kept()[1].trimEnd().split("\n"), ["- 기다리는 주제: 열린 PR 을 기다린다 https://github.com/o/r/pull/3", `- 리뷰 설정: 이미 반영 ${docPath("리뷰-설정")}@${BASE.slice(0, 12)}`])
  assert.equal(kept(got.draft.topics.filter((t) => t.action === "change")).length, 1, "모두 게시하면 그 절을 두지 않는다")
})

test("근거가 없거나 읽을 수 없는 후보는 기존 문서나 다른 후보의 근거에 묻어 들어가지 않고 그 후보만 닫힌다", () => {
  const fact = (text: string, source: string) => ({ facts: [{ date: "2026-12-16", fact: text, source }] })
  const got = buildDraft(
    [cand("none", fact("근거 없는 사실", "")), cand("heard", fact("전해 들은 사실", "동료에게 들었다")), cand("ok", fact("확인한 사실", LINK))],
    { commit: BASE, files: [file("codex-리뷰")] },
    new Map(),
  )
  assert.deepEqual(got.closed, [
    { id: "none", result: { status: "excluded", note: "공개 검사: 근거 없음" } },
    { id: "heard", result: { status: "excluded", note: "공개 검사: 근거 꼴" } },
  ])
  assert.deepEqual(
    got.draft.topics.map((t) => t.candidates),
    [["ok"]],
  )
  assert.match(got.draft.files[0].text, /확인한 사실/)
  assert.doesNotMatch(got.draft.files[0].text, /근거 없는|전해 들은/)
})

const publish = (over: Partial<Publish> = {}): Publish => ({
  version: 1,
  hash: "앞 버전",
  branch: "knowledge-public/x",
  baseCommit: BASE,
  commit: BASE,
  pr: 3,
  url: "https://github.com/o/r/pull/3",
  state: "open",
  mergeCommit: null,
  ...over,
})

const NO_PR = { pr: null, url: null, commit: null } as const
const MAIN = { ok: true as const, commit: BASE, branch: "main", files: [] as PublicFile[] }

// 원고까지 만든 묶음 하나
function drafted(candidates: PayloadCandidate[] = [cand("a", { topic: "새 도구 설정" })]) {
  updateStore(repo, (s) => registerRequest(s, { number: 7, payload: payload(candidates), excluded: {} }))
  const key = Object.keys(readStore(repo).bundles)[0]
  draftAll(ctx(), MAIN, [])
  const card: CardState = { approval: null, adds: 0, consumed: [] }
  const edit = (change: (b: StoredBundle) => void) => updateStore(repo, (s) => change(s.bundles[key]))
  const confirm = () => confirmDraft(repo, shortId(key), { by: "원고 확인 담당", note: "공식 문서를 확인했다" }, "2026-12-16T01:00:00Z")
  const cards = async (over: Partial<ReviewPorts> = {}) => {
    const lines: string[] = []
    await cardAll(ctx(), ports(card, over), lines)
    return lines
  }
  return { key, card, edit, confirm, cards, bundle: () => readStore(repo).bundles[key] }
}

test("다른 묶음이 브랜치를 올렸거나 PR 을 연 문서만 기다린다. 끝난 게시와 예정만 한 게시는 기다리지 않는다", () => {
  const t = drafted()
  const path = docPath("새-도구-설정")
  const seen = (over: Partial<Publish> | null) => {
    t.edit((b) => void (b.publish = over && publish(over)))
    return [...openPrPaths(readStore(repo), "다른 묶음")]
  }
  const url = "https://github.com/o/r/pull/3"
  assert.deepEqual(seen({ state: "open" }), [[path, url]])
  assert.deepEqual(seen({ state: "reserved" }), [[path, url]], "열린 PR 의 새 버전을 예정한 묶음")
  assert.deepEqual(seen({ ...NO_PR, state: "pushed" }), [[path, "knowledge-public/x 브랜치"]])
  for (const over of [null, { ...NO_PR, state: "reserved" }, { ...NO_PR, state: "ready" }, { state: "merged" }, { state: "closed" }] as const) assert.deepEqual(seen(over), [])
  t.edit((b) => void (b.draft = null))
  assert.deepEqual(seen({ state: "open" }), [])
})

test("기본 브랜치를 읽지 못한 회차는 이유 한 줄만 남기고 원고를 만들지 않는다", async () => {
  updateStore(repo, (s) => registerRequest(s, { number: 7, payload: payload([cand("a")]), excluded: {} }))
  const card: CardState = { approval: null, adds: 0, consumed: [] }
  const got = await publicTick({ ...ctx(), ports: ports(card, { base: () => ({ ok: false, error: "시간 한도" }) }) })
  assert.deepEqual(
    got.lines.filter((l) => !l.includes("origin 원격 주소")),
    ["KNOWLEDGE-PUBLIC-WAIT 기본 브랜치를 읽지 못했다: 시간 한도"],
  )
  assert.equal(Object.values(readStore(repo).bundles)[0].draft, null)
})

test("승인을 예정했거나 쓴 게시는 기본 브랜치가 바뀌어도 원고와 승인을 되돌리지 않는다", () => {
  const t = drafted()
  for (const state of ["reserved", "ready"] as const) {
    t.edit((b) => void (b.publish = publish({ ...NO_PR, state, hash: b.draft!.hash })))
    const before = t.bundle()
    draftAll(ctx(), { ...MAIN, commit: "d".repeat(40), files: [file("새-도구-설정", { topic: "새 도구 설정", context: ["다른 묶음이 넣은 사실"] })] }, [])
    assert.deepEqual(t.bundle(), before)
  }
})

test("이미 반영된 후보는 원고 단계가 닫고, 열린 PR 이 게시한 후보는 닫지 않는다", () => {
  const t = drafted([cand("a")])
  const base = { ...MAIN, files: [file("codex-리뷰")] }
  const result = () => readStore(repo).candidates[`${sender}\0a`].result
  t.edit((b) => void (b.publish = publish({ candidates: ["a"] })))
  draftAll(ctx(), base, [])
  assert.equal(result(), null)
  t.edit((b) => void (b.publish = null))
  draftAll(ctx(), base, [])
  assert.deepEqual(result(), { status: "existing", note: `${docPath("codex-리뷰")}@${BASE.slice(0, 12)}` })
  const closed = t.bundle()
  draftAll(ctx(), MAIN, [])
  assert.deepEqual(t.bundle(), closed, "남은 후보가 없는 묶음의 원고는 다시 만들지 않는다")
})

test("같은 내용의 후보가 뒤에 와 원고가 그대로여도 그 후보를 원고의 주제에 적어 함께 게시한다", () => {
  const t = drafted([cand("a")])
  updateStore(repo, (s) => registerRequest(s, { number: 8, payload: payload([cand("c")]), excluded: {} }))
  draftAll(ctx(), MAIN, [])
  assert.equal(t.bundle().draft!.version, 1)
  assert.deepEqual(
    t.bundle().draft!.topics.map((x) => x.candidates),
    [["a", "c"]],
  )
})

test("게시할 파일이 없는 원고는 확인을 청하지 않고, 확인을 남겨도 카드를 올리지 않는다", async () => {
  const t = drafted([cand("a")])
  t.edit((b) => void (b.draft = null))
  const lines: string[] = []
  draftAll(ctx(), { ...MAIN, files: [{ ...file("codex-리뷰-설정"), text: "# 꼴이 깨진 문서\n", doc: null, verified: null }] }, lines)
  assert.deepEqual(t.bundle().draft!.files, [])
  assert.deepEqual(lines, [])
  t.confirm()
  assert.deepEqual(await t.cards(), [])
  assert.equal(t.card.adds, 0)
})

// ── 카드 ──

for (const [what, line, evidence, why] of [
  ["본문의 메일 주소", "담당 메일 fake.person@example.com", LINK, "비밀값 꼴(email)"],
  ["근거 링크의 사내 주소 꼴", "고친 문장", "https://example.com/docs/wiki.lan/ 공식 문서", "사내 주소"],
] as const) {
  test(`고친 본문이 공개 검사에 걸리면 확인을 남겼어도 카드를 올리지 않고 까닭을 알린다: ${what}`, async () => {
    const t = drafted([cand("a", { topic: "가 설정" }), cand("b", { topic: "나 설정" })])
    // 앞 문서는 깨끗하고 뒤 문서만 걸린다
    const text = renderDoc({ topic: "나 설정", verified: "2026-12-16", context: [line], evidence: [evidence] })
    assert.equal(confirmDraft(repo, shortId(t.key), { edit: docPath("나-설정"), text }, "").ok, true)
    draftAll(ctx(), MAIN, [])
    assert.equal(t.confirm().ok, true)
    assert.deepEqual(await t.cards(), [`KNOWLEDGE-PUBLIC-HOLD ${shortId(t.key)} 공개 검사: ${why}`])
    assert.equal(t.card.adds, 0)
  })
}

test("승인 카드의 미리보기에는 PR 제목과 본문, 게시할 파일마다 경로와 고친 원문이 빠짐없이 들어간다", async () => {
  const t = drafted([cand("a", { topic: "가 설정" }), cand("b", { topic: "나 설정" })])
  const text = renderDoc({ topic: "나 설정", verified: "2026-12-16", context: ["담당자가 고친 문장"], evidence: [LINK] })
  assert.equal(confirmDraft(repo, shortId(t.key), { edit: docPath("나-설정"), text }, "").ok, true)
  draftAll(ctx(), MAIN, [])
  t.confirm()
  let shown = ""
  await t.cards({ preview: ({ md, html }) => ((shown = readFileSync(md, "utf8")), writeFileSync(html, "<html>원고</html>"), null) })
  assert.equal(t.card.adds, 1)
  const { title, body, files } = t.bundle().draft!
  assert.deepEqual(
    files.map((f) => f.path),
    [docPath("가-설정"), docPath("나-설정")],
  )
  assert.equal(files[1].text, text)
  for (const part of [title, body.trim(), ...files.flatMap((f) => [f.path, f.text.trim()])]) assert.ok(shown.includes(part), part)
})

test("미리보기를 만들지 못했거나 미리보기 파일이 없으면 까닭을 알리고 카드를 올리지 않는다", async () => {
  const t = drafted()
  t.confirm()
  const tag = `KNOWLEDGE-PUBLIC-WAIT ${shortId(t.key)}`
  // 실패한 생성기가 파일을 남겼어도 그 파일로 올리지 않는다
  assert.deepEqual(await t.cards({ preview: () => null }), [`${tag} 미리보기 파일이 없다`])
  assert.deepEqual(await t.cards({ preview: ({ html }) => (writeFileSync(html, "<html>반쪽</html>"), "미리보기를 만들지 못했다: 끊김") }), [`${tag} 미리보기를 만들지 못했다: 끊김`])
  assert.equal(t.card.adds, 0)
  assert.equal(t.bundle().draft!.card, null)
})

test("승인을 예정했거나 쓴 게시와 올린 내용이 그대로인 PR 에는 카드를 올리지 않는다. 열린 PR 의 내용이 바뀌면 올린다", async () => {
  const t = drafted()
  t.confirm()
  const { hash } = t.bundle().draft!
  for (const over of [{ ...NO_PR, state: "ready", hash }, { ...NO_PR, state: "ready" }, { state: "open", hash }, { state: "pushed", hash }, { state: "merged" }] as const) {
    t.edit((b) => void (b.publish = publish(over)))
    assert.deepEqual(await t.cards(), [], JSON.stringify(over))
  }
  assert.equal(t.card.adds, 0)
  t.edit((b) => void (b.publish = publish()))
  await t.cards()
  assert.equal(t.card.adds, 1)
})

// 다른 과정이 그 사이 기록을 바꾼 꼴
const CHANGED: Record<string, (b: StoredBundle, bundles: Record<string, StoredBundle>) => void> = {
  "원고 해시": (b) => void (b.draft!.hash = "다른 해시"),
  "원고 버전": (b) => void (b.draft!.version = 9),
  "카드 버전": (b) => void (b.draft!.card!.version = 9),
  "미리보기 해시": (b) => void (b.draft!.card!.previewSha = "9".repeat(64)),
  "먼저 적은 카드": (b) => void (b.draft!.card = { id: cardId(b.key), version: 90, previewSha: "9".repeat(64) }),
  "없어진 원고": (b) => void (b.draft = null),
  "없어진 묶음": (b, bundles) => void delete bundles[b.key],
}

// 바뀐 꼴마다 처음 기록에서 다시 시작한다. work 는 change 를 부를 때를 정한다. 돌려준 뒤의 기록은 바꾼 그대로여야 한다
async function changing(key: string, names: string[], work: (change: () => void) => Promise<void>) {
  const before = readStore(repo)
  for (const name of names) {
    updateStore(repo, (s) => void Object.assign(s, structuredClone(before)))
    let after: unknown
    await work(() => {
      if (after) return
      updateStore(repo, (s) => CHANGED[name](s.bundles[key], s.bundles))
      after = readStore(repo)
    })
    assert.ok(after, `${name}: 바꾸는 때를 지나지 않았다`)
    assert.deepEqual(readStore(repo), after, name)
  }
}

test("카드를 올리는 사이 원고가 바뀌거나 없어지면 그 카드를 새 원고의 카드로 적지 않는다", async () => {
  const t = drafted()
  t.confirm()
  await changing(t.key, ["원고 해시", "먼저 적은 카드", "없어진 원고", "없어진 묶음"], async (change) => {
    const lines = await t.cards({ addCard: async (input) => (change(), ports(t.card).addCard(input)) })
    assert.deepEqual(lines, [])
  })
})

test("끊긴 첫 카드를 찾는 사이 원고가 바뀌거나 없어지면 그 카드를 새 원고의 카드로 적지 않는다", async () => {
  const t = await openCard()
  updateStore(repo, (s) => void (s.bundles[t.key].draft!.card = null))
  await changing(t.key, ["원고 해시", "원고 버전", "먼저 적은 카드", "없어진 원고", "없어진 묶음"], async (change) => {
    const base = ports(t.card)
    const lines: string[] = []
    // 찾은 카드를 적지 않은 회차는 새 카드로 이어 간다. 미리보기에서 멈춰 찾는 단계만 본다
    await cardAll(ctx(), { ...base, cards: (id) => (change(), base.cards!(id)), preview: () => "여기서 멈춘다" }, lines)
    assert.deepEqual(lines, [`KNOWLEDGE-PUBLIC-WAIT ${shortId(t.key)} 여기서 멈춘다`])
  })
})

// ── 승인 ──

// 원고와 어긋난 카드를 한 번 새로 올린 묶음. 다시 올린 카드(again)는 제목과 미리보기가 그대로인 새 버전이다
async function reissued() {
  const t = await openCard()
  t.tamper()
  await t.tick()
  await t.tick()
  assert.equal(t.bundle().draft!.card!.version, 2)
  const again = () => t.answer("open", { version: t.card.approval!.version + 1 })
  return { ...t, again }
}

for (const [what, prepare] of [
  ["어긋난 카드", async () => ((t) => (t.tamper(), t))(await openCard())],
  ["거절한 카드", async () => ((t) => (t.answer("declined"), t))(await openCard())],
  ["승인한 카드", async () => ((t) => (t.answer("approved"), t))(await openCard())],
  ["같은 내용으로 다시 올린 카드", async () => ((t) => (t.again(), t))(await reissued())],
  ["기록이 없는 카드", async () => ((t) => ((t.card.approval = null), t))(await openCard())],
] as const) {
  test(`${what}를 읽는 사이 원고나 카드가 바뀌면 바뀐 기록에 아무것도 적지 않고 알리지도 않는다`, async () => {
    const t = await prepare()
    await changing(t.key, Object.keys(CHANGED), async (change) => {
      const step = await approveOne(ctx(), ports(t.card, { card: () => (change(), t.card.approval) }), t.key)
      assert.ok(step.action === "wait" && step.line === undefined, JSON.stringify(step))
    })
    assert.deepEqual(t.card.consumed, [])
  })
}

test("알린 줄을 쓴 뒤 원고나 카드가 바뀌었으면 새 원고에 이미 알렸다고 적지 않는다", async () => {
  const t = await openCard()
  t.answer("declined")
  await changing(t.key, Object.keys(CHANGED), async (change) => {
    const step = await approveOne(ctx(), ports(t.card), t.key)
    assert.ok(step.action === "wait" && step.logged)
    change()
    step.logged()
  })
})

test("승인을 쓰는 사이 예정 게시가 바뀌거나 없어지면 게시할 차례로 적지 않는다", async () => {
  const t = await openCard()
  t.answer("approved")
  const before = readStore(repo)
  for (const change of [(p: Publish) => void (p.hash = "다른 해시"), (p: Publish) => void (p.version = 9), null]) {
    updateStore(repo, (s) => void Object.assign(s, structuredClone(before)))
    t.answer("approved")
    const consume: ReviewPorts["consume"] = async () => {
      updateStore(repo, (s) => (change ? change(s.bundles[t.key].publish!) : void (s.bundles[t.key].publish = null)))
      return { ok: true }
    }
    assert.deepEqual(await approveOne(ctx(), ports(t.card, { consume }), t.key), { action: "wait", why: "예정 게시 기록이 원고와 다르다" })
    assert.notEqual(t.bundle().publish?.state, "ready")
  }
  updateStore(repo, (s) => void Object.assign(s, structuredClone(before)))
  t.answer("approved")
  // 다른 과정이 같은 승인으로 먼저 올렸다
  const consume: ReviewPorts["consume"] = async () => (updateStore(repo, (s) => void (s.bundles[t.key].publish!.state = "pushed")), { ok: true })
  await approveOne(ctx(), ports(t.card, { consume }), t.key)
  assert.equal(t.bundle().publish!.state, "pushed")
})

test("승인을 쓰지 못한 뒤 사용자가 답을 되돌리면 예정 게시가 있어도 게시하지 않는다", async () => {
  const t = await openCard()
  t.answer("approved")
  await t.tick({ consume: async () => ({ ok: false, reason: "신호를 읽지 못함" }) })
  assert.equal(t.bundle().publish?.state, "reserved")
  t.answer("open")
  assert.deepEqual(await approveOne(ctx(), ports(t.card), t.key), { action: "wait", why: "카드가 open 상태다" })
  assert.equal(t.bundle().publish?.state, "reserved")
})

test("이미 쓴 카드인데 예정 게시가 없으면 게시하지 않는다", async () => {
  const t = await openCard()
  t.answer("used")
  assert.deepEqual(await approveOne(ctx(), ports(t.card), t.key), { action: "wait", why: "카드가 used 상태다" })
  assert.equal(t.bundle().publish, null)
})

test("게시를 이미 시작한 원고와 끝난 게시에는 승인을 다시 쓰지 않는다", async () => {
  const t = await openCard()
  t.answer("approved")
  const { hash } = t.bundle().draft!
  for (const over of [{ ...NO_PR, state: "ready", hash }, { state: "open", hash }, { state: "pushed", hash }, { state: "merged" }, { state: "closed" }] as const) {
    updateStore(repo, (s) => void (s.bundles[t.key].publish = publish(over)))
    assert.deepEqual(await approveOne(ctx(), ports(t.card), t.key), { action: "wait", why: "이미 승인을 썼다" }, JSON.stringify(over))
  }
  assert.deepEqual(t.card.consumed, [])
})

test("카드를 읽는 사이 다른 과정이 게시를 시작했으면 그 게시를 예정으로 되돌리지 않는다", async () => {
  const t = await openCard()
  t.answer("approved")
  const { hash } = t.bundle().draft!
  for (const over of [
    { state: "open", hash },
    { ...NO_PR, state: "ready" },
  ] as const) {
    updateStore(repo, (s) => void (s.bundles[t.key].publish = null))
    t.answer("approved")
    const card = () => (updateStore(repo, (s) => void (s.bundles[t.key].publish = publish(over))), t.card.approval)
    await approveOne(ctx(), ports(t.card, { card }), t.key)
    assert.deepEqual(t.bundle().publish, publish(over))
  }
})

test("새 승인은 게시할 후보를 예정에 적는다. 이미 올린 버전이 있으면 그 후보는 두고 다음 후보로 적는다", async () => {
  const t = await openCard()
  t.answer("approved")
  const { hash } = t.bundle().draft!
  const before = readStore(repo)
  for (const [over, candidates, next] of [
    [{ ...NO_PR, state: "reserved" }, ["a"], undefined],
    [{ ...NO_PR, state: "pushed" }, ["앞 후보"], ["a"]],
    [{ state: "reserved" }, ["앞 후보"], ["a"]],
    [{ state: "open" }, ["앞 후보"], ["a"]],
  ] as const) {
    updateStore(repo, (s) => {
      Object.assign(s, structuredClone(before))
      s.bundles[t.key].publish = publish({ ...over, version: 0, candidates: ["앞 후보"] })
    })
    t.answer("approved")
    assert.deepEqual(await approveOne(ctx(), ports(t.card), t.key), { action: "go", version: 1, hash }, over.state)
    const now = t.bundle().publish!
    assert.deepEqual([now.state, now.version, now.hash, now.commit, now.candidates, now.next], ["ready", 1, hash, null, candidates, next])
  }
})

test("카드에 적힌 미리보기 해시가 원고와 다르면 파일이 그대로여도 승인을 쓰지 않는다", async () => {
  const t = await openCard()
  t.answer("approved", { preview: { ...t.card.approval!.preview!, sha256: "9".repeat(64) } })
  const step = await approveOne(ctx(), ports(t.card), t.key)
  assert.ok(step.action === "wait")
  assert.match(step.why, /^미리보기가 바뀌었다/)
  assert.deepEqual(t.card.consumed, [])
  assert.equal(t.bundle().publish, null)
})

test("다른 묶음이 다른 문서를 게시하는 중이면 기다리지 않고 승인을 쓴다", async () => {
  const { t, key, both } = await twoBundles()
  updateStore(repo, (s) => void (s.bundles[key].publish = publish({ ...NO_PR, state: "ready" })))
  t.answer("approved")
  assert.equal((await approveOne(ctx(), ports(t.card, both), t.key)).action, "go")
})

test("없는 묶음과 카드가 없는 원고는 승인을 기다린다", async () => {
  const t = drafted()
  for (const key of ["없는 묶음", t.key]) assert.deepEqual(await approveOne(ctx(), ports(t.card), key), { action: "wait", why: "카드가 없다" })
})

test("의견 없이 고쳐 달라고 한 답도 회차마다 알린다", async () => {
  const t = await openCard()
  t.answer("revise")
  for (let i = 0; i < 2; i++) assert.deepEqual(await t.tick(), [`KNOWLEDGE-PUBLIC-REVISE ${cardId(t.key)}`])
})

test("열린 PR 의 새 버전 카드가 어긋나도 올린 버전의 기록은 지우지 않는다", async () => {
  const t = await openCard()
  updateStore(repo, (s) => void (s.bundles[t.key].publish = publish()))
  t.tamper()
  const step = await approveOne(ctx(), ports(t.card), t.key)
  assert.ok(step.action === "wait")
  assert.match(step.why, /새 카드를 올린다$/)
  assert.deepEqual(t.bundle().publish, publish())
})

test("앞 원고의 카드를 거절했어도 새 원고의 카드가 어긋나면 새 카드를 올린다", async () => {
  const t = await openCard()
  t.answer("declined")
  await t.tick()
  const file = t.bundle().draft!.files[0]
  confirmDraft(repo, shortId(t.key), { edit: file.path, text: file.text.replace("Code review 메뉴", "Review 메뉴") }, "")
  await t.tick()
  confirmDraft(repo, shortId(t.key), { by: "원고 확인 담당", note: "공식 문서를 확인했다" }, "")
  await t.tick()
  assert.equal(t.card.adds, 2)
  t.tamper()
  await t.tick()
  assert.match((await t.tick()).join("\n"), /^KNOWLEDGE-PUBLIC-CARD \S+ v3 원고 v2$/)
})

test("모든 카드를 주지 않는 포트에서는 최신 카드의 답을 따른다", async () => {
  const t = await openCard()
  t.tamper()
  await t.tick({ cards: undefined })
  t.answer("declined", { note: "공개하지 않는다" })
  assert.match((await t.tick({ cards: undefined })).join("\n"), /^KNOWLEDGE-PUBLIC-CLOSED \S+ v1 거절됨: 공개하지 않는다/)
})

test("새 카드를 올리지 못한 회차는 그 까닭만 알리고, 되돌린 답은 답한 것으로 남기지 않는다", async () => {
  const t = await openCard()
  t.tamper()
  await t.tick()
  const addCard: ReviewPorts["addCard"] = async () => ({ error: "잠시 실패" })
  assert.deepEqual(await t.tick({ addCard }), [`KNOWLEDGE-PUBLIC-WAIT ${shortId(t.key)} 카드를 올리지 못했다: 잠시 실패`])
  // 거절을 적은 회차가 알림 줄을 남기기 전에 끊기고, 신호를 보내지 못한 거절이 되돌려졌다
  t.answer("declined")
  await cardAll(ctx(), ports(t.card), [])
  t.answer("open")
  await t.tick({ addCard })
  t.card.approval = null
  const log = [...(await t.tick()), ...(await t.tick()), ...(await t.tick())]
  assert.equal(log.length, 1, log.join("\n"))
  assert.match(log[0], /카드 기록이 없다\. 사용자의 답을 알 수 없다/)
})

test("어긋났다고 알린 카드를 같은 내용으로 다시 올린 뒤 그 기록이 지워지면 다시 알린다", async () => {
  const t = await reissued()
  const html = t.card.approval!.preview!.path
  t.tamper()
  assert.match((await t.tick()).join("\n"), /^KNOWLEDGE-PUBLIC-CLOSED \S+ v2 미리보기가 바뀌었다/)
  writeFileSync(html, "<html>1</html>")
  t.again()
  assert.deepEqual(await t.tick(), [])
  assert.equal(t.bundle().draft!.card!.version, 3)
  t.card.approval = null
  assert.match((await t.tick()).join("\n"), /^KNOWLEDGE-PUBLIC-CLOSED \S+ v3 카드 기록이 없다/)
})

for (const [what, state, over] of [
  ["종류가 다르게 다시 올린 카드의 승인", "approved", { kind: "step" }],
  ["다시 올렸지만 이미 쓴 카드", "used", {}],
] as const) {
  test(`${what}는 따르지 않고 까닭을 알린다`, async () => {
    const t = await reissued()
    t.again()
    t.answer(state, over)
    assert.match((await t.tick()).join("\n"), /^KNOWLEDGE-PUBLIC-CLOSED \S+ v3 카드 버전이 원고와 다르다/)
    assert.equal(t.bundle().draft!.card!.version, 2)
    assert.deepEqual(t.card.consumed, [])
  })
}

test("원고, 카드, 승인 기록을 바꿀 때마다 rev 가 올라 게시 단계가 옛 기록 위에 쓰지 않는다", async () => {
  const t = drafted()
  let rev = 1
  const rises = (what: string) => {
    assert.ok(t.bundle().rev > rev, `${what}: ${t.bundle().rev}`)
    rev = t.bundle().rev
  }
  rises("원고")
  t.confirm()
  rises("확인")
  await t.cards()
  rises("카드")
  const first = readStore(repo)
  const again = () => updateStore(repo, (s) => void Object.assign(s, structuredClone(first)))
  const approve = (over: Partial<ReviewPorts> = {}) => approveOne(ctx(), ports(t.card, over), t.key)
  const opened = t.card.approval!
  t.card.approval = { ...opened, state: "approved" }
  await approve({ consume: async () => (rises("예정"), { ok: true }) })
  rises("승인")

  again()
  rev = t.bundle().rev
  t.card.approval = { ...opened, state: "declined" }
  const step = await approve()
  assert.ok(step.action === "wait" && step.logged)
  step.logged()
  rises("알림")

  again()
  rev = t.bundle().rev
  t.card.approval = opened
  t.edit((b) => void (b.draft!.card = null))
  await t.cards({ preview: () => "여기서 멈춘다" })
  rises("끊긴 첫 카드")

  again()
  rev = t.bundle().rev
  t.card.approval = { ...opened, version: 2 }
  t.edit((b) => void Object.assign(b.draft!, { reissued: true }))
  await approve()
  rises("다시 올린 카드")

  again()
  rev = t.bundle().rev
  writeFileSync(opened.preview!.path, "<html>바뀐 미리보기</html>")
  t.card.approval = opened
  await approve()
  rises("어긋난 카드")

  const file = t.bundle().draft!.files[0]
  confirmDraft(repo, shortId(t.key), { edit: file.path, text: file.text.replace("Code review 메뉴", "Review 메뉴") }, "")
  rises("고친 본문")
  confirmDraft(repo, shortId(t.key), { exclude: "a", reason: "사용자가 뺐다" }, "")
  rises("뺀 후보")
})

// ── 원고 확인과 제외 ──

test("없는 묶음, 원고에 없는 문서, 묶음에 없는 후보, 원고가 없는 묶음, 지난 버전의 확인은 거절하고 기록을 바꾸지 않는다", () => {
  const t = drafted()
  const short = shortId(t.key)
  const by = { by: "원고 확인 담당", note: "공식 문서를 확인했다" }
  const text = t.bundle().draft!.files[0].text
  const refuses = (bundle: string, input: Parameters<typeof confirmDraft>[2], reason: string) => {
    const before = readStore(repo)
    assert.deepEqual(confirmDraft(repo, bundle, input, ""), { ok: false, reason })
    assert.deepEqual(readStore(repo), before)
  }
  refuses("00000000", by, "묶음 00000000 이 없다")
  refuses(short, { edit: docPath("다른-문서"), text }, `원고에 ${docPath("다른-문서")} 가 없다`)
  refuses(short, { exclude: "z", reason: "사용자가 뺐다" }, "묶음에 후보 z 가 없다")
  refuses(short, { ...by, version: 2 }, "지금 원고는 v1 이다. 그 버전을 다시 읽고 확인한다")
  t.edit((b) => void (b.draft = null))
  refuses(short, by, "아직 원고가 없다")
})

test("게시를 시작한 묶음에서는 후보를 빼지 않는다. 승인 전 예정만 있으면 빼고 예정을 지운다", () => {
  const t = drafted()
  const input = { exclude: "a", reason: "사용자가 뺐다" }
  for (const over of [{ ...NO_PR, state: "ready" }, { state: "reserved" }, { state: "open" }] as const) {
    t.edit((b) => void (b.publish = publish(over)))
    const before = readStore(repo)
    assert.deepEqual(confirmDraft(repo, shortId(t.key), input, ""), { ok: false, reason: "이미 게시를 시작한 묶음이다. 열린 PR 에서 고친다" })
    assert.deepEqual(readStore(repo), before)
  }
  t.edit((b) => void (b.publish = publish({ ...NO_PR, state: "reserved" })))
  assert.deepEqual(confirmDraft(repo, shortId(t.key), input, ""), { ok: true, line: `KNOWLEDGE-PUBLIC-EXCLUDED ${shortId(t.key)} a 사용자가 뺐다` })
  assert.equal(t.bundle().publish, null)
  assert.equal(t.bundle().draft!.hash, "")
})

test("원고를 만들기 전에도 후보를 뺄 수 있다", () => {
  const t = drafted()
  t.edit((b) => void (b.draft = null))
  assert.equal(confirmDraft(repo, shortId(t.key), { exclude: "a", reason: "사용자가 뺐다" }, "").ok, true)
  assert.deepEqual(readStore(repo).candidates[`${sender}\0a`].result, { status: "excluded", note: "사용자가 뺐다" })
})

test("본문을 고치면 앞 원고로 예정한 게시를 지운다. 이미 올린 PR 의 기록은 둔다", () => {
  const t = drafted()
  const file = t.bundle().draft!.files[0]
  const input = { edit: file.path, text: file.text.replace("Code review 메뉴", "Review 메뉴") }
  const line = `KNOWLEDGE-PUBLIC-EDITED ${shortId(t.key)} ${file.path}`
  t.edit((b) => void (b.publish = publish()))
  assert.deepEqual(confirmDraft(repo, shortId(t.key), input, ""), { ok: true, line })
  assert.deepEqual(t.bundle().publish, publish())
  t.edit((b) => void (b.publish = publish({ ...NO_PR, state: "reserved" })))
  assert.deepEqual(confirmDraft(repo, shortId(t.key), input, ""), { ok: true, line })
  assert.equal(t.bundle().publish, null)
})

// ── 회차 ──

test("후보의 결과가 모두 정해졌어도 PR 이 열려 있으면 계속 보고, 끝난 묶음은 더 보지 않는다", async () => {
  const t = drafted()
  updateStore(repo, (s) => void (s.candidates[`${sender}\0a`].result = { status: "excluded", note: "사용자가 뺐다" }))
  let bases = 0
  const tick = async (over: Partial<Publish> | null) => {
    t.edit((b) => void (b.publish = over && publish(over)))
    const base = () => (bases++, MAIN)
    return (await publicTick({ ...ctx(), ports: ports(t.card, { base }) })).lines
  }
  const open = await tick({ state: "open" })
  assert.equal(open.length, 1, open.join("\n"))
  assert.match(open[0], /^KNOWLEDGE-PUBLIC-WAIT .*origin 원격 주소/)
  assert.equal(bases, 1)
  for (const over of [null, { state: "merged" }, { state: "closed" }] as const) assert.deepEqual(await tick(over), [])
  assert.equal(bases, 1, "볼 묶음이 없으면 기본 브랜치도 읽지 않는다")
})

test("회차가 만든 줄은 로그에 한 번씩만 쓴다", async () => {
  const t = await openCard()
  t.answer("declined")
  const log: string[] = []
  const got = await publicTick({ ...ctx(), ports: ports(t.card), log: (line) => void log.push(line) })
  assert.ok(got.lines.length > 1)
  assert.deepEqual(log, got.lines)
})

test("승인 파일이 깨졌다는 줄을 로그에 쓰지 못하고 끊기면 다음 회차에 다시 알린다", async () => {
  const t = await openCard()
  const file = String(approvalsFile(repo))
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, "{")
  const cut = (line: string) => {
    if (line.includes("승인 파일이 깨져")) throw new Error("끊김")
  }
  await assert.rejects(publicTick({ ...ctx(), ports: ports(t.card), log: cut }), /끊김/)
  assert.match((await t.tick()).join("\n"), /^KNOWLEDGE-PUBLIC-WAIT 승인 파일이 깨져/)
  assert.deepEqual(await t.tick(), [])
})
