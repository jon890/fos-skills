// 공개 지식 카드를 올리다 끊긴 사이 사용자가 한 답을 잃지 않는지 실제 승인 파일로 본다.
// 카드 올리기, 거두기, 승인 쓰기와 거절 마무리(decline-check)는 실제 명령의 함수를 부른다. Orca 와 저장소 위치를 묻는 git 만 가짜가 답한다. 프로세스를 띄우지 않는다.
import "../../../tests/helpers/session-env.ts"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, test as nodeTest } from "node:test"
import { withGitExec } from "../../../../../modules/kit/git-exec.ts"
import { repoRunner } from "../../../tests/helpers/repo-git.ts"
import { boardApproval } from "../../board/board-approval.ts"
import { type Approval, applyAdd, applyCancel, applyExpire, applyPress, latest } from "../../core/approvals.ts"
import { candidatesHash, type PayloadCandidate, sha256 } from "../../core/knowledge-public.ts"
import { approvalsFile, readApprovals, updateApprovals } from "../board/approvals.ts"
import { type RunOptions, type RunResult, withRun, withRunAsync } from "../proc.ts"
import { cardId, confirmDraft, draftAll, portsOf, publicTick, type ReviewPorts, shortId } from "./knowledge-public-review.ts"
import { readStore, registerRequest, updateStore } from "./knowledge-public-store.ts"

const ORCA = "fake-orca"
const COORDINATOR = "term_main"
const ENV = ["ORCA", "ORCA_TERMINAL_HANDLE", "ORCH_DIR"] as const
let sandbox: string
let repo: string
let saved: Record<string, string | undefined>
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]))
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "kp-lock-")))
  repo = join(sandbox, "fos-skills")
  mkdirSync(join(repo, ".git"), { recursive: true })
  Object.assign(process.env, { ORCA, ORCA_TERMINAL_HANDLE: COORDINATOR })
  delete process.env.ORCH_DIR
})
afterEach(() => {
  for (const key of ENV) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  rmSync(sandbox, { recursive: true, force: true })
})

const answered = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })
const envelope = (result: unknown) => answered(JSON.stringify({ ok: true, result }))

// 메일함은 승인 파일의 누름 기록으로 만든다. 누름마다 신호가 하나씩 도착한 것과 같다
function messages(): unknown[] {
  return readApprovals(repo)
    .entries.filter((e) => e.press)
    .map((e) => ({
      id: `msg_${e.version}`,
      type: e.press!.action === "decline" ? "question" : "status",
      subject: `${{ approve: "APPROVED", revise: "REVISE", decline: "DECLINED" }[e.press!.action]} ${e.id} ${e.version}`,
      from_handle: "term_person",
      to_handle: `run:${e.run}`,
      payload: { source: "board-approval", action: e.press!.action, id: e.id, version: e.version, nonce: e.press!.nonce },
    }))
}

function runner(argv: string[], opts: RunOptions): RunResult {
  if (argv[0] !== ORCA) return repoRunner(argv, opts, () => ({ code: 127, stdout: "", stderr: "refused", timedOut: false }))
  if (argv.includes("run-current")) return envelope({ run: { id: "run_main" } })
  if (argv.includes("run-show")) return envelope({ run: { id: "run_main", coordinator_handle: COORDINATOR } })
  if (argv.includes("inbox")) return envelope({ messages: messages() })
  return envelope({ workers: [], scope: { source: "all" }, page: {} })
}

const test = (name: string, body: () => Promise<void>) =>
  nodeTest(name, () =>
    withGitExec(
      (args, opts) => runner(["git", ...args], { cwd: opts.cwd }),
      () => withRun(runner, () => withRunAsync(async (argv, opts) => runner(argv, opts), body)),
    ),
  )

const CANDIDATE: PayloadCandidate = {
  id: "a",
  layer: "공개",
  topic: "새 도구 설정",
  kind: "새 사실",
  fix: "",
  facts: [{ date: "2026-12-16", fact: "리뷰 설정은 저장소 Settings 의 Code review 메뉴에 있다", source: "https://example.com/docs/review 공식 문서" }],
}
type Answer = "approve" | "decline" | "revise" | "cancel"
type AddCard = ReviewPorts["addCard"]

// 원고 확인까지 마친 묶음. tick 은 상주 루프의 한 회차다. git 을 거절해 게시는 준비까지만 간다
function world() {
  const candidates = [CANDIDATE]
  const payload = {
    kind: "orch-knowledge-public",
    version: 1,
    bundle: "2026-12-16",
    deliveryId: "d1",
    source: { repo: join(sandbox, "notes"), run: "run_s" },
    candidates,
    hash: candidatesHash(candidates),
  } as const
  updateStore(repo, (s) => registerRequest(s, { number: 7, payload: { ...payload }, excluded: {} }))
  const key = Object.keys(readStore(repo).bundles)[0]
  const id = cardId(key)
  const context = { repo, main: "run_main", today: "2026-12-16", now: "2026-12-16T00:00:00Z" }
  const base = { ok: true as const, commit: "c".repeat(40), branch: "main", files: [] }
  draftAll(context, base, [])
  const confirm = () => confirmDraft(repo, shortId(key), { by: "원고 확인 담당", note: "공식 문서를 확인했다" }, "2026-12-16T01:00:00Z")
  confirm()
  // 실제 명령으로 카드를 올리는 기본 포트다. 미리보기 파일은 원고마다 내용이 다르다
  const add: AddCard = portsOf(context).addCard
  const preview: ReviewPorts["preview"] = ({ md, html }) => (writeFileSync(html, `<html><head><meta name="generator" content="content-preview"></head>${readFileSync(md, "utf8")}</html>`), null)
  const tick = async (over: Partial<ReviewPorts> = {}, log?: (line: string) => void) =>
    (await publicTick({ ...context, log, ports: { base: () => base, snapshot: () => null, preview, addCard: add, answer: () => ({ ok: true }), ...over } })).lines.filter(
      (l) => !l.includes("origin 원격 주소"),
    )
  const cards = () => readApprovals(repo).entries.filter((e) => e.id === id)
  const newest = () => latest(readApprovals(repo), id)
  const press = (action: Answer, note = "공개하지 않는다") => {
    const card = newest()
    if (card?.state !== "open") return null
    updateApprovals(repo, (file, now) => {
      const next =
        action === "cancel" ? applyCancel(file, id, note, now) : applyPress(file, { id, version: card.version, action, terminal: null, origin: "person", nonce: `n${card.version}`, note }, now)
      assert.ok("file" in next)
      return { file: next.file, result: null }
    })
    return card
  }
  // 누른 카드를 처리하지 않은 채 나흘이 지나 정리가 닫는다(기한 3일). 정리는 그 카드의 미리보기도 옮긴다
  const expire = () => {
    const closed = updateApprovals(repo, (file) => {
      const next = applyExpire(file, new Date(Date.now() + 4 * 86400000), 3)
      return { file: next.file, result: next.expired }
    })
    for (const card of closed) rmSync(dirname(card.preview!.path), { recursive: true, force: true })
    return closed.length
  }
  const tamper = () => writeFileSync(newest()!.preview!.path, "<html>바뀐 미리보기</html>")
  // 카드를 올린 직후 끊긴 회차. before 는 올리기 직전에 사용자가 한 일이다
  const cut =
    (before = () => {}): AddCard =>
    async (input) => {
      before()
      await add(input)
      throw new Error("끊김")
    }
  const states = () => cards().map((e: Approval) => e.state)
  return { key, id, tick, add, cards, newest, press, expire, tamper, cut, states, confirm, bundle: () => readStore(repo).bundles[key] }
}

// 어긋난 v1 을 새로 올릴 차례인 묶음
async function voided() {
  const t = world()
  await t.tick()
  t.tamper()
  await t.tick()
  assert.deepEqual(t.states(), ["open"])
  return t
}

const SAID = {
  decline: /KNOWLEDGE-PUBLIC-CLOSED \S+ v2 거절됨: 공개하지 않는다/,
  cancel: /KNOWLEDGE-PUBLIC-CLOSED \S+ v2 취소됨: 공개하지 않는다/,
  revise: /KNOWLEDGE-PUBLIC-REVISE \S+ 공개하지 않는다/,
}

for (const action of ["decline", "cancel", "revise"] as const) {
  test(`새 카드를 올린 직후 두 번 끊기고 그 사이 v2 에 ${action} 로 답해도 새 카드를 올리지 않고 답을 알린다`, async () => {
    const t = await voided()
    await t.tick({ addCard: t.cut() })
    const log = await t.tick({ addCard: t.cut(() => t.press(action)) })
    log.push(...(await t.tick()), ...(await t.tick()))
    assert.match(log.join("\n"), SAID[action])
    assert.deepEqual(t.states(), ["replaced", { decline: "declined", cancel: "cancelled", revise: "revise" }[action]])
  })
}

test("새 카드를 올리는 동안 거절하면 거절한 카드가 최신으로 남아 decline-check 로 끝낼 수 있다", async () => {
  const t = await voided()
  const log = await t.tick({ addCard: async (input) => (t.press("decline"), t.add(input)) })
  assert.match(log.join("\n"), /KNOWLEDGE-PUBLIC-CLOSED \S+ v1 거절됨/)
  const done = await boardApproval(["decline-check", t.id, "--version", "1", "--message-id", "msg_1", "--finish", "--repo", repo], { timeoutMs: 120_000 })
  assert.equal(done.code, 0, done.stderr)
  assert.equal(JSON.parse(done.stdout).handled, true)
  assert.deepEqual(t.states(), ["declined"])
})

test("원고의 첫 카드를 올린 직후 끊긴 사이 거절해도 답을 따른다", async () => {
  const t = world()
  await t.tick({ addCard: t.cut() })
  t.press("decline")
  assert.match((await t.tick()).join("\n"), /KNOWLEDGE-PUBLIC-CLOSED \S+ v1 거절됨: 공개하지 않는다/)
  assert.deepEqual(t.states(), ["declined"])
})

test("원고의 첫 카드를 올린 직후 끊긴 사이 승인하면 그 승인은 쓰지 않고 새 카드로 다시 받는다", async () => {
  const t = world()
  await t.tick({ addCard: t.cut() })
  t.press("approve")
  await t.tick()
  assert.equal(t.bundle().publish, null)
  assert.deepEqual(t.states(), ["approved", "open"])
  t.press("approve")
  await t.tick()
  assert.equal(t.bundle().publish?.state, "ready")
})

test("옛 코드가 두 번 끊겨 거절한 v2 뒤에 v3 를 남긴 저장소에서도 거절을 따르고 v3 를 거둔다", async () => {
  const t = await voided()
  await t.tick({ addCard: t.cut() })
  t.press("decline")
  // 옛 코드는 조건 없이 올렸다
  updateApprovals(repo, (file, now) => {
    const { version: _v, state: _s, createdAt: _c, closedAt: _d, press: _p, note: _n, reason: _r, ...input } = t.newest()!
    return { file: applyAdd(file, input, now).file, result: null }
  })
  const log = [...(await t.tick()), ...(await t.tick())]
  assert.match(log.join("\n"), SAID.decline)
  assert.equal(log.filter((l) => l.includes("CLOSED")).length, 1)
  assert.deepEqual(t.states(), ["replaced", "declined", "cancelled"])
})

test("새로 올릴 차례에 카드 기록이 지워졌으면 답을 알 수 없어 새 카드를 올리지 않는다", async () => {
  const t = await voided()
  updateApprovals(repo, (file) => ({ file: { ...file, entries: [] }, result: null }))
  assert.deepEqual(await t.tick(), [])
  assert.deepEqual(t.cards(), [])
})

// 승인 파일을 깨뜨리고 그 글을 돌려준다
function breakApprovals(cut = 10): { file: string; text: string; good: string } {
  const file = String(approvalsFile(repo))
  const good = readFileSync(file, "utf8")
  const text = good.slice(0, -cut)
  writeFileSync(file, text)
  return { file, text, good }
}

const BROKEN = /^KNOWLEDGE-PUBLIC-WAIT 승인 파일이 깨져 사용자의 답을 읽을 수 없다: (\S+) \((.+)\)\. 읽을 수 있을 때까지 .*다음: 파일 경로와 이유를 사용자에게 알린다\. 고칠지는 사용자가 정하고/

// 파일을 그대로 두고 까닭, 경로, 할 일을 한 번만 알린다
async function waitsOnce(t: ReturnType<typeof world>, { file, text }: { file: string; text: string }) {
  const log = [...(await t.tick()), ...(await t.tick()), ...(await t.tick())]
  assert.equal(log.length, 1, log.join("\n"))
  const [, path, reason] = BROKEN.exec(log[0]) ?? []
  assert.equal(path, file)
  assert.throws(() => readApprovals(repo), new Error(`${file}: ${reason}`))
  assert.equal(readFileSync(file, "utf8"), text)
  assert.deepEqual(
    readdirSync(dirname(file)).filter((name) => name.includes(".broken-")),
    [],
  )
}

test("첫 카드를 올린 직후 끊긴 사이 거절한 답은 승인 파일이 깨져도 잃지 않고, 고치면 그 답을 따른다", async () => {
  const t = world()
  await t.tick({ addCard: t.cut() })
  t.press("decline")
  const broken = breakApprovals()
  await waitsOnce(t, broken)
  writeFileSync(broken.file, broken.good)
  assert.match((await t.tick()).join("\n"), /KNOWLEDGE-PUBLIC-CLOSED \S+ v1 거절됨: 공개하지 않는다/)
  assert.deepEqual(t.states(), ["declined"])
  await waitsOnce(t, breakApprovals())
})

test("다른 세션이 승인받은 카드가 든 승인 파일이 깨지면 첫 카드를 올리지 않아 그 승인을 잃지 않는다", async () => {
  const t = world()
  updateApprovals(repo, (file, now) => {
    const preview = join(sandbox, "other.html")
    writeFileSync(preview, "<html></html>")
    const added = applyAdd(
      file,
      {
        id: "other",
        kind: "post",
        title: "다른 게시",
        run: "run_other",
        terminal: null,
        preview: { path: preview, sha256: sha256("<html></html>") },
        item: null,
        step: null,
        then: null,
        real: null,
        command: null,
        links: [],
      },
      now,
    )
    const pressed = applyPress(added.file, { id: "other", version: 1, action: "approve", terminal: null, origin: "person", nonce: "n1", note: "" }, now)
    assert.ok("file" in pressed)
    return { file: pressed.file, result: null }
  })
  const broken = breakApprovals()
  await waitsOnce(t, broken)
  writeFileSync(broken.file, broken.good)
  assert.match((await t.tick()).join("\n"), /^KNOWLEDGE-PUBLIC-CARD /m)
  assert.equal(latest(readApprovals(repo), "other")?.state, "approved")
})

test("이미 올린 카드가 있을 때도 승인 파일이 깨지면 이유를 한 번 알리고 기다린다", async () => {
  const t = world()
  await t.tick()
  await waitsOnce(t, breakApprovals())
})

test("새로 올릴 차례인 카드도 승인 파일이 깨지면 이유를 한 번 알리고 기다린다", async () => {
  await waitsOnce(await voided(), breakApprovals())
})

test("미리보기를 만드는 사이 승인 파일이 깨지면 카드를 올리지 않는다", async () => {
  const t = world()
  const file = String(approvalsFile(repo))
  mkdirSync(dirname(file), { recursive: true })
  const preview: ReviewPorts["preview"] = ({ html }) => (writeFileSync(html, "<html></html>"), writeFileSync(file, "{"), null)
  const log = await t.tick({ preview })
  assert.equal(log.length, 1, log.join("\n"))
  assert.match(log[0], /^KNOWLEDGE-PUBLIC-WAIT \S+ 카드를 올리지 못했다: /)
  await waitsOnce(t, { file, text: "{" })
})

test("카드를 올리는 명령이 도는 사이 승인 파일이 깨져도 파일을 옮기지 않고 다음 회차가 이유를 알린다", async () => {
  const t = await voided()
  let broken: ReturnType<typeof breakApprovals> | undefined
  const log = await t.tick({ addCard: (input) => ((broken = breakApprovals()), t.add(input)) })
  // 같은 회차의 승인 단계도 그 파일을 읽지 못해 오류를 낸다
  assert.match(log[0], /카드를 올리지 못했다: /)
  assert.doesNotMatch(log.join("\n"), /KNOWLEDGE-PUBLIC-CARD/)
  await waitsOnce(t, broken!)
})

test("승인 파일이 깨진 이유가 바뀌면 바뀐 이유를 다시 한 번 알린다", async () => {
  const t = world()
  await t.tick()
  t.press("approve")
  const file = String(approvalsFile(repo))
  const good = readFileSync(file, "utf8")
  const cutAt = good.indexOf('"press"')
  assert.ok(cutAt > 0)
  const text = good.slice(0, cutAt)
  writeFileSync(file, text)
  await waitsOnce(t, { file, text })
  // 괄호만 닫아 JSON 은 맞지만 카드의 칸이 빠졌다
  const closed = `${text.trimEnd().replace(/,$/, "")}}]}`
  assert.doesNotThrow(() => JSON.parse(closed))
  writeFileSync(file, closed)
  await waitsOnce(t, { file, text: closed })
  writeFileSync(file, good)
  await t.tick()
  assert.equal(t.bundle().publish?.state, "ready")
  assert.equal(readStore(repo).brokenApprovalsTold, undefined)
})

test("승인 파일이 멀쩡한데 카드를 읽지 못했으면 첫 카드도 올리지 않는다", async () => {
  const t = world()
  const fail = () => {
    throw new Error("상태 폴더를 옮기는 중이다")
  }
  assert.match((await t.tick({ card: fail, cards: fail })).join("\n"), /처리하다 오류가 났다: 상태 폴더를 옮기는 중이다/)
  assert.deepEqual(t.states(), [])
})

test("올린 카드의 기록이 지워졌으면 이유와 할 일을 한 번 남기고 새 카드를 올리지 않는다", async () => {
  const t = world()
  await t.tick()
  updateApprovals(repo, (file) => ({ file: { ...file, entries: [] }, result: null }))
  const log = await t.tick()
  assert.equal(log.length, 1, log.join("\n"))
  assert.match(log[0], /^KNOWLEDGE-PUBLIC-CLOSED \S+ v1 카드 기록이 없다\. .*다음: orch knowledge public --bundle \S+ --edit \S+ --file <본문 파일>.*--exclude a /)
  assert.deepEqual(await t.tick(), [])
  assert.deepEqual(t.cards(), [])
})

test("거절 이유를 알린 카드가 기한이 지나 지워져도 다시 알리지 않는다", async () => {
  const t = world()
  await t.tick()
  t.press("decline")
  assert.match((await t.tick()).join("\n"), /KNOWLEDGE-PUBLIC-CLOSED \S+ v1 거절됨/)
  updateApprovals(repo, (file) => ({ file: { ...file, entries: [] }, result: null }))
  assert.deepEqual(await t.tick(), [])
})

const LATE = /^KNOWLEDGE-PUBLIC-WAIT \S+ 승인한 지 오래되어 기한이 지났다\. 새 카드를 올린다$/

test("승인한 카드가 기한이 지나 닫히면 옛 승인으로 게시하지 않고, 사실대로 알린 뒤 같은 원고로 새 카드를 올린다", async () => {
  const t = world()
  await t.tick()
  t.press("approve")
  assert.equal(t.expire(), 1)
  const first = await t.tick()
  assert.equal(first.length, 1, first.join("\n"))
  assert.match(first[0], LATE)
  assert.match((await t.tick()).join("\n"), /^KNOWLEDGE-PUBLIC-CARD \S+ v2 원고 v1$/)
  assert.deepEqual(await t.tick(), [])
  assert.deepEqual(t.states(), ["cancelled", "open"])
  assert.equal(t.bundle().publish, null)
  t.press("approve")
  await t.tick()
  assert.equal(t.bundle().publish?.state, "ready")
  assert.deepEqual(t.states(), ["cancelled", "used"])
})

test("승인을 쓰지 못한 채 기한이 지나면 예정 게시를 되돌리고 새 카드로 다시 묻는다", async () => {
  const t = world()
  await t.tick()
  t.press("approve")
  await t.tick({ consume: async () => ({ ok: false, reason: "신호를 읽지 못함" }) })
  assert.equal(t.bundle().publish?.state, "reserved")
  t.expire()
  assert.match((await t.tick()).join("\n"), LATE)
  assert.equal(t.bundle().publish, null)
  await t.tick()
  assert.deepEqual(t.states(), ["cancelled", "open"])
})

test("새로 올린 카드의 승인도 기한이 지나면 또 올리지 않고 까닭과 할 일을 한 번 알린다", async () => {
  const t = world()
  await t.tick()
  t.press("approve")
  t.expire()
  await t.tick()
  await t.tick()
  t.press("approve")
  t.expire()
  const log = [...(await t.tick()), ...(await t.tick()), ...(await t.tick())]
  assert.equal(log.length, 1, log.join("\n"))
  assert.match(log[0], /^KNOWLEDGE-PUBLIC-CLOSED \S+ v2 승인한 지 오래되어 기한이 지났다\. 이 원고의 카드는 이미 한 번 새로 올렸다\. 새 카드를 올리지 않는다\. 다음: orch knowledge public /)
  assert.deepEqual(t.states(), ["cancelled", "cancelled"])
  assert.equal(t.bundle().publish, null)
})

test("고치기를 누른 카드가 기한이 지나 닫혀도 적은 의견을 고칠 의견으로 계속 알리고 새 카드를 올리지 않는다", async () => {
  const t = world()
  await t.tick()
  t.press("revise", "제목을 고친다")
  const before = await t.tick()
  assert.deepEqual(before, [`KNOWLEDGE-PUBLIC-REVISE ${t.id} 제목을 고친다`])
  assert.equal(t.expire(), 1)
  assert.deepEqual(await t.tick(), before)
  assert.deepEqual(await t.tick(), before)
  assert.deepEqual(t.states(), ["cancelled"])
})

test("이유가 expired 라고 적힌 직접 취소는 기한이 지난 카드로 보지 않는다", async () => {
  const t = world()
  await t.tick()
  t.press("cancel", "expired")
  const log = [...(await t.tick()), ...(await t.tick())]
  assert.equal(log.length, 1, log.join("\n"))
  assert.match(log[0], /^KNOWLEDGE-PUBLIC-CLOSED \S+ v1 취소됨: expired\. 새 카드를 올리지 않는다/)
  assert.deepEqual(t.states(), ["cancelled"])
})

test("새로 올릴 차례에 옛 카드를 승인하고 기한이 지나도 새 카드를 올린다", async () => {
  const t = await voided()
  t.press("approve")
  await t.tick({ addCard: async () => ({ error: "잠시 실패" }) })
  t.expire()
  assert.match((await t.tick()).join("\n"), /^KNOWLEDGE-PUBLIC-CARD \S+ v2 원고 v1$/)
  assert.deepEqual(t.states(), ["cancelled", "open"])
})

test("새로 올릴 차례에 고치기를 누르고 기한이 지나도 의견을 따르고 새 카드를 올리지 않는다", async () => {
  const t = await voided()
  t.press("revise", "제목을 고친다")
  t.expire()
  assert.deepEqual(await t.tick(), [`KNOWLEDGE-PUBLIC-REVISE ${t.id} 제목을 고친다`])
  assert.deepEqual(t.states(), ["cancelled"])
})

test("기한이 지난 카드 대신 새 카드를 올린 직후 끊긴 사이 거절해도 그 답을 따른다", async () => {
  const t = world()
  await t.tick()
  t.press("approve")
  t.expire()
  await t.tick()
  await t.tick({ addCard: t.cut() })
  t.press("decline")
  assert.match((await t.tick()).join("\n"), SAID.decline)
  assert.deepEqual(t.states(), ["cancelled", "declined"])
})

test("기한이 지난 승인을 취소로 알리고 멈춘 옛 기록도 새 카드로 다시 묻는다", async () => {
  const t = world()
  await t.tick()
  t.press("approve")
  t.expire()
  updateStore(repo, (s) => void Object.assign(s.bundles[t.key].draft!, { told: "1 cancelled" }))
  assert.match((await t.tick()).join("\n"), LATE)
  await t.tick()
  assert.deepEqual(t.states(), ["cancelled", "open"])
})

// 기한이 지난 승인 대신 루프가 v2 를 올렸고, 코디네이터가 그 카드를 v3 로 다시 올렸다
async function addedAgain(change: { title?: string; html?: string } = {}) {
  const t = world()
  await t.tick()
  t.press("approve")
  t.expire()
  await t.tick()
  await t.tick()
  const v2 = t.newest()!
  let preview = v2.preview!.path
  if (change.html) {
    preview = join(dirname(preview), "again.html")
    writeFileSync(preview, change.html)
  }
  assert.deepEqual(await t.add({ id: t.id, title: change.title ?? v2.title, preview, then: "" }), { version: 3 })
  return t
}

test("새로 올린 카드를 같은 내용으로 한 번 더 올려도 사용자의 승인을 쓴다", async () => {
  const t = await addedAgain()
  assert.deepEqual(await t.tick(), [], "열린 카드를 두고 새 카드를 올리지 않는다고 알리지 않는다")
  t.press("approve")
  await t.tick()
  assert.equal(t.bundle().publish?.state, "ready")
  assert.deepEqual(t.states(), ["cancelled", "replaced", "used"])
})

test("같은 내용으로 다시 올린 카드를 회차가 보기 전에 승인해도 그 승인을 쓴다", async () => {
  const t = await addedAgain()
  t.press("approve")
  await t.tick()
  assert.equal(t.bundle().publish?.state, "ready")
})

test("같은 내용으로 다시 올린 카드를 거절하면 그 답을 따른다", async () => {
  const t = await addedAgain()
  await t.tick()
  t.press("decline")
  assert.match((await t.tick()).join("\n"), /^KNOWLEDGE-PUBLIC-CLOSED \S+ v3 거절됨: 공개하지 않는다/)
  assert.equal(t.bundle().publish, null)
})

const OTHER = '<html><head><meta name="generator" content="content-preview"></head>다른 내용</html>'
for (const [what, change] of [
  ["미리보기", { html: OTHER }],
  ["제목", { title: "공개 지식 게시 다른 원고 v9" }],
] as const) {
  test(`${what}가 다르게 다시 올린 카드의 승인은 쓰지 않는다`, async () => {
    const t = await addedAgain(change)
    t.press("approve")
    const log = [...(await t.tick()), ...(await t.tick())]
    assert.equal(log.length, 1, log.join("\n"))
    assert.match(log[0], /^KNOWLEDGE-PUBLIC-CLOSED \S+ v3 카드 버전이 원고와 다르다/)
    assert.equal(t.bundle().publish, null)
    assert.equal(t.newest()!.state, "approved")
  })
}

test("같은 내용으로 다시 올린 카드의 미리보기 파일이 바뀌었으면 승인을 쓰지 않는다", async () => {
  const t = await addedAgain()
  t.press("approve")
  t.tamper()
  assert.match((await t.tick()).join("\n"), /^KNOWLEDGE-PUBLIC-CLOSED \S+ v3 /)
  assert.equal(t.bundle().publish, null)
})

test("옛 버전이 할 일을 알린 원고도 새 카드로 바꾸다 카드 기록이 지워지면 까닭을 한 번 알린다", async () => {
  const t = world()
  await t.tick()
  t.press("approve")
  t.expire()
  updateStore(repo, (s) => void Object.assign(s.bundles[t.key].draft!, { told: "1 cancelled" }))
  assert.match((await t.tick()).join("\n"), LATE)
  updateApprovals(repo, (file) => ({ file: { ...file, entries: [] }, result: null }))
  const log = [...(await t.tick()), ...(await t.tick()), ...(await t.tick()), ...(await t.tick())]
  assert.equal(log.length, 1, log.join("\n"))
  assert.match(log[0], /^KNOWLEDGE-PUBLIC-CLOSED \S+ v1 카드 기록이 없다\. /)
})

// 씨앗이 같으면 순서도 같다(mulberry32)
function random(seed: number) {
  let a = seed
  return (n: number) => {
    a = (a + 0x6d2b79f5) | 0
    let x = Math.imul(a ^ (a >>> 15), 1 | a)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) % n
  }
}

// 더 많이 돌리려면 KP_LOCK_ROUNDS 를 준다
const ROUNDS = Number(process.env.KP_LOCK_ROUNDS ?? 60)
test(`답, 끊김, 바뀐 미리보기, 지난 기한을 섞은 무작위 순서 ${ROUNDS}개에서 승인하지 않은 원고는 게시 준비까지 가지 않고 답한 원고의 카드는 다시 올라오지 않는다`, async () => {
  const seen = { ready: 0, refused: 0, cuts: 0, edits: 0, expired: 0, steps: 0 }
  for (let seed = 1; seed <= ROUNDS; seed++) {
    repo = join(sandbox, `r${seed}`, "fos-skills")
    mkdirSync(join(repo, ".git"), { recursive: true })
    const pick = random(seed)
    const t = world()
    // 사용자가 승인한 미리보기와, 답한 카드가 보인 원고 버전
    const approved = new Set<string>()
    let stopped: { draft: number; version: number; action: Answer } | null = null
    const log: string[] = []
    const act = () => {
      const action = (["approve", "approve", "decline", "cancel", "revise"] as const)[pick(5)]
      const card = t.press(action, `답 ${seed}`)
      if (!card) return
      if (action === "approve") approved.add(card.preview!.sha256)
      else stopped = { draft: Number(/ v(\d+)$/.exec(card.title)![1]), version: card.version, action }
    }
    const maybe = (n: number, work: () => void) => {
      if (pick(n) === 0) work()
    }
    const boom = () => {
      seen.cuts += 1
      throw new Error("끊김")
    }
    for (let step = 0; step < 14 && t.bundle().publish?.state !== "ready"; step++) {
      seen.steps += 1
      maybe(3, act)
      maybe(5, () => void (seen.expired += t.expire()))
      maybe(3, () => void (t.newest()?.state !== "cancelled" && t.newest() && t.tamper()))
      maybe(9, () => {
        const file = t.bundle().draft!.files[0]
        if (confirmDraft(repo, shortId(t.key), { edit: file.path, text: file.text.replace(/메뉴\S*에 있다/, `메뉴${"가나다라마바사아자차카타파하"[step]}에 있다`) }, "").ok) seen.edits += 1
      })
      const over: Partial<ReviewPorts> = {
        addCard: async (input) => {
          maybe(3, act)
          maybe(6, boom)
          const got = await t.add(input)
          maybe(4, act)
          maybe(2, boom)
          return got
        },
        consume: async (id, version) => {
          maybe(4, boom)
          const done = await boardApproval(["check", id, "--version", String(version), "--repo", repo], { timeoutMs: 120_000 })
          maybe(3, boom)
          return done.code === 0 ? { ok: true } : { ok: false, reason: done.stdout }
        },
      }
      const line = (text: string) => {
        maybe(12, boom)
        log.push(text)
      }
      await t.tick(over, line).catch((e: Error) => assert.equal(e.message, "끊김"))
      if (t.bundle().draft?.review === null) t.confirm()
      const now = t.bundle()
      if (now.publish?.state === "ready") {
        seen.ready += 1
        const card = t.newest()!
        const html = readFileSync(card.preview!.path, "utf8")
        assert.ok(approved.has(sha256(html)), `씨앗 ${seed}: 승인한 미리보기가 아니다`)
        assert.ok(
          now.draft!.files.every((f) => html.includes(f.text.trimEnd())),
          `씨앗 ${seed}: 승인한 원고가 아니다`,
        )
        assert.equal(now.publish.hash, now.draft!.hash)
      }
      const stop = stopped as { draft: number; version: number } | null
      if (stop && now.draft?.version === stop.draft) {
        assert.equal(t.newest()!.version, stop.version, `씨앗 ${seed}: 답한 원고의 카드가 다시 올라왔다`)
        assert.notEqual(now.publish?.state, "ready", `씨앗 ${seed}: 답한 원고를 게시한다`)
      }
    }
    const stop = stopped as { draft: number; version: number; action: Answer } | null
    if (stop && t.bundle().draft?.version === stop.draft && t.bundle().draft?.hash) {
      // 끊기지 않는 회차가 오면 답이 로그에 있다
      seen.refused += 1
      log.push(...(await t.tick()))
      assert.match(log.join("\n"), stop.action === "revise" ? new RegExp(`REVISE \\S+ 답 ${seed}`) : new RegExp(`CLOSED \\S+ v${stop.version} \\S+ 답 ${seed}`), `씨앗 ${seed}: 답이 로그에 없다`)
    }
  }
  assert.ok(seen.ready > 0 && seen.refused > 0 && seen.cuts > 0 && seen.edits > 0 && seen.expired > 0, JSON.stringify(seen))
  if (process.env.KP_LOCK_ROUNDS) console.log(JSON.stringify(seen))
})

// ── 기본 포트 ──

test("기본 포트는 누르지 않은 카드의 승인을 쓰지 못하고, 거두지 못한 카드를 거뒀다고 하지 않는다", async () => {
  const t = world()
  await t.tick()
  const real = portsOf({ repo, main: "run_main", today: "2026-12-16", now: "2026-12-16T00:00:00Z" })
  assert.deepEqual(await real.consume(t.id, 1), { ok: false, reason: `${t.id} 아직 누르지 않음` })
  assert.deepEqual(t.states(), ["open"])
  assert.equal(await real.cancel(t.id, "앞 카드에 이미 답했다"), null)
  assert.deepEqual(t.states(), ["cancelled"])
  assert.match((await real.cancel(t.id, "앞 카드에 이미 답했다")) ?? "", /\S/)
})

test("기본 포트는 다른 id 의 카드를 이 묶음의 카드로 주지 않는다", async () => {
  const t = world()
  await t.tick()
  const real = portsOf({ repo, main: "run_main", today: "2026-12-16", now: "2026-12-16T00:00:00Z" })
  assert.deepEqual(real.cards!("다른-카드"), [])
  assert.equal(real.cards!(t.id).length, 1)
})

test("기본 포트는 요청에 답을 남기지 못하면 남겼다고 하지 않는다", async () => {
  const real = portsOf({ repo, main: "run_main", today: "2026-12-16", now: "2026-12-16T00:00:00Z" })
  const missing = real.answer(7, "hold", "허용 목록이 없다")
  assert.equal(missing.ok, false)
  assert.match(missing.line ?? "", /\S/)
  const at = "2026-12-16T00:00:00Z"
  const file = join(repo, ".orch/state/requests/R7.json")
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(
    file,
    JSON.stringify({
      id: "R7",
      number: 7,
      repo,
      title: "지식 묶음",
      body: "b",
      state: "sent",
      reason: null,
      from: { repo: join(sandbox, "notes"), run: "run_s", terminal: null },
      to_run: "run_main",
      created_at: at,
      updated_at: at,
      ack_notice_at: null,
      board: { to: "r7", from: null, pending: [] },
      history: [{ at, state: "sent", reason: null, run: "run_s" }],
      delivery_id: "knowledge-public-2026-12-16-1",
      delivery_state: "delivered",
      response_version: 1,
    }),
  )
  assert.deepEqual(real.answer(7, "hold", "허용 목록이 없다"), { ok: true })
  assert.equal(JSON.parse(readFileSync(file, "utf8")).state, "held")
})

test("기본 포트는 미리보기 생성기가 실패하면 까닭을 돌려준다", async () => {
  const real = portsOf({ repo, main: "run_main", today: "2026-12-16", now: "2026-12-16T00:00:00Z" })
  const input = { md: join(sandbox, "a.md"), html: join(sandbox, "a.html"), title: "공개 지식 문서" }
  assert.equal(real.preview(input), "미리보기를 만들지 못했다: refused")
  const seen: string[][] = []
  assert.equal(
    withRun(
      (argv) => (seen.push(argv), answered("")),
      () => real.preview(input),
    ),
    null,
  )
  assert.equal(seen.length, 1)
  assert.equal(seen[0][seen[0].indexOf("--out") + 1], input.html)
})

test("승인 파일을 읽지 못하면 묶음마다 오류를 알리고 카드를 올리지 않는다", async () => {
  const t = world()
  mkdirSync(String(approvalsFile(repo)), { recursive: true })
  assert.match((await t.tick()).join("\n"), /^KNOWLEDGE-PUBLIC-WAIT \S+ 처리하다 오류가 났다: /)
  assert.equal(t.bundle().draft!.card, null)
})
