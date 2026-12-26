// 공개 지식 저장소의 종단 흐름을 한 번 잇는다(스펙의 인수 조건, 설계 「검증 전략」 의 종단 인수).
// 보내는 저장소의 아침 묶음과 첫 승인 → 받는 fos-skills 메인의 수신 검증, 원고 확인, 승인 카드 → 두 주제를 담은 PR 하나와 머지 →
// 후보마다 결과가 정해진 뒤 한 번 회신 → 보내는 쪽 회신 읽기 → 다른 저장소의 검색까지 본다.
// git 은 tests/helpers/public-git.ts 의 가짜, GitHub 은 메모리 모델, Orca 알림은 가짜 실행 함수가 받는다. 프로세스를 띄우지 않는다.
// 요청 전달(orch request send)은 받는 저장소에 요청 기록을 쓰는 가짜로 둔다. 전달 자체는 request.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { applyAdd, type Approval } from "../../core/approvals.ts"
import { readPayload, sha256 } from "../../core/knowledge-public.ts"
import { previewSha, updateApprovals } from "../board/approvals.ts"
import { readRequestStrict } from "../coordinator/requests.ts"
import { withGitHub } from "../github/port.ts"
import { type RunOptions, withRun } from "../proc.ts"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { withRepoGitTop } from "../../../tests/helpers/repo-path-test.ts"
import { PublicGit } from "../../../tests/helpers/public-git.ts"
import { readKnowledgeState } from "./knowledge-due.ts"
import { writeState } from "./knowledge-state.ts"
import { addCandidate, bundleStep, sendBundle } from "./knowledge.ts"
import { readPublicDocs } from "./knowledge-public-read.ts"
import { confirmDraft, publicTick, type ReviewPorts, shortId } from "./knowledge-public-review.ts"
import { searchPublic } from "./knowledge-public-search.ts"
import { readStore } from "./knowledge-public-store.ts"

const NOW = new Date("2026-12-12T01:00:00Z")
const DATE = "2026-12-12"
let sandbox: string
let sender: string
let fos: string
let other: string
let fake: PublicGit
let gh: MemoryGitHub
let sent: string[][]
const savedOrca = process.env.ORCA

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "kp-flow-")))
  sender = join(sandbox, "notes")
  fos = join(sandbox, "fos-skills")
  other = join(sandbox, "work")
  for (const dir of [sender, fos, other]) mkdirSync(join(dir, ".git"), { recursive: true })
  const config = (repo: string, knowledge: Record<string, unknown>) => {
    mkdirSync(join(repo, ".orch"), { recursive: true })
    writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ knowledge }))
  }
  config(sender, { repo: fos })
  config(fos, { public_sources: [sender] })
  // 회사 맥락 문서 저장소로 보내는 설정을 그대로 둔 세션도 공개 문서를 검색한다
  config(other, { repo: join(sandbox, "company-docs"), public_remote: "https://github.com/jon890/fos-skills.git" })
  fake = new PublicGit()
  gh = new MemoryGitHub()
  sent = []
  process.env.ORCA = join(sandbox, "orca")
})
afterEach(() => {
  if (savedOrca === undefined) delete process.env.ORCA
  else process.env.ORCA = savedOrca
  rmSync(sandbox, { recursive: true, force: true })
})

// git 은 가짜 git, Orca 는 보낸 알림만 적는 가짜가 답한다
function runner(argv: string[], opts: RunOptions) {
  if (argv[0] !== process.env.ORCA) return fake.runner(argv, opts)
  if (argv.includes("send")) sent.push(argv)
  return { code: 0, stdout: `${JSON.stringify({ ok: true, result: { message: { id: "m" }, runs: [{ id: "run_notes" }] } })}\n`, stderr: "", timedOut: false }
}

const world = (body: () => Promise<void>) => withRepoGitTop(() => withRun(runner, () => withGitHub(gh, body)))

// 받는 쪽 카드. 사용자가 누르는 것은 approve() 로 흉내 낸다
function cardPorts(): ReviewPorts & { approve: () => void } {
  let approval: Approval | null = null
  return {
    base: () => readPublicDocs({ remote: "origin", gitDir: join(fos, ".git"), cwd: fos }),
    preview: ({ html }) => (writeFileSync(html, "<html>원고</html>"), null),
    addCard: async ({ id, preview }) => {
      approval = {
        id,
        version: (approval?.version ?? 0) + 1,
        kind: "post",
        title: "t",
        state: "open",
        run: "run_fos",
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
      return { version: approval.version }
    },
    card: () => approval,
    consume: async () => ((approval = approval && { ...approval, state: "used" }), { ok: true }),
    approve: () => {
      approval = approval && { ...approval, state: "approved" }
    },
  } as ReviewPorts & { approve: () => void }
}

test("보낸 공개 후보가 받는 쪽 확인과 승인을 거쳐 PR 하나로 머지되고, 후보별 회신과 다른 저장소 검색까지 이어진다", async () => {
  await world(async () => {
    // 1. 보내는 저장소: 공개 층 후보 셋. 하나는 공개 검사에 걸린다
    const add = (topic: string, fact: string) =>
      addCandidate(sender, { layer: "공개", topic, fact, source: "https://example.com/docs 공식 문서", kind: "새 사실", from: "코디네이터", date: "2026-12-11" }).id
    const review = add("Codex 리뷰 설정", "리뷰 설정은 저장소 Settings 의 Code review 메뉴에 있다")
    const deploy = add("배포 알림 설정", "배포 알림은 저장소 Settings 의 Notifications 에 있다")
    const leak = add("사내 대시보드", "사내 대시보드는 10.1.2.3 에 있다")
    const base = fake.commit({ "README.md": fake.doc("# fos-skills") })
    fake.remote.main = base
    bundleStep(sender, { now: NOW, out: () => {}, warn: () => {} })
    const old = readKnowledgeState(sender)
    delete old.days[DATE].snapshot
    writeState(sender, old)
    let number = 0
    const delivered = await sendBundle(sender, {
      card: `knowledge-${DATE}`,
      version: 1,
      run: "run_notes",
      out: () => {},
      warn: () => {},
      deps: {
        contextDir: () => fos,
        findMain: () => ({ kind: "main", run: "run_fos", terminal: "t", alive: [] }),
        checkCard: () => ({ ok: true }),
        deliver: (q) => {
          number = 7
          const file = join(fos, ".orch/state/requests/R7.json")
          mkdirSync(join(file, ".."), { recursive: true })
          const at = "2026-12-12T01:00:00Z"
          writeFileSync(
            file,
            JSON.stringify({
              id: "R7",
              number,
              repo: fos,
              title: q.title,
              body: readFileSync(q.bodyFile, "utf8"),
              state: "sent",
              reason: null,
              from: { repo: q.repo, run: q.run, terminal: null },
              to_run: "run_fos",
              created_at: at,
              updated_at: at,
              ack_notice_at: null,
              board: { to: "r7", from: null, pending: [] },
              history: [{ at, state: "sent", reason: null, run: q.run }],
              delivery_id: q.deliveryId,
              delivery_state: "delivered",
              response_version: 1,
            }),
          )
          return { number, error: null }
        },
      },
    })
    assert.equal(delivered, 0)

    // 2. 받는 fos-skills 메인: 받기, 원고, 사람 확인 전에는 카드가 없다
    const ports = cardPorts()
    const tick = async () => (await publicTick({ repo: fos, main: "run_fos", today: DATE, now: "2026-12-12T02:00:00Z", ports })).lines
    const first = await tick()
    assert.match(first.join("\n"), /KNOWLEDGE-PUBLIC-RECEIVED R7 .* 새 후보 3/)
    assert.equal(readRequestStrict(fos, 7)?.state, "accepted")
    assert.match(first.join("\n"), new RegExp(`KNOWLEDGE-PUBLIC-EXCLUDED \\S+ ${leak} 공개 검사: `))
    const key = Object.keys(readStore(fos).bundles)[0]
    assert.equal(readStore(fos).bundles[key].draft?.card, null, "확인 전에는 카드를 만들지 않는다")
    assert.equal(confirmDraft(fos, shortId(key), { by: "원고 확인 담당", note: "공식 문서 두 곳을 열어 값이 없음을 확인했다", version: 1 }, "2026-12-12T02:00:00Z").ok, true)
    await tick()
    assert.ok(readStore(fos).bundles[key].draft?.card, "확인 뒤 카드를 올린다")
    assert.equal(fake.pushes.length, 0, "승인 전에는 push 하지 않는다")

    // 3. 승인 → 두 주제를 담은 PR 하나
    ports.approve()
    await tick()
    const pub = readStore(fos).bundles[key].publish!
    assert.equal(pub.state, "open")
    assert.equal(Object.keys(gh.state.prs).length, 1)
    assert.deepEqual(
      Object.keys(fake.commits.get(pub.commit!)!.tree)
        .filter((p) => p.startsWith("docs/"))
        .sort(),
      ["docs/knowledge/public/codex-리뷰-설정.md", "docs/knowledge/public/배포-알림-설정.md"],
    )
    assert.notEqual(readRequestStrict(fos, 7)?.state, "done", "PR 이 열려 있는 동안 요청을 열어 둔다")

    // 4. 머지 → 후보별 결과가 정해져 한 번 회신
    fake.remote.main = pub.commit!
    Object.assign(gh.state.prs[String(pub.pr)], { state: "MERGED", mergeCommit: { oid: pub.commit } })
    const merged = await tick()
    assert.match(merged.join("\n"), /KNOWLEDGE-PUBLIC-REPLY R7 3/)
    await tick()
    const record = readRequestStrict(fos, 7)!
    assert.equal(record.state, "done")
    const url = "https://github.com/jon890/fos-skills/pull/1"
    assert.deepEqual(record.result?.merged_prs, [url])
    assert.equal(sent.filter((argv) => argv.join(" ").includes('"state":"done"') || argv.join(" ").includes("완료")).length <= 1, true)

    // 5. 보내는 쪽이 다음 아침에 회신을 읽는다
    bundleStep(sender, {
      now: new Date("2026-12-13T01:00:00Z"),
      out: () => {},
      warn: () => {},
      deps: { query: () => ({ ok: true, state: record.state, reason: record.reason, summary: record.result?.summary ?? null }) },
    })
    const status = (id: string) => /^상태: (.*)$/m.exec(readFileSync(join(sender, ".orch/knowledge", `${id}.md`), "utf8"))?.[1]
    assert.equal(status(review), `넘김: ${url}`)
    assert.equal(status(deploy), `넘김: ${url}`)
    assert.match(status(leak) ?? "", /^뺌: 공개 검사: /)

    // 6. 다른 저장소는 머지된 기본 브랜치 커밋만 검색한다. 열린 PR 의 다른 브랜치는 보지 않는다
    fake.remote["knowledge-public/other"] = fake.commit({ "docs/knowledge/public/미머지.md": fake.doc("x") }, [pub.commit!], "docs: 열린 PR")
    const found = searchPublic(other, "Codex 리뷰 설정", () => {})
    assert.equal(found.code, 0)
    assert.match(found.lines[0], new RegExp(`^KNOWLEDGE-PUBLIC-HIT docs/knowledge/public/codex-리뷰-설정\\.md 확인 2026-12-11 커밋 ${pub.commit!.slice(0, 12)} `))
    assert.deepEqual(searchPublic(other, "미머지", () => {}).lines, [`KNOWLEDGE-PUBLIC-NONE 미머지 커밋 ${pub.commit!.slice(0, 12)}`])
  })
})

test("추가 공개 묶음은 확인된 버전으로 고정하고 재전송에도 같은 공개 데이터를 쓴다", async () => {
  await world(async () => {
    const state = readKnowledgeState(sender)
    state.days[DATE] = { candidates: {}, approved: { card: "knowledge-" + DATE, version: 1 }, delivery: { id: "knowledge-public-" + DATE + "-1", number: 7 }, run: "first_run" }
    writeState(sender, state)
    const candidate = addCandidate(sender, { layer: "공개", topic: "공개 사용법", fact: "설정 메뉴를 연다", source: "https://example.com/guide 확인", kind: "새 사실", from: "코디네이터", date: DATE })
    assert.equal(bundleStep(sender, { now: NOW, mode: "explicit", out: () => {} }), 0)
    const key = DATE + "-2"
    const card = "knowledge-" + key
    const current = readKnowledgeState(sender)
    const day = current.days[key]
    assert.ok(day.snapshot)
    const html = join(sandbox, "preview.html")
    const content = readFileSync(join(sender, ".orch/previews", card, "bundle.md"), "utf8")
    writeFileSync(html, content)
    const hash = sha256(content)
    const version = updateApprovals(sender, (file, now) => {
      const next = applyAdd(
        file,
        { id: card, title: "지식 묶음", kind: "post", run: "run_a", terminal: null, preview: { path: html, sha256: hash }, item: null, step: null, then: null, real: null, command: null },
        now,
      )
      assert.ok("entry" in next)
      return { file: next.file, result: next.entry.version }
    })
    day.bindings = { [version]: { sha256: hash, snapshot: day.snapshot } }
    writeState(sender, current)
    const attempts: string[] = []
    for (const [run, code] of [
      ["run_a", 1],
      ["run_b", 0],
    ] as const) {
      assert.equal(
        await sendBundle(sender, {
          card,
          version,
          run,
          chat: true,
          now: NOW,
          out: () => {},
          warn: () => {},
          deps: {
            findMain: () => ({ kind: "main", run: "receiving_run", terminal: "t", alive: [] }),
            contextDir: () => fos,
            deliver: (q) => {
              assert.equal(q.run, "run_a")
              assert.equal(q.deliveryId, "knowledge-public-" + key + "-chat")
              attempts.push(readFileSync(q.bodyFile, "utf8"))
              return { number: code === 0 ? 8 : null, error: code === 0 ? null : "잠시 수신 불가" }
            },
          },
        }),
        code,
      )
    }
    assert.equal(attempts[0], attempts[1])
    const read = readPayload(attempts[1])
    assert.ok(read.ok)
    assert.equal(read.payload.bundle, key)
    assert.deepEqual(
      read.payload.candidates.map(({ id }) => id),
      [candidate.id],
    )
    assert.equal(readKnowledgeState(sender).days[DATE].delivery?.number, 7)
    assert.equal(readKnowledgeState(sender).days[key].delivery?.number, 8)
  })
})
