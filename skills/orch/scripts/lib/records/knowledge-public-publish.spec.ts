// 승인한 공개 지식 원고의 게시(lib/records/knowledge-public-publish.ts)를 본다(스펙 REQ3, REQ5, REQ7).
// git 은 tests/helpers/public-git.ts 의 가짜, GitHub 은 메모리 모델이다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test as nodeTest } from "node:test"
import type { Approval } from "../../core/approvals.ts"
import { candidatesHash, docPath, parseDoc, payloadBody, type Payload, type PayloadCandidate, renderDoc } from "../../core/knowledge-public.ts"
import { withGitHub } from "../github/port.ts"
import { type RunOptions, withRun } from "../proc.ts"
import { readRequestStrict, recordRequestPr } from "../coordinator/requests.ts"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { withRepoGitTop } from "../../../tests/helpers/repo-path-test.ts"
import { PublicGit } from "../../../tests/helpers/public-git.ts"
import { previewSha } from "../board/approvals.ts"
import { collectPr, inspectPush, originRef, publishOne, publishPlace, type PublishPlace, replyAll } from "./knowledge-public-publish.ts"
import { approveOne, cardAll, confirmDraft, draftAll, type ReviewPorts, shortId } from "./knowledge-public-review.ts"
import { readStore, registerRequest, requestBaseMerge, updateStore } from "./knowledge-public-store.ts"

let sandbox: string
let repo: string
let fake: PublicGit
let gh: MemoryGitHub
beforeEach(() => {
  afterReview.clear()
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "kp-publish-")))
  repo = join(sandbox, "fos-skills")
  mkdirSync(join(repo, ".git"), { recursive: true })
  fake = new PublicGit()
  gh = new MemoryGitHub()
})
afterEach(() => rmSync(sandbox, { recursive: true, force: true }))
// 가짜 git 이 모르는 조회에 답한다. `rev-parse <커밋>^1` 은 첫 부모이고, `rev-list -1 --before` 는 원고 확인 뒤에 생긴 커밋(afterReview)을 뺀 가장 새 커밋이다
const afterReview = new Set<string>()
const gitRunner = (argv: string[], opts: RunOptions) => {
  const reply = (stdout: string) => ({ code: 0, stdout, stderr: "", timedOut: false })
  const parent = argv[3] === "rev-parse" ? /^([0-9a-f]{40})\^1$/.exec(argv[4])?.[1] : undefined
  if (parent) return reply(`${fake.commits.get(parent)!.parents[0]}\n`)
  if (argv[3] === "rev-list" && argv[4] === "-1") {
    let sha: string | undefined = argv.at(-1)
    while (sha && afterReview.has(sha)) sha = fake.commits.get(sha)!.parents[0]
    return reply(`${sha ?? ""}\n`)
  }
  // 가짜 git 의 merge-base 는 조상인지 묻는 옵션을 모른다
  if (argv[3] === "merge-base" && argv[4] === "--is-ancestor") return { ...reply(""), code: fake.mergeBase(argv[6], argv[5]) === argv[5] ? 0 : 1 }
  return fake.runner(argv, opts)
}
const test = (name: string, body: () => void | Promise<void>) => nodeTest(name, () => withRepoGitTop(() => withRun(gitRunner, () => withGitHub(gh, body))))

const LINK = "https://example.com/docs 공식 문서"
const cand = (id: string, topic: string, fact = `${topic} 설정 화면 위치는 Settings 다`): PayloadCandidate => ({
  id,
  layer: "공개",
  topic,
  kind: "새 사실",
  fix: "",
  facts: [{ date: "2026-12-16", fact, source: LINK }],
})
const payload = (candidates: PayloadCandidate[]): Payload => ({
  kind: "orch-knowledge-public",
  version: 1,
  bundle: "2026-12-16",
  deliveryId: "knowledge-public-2026-12-16-1",
  source: { repo: "/repos/notes", run: "run_s" },
  candidates,
  hash: candidatesHash(candidates),
})
const ctx = () => ({ repo, main: "run_main", today: "2026-12-16", now: "2026-12-16T00:00:00Z" })

// 카드는 올리자마자 승인된 것으로 둔다. 승인 경로 자체는 knowledge-public-review.spec.ts 가 본다
function approvingPorts(): ReviewPorts {
  let approval: Approval | null = null
  return {
    base: () => ({ ok: false, error: "unused" }),
    snapshot: () => null,
    preview: ({ html }) => (writeFileSync(html, `<html>${Math.random()}</html>`), null),
    addCard: async ({ id, preview }) => {
      const version = (approval?.version ?? 0) + 1
      approval = {
        id,
        version,
        kind: "post",
        title: "t",
        state: "approved",
        run: "r",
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
    card: () => approval,
    consume: async () => {
      approval = approval && { ...approval, state: "used" }
      return { ok: true }
    },
    answer: () => ({ ok: true }),
  }
}

// 기준 커밋에서 원고를 만들고 확인과 승인까지 마친다
async function approved(candidates: PayloadCandidate[], base: string, files: Array<{ key: string; text: string }> = []): Promise<string> {
  if (!readStore(repo).requests["7"]) updateStore(repo, (s) => registerRequest(s, { number: 7, payload: payload(candidates), excluded: {} }))
  const key = Object.keys(readStore(repo).bundles)[0]
  const read = {
    ok: true as const,
    commit: base,
    branch: "main",
    files: files.map((f) => ({ path: docPath(f.key), key: f.key, text: f.text, doc: parseDoc(f.text), verified: parseDoc(f.text)?.verified ?? null })),
  }
  const ports = approvingPorts()
  draftAll(ctx(), read, [])
  confirmDraft(repo, shortId(key), { by: "원고 확인 담당", note: "공식 문서를 열어 확인했다" }, "2026-12-16T00:00:00Z")
  await cardAll(ctx(), ports, [])
  assert.deepEqual(await approveOne(ctx(), ports, key), { action: "go", version: readStore(repo).bundles[key].draft!.version, hash: readStore(repo).bundles[key].draft!.hash })
  return key
}

function place(): PublishPlace {
  const got = publishPlace(repo)
  assert.ok(!("error" in got))
  return got
}

test("origin 주소에서 호스트와 owner/repo 를 읽는다", () => {
  assert.deepEqual(originRef("https://github.com/jon890/fos-skills.git"), { host: "github.com", slug: "jon890/fos-skills" })
  assert.deepEqual(originRef("git@github.com:jon890/fos-skills.git"), { host: "github.com", slug: "jon890/fos-skills" })
  assert.equal(originRef("/local/path"), null)
})

test("승인한 두 주제는 브랜치 하나의 검사한 커밋과 PR 하나에 들어간다", async () => {
  const base = fake.commit({ "README.md": fake.doc("# r") })
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정"), cand("b", "배포 알림 설정")], base)
  const lines = publishOne(place(), key).lines
  assert.equal(fake.pushes.length, 1)
  const pub = readStore(repo).bundles[key].publish!
  assert.equal(pub.state, "open")
  assert.equal(pub.branch, `knowledge-public/${shortId(key)}`)
  const tree = fake.commits.get(pub.commit!)!.tree
  assert.deepEqual(Object.keys(tree).sort(), ["README.md", "docs/knowledge/public/codex-리뷰-설정.md", "docs/knowledge/public/배포-알림-설정.md"])
  assert.equal(gh.calls.filter((c) => c.method === "pulls.create").length, 1)
  assert.equal(Object.keys(gh.state.prs).length, 1)
  assert.match(lines.at(-1)!, /PR https:\/\/github.com\/jon890\/fos-skills\/pull\/1$/)
})

test("PR 문구나 커밋 메시지가 공개 검사에 걸리면 push 와 PR 쓰기를 하지 않는다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  updateStore(repo, (s) => {
    const b = s.bundles[key]
    b.draft!.title = "담당 fake.person@example.com 확인"
    b.publish!.hash = b.draft!.hash
  })
  const lines = publishOne(place(), key).lines
  assert.match(lines.join("\n"), /보류: 커밋 메시지 공개 검사: 비밀값 꼴\(email\)/)
  assert.deepEqual(fake.pushes, [])
  assert.equal(gh.calls.filter((c) => c.method === "pulls.create" || c.method === "pulls.edit").length, 0)
})

test("승인한 공개 경로 밖의 파일이 바뀐 커밋은 push 하지 않는다", () => {
  const base = fake.commit({})
  const other = fake.commit({ "docs/knowledge/public/a.md": fake.doc("x"), "scripts/x.ts": fake.doc("y") }, [base], "docs: 문서")
  assert.equal(inspectPush(repo, { commit: other, base, files: [], title: "t", body: "b" }), "승인한 공개 경로 밖의 파일이 바뀌었다")
})

test("한글 이름의 승인한 공개 문서만 바뀐 커밋은 경로 이스케이프와 상관없이 통과하고, 칸 밖에 줄을 더한 원고는 push 하지 않는다", () => {
  const base = fake.commit({})
  const path = docPath("설정")
  const text = renderDoc({ topic: "설정", verified: "2026-12-16", context: ["설정 화면 위치는 Settings 다"], evidence: [LINK] })
  const one = fake.commit({ [path]: fake.doc(text) }, [base], "docs: 공개")
  assert.equal(inspectPush(repo, { commit: one, base, files: [{ path, text }], title: "t", body: "b" }), null)
  const extra = `${text}\n## 메모\n\npassword: synthetic-only\n`
  const two = fake.commit({ [path]: fake.doc(extra) }, [base], "docs: 공개")
  assert.equal(inspectPush(repo, { commit: two, base, files: [{ path, text: extra }], title: "t", body: "b" }), `${path} 공개 검사: 문서 꼴`)
})

test("push 응답을 잃어도 원격 브랜치 head 로 확인하고, PR 응답을 잃으면 브랜치의 PR 을 조회해 같은 PR 을 잇는다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  fake.lostPush = true
  gh.failNext("pulls.create", { kind: "timeout" })
  publishOne(place(), key)
  assert.equal(readStore(repo).bundles[key].publish?.state, "pushed", "push 는 원격 head 로 확인했다")
  // PR 은 GitHub 에서 열렸지만 응답을 잃은 경우
  const branch = readStore(repo).bundles[key].publish!.branch
  gh.state.prs["5"] = { state: "OPEN", headRefName: branch, url: "https://github.com/jon890/fos-skills/pull/5", createdAt: "2026-12-16T00:00:00Z" }
  publishOne(place(), key)
  const pub = readStore(repo).bundles[key].publish!
  assert.deepEqual([pub.state, pub.pr], ["open", 5])
  assert.equal(fake.pushes.length, 1, "다시 push 하지 않는다")
  assert.equal(gh.calls.filter((c) => c.method === "pulls.create").length, 1)
})

test("원격 브랜치를 조회하지 못하면 기다리고 쓰지 않는다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  fake.fail.add("ls-remote")
  assert.match(publishOne(place(), key).lines.join("\n"), /대기: 원격 브랜치를 조회하지 못했다/)
  assert.deepEqual(fake.pushes, [])
})

test("열린 PR 의 주제 파일이 기준 브랜치에서 바뀌면 새 버전 승인 뒤 같은 브랜치에 합치기 커밋으로 같은 PR 을 갱신한다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  publishOne(place(), key)
  const first = readStore(repo).bundles[key].publish!
  const changed = renderDoc({ topic: "Codex 리뷰 설정", verified: "2026-12-15", context: ["다른 세션이 먼저 넣은 사실"], evidence: [LINK] })
  const moved = fake.commit({ [docPath("codex-리뷰-설정")]: fake.doc(changed) }, [base], "docs: 다른 PR")
  fake.remote.main = moved
  await approved([], moved, [{ key: "codex-리뷰-설정", text: changed }])
  publishOne(place(), key)
  const second = readStore(repo).bundles[key].publish!
  assert.equal(second.pr, first.pr, "같은 PR 이다")
  assert.equal(second.branch, first.branch)
  assert.deepEqual(fake.commits.get(second.commit!)!.parents, [first.commit, moved])
  assert.equal(gh.calls.filter((c) => c.method === "pulls.edit").length, 1)
  assert.equal(readStore(repo).bundles[key].draft!.version, 2)
})

test("기준 브랜치 합치기를 청한 뒤 새 버전을 승인하면 청한 표시를 지워 다음 합치기 요청을 다시 받는다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  publishOne(place(), key)
  assert.equal(requestBaseMerge(repo, readStore(repo).bundles[key].publish!.branch), "requested")
  const changed = renderDoc({ topic: "Codex 리뷰 설정", verified: "2026-12-15", context: ["다른 세션이 먼저 넣은 사실"], evidence: [LINK] })
  const moved = fake.commit({ [docPath("codex-리뷰-설정")]: fake.doc(changed) }, [base], "docs: 다른 PR")
  fake.remote.main = moved
  await approved([], moved, [{ key: "codex-리뷰-설정", text: changed }])
  assert.equal(readStore(repo).bundles[key].publish!.wantBase, false)
  publishOne(place(), key)
  assert.equal(requestBaseMerge(repo, readStore(repo).bundles[key].publish!.branch), "requested")
})

test("머지 큐가 기준 브랜치 합치기를 청하면 내용이 같을 때 새 승인 없이 같은 PR 에 합친다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  publishOne(place(), key)
  const first = readStore(repo).bundles[key].publish!
  const moved = fake.commit({ "README.md": fake.doc("새 내용") }, [base], "docs: 다른 변경")
  fake.remote.main = moved
  assert.equal(requestBaseMerge(repo, first.branch), "requested")
  assert.equal(requestBaseMerge(repo, first.branch), "pending", "이미 청한 합치기는 다시 세지 않는다")
  draftAll(ctx(), { ok: true, commit: moved, branch: "main", files: [] }, [])
  publishOne(place(), key)
  const second = readStore(repo).bundles[key].publish!
  assert.equal(second.state, "open")
  assert.deepEqual(fake.commits.get(second.commit!)!.parents, [first.commit, moved])
  assert.equal(readStore(repo).bundles[key].draft!.version, 1, "새 승인을 받지 않았다")
})

test("PR 이 머지되면 바꾼 주제의 후보를 그 PR 로, 머지 없이 닫히면 미반영으로 닫는다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  publishOne(place(), key)
  const pub = readStore(repo).bundles[key].publish!
  assert.deepEqual(collectPr(place(), key).lines, [], "열린 동안에는 기다린다")
  gh.state.prs[String(pub.pr)].state = "CLOSED"
  assert.match(collectPr(place(), key).lines[0], /닫힘/)
  assert.deepEqual(readStore(repo).candidates["/repos/notes\0a"].result, { status: "unmerged", note: "PR 이 머지 없이 닫혔다. 다시 보낼지는 보내는 쪽 사용자가 정한다" })
})

test("열린 PR 의 다음 버전에 새 주제가 들어간 뒤 옛 버전이 머지되면 게시한 버전의 후보만 머지로 닫고 새 주제는 열어 둔다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  publishOne(place(), key)
  const pub = readStore(repo).bundles[key].publish!
  assert.deepEqual(pub.candidates, ["a"])
  const later = { ...payload([cand("x", "Claude 리뷰 설정")]), deliveryId: "knowledge-public-2026-12-16-2" }
  updateStore(repo, (s) => registerRequest(s, { number: 8, payload: later, excluded: {} }))
  draftAll(ctx(), { ok: true, commit: base, branch: "main", files: [] }, [])
  const next = readStore(repo).bundles[key].draft!
  assert.equal(next.version, 2, "새 주제가 든 다음 버전은 아직 승인 전이다")
  assert.ok(next.topics.some((t) => t.candidates.includes("x")))
  Object.assign(gh.state.prs[String(pub.pr)], { state: "MERGED", mergeCommit: { oid: "f".repeat(40) } })
  assert.match(collectPr(place(), key).lines[0], /머지됨/)
  assert.equal(readStore(repo).candidates["/repos/notes\0a"].result?.status, "merged")
  assert.equal(readStore(repo).candidates["/repos/notes\0x"].result, null, "게시하지 않은 새 주제는 머지로 닫지 않는다")
  const after = readStore(repo).bundles[key]
  assert.deepEqual([after.publish, after.round], [null, 2], "남은 후보는 다음 회차가 새 브랜치로 다시 게시한다")
})

test("다음 버전을 승인하고 push 하기 전에 옛 버전이 머지되면 옛 버전의 후보만 닫고 남은 후보는 새 브랜치로 다시 게시한다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  publishOne(place(), key)
  const first = readStore(repo).bundles[key].publish!
  const later = { ...payload([cand("x", "Claude 리뷰 설정")]), deliveryId: "knowledge-public-2026-12-16-2" }
  updateStore(repo, (s) => registerRequest(s, { number: 8, payload: later, excluded: {} }))
  await approved([], base)
  assert.equal(readStore(repo).bundles[key].publish!.state, "ready", "다시 승인했지만 아직 push 하지 않았다")
  assert.deepEqual(readStore(repo).bundles[key].publish!.candidates, ["a"])
  Object.assign(gh.state.prs[String(first.pr)], { state: "MERGED", mergeCommit: { oid: "f".repeat(40) } })
  const pushes = fake.pushes.length
  assert.match(publishOne(place(), key).lines.join("\n"), /push 전에 PR 이 열려 있는지/, "머지된 옛 PR 의 브랜치에 다음 버전을 push 하지 않는다")
  assert.equal(fake.pushes.length, pushes)
  assert.match(collectPr(place(), key).lines[0], /머지됨/)
  assert.equal(readStore(repo).candidates["/repos/notes\0a"].result?.status, "merged")
  assert.equal(readStore(repo).candidates["/repos/notes\0x"].result, null)
  await approved([], base)
  publishOne(place(), key)
  const second = readStore(repo).bundles[key].publish!
  assert.notEqual(second.branch, first.branch)
  assert.notEqual(second.pr, first.pr)
  assert.deepEqual(second.candidates, ["x"])
})

test("PR 상태를 읽지 못한 회차에 PR 내용이 기준 브랜치에 들어가도 그 후보를 이미 반영으로 닫지 않는다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  publishOne(place(), key)
  const text = readStore(repo).bundles[key].draft!.files[0].text
  const merged = fake.commit({ [docPath("codex-리뷰-설정")]: fake.doc(text) }, [base], "docs: 머지")
  draftAll(
    ctx(),
    { ok: true, commit: merged, branch: "main", files: [{ path: docPath("codex-리뷰-설정"), key: "codex-리뷰-설정", text, doc: parseDoc(text), verified: parseDoc(text)?.verified ?? null }] },
    [],
  )
  assert.equal(readStore(repo).candidates["/repos/notes\0a"].result, null, "PR 결과로 닫을 때까지 기다린다")
})

// 받은 요청 기록 파일
function saveRequest(number: number, p: Payload): void {
  const file = join(repo, `.orch/state/requests/R${number}.json`)
  mkdirSync(join(file, ".."), { recursive: true })
  const at = "2026-12-16T00:00:00Z"
  writeFileSync(
    file,
    JSON.stringify({
      id: `R${number}`,
      number,
      repo,
      title: "지식 묶음",
      body: payloadBody(p),
      state: "accepted",
      reason: null,
      from: { repo: "/repos/notes", run: "run_s", terminal: null },
      to_run: "run_main",
      created_at: at,
      updated_at: at,
      ack_notice_at: null,
      board: { to: `r${number}`, from: null, pending: [] },
      history: [{ at, state: "accepted", reason: null, run: "run_main" }],
      delivery_id: p.deliveryId,
      delivery_state: "delivered",
      response_version: 2,
    }),
  )
}

test("모든 후보가 종결되면 받은 요청에 후보별 결과와 머지한 PR 을 한 번만 답한다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const candidates = [cand("a", "Codex 리뷰 설정"), cand("b", "Codex 리뷰 설정", "Codex 리뷰 서버는 10.1.2.3 에 있다"), cand("c", "배포 알림 설정")]
  const at = "2026-12-16T00:00:00Z"
  saveRequest(7, payload(candidates))
  const sent: string[][] = []
  const saved = process.env.ORCA
  process.env.ORCA = join(sandbox, "orca")
  const runner = (argv: string[], opts: RunOptions) => {
    if (argv[0] !== process.env.ORCA) return fake.runner(argv, opts)
    if (argv.includes("send")) sent.push(argv)
    return { code: 0, stdout: `${JSON.stringify({ ok: true, result: { message: { id: "m" }, runs: [{ id: "run_s" }] } })}\n`, stderr: "", timedOut: false }
  }
  try {
    await withRun(runner, async () => {
      updateStore(repo, (st) => registerRequest(st, { number: 7, payload: payload(candidates), excluded: {} }))
      const key = await approved(candidates, base)
      assert.deepEqual(replyAll(repo, "run_main", at).lines, [], "열린 PR 의 후보가 남아 있으면 답하지 않는다")
      publishOne(place(), key)
      const pub = readStore(repo).bundles[key].publish!
      Object.assign(gh.state.prs[String(pub.pr)], { state: "MERGED", mergeCommit: { oid: "f".repeat(40) } })
      collectPr(place(), key)
      assert.deepEqual(replyAll(repo, "run_main", at).lines, ["KNOWLEDGE-PUBLIC-REPLY R7 3"])
      assert.deepEqual(replyAll(repo, "run_main", at).lines, [], "두 번 답하지 않는다")
    })
  } finally {
    if (saved === undefined) delete process.env.ORCA
    else process.env.ORCA = saved
  }
  const record = readRequestStrict(repo, 7)!
  assert.equal(record.state, "done")
  assert.deepEqual(record.result?.merged_prs, [`https://github.com/jon890/fos-skills/pull/1`])
  assert.match(record.result?.summary ?? "", /^a\t넘김\thttps:\/\/github.com\/jon890\/fos-skills\/pull\/1\nb\t뺌\t공개 검사: [^\n]*사내 주소[^\n]*\nc\t넘김\t/)
  assert.equal(sent.length, 1, "보낸 쪽에 답 알림을 한 번 보낸다")
})

// 보낸 쪽 알림을 받는 가짜 orca 를 더해 body 를 부른다
async function withOrca(body: () => Promise<void>): Promise<void> {
  const saved = process.env.ORCA
  process.env.ORCA = join(sandbox, "orca")
  const answer = { code: 0, stdout: `${JSON.stringify({ ok: true, result: { message: { id: "m" }, runs: [{ id: "run_s" }] } })}\n`, stderr: "", timedOut: false }
  try {
    await withRun((argv, opts) => (argv[0] === process.env.ORCA ? answer : fake.runner(argv, opts)), body)
  } finally {
    if (saved === undefined) delete process.env.ORCA
    else process.env.ORCA = saved
  }
}
const AT = "2026-12-16T00:00:00Z"
const merge = (pr: number | null, oid: string | null) => Object.assign(gh.state.prs[String(pr)], { state: "MERGED", mergeCommit: oid && { oid } })
const published = (key: string) => readStore(repo).bundles[key].publish!
const later = (candidates: PayloadCandidate[], bundle: string): Payload => ({ ...payload(candidates), bundle, deliveryId: `knowledge-public-${bundle}-2` })

test("같은 후보를 다른 묶음으로 다시 보낸 요청은 머지 증거 없이 후보 결과로 닫는다", () =>
  withOrca(async () => {
    const base = fake.commit({})
    fake.remote.main = base
    const same = [cand("a", "Codex 리뷰 설정")]
    const again = later(same, "2026-12-17")
    saveRequest(7, payload(same))
    saveRequest(8, again)
    const key = await approved(same, base)
    publishOne(place(), key)
    updateStore(repo, (s) => registerRequest(s, { number: 8, payload: again, excluded: {} }))
    merge(published(key).pr, "f".repeat(40))
    collectPr(place(), key)
    assert.deepEqual(replyAll(repo, "run_main", AT).lines, ["KNOWLEDGE-PUBLIC-REPLY R7 1", "KNOWLEDGE-PUBLIC-REPLY R8 1"])
    assert.deepEqual(readRequestStrict(repo, 7)!.result?.merged_prs, ["https://github.com/jon890/fos-skills/pull/1"])
    assert.deepEqual(readRequestStrict(repo, 8)!.result?.merged_prs, [])
    assert.match(readRequestStrict(repo, 8)!.result?.summary ?? "", /pull\/1/)
  }))

test("머지 커밋을 아직 읽지 못하면 후보를 닫지 않고 다음 회차에 머지 증거와 함께 닫는다", () =>
  withOrca(async () => {
    const base = fake.commit({})
    fake.remote.main = base
    const candidates = [cand("a", "Codex 리뷰 설정")]
    saveRequest(7, payload(candidates))
    const key = await approved(candidates, base)
    publishOne(place(), key)
    merge(published(key).pr, null)
    assert.match(collectPr(place(), key).lines.join("\n"), /대기: /)
    assert.equal(readStore(repo).candidates["/repos/notes\0a"].result, null)
    merge(published(key).pr, "f".repeat(40))
    collectPr(place(), key)
    assert.deepEqual(replyAll(repo, "run_main", AT).lines, ["KNOWLEDGE-PUBLIC-REPLY R7 1"])
    assert.equal(readRequestStrict(repo, 7)!.result?.merged_prs.length, 1)
  }))

test("한 묶음의 두 요청이 다른 PR 로 머지되면 요청마다 자기 후보의 PR 만 머지 증거로 남긴다", () =>
  withOrca(async () => {
    const base = fake.commit({})
    fake.remote.main = base
    const candidates = [cand("a", "Codex 리뷰 설정")]
    const more = later([cand("x", "Claude 리뷰 설정")], "2026-12-16")
    saveRequest(7, payload(candidates))
    saveRequest(8, more)
    const key = await approved(candidates, base)
    publishOne(place(), key)
    updateStore(repo, (s) => registerRequest(s, { number: 8, payload: more, excluded: {} }))
    merge(published(key).pr, "e".repeat(40))
    collectPr(place(), key)
    await approved([], base)
    publishOne(place(), key)
    merge(published(key).pr, "f".repeat(40))
    collectPr(place(), key)
    assert.deepEqual(replyAll(repo, "run_main", AT).lines, ["KNOWLEDGE-PUBLIC-REPLY R7 1", "KNOWLEDGE-PUBLIC-REPLY R8 1"])
    assert.deepEqual(readRequestStrict(repo, 8)!.result?.merged_prs, ["https://github.com/jon890/fos-skills/pull/2"])
  }))

// 다른 곳(GitHub 의 Update branch 같은 것)이 PR 브랜치를 앞으로 옮긴다
function moveBranch(branch: string, base: string): string {
  const head = fake.remote[branch]
  return (fake.remote[branch] = fake.commit(fake.commits.get(head)!.tree, [head, base], "Merge branch main"))
}

// 사람이 PR 브랜치에서 문서의 글을 고친다
function humanEdit(branch: string, path: string, from: string, to: string): string {
  const head = fake.remote[branch]
  const tree = { ...fake.commits.get(head)!.tree }
  tree[path] = fake.doc(tree[path].text.replace(from, to))
  return (fake.remote[branch] = fake.commit(tree, [head], "PR 에서 고침"))
}

test("커밋을 만든 뒤 원격 PR 브랜치가 앞으로 가면 그 head 위에 커밋을 다시 만든다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  publishOne(place(), key)
  updateStore(repo, (s) => registerRequest(s, { number: 8, payload: later([cand("x", "Claude 리뷰 설정")], "2026-12-16"), excluded: {} }))
  await approved([], base)
  fake.fail.add("push")
  assert.match(publishOne(place(), key).lines.join("\n"), /push 실패/)
  fake.fail.delete("push")
  const moved = moveBranch(published(key).branch, base)
  publishOne(place(), key)
  const pub = published(key)
  assert.equal(pub.state, "open")
  assert.deepEqual(fake.commits.get(pub.commit!)!.parents, [moved, base])
  assert.equal(fake.remote[pub.branch], pub.commit)
})

test("원격 PR 브랜치의 head 가 로컬에 없으면 받은 뒤 커밋을 만든다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  publishOne(place(), key)
  const moved = moveBranch(published(key).branch, base)
  updateStore(repo, (s) => registerRequest(s, { number: 8, payload: later([cand("x", "Claude 리뷰 설정")], "2026-12-16"), excluded: {} }))
  await approved([], base)
  // 로컬에 없는 커밋은 fetch 하기 전까지 부모로 쓰지 못한다
  let local = false
  const fetches: string[] = []
  const runner = (argv: string[], opts: RunOptions) => {
    const args = argv.slice(3)
    if (args[0] === "fetch") {
      local = true
      fetches.push(args.at(-1)!)
    }
    if (!local && ["cat-file", "commit-tree"].includes(args[0]) && args.some((x) => x.startsWith(moved)))
      return { code: 128, stdout: "", stderr: `fatal: ${moved} is not a valid object`, timedOut: false }
    return gitRunner(argv, opts)
  }
  withRun(runner, () => publishOne(place(), key))
  assert.deepEqual(fetches, [`refs/heads/${published(key).branch}`])
  assert.equal(published(key).state, "open")
  assert.deepEqual(fake.commits.get(published(key).commit!)!.parents, [moved, base])
})

// 열린 PR 의 새 버전을 승인했지만 승인을 쓰지 못해 예정 게시로 남은 묶음
async function reservedRenewal(base: string): Promise<string> {
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  publishOne(place(), key)
  updateStore(repo, (s) => registerRequest(s, { number: 8, payload: later([cand("x", "Claude 리뷰 설정")], "2026-12-16"), excluded: {} }))
  await reserve(key, base)
  return key
}
// 원고를 만들고 승인을 받지만 승인을 쓰지는 못한다
async function reserve(key: string, base: string): Promise<void> {
  draftAll(ctx(), { ok: true, commit: base, branch: "main", files: [] }, [])
  confirmDraft(repo, shortId(key), { by: "원고 확인 담당", note: "공식 문서를 확인했다" }, AT)
  const ports = { ...approvingPorts(), consume: async () => ({ ok: false as const, reason: "신호를 읽지 못했다" }) }
  await cardAll(ctx(), ports, [])
  assert.equal((await approveOne(ctx(), ports, key)).action, "wait")
  assert.deepEqual([published(key).state, published(key).pr], ["reserved", 1])
}

test("열린 PR 이 있는 예정 게시에서 후보를 빼지 않아 PR 을 놓치지 않는다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await reservedRenewal(base)
  assert.deepEqual(confirmDraft(repo, shortId(key), { exclude: "a", reason: "사용자가 뺐다" }, ""), { ok: false, reason: "이미 게시를 시작한 묶음이다. 열린 PR 에서 고친다" })
  assert.equal(published(key).pr, 1)
})

test("열린 PR 이 있는 예정 게시의 원고를 고치면 같은 PR 을 두고 새 승인 뒤 그 PR 을 갱신한다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await reservedRenewal(base)
  const file = readStore(repo).bundles[key].draft!.files[0]
  const edited = file.text.replace("Settings 다", "Settings 안이다")
  const edit = () => {
    const pushes = fake.pushes.length
    assert.equal(confirmDraft(repo, shortId(key), { edit: file.path, text: edited }, "").ok, true)
    publishOne(place(), key)
    assert.equal(fake.pushes.length, pushes, "새 승인 전에는 올리지 않는다")
    assert.deepEqual([published(key).pr, published(key).candidates], [1, ["a"]])
  }
  edit()
  // 같은 본문으로 다시 고쳐 원고 해시가 같아져도, 예정만 하고 올리지 않은 버전을 올린 것으로 보지 않는다
  await reserve(key, base)
  edit()
  await approved([], base)
  publishOne(place(), key)
  const pub = published(key)
  assert.deepEqual([pub.state, pub.pr], ["open", 1])
  assert.equal(fake.commits.get(fake.remote[pub.branch])!.tree[file.path].text, edited)
  assert.equal(Object.keys(gh.state.prs).length, 1)
})

test("PR 생성 응답을 잃은 사이 그 PR 이 머지되면 이어서 후보를 닫는다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  gh.failNext("pulls.create", { kind: "timeout" })
  publishOne(place(), key)
  const pub = published(key)
  assert.equal(pub.state, "pushed")
  const text = readStore(repo).bundles[key].draft!.files[0].text
  gh.state.prs["5"] = { state: "MERGED", headRefName: pub.branch, url: "https://github.com/jon890/fos-skills/pull/5", createdAt: AT, headRefOid: pub.commit!, mergeCommit: { oid: pub.commit! } }
  // 머지된 내용이 기준 브랜치에 있어 원고가 달라졌다
  const path = docPath("codex-리뷰-설정")
  draftAll(ctx(), { ok: true, commit: pub.commit!, branch: "main", files: [{ path, key: "codex-리뷰-설정", text, doc: parseDoc(text), verified: parseDoc(text)?.verified ?? null }] }, [])
  publishOne(place(), key)
  collectPr(place(), key)
  assert.deepEqual(readStore(repo).candidates["/repos/notes\0a"].result, { status: "merged", note: "https://github.com/jon890/fos-skills/pull/5" })
  assert.equal(gh.calls.filter((c) => c.method === "pulls.create").length, 1)
})

test("사람이 PR 에서 고친 문서를 승인 없이 기준 브랜치 합치기로 되돌리지 않고 새 승인을 받는다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정", "빼야 할 사실이다"), cand("b", "Codex 리뷰 설정", "남길 사실이다")], base)
  publishOne(place(), key)
  const { branch } = published(key)
  const file = readStore(repo).bundles[key].draft!.files[0]
  const edited = humanEdit(branch, file.path, "- 빼야 할 사실이다\n", "")
  const moved = fake.commit({ "README.md": fake.doc("새 내용") }, [base], "docs: 다른 변경")
  fake.remote.main = moved
  requestBaseMerge(repo, branch)
  const read = { ok: true as const, commit: moved, branch: "main", files: [] }
  draftAll(ctx(), read, [])
  assert.match(publishOne(place(), key).lines.join("\n"), /보류: .*새 승인/)
  assert.equal(fake.remote[branch], edited)
  assert.deepEqual([published(key).state, published(key).pr], ["open", 1])
  draftAll(ctx(), read, [])
  const draft = readStore(repo).bundles[key].draft!
  assert.deepEqual([draft.version, draft.review, draft.card], [2, null, null], "확인과 승인을 다시 받는다")
  // 고친 내용을 원고에 맞추고 승인하면 같은 PR 에 올린다
  const text = fake.commits.get(edited)!.tree[file.path].text
  assert.equal(confirmDraft(repo, shortId(key), { edit: file.path, text }, "").ok, true)
  await approved([], moved)
  publishOne(place(), key)
  assert.notEqual(fake.remote[branch], edited)
  assert.equal(fake.commits.get(fake.remote[branch])!.tree[file.path].text, text)
  assert.equal(published(key).state, "open")
})

test("승인한 커밋을 올리기 전에 사람이 PR 문서를 고쳤으면 덮지 않고 새 승인을 받는다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  publishOne(place(), key)
  const path = readStore(repo).bundles[key].draft!.files[0].path
  updateStore(repo, (s) => registerRequest(s, { number: 8, payload: later([cand("x", "Claude 리뷰 설정")], "2026-12-16"), excluded: {} }))
  await approved([], base)
  fake.fail.add("push")
  publishOne(place(), key)
  fake.fail.delete("push")
  const edited = humanEdit(published(key).branch, path, "Settings 다", "Settings 안이다")
  assert.match(publishOne(place(), key).lines.join("\n"), /보류: .*새 승인/)
  assert.equal(fake.remote[published(key).branch], edited)
  assert.deepEqual([published(key).state, published(key).pr, published(key).candidates], ["open", 1, ["a"]])
  assert.equal(readStore(repo).bundles[key].draft!.hash, "")
})

for (const state of ["reserved", "ready"] as const) {
  test(`앞 묶음이 머지돼도 ${state} 묶음의 원고를 비워 멈추지 않는다`, async () => {
    const base = fake.commit({})
    fake.remote.main = base
    const key = await approved([cand("a", "Codex 리뷰 설정")], base)
    publishOne(place(), key)
    const source = "/repos/blog"
    updateStore(repo, (s) => {
      registerRequest(s, {
        number: 9,
        payload: { ...payload([cand("b", "배포 알림 설정"), cand("c", "Codex 리뷰 설정", "조직 설정이 앞선다")]), source: { repo: source, run: "run_o" } },
        excluded: {},
      })
    })
    draftAll(ctx(), { ok: true, commit: base, branch: "main", files: [] }, [])
    const other = Object.keys(readStore(repo).bundles).find((k) => k !== key)!
    const draft = readStore(repo).bundles[other].draft!
    assert.deepEqual(draft.topics.map((t) => t.action).sort(), ["change", "wait"])
    updateStore(repo, (s) => {
      s.bundles[other].publish = {
        version: draft.version,
        hash: draft.hash,
        branch: "knowledge-public/other",
        baseCommit: base,
        commit: null,
        pr: null,
        url: null,
        state,
        mergeCommit: null,
        candidates: ["b"],
      }
    })
    merge(published(key).pr, "f".repeat(40))
    collectPr(place(), key)
    assert.equal(readStore(repo).bundles[other].draft!.hash, draft.hash)
  })

  test(`옛 기록에서 원고 해시가 빈 ${state} 묶음은 새 원고를 만들어 다시 승인받는다`, async () => {
    const base = fake.commit({})
    fake.remote.main = base
    const key = await approved([cand("a", "Codex 리뷰 설정")], base)
    updateStore(repo, (s) => {
      s.bundles[key].draft!.hash = ""
      s.bundles[key].publish!.state = state
    })
    draftAll(ctx(), { ok: true, commit: base, branch: "main", files: [] }, [])
    const bundle = readStore(repo).bundles[key]
    assert.deepEqual([bundle.publish, bundle.draft!.version, bundle.draft!.card], [null, 2, null])
  })
}

test("같은 브랜치의 머지된 옛 PR 이 지금 올린 커밋과 다르면 새 PR 을 연다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  gh.state.prs["1"] = {
    state: "MERGED",
    headRefName: published(key).branch,
    headRefOid: "e".repeat(40),
    url: "https://github.com/jon890/fos-skills/pull/1",
    createdAt: AT,
    mergeCommit: { oid: "f".repeat(40) },
  }
  publishOne(place(), key)
  assert.notEqual(published(key).pr, 1)
  assert.equal(published(key).state, "open")
  assert.equal(gh.calls.filter((c) => c.method === "pulls.create").length, 1)
})

test("열린 PR 에 있는 후보는 기준 브랜치 문서가 공개 검사에 걸려도 제외로 닫지 않는다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  publishOne(place(), key)
  const text = renderDoc({ topic: "Codex 리뷰 설정", verified: "2026-12-15", context: ["담당은 fake.person@example.com 이다"], evidence: [LINK] })
  const moved = fake.commit({ [docPath("codex-리뷰-설정")]: fake.doc(text) }, [base], "docs: 다른 PR")
  draftAll(ctx(), { ok: true, commit: moved, branch: "main", files: [{ path: docPath("codex-리뷰-설정"), key: "codex-리뷰-설정", text, doc: parseDoc(text), verified: "2026-12-15" }] }, [])
  assert.equal(readStore(repo).candidates["/repos/notes\0a"].result, null)
})

for (const old of [false, true]) {
  test(`같은 묶음에서 내용이 충돌한 요청은 ${old ? "옛 버전이 남긴 머지 증거가 있어도" : "머지 증거 없이"} 제외 결과로 닫는다`, () =>
    withOrca(async () => {
      const base = fake.commit({})
      fake.remote.main = base
      const candidates = [cand("a", "Codex 리뷰 설정")]
      const clash = later([cand("a", "Codex 리뷰 설정", "고친 내용이다")], "2026-12-16")
      saveRequest(7, payload(candidates))
      saveRequest(8, clash)
      const key = await approved(candidates, base)
      publishOne(place(), key)
      updateStore(repo, (s) => registerRequest(s, { number: 8, payload: clash, excluded: {} }))
      merge(published(key).pr, "f".repeat(40))
      if (old) recordRequestPr(readRequestStrict(repo, 8)!, { url: published(key).url!, merge_commit: "f".repeat(40), deployment: "not_required", deploy_commit: null })
      collectPr(place(), key)
      assert.deepEqual(replyAll(repo, "run_main", AT).lines, ["KNOWLEDGE-PUBLIC-REPLY R7 1", "KNOWLEDGE-PUBLIC-REPLY R8 1"])
      assert.equal(readRequestStrict(repo, 8)!.result?.merged_prs.length, old ? 1 : 0)
      assert.match(readRequestStrict(repo, 8)!.result?.summary ?? "", /^a\t뺌\t/)
    }))
}

const PUBLIC_DOC = docPath("codex-리뷰-설정")
// PR 을 연 뒤 새 후보를 더한 v2 를 승인해 게시를 기다리게 한다
async function renewed(base: string): Promise<string> {
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  publishOne(place(), key)
  updateStore(repo, (s) => registerRequest(s, { number: 8, payload: { ...payload([cand("x", "Claude 리뷰 설정")]), period: "2026-12-16" }, excluded: {} }))
  await approved([], base)
  assert.deepEqual([published(key).state, published(key).commit], ["ready", null])
  return key
}

test("새 버전의 원고를 확인한 뒤 사람이 PR 문서를 고쳤으면 커밋을 만들지 않고 새 승인을 받는다", async () => {
  const base = fake.commit({})
  const key = await renewed(base)
  const { branch } = published(key)
  const edited = humanEdit(branch, PUBLIC_DOC, "Settings 다", "Settings 안이다")
  afterReview.add(edited)
  assert.match(publishOne(place(), key).lines.join("\n"), /보류: .*새 승인/)
  assert.equal(fake.remote[branch], edited)
  assert.deepEqual([published(key).state, published(key).pr], ["open", 1])
  // 사람이 고친 head 를 본 뒤 다시 확인하고 승인하면 같은 보류를 되풀이하지 않는다
  afterReview.clear()
  await approved([], base)
  publishOne(place(), key)
  assert.notEqual(fake.remote[branch], edited)
  assert.equal(published(key).state, "open")
})

test("새 버전의 원고를 확인한 뒤 기준 브랜치만 합쳐진 PR 은 그대로 게시한다", async () => {
  const base = fake.commit({})
  const key = await renewed(base)
  afterReview.add(moveBranch(published(key).branch, base))
  publishOne(place(), key)
  assert.equal(published(key).state, "open")
  assert.deepEqual([...(published(key).candidates ?? [])].sort(), ["a", "x"])
})

test("사람이 PR 에 더한 다른 공개 문서를 기준 브랜치 합치기로 지우지 않는다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  publishOne(place(), key)
  const { branch } = published(key)
  const head = fake.remote[branch]
  const tree = { ...fake.commits.get(head)!.tree, [docPath("추가-문서")]: fake.doc("사람이 더한 문서") }
  const edited = (fake.remote[branch] = fake.commit(tree, [head], "PR 에서 더함"))
  const moved = fake.commit({ "README.md": fake.doc("새 내용") }, [base], "docs: 다른 변경")
  fake.remote.main = moved
  requestBaseMerge(repo, branch)
  draftAll(ctx(), { ok: true, commit: moved, branch: "main", files: [] }, [])
  assert.match(publishOne(place(), key).lines.join("\n"), /보류: .*새 승인/)
  assert.equal(fake.remote[branch], edited)
})

test("PR 생성 응답을 잃은 사이 head 가 앞으로 간 뒤 머지된 PR 도 이어서 처리한다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  gh.failNext("pulls.create", { kind: "timeout" })
  publishOne(place(), key)
  const { branch } = published(key)
  assert.deepEqual([published(key).state, published(key).pr], ["pushed", null])
  const head = moveBranch(branch, base)
  gh.state.prs["5"] = { state: "MERGED", headRefName: branch, headRefOid: head, url: "https://github.com/jon890/fos-skills/pull/5", createdAt: AT, mergeCommit: { oid: "f".repeat(40) } }
  publishOne(place(), key)
  assert.equal(published(key).pr, 5)
  collectPr(place(), key)
  assert.equal(readStore(repo).candidates["/repos/notes\0a"].result?.status, "merged")
})

test("게시를 기다리는 사이 새 기준 브랜치가 합쳐진 PR 에서 다른 PR 의 변경을 되돌리지 않는다", async () => {
  const base = fake.commit({ "src/app.ts": fake.doc("옛 코드") })
  const key = await renewed(base)
  const other = docPath("배포-알림-설정")
  const moved = fake.commit({ "src/app.ts": fake.doc("새 코드"), [other]: fake.doc("다른 PR 의 문서") }, [base], "feat: 다른 PR")
  fake.remote.main = moved
  const { branch } = published(key)
  const head = fake.remote[branch]
  // GitHub 의 Update branch 는 새 기준 브랜치의 내용을 PR 브랜치에 합친다
  const merged = (fake.remote[branch] = fake.commit({ ...fake.commits.get(head)!.tree, ...fake.commits.get(moved)!.tree }, [head, moved], "Merge branch main"))
  afterReview.add(merged)
  publishOne(place(), key)
  const { commit, baseCommit, state } = published(key)
  const { tree, parents } = fake.commits.get(commit!)!
  assert.equal(state, "open")
  assert.deepEqual([tree["src/app.ts"].text, tree[other].text], ["새 코드", "다른 PR 의 문서"])
  assert.deepEqual([baseCommit, parents], [moved, [merged, moved]])
})

test("게시를 기다리는 사이 새 기준 브랜치가 같은 문서를 바꿨으면 덮지 않고 새 승인을 받는다", async () => {
  const base = fake.commit({})
  const key = await renewed(base)
  const { branch } = published(key)
  const head = fake.remote[branch]
  const claude = docPath("claude-리뷰-설정")
  const moved = fake.commit({ [claude]: fake.doc("다른 PR 이 더한 글") }, [base], "docs: 다른 PR")
  fake.remote.main = moved
  const merged = (fake.remote[branch] = fake.commit({ ...fake.commits.get(head)!.tree, ...fake.commits.get(moved)!.tree }, [head, moved], "Merge branch main"))
  assert.match(publishOne(place(), key).lines.join("\n"), /보류: 기준 브랜치에서 .*PR 에서 고친 내용.*--edit.*새 승인/)
  assert.equal(fake.remote[branch], merged)
})

test("포크의 PR 이나 같은 커밋으로 나중에 닫힌 PR 을 자기 PR 로 잇지 않는다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  gh.failNext("pulls.create", { kind: "timeout" })
  publishOne(place(), key)
  const { branch, commit } = published(key)
  const pr = (n: number, state: string, createdAt: string, more: object = {}) =>
    (gh.state.prs[String(n)] = { state, headRefName: branch, headRefOid: commit, url: `https://github.com/jon890/fos-skills/pull/${n}`, createdAt, ...more })
  pr(5, "MERGED", "2026-12-16T01:00:00Z", { mergeCommit: { oid: "f".repeat(40) } })
  pr(6, "CLOSED", "2026-12-16T02:00:00Z")
  pr(9, "OPEN", "2026-12-16T03:00:00Z", { isCrossRepository: true, headRefOid: "9".repeat(40) })
  publishOne(place(), key)
  assert.equal(published(key).pr, 5)
})

test("게시한 기준이 원고의 기준보다 새로우면 옛 기준으로 합치지 않고 원고가 새 기준을 읽을 때까지 기다린다", async () => {
  const base = fake.commit({})
  fake.remote.main = base
  const key = await approved([cand("a", "Codex 리뷰 설정")], base)
  publishOne(place(), key)
  const { branch, commit } = published(key)
  const moved = fake.commit({ "README.md": fake.doc("새 내용") }, [base], "docs: 다른 변경")
  updateStore(repo, (s) => {
    s.bundles[key].publish!.baseCommit = moved
  })
  requestBaseMerge(repo, branch)
  assert.deepEqual(publishOne(place(), key).lines, [])
  assert.deepEqual([published(key).state, published(key).wantBase, fake.remote[branch]], ["open", true, commit])
})

test("기준 브랜치가 원격에 없으면 그 이름과 푸는 방법을 알린다", async () => {
  const base = fake.commit({})
  const key = await renewed(base)
  delete fake.remote.main
  assert.match(publishOne(place(), key).lines.join("\n"), /대기: .*main 브랜치가 없다.*git remote set-head origin -a/)
})
