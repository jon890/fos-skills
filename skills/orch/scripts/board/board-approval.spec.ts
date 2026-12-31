// orch board approval(add, list, cancel, check)을 board-approval.ts 와 진입점(bin/orch.ts)의 main 으로 본다. 프로세스를 띄우지 않는다.
// Orca 는 규칙 표로 답하는 메모리 가짜(orca 실행기)이고, 저장소 위치를 묻는 git 은 repo-git.ts 가 답한다.
// 신호 조회 중의 경쟁(다른 세션이 다시 올리거나 미리보기를 고침)은 가짜 Orca 가 inbox 에 답하기 전에 그 변경을 직접 일으켜 본다.

import { readPreview } from "../lib/board-queries/preview/read.ts"
import { splitNext } from "../lib/help/next.ts"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { main as generate } from "../../../../export-only-skills/content-preview/scripts/github-preview/generate.ts"
import { useIo } from "../../../../export-only-skills/content-preview/scripts/io.ts"
import { matchRule } from "../../../../modules/testkit/fake-bin.ts"
import type { FakeRule } from "../../../../modules/testkit/fake-bin.ts"
import { main as entry } from "../../bin/orch.ts"
import { freshReference, startScript } from "../../tests/helpers/entry-start.ts"
import { fakeWaits } from "../../tests/helpers/fake-waits.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { FOLDER_MARK } from "../lib/work-folder.ts"
import { linkedWorktree, repoGit } from "../../tests/helpers/repo-git.ts"
import { applyAdd, applyPress } from "../core/approvals.ts"
import type { AddInput, ApprovalFile } from "../core/approvals.ts"
import { FOLDER_DAYS, PREVIEW_GRACE_MS, previewCandidates } from "../lib/cleanup/folder-retention.ts"
import { BODY_COPY_MAX_BYTES, BODY_COPY_MAX_FILES, checkSelfWorkerRetrying, previewSha, updateApprovals } from "../lib/board/approvals.ts"
import type { SelfCheck } from "../lib/board/approvals.ts"
import { sha256 } from "../core/knowledge-public.ts"
import type { KnowledgeState } from "../lib/records/knowledge-state.schema.ts"
import type { RunOptions, RunResult, Runner } from "../lib/proc.ts"
import { main as approval } from "./board-approval.ts"
import { boardWriteSeam } from "../lib/board/board-file.ts"
import { APPROVAL_CHECK } from "../lib/help/board.ts"
import { shSplit } from "../lib/py.ts"
import { readBoard, transact } from "../../../../modules/work-board/store.ts"
const SCRIPTS = fileURLToPath(new URL("..", import.meta.url))
const generator = fileURLToPath(new URL("../../../../export-only-skills/content-preview/scripts/github-preview/generate.ts", import.meta.url))
// content-preview 생성기가 head 에 넣는 표지를 가진 최소 HTML. post 카드는 이 표지가 있어야 올라간다
const marked = (body: string) => `<!DOCTYPE html><html><head><meta name="generator" content="content-preview"></head><body>${body}</body></html>`
const envelope = (result: unknown) => JSON.stringify({ ok: true, result })
const workers = (handles: string[] = []) => envelope({ workers: handles.map((agentTerminalHandle) => ({ agentTerminalHandle, dispatchId: "d" })), scope: { source: "all" }, page: {} })
// 가짜 Orca 의 실행 파일 이름. ORCA 환경 변수로 주면 lib/orca.ts 가 이 이름으로 부르고, 실행기가 받아 규칙 표로 답한다
const ORCA = "fake-orca"
const answer = (rule: FakeRule | undefined): RunResult => ({ code: rule?.code ?? 0, stdout: rule?.stdout ?? "", stderr: rule?.stderr ?? "", timedOut: rule?.code === 124 })

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "approval-")))
  mkdirSync(join(root, ".git"))
  // 기본 미리보기는 previews 폴더 안이라 check가 받은 경로를 검사한다.
  const preview = join(root, ".orch/previews/demo/preview.html")
  mkdirSync(join(root, ".orch/previews/demo"), { recursive: true })
  writeFileSync(preview, marked("<p>확인</p>"))
  freshReference(join(root, ".orch"))
  // 가짜 Orca: 규칙은 modules/testkit/fake-bin.ts 와 같은 뜻이다(args 가 모두 든 첫 규칙). inbox 나 worker-list 를 받으면 before 를 먼저 부른다
  let rules: FakeRule[] = [{ stdout: workers() }]
  let beforeInbox: (() => void) | null = null
  let beforeWorkers: (() => void) | null = null
  const calls: string[][] = []
  const fake = {
    calls: () => calls,
    setRules: (next: FakeRule[]) => {
      rules = next
    },
    onInbox: (action: () => void) => {
      beforeInbox = action
    },
    onWorkerList: (action: () => void) => {
      beforeWorkers = action
    },
  }
  const runner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
    if (argv.includes("ls-files")) return answer({ stdout: "" })
    if (argv[0] !== ORCA) return repoGit(refuse)(argv, opts)
    const args = argv.slice(1)
    calls.push(args)
    if (beforeInbox && args.includes("inbox")) beforeInbox()
    if (beforeWorkers && args.includes("worker-list")) beforeWorkers()
    return answer(matchRule(rules, args))
  }
  const env = { ORCH_DIR: join(root, ".orch"), ORCA, ORCA_TERMINAL_HANDLE: "term_c", ORCH_SCRIPTS_DIR: SCRIPTS }
  const file = join(root, ".orch/state/approvals.json")
  const read = () => JSON.parse(readFileSync(file, "utf8")) as ApprovalFile
  const write = (value: ApprovalFile) => writeFileSync(file, JSON.stringify(value))
  async function call(action: () => Promise<number>, extra: Record<string, string | undefined>) {
    const result = await inProcess(action, { cwd: root, env: { ...env, ...extra }, runner })
    assert.deepEqual(result.spawned, [])
    return { code: result.code, out: result.stdout.trim(), err: result.stderr.trim() }
  }
  // board-approval.ts 의 main 을 부른다
  const run = (args: string[], extra: Record<string, string | undefined> = {}, repo = root) => call(() => approval([...args, "--repo", repo]), extra)
  // 진입점(bin/orch.ts)의 main 으로 `orch <args>` 를 부른다. 진입점이 고른 스크립트의 main 을 이 프로세스에서 부른다
  // 진입점 호출은 한 줄에 둔다. check-subcommand-tests.ts 가 한 줄 화살표 도우미를 부르는 곳의 인자를 따라가 하위 명령 확인으로 센다
  const orch = (args: string[]) => call(() => entry([...args, "--repo", root], startScript), {})
  const add = (id = "demo", kind = "post", extra: string[] = []) => run(["add", id, "--title", "제목", "--kind", kind, "--preview", preview, "--run", "R", ...extra])
  function approve() {
    const data = read()
    const entry = data.entries.at(-1)!
    entry.state = "approved"
    entry.closedAt = new Date().toISOString()
    entry.press = { action: "approve", terminal: "term_p", origin: "human", at: entry.closedAt, nonce: "n" }
    write(data)
    const payload = { source: "board-approval", action: "approve", id: entry.id, version: entry.version, nonce: "n" }
    fake.setRules([{ args: ["inbox"], stdout: envelope({ messages: [{ from_handle: "term_sender", payload }] }) }, { stdout: workers() }])
    return payload
  }
  // 이 저장소 루프에 등록된 Run
  function register(id: string, terminal: string) {
    mkdirSync(join(root, ".orch/state/loop-runs"), { recursive: true })
    writeFileSync(join(root, `.orch/state/loop-runs/${id}.json`), JSON.stringify({ run: id, coordinator_terminal: terminal, registered_at: new Date().toISOString() }))
  }
  // run_a 를 term_old 가 맡고, terminals 만 연결돼 있고, 나머지 조회는 실패하는 Orca
  const unbound = (terminals: string[]): FakeRule[] => [
    { args: ["run-current"], stdout: envelope({ run: null }) },
    { args: ["run-list"], stdout: envelope({ runs: [{ id: "run_a", coordinator_handle: "term_old" }] }) },
    { args: ["run-show"], stdout: envelope({ run: { id: "run_a", coordinator_handle: "term_old" } }) },
    { args: ["terminal", "list"], stdout: envelope({ terminals: terminals.map((handle) => ({ handle, agentIdentity: "claude", connected: true })) }) },
    { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "consumer_fenced" } }) },
  ]
  async function compare(id = "demo", version = 1) {
    const result = await call(
      async () => {
        process.stdout.write(JSON.stringify(readPreview(root, id, version)))
        return 0
      },
      { ORCH_DIR: undefined },
    )
    return JSON.parse(result.out) as ReturnType<typeof readPreview>
  }
  return { root, preview, env, file, fake, read, write, run, orch, add, approve, register, unbound, compare, clean: () => rmSync(root, { recursive: true, force: true }) }
}

test("spec.md 를 --then 없이 spec 카드로 올리면 승인 뒤 할 일을 채우고, 준 값과 다른 미리보기는 그대로 둔다", async () => {
  const f = fixture()
  const spec = join(f.root, "docs/features/demo/spec.md")
  mkdirSync(join(f.root, "docs/features/demo"), { recursive: true })
  writeFileSync(spec, "# 데모\n")
  const add = (id: string, preview: string, extra: string[] = []) => f.run(["add", id, "--title", "제목", "--kind", "spec", "--preview", preview, "--run", "R", ...extra])
  assert.equal((await add("filled", spec)).code, 0)
  assert.equal((await add("given", spec, ["--then", "직접 적은 일"])).code, 0)
  assert.equal((await add("html", f.preview)).code, 0)
  const then = Object.fromEntries(f.read().entries.map((entry) => [entry.id, entry.then]))
  assert.ok(then.filled?.startsWith(`${spec} 제목 아래에 \`확인: YYYY-MM-DD\``), then.filled ?? "")
  assert.equal(then.given, "직접 적은 일")
  assert.equal(then.html, null)
})
test("함께 쓰는 보드의 저장소가 어느 폴더를 쓸지 정하지 못하면 카드가 없다고 하지 않고, 자기 저장소에 새 승인 파일을 만들지 않는다", async () => {
  const f = fixture()
  const board = realpathSync(mkdtempSync(join(tmpdir(), "approval-blocked-")))
  try {
    mkdirSync(join(board, ".git"))
    writeFileSync(join(f.root, ".orch/config.json"), JSON.stringify({ finish: { board: join(board, ".orch/board.json") } }))
    const here = { ORCH_DIR: undefined }
    const add = (id: string) => f.run(["add", id, "--title", "제목", "--kind", "post", "--preview", f.preview, "--run", "R"], here)
    assert.equal((await add("one")).code, 0)
    const boardFile = join(board, ".orch/state/approvals.json")
    const before = readFileSync(boardFile, "utf8")
    mkdirSync(join(board, ".foreman"))
    writeFileSync(join(board, ".foreman/board.json"), "{}")
    for (const call of [() => f.run(["list"], here), () => f.run(["check", "one"], here), () => add("two"), () => f.run(["cancel", "one"], here)]) {
      const done = await call().catch((error: Error) => ({ code: 1, out: "", err: error.message }))
      assert.equal(done.code, 1)
      assert.match(done.out + done.err, /STATE-FOLDER .*정할 수 없다/)
    }
    assert.equal(readFileSync(boardFile, "utf8"), before)
    assert.equal(existsSync(f.file), false, "자기 저장소에 승인 파일이 생기지 않는다")
    rmSync(join(board, ".foreman"), { recursive: true })
    assert.match((await f.run(["list"], here)).out, /APPROVAL one post/)
  } finally {
    f.clean()
    rmSync(board, { recursive: true, force: true })
  }
})
test("finish.board 가 다른 루트의 보드를 가리키면 승인 카드를 그 루트의 승인 파일에 올리고 거두고 조회한다", async () => {
  const f = fixture()
  const board = realpathSync(mkdtempSync(join(tmpdir(), "approval-board-")))
  try {
    mkdirSync(join(board, ".git"))
    const stray = join(f.root, ".orch/state/approvals.json")
    const boardFile = join(board, ".orch/state/approvals.json")
    const setBoard = (path: string) => writeFileSync(join(f.root, ".orch/config.json"), JSON.stringify({ finish: { board: path } }))
    // ORCH_DIR 을 지워 저장소 기본 루트(<주 checkout>/.orch)로 찾게 한다
    const here = { ORCH_DIR: undefined }
    // 보드 위치가 <루트>/.orch/board.json 꼴이 아니면 어느 루트인지 알 수 없어 저장소 자신의 승인 파일을 쓴다
    setBoard(join(board, "custom/board.json"))
    assert.match((await f.add("plain", "post", [])).out, /^APPROVAL-ADD plain post 1/)
    assert.equal(existsSync(stray), true)
    assert.equal(existsSync(boardFile), false)
    rmSync(stray)
    setBoard(join(board, ".orch/board.json"))
    const add = await f.run(["add", "demo", "--title", "제목", "--kind", "post", "--preview", f.preview, "--run", "R"], here)
    assert.equal(add.code, 0, add.err)
    assert.match(add.out, /^APPROVAL-ADD demo post 1/)
    assert.equal(existsSync(stray), false, "저장소 쪽 승인 파일에는 카드가 생기지 않는다")
    assert.deepEqual(
      JSON.parse(readFileSync(boardFile, "utf8")).entries.map((e: { id: string }) => e.id),
      ["demo"],
    )
    // 보드 루트를 쓰는 저장소의 지식 카드 id 에는 저장소 구분이 붙는다. 옛 꼴로 올리면 올바른 id 를 알리고 사용법 오류로 끝난다
    const plainKnowledge = await f.run(["add", "knowledge-2026-12-12", "--title", "제목", "--kind", "post", "--preview", f.preview, "--run", "R"], here)
    assert.equal(plainKnowledge.code, 2)
    assert.match(plainKnowledge.err, /이 저장소의 지식 카드 id 는 knowledge-[0-9a-f]{8}-2026-12-12 다/)
    const listed = await f.run(["list"], here)
    assert.match(listed.out, /APPROVAL demo post/)
    // 보드 루트에서 같은 카드를 보고 거둔다(보드창이 읽는 파일과 같다)
    const cancelled = await f.run(["cancel", "demo"], here)
    assert.equal(cancelled.out, "APPROVAL-CANCEL demo")
    assert.equal(JSON.parse(readFileSync(boardFile, "utf8")).entries[0].state, "cancelled")
  } finally {
    rmSync(board, { recursive: true, force: true })
    f.clean()
  }
})
test("지식 카드의 최신 확인본만 등록하고 같은 버전을 유지하며, 승인은 보내기만 쓴다", async () => {
  const f = fixture()
  try {
    const key = "2026-12-12-2"
    const id = `knowledge-${key}`
    const file = join(f.root, ".orch/state/knowledge.json")
    const readState = (): KnowledgeState => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { days: {}, syncedOn: null })
    const prepare = (markdown: string, candidates: Record<string, number>) => {
      const state = readState()
      state.days[key] ??= { candidates, approved: null, delivery: null, run: null }
      state.days[key].snapshot = { hash: sha256(markdown), candidates }
      mkdirSync(join(f.root, ".orch/state"), { recursive: true })
      writeFileSync(file, JSON.stringify(state))
    }
    const render = (body: string) => writeFileSync(f.preview, marked(`<script type="text/markdown" id="src">${body}</script>`))
    const candidate = (kind: string) => {
      mkdirSync(join(f.root, ".orch/knowledge"), { recursive: true })
      writeFileSync(join(f.root, ".orch/knowledge/a.md"), `---\n종류: ${kind}\n층: team\n주제: 주제\n상태: 후보\n---\n- 2026-12-12 | 사실 | 실측 | 코디네이터\n`)
    }
    candidate("새 사실")
    prepare("첫 사실", { a: 1 })
    render("첫 사실")
    assert.match((await f.add(id)).out, / 1$/)
    assert.match((await f.add(id)).out, / 1 kept$/)
    prepare("새 사실", { a: 2 })
    assert.equal((await f.add(id, "post", ["--replace"])).code, 1)
    render("새 사실")
    assert.match((await f.add(id, "post", ["--replace"])).out, / 2 replaced$/)
    const bindings = readState().days[key].bindings!
    assert.deepEqual(bindings[1].snapshot.candidates, { a: 1 })
    assert.deepEqual(bindings[2].snapshot.candidates, { a: 2 })
    f.approve()
    assert.equal((await f.add(id, "post", ["--replace"])).code, 1)
    // 승인을 직접 확인하면 쓰지 않고 보내기 명령을 안내한다
    const direct = await f.run(["check", id, "--version", "2"])
    assert.equal(direct.code, 1)
    assert.match(direct.out, new RegExp(`^APPROVAL-REJECT ${id} 지식 묶음은 보내기 명령이 확인함\\. 다음: .*orch knowledge send --card ${id}`))
    assert.equal(f.read().entries.at(-1)!.state, "approved")
    assert.equal((await f.run(["check", id, "--version", "2", "--peek"])).out, `APPROVAL-OK ${id}`)
    // 저장소 문서 후보뿐이면 보낼 것이 없으므로 막지 않는다
    candidate("저장소 문서")
    const approved = readFileSync(join(f.root, ".orch/state/approvals.json"), "utf8")
    assert.equal((await f.run(["check", id, "--version", "2"])).out, `APPROVAL-OK ${id}`)
    writeFileSync(join(f.root, ".orch/state/approvals.json"), approved)
    candidate("새 사실")
    // 보내기는 확인본을 먼저 적고 부르므로 쓴다
    const state = readState()
    state.days[key].pending = { version: 2, binding: state.days[key].bindings![2] }
    writeFileSync(file, JSON.stringify(state))
    assert.equal((await f.run(["check", id, "--version", "2"])).out, `APPROVAL-OK ${id}`)
    assert.equal(f.read().entries.at(-1)!.state, "used")
  } finally {
    f.clean()
  }
})

test("거절은 전체 이력에만 남고 게시 확인은 외부 조회 전에 막힌다", async () => {
  const f = fixture()
  try {
    assert.equal((await f.add()).code, 0)
    const declined = applyPress(f.read(), { id: "demo", version: 1, action: "decline", origin: "person", terminal: "term_p", nonce: "n", note: null }, new Date())
    assert.ok("entry" in declined)
    f.write(declined.file)
    assert.equal((await f.run(["list"])).out, "")
    assert.match((await f.run(["list", "--full"])).out, /declined v1/)
    rmSync(f.preview)
    const calls = f.fake.calls().length
    assert.deepEqual(await f.run(["check", "demo", "--version", "1"]), {
      code: 1,
      out: "APPROVAL-REJECT demo 보내지 않음. 다음: 게시하지 않는다. 마무리는 orch board approval decline-check demo --help",
      err: "",
    })
    assert.ok(
      !f.fake
        .calls()
        .slice(calls)
        .some((args) => args.includes("inbox")),
    )
  } finally {
    f.clean()
  }
})

const declineArgs = ["decline-check", "demo", "--version", "1", "--message-id", "msg_decline"]

async function declineFixture(options: { item?: Record<string, unknown>; step?: number; registration?: string } = {}) {
  const f = fixture()
  try {
    const extra = [...(options.item ? ["--item", "item"] : []), ...(options.step ? ["--step", String(options.step)] : [])]
    assert.equal(
      (
        await f.run(["add", "demo", "--title", "가상 댓글", "--kind", "post", "--preview", f.preview, "--run", "R", ...extra], {
          ORCA_TERMINAL_HANDLE: options.registration ?? "term_c",
        })
      ).code,
      0,
    )
    const decline = applyPress(f.read(), { id: "demo", version: 1, action: "decline", origin: "person", terminal: "term_p", nonce: "n", note: null }, new Date())
    assert.ok("entry" in decline)
    f.write(decline.file)
    const message = {
      id: "msg_decline",
      type: "question",
      subject: "DECLINED demo 1",
      from_handle: "term_sender",
      to_handle: "run:R",
      payload: { source: "board-approval", action: "decline", id: "demo", version: 1, nonce: "n" },
    }
    const setSignal = (over: Partial<typeof message> = {}, opts: { run?: string; coordinator?: string; workers?: string[]; failInbox?: boolean } = {}) => {
      f.fake.setRules([
        { args: ["run-current"], stdout: envelope({ run: { id: opts.run ?? "R" } }) },
        { args: ["run-show"], stdout: envelope({ run: { id: "R", coordinator_handle: opts.coordinator ?? "term_c" } }) },
        opts.failInbox ? { args: ["inbox"], code: 1 } : { args: ["inbox", "--full"], stdout: envelope({ messages: [{ ...message, ...over }] }) },
        { stdout: workers(opts.workers) },
      ])
    }
    const board = join(f.root, ".orch/board.json")
    const writeBoard = (item: Record<string, unknown>) => writeFileSync(board, JSON.stringify({ items: [{ id: "item", ...item }] }))
    if (options.item) writeBoard(options.item)
    setSignal()
    return { ...f, board, writeBoard, setSignal, message, boardItem: () => readBoard(board).items[0] }
  } catch (error) {
    f.clean()
    throw error
  }
}

test("미리보기가 정리되고 연결된 요청이 없어도 거절 기록의 게시 대기를 마무리한다", async () => {
  const f = await declineFixture()
  try {
    rmSync(f.preview)
    const verified = await f.orch(["board", "approval", ...declineArgs])
    assert.equal(verified.code, 0, verified.err)
    assert.deepEqual(JSON.parse(verified.out), { id: "demo", version: 1, item: null, step: null, title: "가상 댓글", then: null, links: [], handled: false, connection: null })
    const finished = await f.run([...declineArgs, "--finish"])
    assert.equal(finished.code, 0, finished.err)
    assert.equal(JSON.parse(finished.out).handled, true)
    assert.ok(f.read().entries[0].declineHandledAt)
    assert.equal(existsSync(f.board), false)
  } finally {
    f.clean()
  }
})

test("거절 확인은 제목만 위조한 메시지, 다른 봉투와 Run, worker 창과 메일함 실패를 거절한다", async () => {
  const f = await declineFixture({ registration: "term_register" })
  try {
    const { payload } = f.message
    const signalCases: [Parameters<typeof f.setSignal>[0], Parameters<typeof f.setSignal>[1]][] = [
      [{ payload: { ...payload, source: "other" } }, {}],
      [{ payload: { ...payload, action: "approve" } }, {}],
      [{ payload: { ...payload, version: 2 } }, {}],
      [{ payload: { ...payload, nonce: "other" } }, {}],
      [{ id: "msg_other" }, {}],
      [{ to_handle: "run:other" }, {}],
      [{ from_handle: "" }, {}],
      [{}, { run: "other" }],
      [{}, { coordinator: "term_other" }],
      [{}, { failInbox: true }],
      ...["term_c", "term_sender", "term_p", "term_register"].map((handle): [{}, { workers: string[] }] => [{}, { workers: [handle] }]),
    ]
    const initial = readFileSync(f.file, "utf8")
    for (const [signal, opts] of signalCases) {
      f.setSignal(signal, opts)
      const result = await f.run([...declineArgs, "--finish"])
      assert.equal(result.code, 1, JSON.stringify([signal, opts, result]))
      assert.equal(readFileSync(f.file, "utf8"), initial)
    }
    assert.equal((await f.run(["decline-check", "demo"])).code, 2)
    assert.equal((await f.run([...declineArgs, "--close-item"])).code, 2)
    assert.equal((await f.run([...declineArgs, "--finish", "--step-text", "1. 게시"])).code, 2)
    assert.equal((await f.run([...declineArgs, "--run", "R"])).code, 2)
    f.setSignal()
    f.fake.onInbox(() => {
      const file = f.read()
      const next = { ...file.entries[0], version: 2, state: "open" as const, closedAt: null, press: null }
      f.write({ seq: 2, entries: [...file.entries, next] })
    })
    assert.equal((await f.run([...declineArgs, "--finish"])).code, 1)
    assert.equal(f.read().entries[0].declineHandledAt, undefined)
  } finally {
    f.clean()
  }
})

const postStep = "1. 댓글 등록"
const fingerprintArgs = (fingerprint: string) => ["--item-fingerprint", fingerprint]
const stepArgs = (fingerprint: string) => [...fingerprintArgs(fingerprint), "--step-text", postStep]

test("코디네이터는 확인한 게시 단계만 닫고 게시만 남은 요청은 함께 끝낼 수 있다", async () => {
  for (const more of [true, false]) {
    const f = await declineFixture({ item: { status: "wait", next: more ? [postStep, "2. 내용 공유"] : [postStep] }, step: 1 })
    try {
      const checked = await f.run(declineArgs)
      assert.equal(checked.code, 0, checked.err)
      const { connection } = JSON.parse(checked.out)
      assert.equal(connection.stepText, postStep)
      assert.equal(connection.stepDone, false)
      assert.equal((await f.run([...declineArgs, "--finish", "--close-item", ...fingerprintArgs(connection.itemFingerprint)])).code, 2)
      const finish = [...declineArgs, "--finish", ...stepArgs(connection.itemFingerprint)]
      if (more) {
        const before = readFileSync(f.board, "utf8")
        assert.equal((await f.run([...finish, "--close-item"])).code, 1)
        assert.equal(readFileSync(f.board, "utf8"), before)
        assert.equal(f.read().entries[0].declineHandledAt, undefined)
      }
      const result = await f.run(more ? finish : [...finish, "--close-item"])
      assert.equal(result.code, 0, result.err)
      assert.equal(JSON.parse(result.out).connection.stepDone, true)
      assert.equal(f.boardItem().status, more ? "wait" : "done")
      assert.equal((f.boardItem()["approval-decline-handled"] as unknown[]).length, 1)
    } finally {
      f.clean()
    }
  }
})

test("고치기로 했다가 같은 이름으로 다시 올린 카드를 거절하면 옛 버전이 남아 있어도 요청을 닫는다", async () => {
  const f = await declineFixture({ item: { status: "decide", next: [postStep] }, step: 1 })
  try {
    const file = f.read()
    const [card] = file.entries
    const at = new Date().toISOString()
    const old = { ...card, note: null, state: "revise", closedAt: at, press: { action: "revise", terminal: "term_p", origin: "human", at, nonce: "n0" } } as typeof card
    f.write({ ...file, seq: 2, entries: [old, { ...card, version: 2 }] })
    f.setSignal({ subject: "DECLINED demo 2", payload: { source: "board-approval", action: "decline", id: "demo", version: 2, nonce: "n" } } as never)
    const args = declineArgs.map((arg) => (arg === "1" ? "2" : arg))
    const { connection } = JSON.parse((await f.run(args)).out)
    const result = await f.run([...args, "--finish", ...stepArgs(connection.itemFingerprint)])
    assert.equal(result.code, 0, result.err)
    assert.equal(f.boardItem().status, "done")
  } finally {
    f.clean()
  }
})

test("승인했지만 쓰지 않았거나 고치기로 한 다른 카드가 남으면 게시 단계를 끝내며 요청을 닫지 않는다", async () => {
  for (const state of ["approved", "revise"] as const) {
    const f = await declineFixture({ item: { status: "decide", next: [postStep] }, step: 1 })
    try {
      const { connection } = JSON.parse((await f.run(declineArgs)).out)
      assert.equal((await f.add("second", "post", ["--item", "item"])).code, 0)
      const at = new Date().toISOString()
      const press = { action: state === "approved" ? "approve" : "revise", terminal: "term_p", origin: "human", at, nonce: "n2" }
      const file = f.read()
      f.write({ ...file, entries: file.entries.map((entry) => (entry.id === "second" ? ({ ...entry, state, closedAt: at, press } as typeof entry) : entry)) })
      const result = await f.run([...declineArgs, "--finish", ...stepArgs(connection.itemFingerprint)])
      assert.equal(result.code, 1, state)
      assert.match(result.err, /승인 대기가 있어요/)
      assert.equal(f.boardItem().status, "decide")
    } finally {
      f.clean()
    }
  }
})

test("단계 없는 게시 전용 요청은 확인한 항목 지문으로 닫는다", async () => {
  const f = await declineFixture({ item: { status: "wait" } })
  try {
    const checked = await f.run(declineArgs)
    const { connection } = JSON.parse(checked.out)
    assert.equal(connection.stepText, null)
    const result = await f.run([...declineArgs, "--finish", "--close-item", ...fingerprintArgs(connection.itemFingerprint)])
    assert.equal(result.code, 0, result.err)
    assert.equal(f.boardItem().status, "done")
  } finally {
    f.clean()
  }
})

test("항목이 바뀌거나 자동 단계이거나 다른 열린 카드가 생기면 보드와 거절 시각을 보존한다", async () => {
  const f = await declineFixture({ item: { status: "decide", next: [postStep] }, step: 1 })
  try {
    const { connection } = JSON.parse((await f.run(declineArgs)).out)
    f.writeBoard({ status: "decide", next: ["1. 다른 작업"] })
    assert.match((await f.run([...declineArgs, "--finish", ...stepArgs(connection.itemFingerprint)])).err, /바뀌었어요/)
    f.writeBoard({ status: "decide", next: ["1. [auto] 댓글 등록"] })
    const automatic = JSON.parse((await f.run(declineArgs)).out).connection
    assert.match((await f.run([...declineArgs, "--finish", ...fingerprintArgs(automatic.itemFingerprint), "--step-text", automatic.stepText])).err, /자동으로/)
    f.writeBoard({ status: "decide", next: [postStep] })
    assert.equal((await f.add("other", "post", ["--item", "item"])).code, 0)
    assert.match((await f.run([...declineArgs, "--finish", ...stepArgs(connection.itemFingerprint)])).err, /열린 승인 대기/)
    assert.equal(f.boardItem().status, "decide")
    assert.equal(f.read().entries[0].declineHandledAt, undefined)
  } finally {
    f.clean()
  }
})

test("보드 저장 실패에는 시각을 남기지 않고 이후 승인 쓰기 실패의 재시도는 재개방한 단계를 건드리지 않는다", async () => {
  const f = await declineFixture({ item: { status: "wait", next: [postStep, "2. 내용 공유"] }, step: 1 })
  const tmp = `${f.file}.${process.pid}.tmp`
  try {
    const { connection } = JSON.parse((await f.run(declineArgs)).out)
    const finish = [...declineArgs, "--finish", ...stepArgs(connection.itemFingerprint)]
    const before = readFileSync(f.board, "utf8")
    boardWriteSeam.before = () => ({ ok: false, refusal: { kind: "busy", message: "보드 저장 실패" }, warnings: [] })
    assert.equal((await f.run(finish)).code, 1)
    assert.equal(readFileSync(f.board, "utf8"), before)
    assert.equal(f.read().entries[0].declineHandledAt, undefined)
    boardWriteSeam.before = () => {
      mkdirSync(tmp)
    }
    assert.equal((await f.run(finish)).code, 1)
    assert.equal((f.boardItem()["approval-decline-handled"] as unknown[]).length, 1)
    assert.equal(f.read().entries[0].declineHandledAt, undefined)
    delete boardWriteSeam.before
    rmSync(tmp, { recursive: true })
    assert.equal(transact(f.board, () => [{ kind: "step", id: "item", number: 1, undo: true }]).ok, true)
    const reopened = readFileSync(f.board, "utf8")
    assert.equal((await f.run(finish)).code, 0)
    assert.ok(f.read().entries[0].declineHandledAt)
    const alreadyHandled = readFileSync(f.file, "utf8")
    assert.equal((await f.run(finish)).code, 0)
    assert.equal(readFileSync(f.file, "utf8"), alreadyHandled)
    assert.equal(readFileSync(f.board, "utf8"), reopened)
  } finally {
    delete boardWriteSeam.before
    f.clean()
  }
})

test("종류별 필수 인자, 미리보기 해시와 Run·터미널 저장, 입력 거절", async () => {
  const f = fixture()
  try {
    for (const [kind, extra] of [
      ["post", []],
      ["spec", []],
      ["step", ["--item", "item", "--step", "2"]],
      ["real", ["--target", "대상", "--change", "변경", "--rollback", "복구"]],
      ["command", ["--command", "echo ok"]],
    ] as const) {
      const result = await f.add(kind, kind, [...extra])
      assert.equal(result.code, 0, result.err)
      assert.match(result.out, new RegExp(`^APPROVAL-ADD ${kind} ${kind} \\d+$`))
      const entry = f.read().entries.at(-1)!
      assert.equal(entry.run, "R")
      assert.equal(entry.terminal, "term_c")
      assert.equal(entry.preview?.path ?? null, kind === "command" ? null : f.preview)
      if (entry.preview) assert.match(entry.preview.sha256, /^[a-f0-9]{64}$/)
    }
    const bad = await f.add("bad", "real", ["--target", "x"])
    assert.equal(bad.code, 2)
    assert.match(bad.err, /--change, --rollback/)
    assert.equal((await f.add("bad", "step")).code, 2)
    const missingKind = await f.run(["add", "bad", "--preview", f.preview, "--run", "R"])
    assert.equal(missingKind.code, 2)
    assert.match(missingKind.err, /--title, --kind/)
    for (const id of ["a b", "a:b"]) assert.equal((await f.add(id)).code, 2)
    assert.equal((await f.run(["add", "c", "--title", "명령", "--kind", "command", "--command", "echo x", "--run", "R"], { ORCA_TERMINAL_HANDLE: "" })).code, 1)
  } finally {
    f.clean()
  }
})
test("옛 handoff/ 의 미리보기는 기록하지 않고 옮긴 곳 안내와 함께 2 로 끝난다", async () => {
  const f = fixture()
  try {
    const old = join(f.root, ".orch/handoff/pending/wt/decision.md")
    mkdirSync(join(f.root, ".orch/handoff/pending/wt"), { recursive: true })
    writeFileSync(old, "결정")
    const moves = join(f.root, ".orch/state/from-workers-moves.json")
    mkdirSync(join(f.root, ".orch/state"), { recursive: true })
    writeFileSync(moves, JSON.stringify({ migratedAt: "x", moves: [{ from: old, to: join(f.root, ".orch/from-workers/pending/wt/decision.md"), at: "x" }] }))
    const result = await f.run(["add", "q1", "--title", "결정", "--kind", "spec", "--preview", old, "--run", "R"])
    assert.equal(result.code, 2, result.err)
    assert.equal(result.err, `옛 handoff/ 경로다: ${old}. 옮긴 곳: ${join(f.root, ".orch/from-workers/pending/wt/decision.md")}`)
    assert.equal(existsSync(f.file), false, "카드를 기록하지 않는다")
  } finally {
    f.clean()
  }
})

test("표지 없는 post 미리보기는 저장하지 않고 orch 와 같은 설치본의 content-preview 생성기 절대 경로로 만드는 명령을 안내한다", async () => {
  const f = fixture()
  try {
    const plain = join(f.root, ".orch/previews/demo/plain.html")
    writeFileSync(plain, "<html><head></head><body><p>직접 쓴 본문</p></body></html>")
    // 본문 자리에 표지를 적어도 head 밖이라 산출물로 보지 않는다
    const inBody = join(f.root, ".orch/previews/demo/in-body.html")
    writeFileSync(inBody, `<html><head></head><body>${marked("")}</body></html>`)
    const markdown = join(f.root, ".orch/previews/demo/body.md")
    writeFileSync(markdown, "# 직접 쓴 본문")
    for (const file of [plain, inBody, markdown]) {
      const result = await f.run(["add", "demo", "--title", "제목", "--kind", "post", "--preview", file, "--run", "R"])
      assert.equal(result.code, 1, file)
      assert.equal(result.out, "")
      assert.equal(result.err.split("\n").length, 1)
      assert.match(result.err, /content-preview/)
      assert.match(result.err, /github-preview\/generate\.ts/)
      assert.ok(result.err.includes(`'${generator}'`), result.err)
      assert.match(result.err, /다른 플러그인 설치본/)
    }
    assert.ok(!existsSync(f.file))
  } finally {
    f.clean()
  }
})
test("content-preview 생성기가 만든 미리보기는 post 카드로 올라간다", async () => {
  const f = fixture()
  try {
    const out = join(f.root, ".orch/previews/demo/generated.html")
    const body = join(f.root, "body.md")
    writeFileSync(body, "본문")
    // 생성기는 본문 표기 검사를 node 자식으로 돌린다. 같은 프로세스 실행은 그 실행을 막으므로 검사 통과로 답하는 가짜를 끼운다
    const checks: string[][] = []
    const before = useIo({
      write: () => undefined,
      spawnSync: ((file: string, args: string[]) => {
        checks.push([file, ...args])
        return { pid: 0, output: [], stdout: "", stderr: "", status: 0, signal: null }
      }) as never,
    })
    let made
    try {
      made = await inProcess(() => generate(["--type", "pr", "--repo", "o/r", "--title", "제목", "--md-file", body, "--out", out]))
    } finally {
      useIo(before)
    }
    assert.equal(made.code, 0, made.stderr)
    assert.equal(checks.length, 1)
    const result = await f.run(["add", "demo", "--title", "제목", "--kind", "post", "--preview", out, "--run", "R"])
    assert.equal(result.code, 0, result.err)
    assert.equal(result.out, "APPROVAL-ADD demo post 1")
  } finally {
    f.clean()
  }
})
test("post 가 아닌 종류는 표지 없는 미리보기도 그대로 받는다", async () => {
  const f = fixture()
  try {
    const plain = join(f.root, ".orch/previews/demo/plan.md")
    writeFileSync(plain, "# 직접 쓴 계획")
    for (const [kind, extra] of [
      ["spec", []],
      ["step", ["--item", "item", "--step", "2"]],
      ["real", ["--target", "대상", "--change", "변경", "--rollback", "복구"]],
    ] as const) {
      const result = await f.run(["add", kind, "--title", "제목", "--kind", kind, "--preview", plain, "--run", "R", ...extra])
      assert.equal(result.code, 0, result.err)
      assert.match(result.out, new RegExp(`^APPROVAL-ADD ${kind} ${kind} \\d+$`))
    }
  } finally {
    f.clean()
  }
})
test("직접 올린 .md 카드는 종류와 상관없이 HTML 을 연결하고, check 는 HTML 과 원문이 모두 그대로일 때만 통과한다", async () => {
  const f = fixture()
  try {
    const plan = join(f.root, ".orch/previews/demo/plan.md")
    writeFileSync(plan, "# 직접 쓴 계획\n\n본문 {{TITLE}} 그대로\n")
    for (const [id, kind, extra] of [
      ["a", "spec", []],
      ["b", "step", ["--item", "item", "--step", "2"]],
    ] as const) {
      const result = await f.run(["add", id, "--title", "제목 <1>", "--kind", kind, "--preview", plan, "--run", "R", ...extra])
      assert.equal(result.code, 0, result.err)
    }
    for (const entry of f.read().entries) {
      const html = readFileSync(entry.preview!.path, "utf8")
      assert.ok(entry.preview!.path.endsWith(".html"), entry.preview!.path)
      assert.equal(entry.preview!.source!.path, plan)
      assert.ok(html.includes("본문 {{TITLE}} 그대로"))
      assert.ok(html.includes("제목 &lt;1&gt;"))
      assert.ok(!html.includes("GitHub 미리보기"))
    }
    // 같은 원문을 다시 올리면 내용이 다르다고 거절하지 않는다
    assert.equal((await f.run(["add", "a", "--title", "제목 <1>", "--kind", "spec", "--preview", plan, "--run", "R"])).code, 0)
    f.approve()
    const approved = f.read().entries.at(-1)!
    assert.equal((await f.run(["check", "a", "--peek"])).out, "APPROVAL-OK a")
    writeFileSync(plan, "# 고친 계획\n")
    const changed = await f.run(["check", "a", "--peek"])
    assert.equal(changed.code, 1)
    assert.match(changed.err + changed.out, /미리보기가 바뀜/)
    writeFileSync(plan, "# 직접 쓴 계획\n\n본문 {{TITLE}} 그대로\n")
    writeFileSync(approved.preview!.path, "<html></html>")
    const shell = await f.run(["check", "a", "--peek"])
    assert.match(shell.err + shell.out, /미리보기가 바뀜/)
  } finally {
    f.clean()
  }
})
test("스크립트, 주석, raw HTML 이 든 .md 는 본문이 잘리거나 사라지지 않게 글자로 담는다", async () => {
  const f = fixture()
  try {
    const plan = join(f.root, ".orch/previews/demo/plan.md")
    writeFileSync(plan, "# 계획\n\n`<!--` 와 `<script>` 를 설명한다. </script> add <id> <!-- 메모 -->\n")
    const result = await f.run(["add", "a", "--title", "제목", "--kind", "spec", "--preview", plan, "--run", "R"])
    assert.equal(result.err, "")
    const html = readFileSync(f.read().entries[0].preview!.path, "utf8")
    assert.ok(html.includes("add &lt;id&gt; &lt;!-- 메모 --&gt;"))
    assert.ok(!html.includes("<!-- 메모"))
    assert.match(html, /<textarea id="src" hidden>\n# 계획/)
    assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-/)
  } finally {
    f.clean()
  }
})
test("HTML 로 만들지 못하는 .md 는 원문을 연결해 카드를 올리고 이유를 stderr 에 낸다", async () => {
  const f = fixture()
  try {
    const plan = join(f.root, ".orch/previews/demo/plan.md")
    writeFileSync(plan, `# 계획\n\n${"가".repeat(400_000)}\n`)
    const result = await f.run(["add", "a", "--title", "제목", "--kind", "spec", "--preview", plan, "--run", "R"])
    assert.equal(result.code, 0, result.err)
    assert.equal(result.err, "미리보기를 HTML 로 만들지 못해 원문을 연결했다: 본문이 1MB 를 넘는다")
    const { archive, ...raw } = f.read().entries[0].preview!
    assert.deepEqual(raw, { path: plan, sha256: previewSha(plan) })
    assert.equal(archive?.current.sha256, raw.sha256)
    assert.deepEqual(await f.compare("a", 1), { canApprove: true, kind: "new", after: readFileSync(plan, "utf8") })
  } finally {
    f.clean()
  }
})
test("없는 미리보기와 빈 Run 은 저장하지 않고 진입점도 Run 누락을 1로 낸다", async () => {
  const f = fixture()
  try {
    assert.equal((await f.run(["add", "a", "--title", "제목", "--kind", "post", "--preview", "missing", "--run", "R"])).code, 1)
    assert.equal(existsSync(f.file), false)
    assert.equal((await f.run(["add", "a", "--title", "제목", "--kind", "post", "--preview", f.preview])).code, 1)
    assert.equal(existsSync(f.file), false)
    assert.equal((await f.orch(["board", "approval", "add", "a", "--title", "제목", "--kind", "post", "--preview", f.preview])).code, 1)
    assert.equal(existsSync(f.file), false)
    const help = await f.orch(["board", "approval", "--help"])
    assert.equal(help.code, 0)
    for (const verb of ["add", "list", "cancel", "check"]) assert.match(help.out, new RegExp(`approval ${verb}`))
    assert.doesNotMatch(help.out, /board sync|approval approve|approval revise/)
  } finally {
    f.clean()
  }
})
test("잘못된 인자는 Orca 없이 거절하고 worker 조회 실패는 구분해 안내한다", async () => {
  const f = fixture()
  try {
    f.fake.setRules([{ code: 1 }])
    const missing = await f.run(["add", "demo"])
    assert.equal(missing.code, 2)
    assert.match(missing.err, /--title, --kind/)
    assert.equal((await f.run(["add", "a", "--title", "제목", "--kind", "post", "--preview", "missing", "--run", "R"])).code, 1)
    assert.equal((await f.run(["add", "a", "--title", "제목", "--kind", "post", "--preview", f.preview])).code, 1)
    assert.equal((await f.run(["add", "a", "--step", "bad"])).code, 2)
    assert.equal((await f.run(["cancel", "bad:id"])).code, 2)
    assert.equal(f.fake.calls().length, 0)
    for (const result of [await f.add(), await f.run(["cancel", "demo"])]) {
      assert.equal(result.code, 1)
      assert.equal(result.err, "worker 터미널인지 판정하지 못했다. 잠시 뒤 다시 부른다")
    }
    assert.equal(existsSync(f.file), false)
  } finally {
    f.clean()
  }
})
test("Run 연결이 끊겨 실패하면 다시 묶는 명령을 함께 내고, 마지막 줄에는 실패 이유를 둔다", async () => {
  const f = fixture()
  try {
    f.register("run_a", "term_old")
    const noRun = ["add", "a", "--title", "제목", "--kind", "post", "--preview", f.preview]
    f.fake.setRules(f.unbound(["term_c"]))
    for (const [result, reason] of [
      [await f.run(noRun), "지금 Run 을 찾지 못했다"],
      [await f.add(), "worker 터미널인지 판정하지 못했다. 위 안내대로 고친 뒤 다시 부른다"],
    ] as const) {
      assert.equal(result.code, 1)
      assert.match(result.err, /RUN-UNBOUND run_a 다시 묶기: orca orchestration run-use --id run_a/)
      assert.equal(result.err.split("\n").at(-1), reason)
    }
    f.fake.setRules(f.unbound(["term_c", "term_old"]))
    for (const result of [await f.run(noRun), await f.add()]) {
      assert.equal(result.code, 1)
      assert.doesNotMatch(result.err, /run-use/, "다른 터미널이 맡고 있다")
    }
    assert.equal(existsSync(f.file), false)
  } finally {
    f.clean()
  }
})
test("worker 터미널이거나 worker 판정이 시간을 넘기면 다시 묶는 명령을 내지 않는다", async () => {
  const f = fixture()
  try {
    f.register("run_a", "term_old")
    const noRun = ["add", "a", "--title", "제목", "--kind", "post", "--preview", f.preview]
    const dispatched = { args: ["check", "--peek"], stdout: envelope({ dispatchId: "d", runId: "run_a" }) }
    f.fake.setRules([dispatched, { args: ["worker-list"], stdout: workers(["term_c"]) }, ...f.unbound(["term_c"])])
    const asWorker = await f.add()
    assert.equal(asWorker.err, "worker 터미널에서는 승인 대기를 올리거나 거두지 않는다")
    assert.equal((await f.run(noRun)).err, "지금 Run 을 찾지 못했다")
    // worker 인지 묻는 조회가 연결 끊김이 아닌 이유로 실패하면 worker 일 수 있다
    f.fake.setRules([{ args: ["check", "--peek"], code: 1 }, ...f.unbound(["term_c"])])
    assert.doesNotMatch((await f.run(noRun)).err, /run-use/)
    f.fake.setRules([{ args: ["worker-list"], code: 124 }, ...f.unbound(["term_c"])])
    const late = await f.add()
    assert.match(late.err, /시간을 넘겼다\. 잠시 뒤 다시 부른다$/)
    assert.doesNotMatch(late.err, /run-use/)
  } finally {
    f.clean()
  }
})
test("다시 올리기, 끝난 기록 보존, keep-open, list 와 cancel", async () => {
  const f = fixture()
  try {
    assert.equal((await f.add()).code, 0)
    assert.match((await f.add("demo", "post", ["--keep-open"])).out, /1 kept$/)
    assert.match((await f.add()).out, /2 replaced$/)
    f.approve()
    assert.equal((await f.add()).code, 0)
    assert.match((await f.run(["check", "demo"])).out, /아직 누르지 않음\. 다음: /)
    assert.equal(f.read().entries[1].state, "approved")
    const file = f.read()
    file.entries.at(-1)!.state = "revise"
    file.entries.at(-1)!.closedAt = new Date().toISOString()
    f.write(file)
    assert.equal((await f.add()).code, 0)
    assert.match((await f.orch(["board", "approval", "list", "--full"])).out, /revise v3/)
    assert.equal((await f.add("second")).code, 0)
    assert.equal((await f.orch(["board", "approval", "list"])).out.split("\n").length, 2)
    assert.equal((await f.orch(["board", "approval", "cancel", "demo", "--reason", "chat"])).out, "APPROVAL-CANCEL demo")
    assert.equal((await f.run(["list"])).out.split("\n").length, 1)
    assert.equal((await f.run(["cancel", "missing"])).code, 1)
    assert.equal(f.read().entries.find((e) => e.version === 4)?.reason, "chat")
  } finally {
    f.clean()
  }
})
test("제목이나 미리보기 내용이 다르면 기존 대기를 보존하고 명시한 교체만 받는다", async () => {
  const f = fixture()
  try {
    assert.equal((await f.add()).code, 0)
    const before = readFileSync(f.file, "utf8")
    const saved = readdirSync(join(f.root, ".orch/previews/demo"))
    const nextPreview = join(f.root, "new.html")
    writeFileSync(nextPreview, marked("<p>다른 내용</p>"))
    for (const args of [
      ["--title", "다른 제목"],
      ["--preview", nextPreview],
      ["--preview", nextPreview, "--replace-kind"],
    ]) {
      const refused = await f.add("demo", "post", args)
      assert.equal(refused.code, 1)
      assert.equal(refused.out, "")
      assert.match(refused.err, /다른 항목에 올리거나 --replace/)
    }
    assert.equal(readFileSync(f.file, "utf8"), before)
    assert.deepEqual(readdirSync(join(f.root, ".orch/previews/demo")), saved)
    assert.equal((await f.add("demo", "post", ["--keep-open", "--replace"])).code, 2)
    const replaced = await f.add("demo", "post", ["--preview", nextPreview, "--replace"])
    assert.equal(replaced.code, 0, replaced.err)
    assert.equal(replaced.out, "APPROVAL-ADD demo post 2 replaced")
    assert.deepEqual(
      f.read().entries.map((entry) => entry.state),
      ["replaced", "open"],
    )
  } finally {
    f.clean()
  }
})
test("제목과 미리보기 내용이 같으면 새 경로에서도 다시 올린다", async () => {
  const f = fixture()
  try {
    assert.equal((await f.add()).code, 0)
    const nextPreview = join(f.root, ".orch/previews/demo/updated.html")
    writeFileSync(nextPreview, readFileSync(f.preview))
    const added = await f.add("demo", "post", ["--preview", nextPreview])
    assert.equal(added.code, 0, added.err)
    assert.equal(added.out, "APPROVAL-ADD demo post 2 replaced")
    assert.equal(f.read().entries.at(-1)?.preview?.path, nextPreview)
  } finally {
    f.clean()
  }
})
test("열린 real 대기가 있는 항목에 post 를 올리면 거절하고, --replace-kind 를 줘야 바꾼다", async () => {
  const f = fixture()
  try {
    const realArgs = ["--target", "대상", "--change", "변경", "--rollback", "복구"]
    assert.equal((await f.add("item", "real", realArgs)).code, 0)
    const blocked = await f.add("item", "post")
    assert.equal(blocked.code, 1)
    assert.equal(blocked.out, "")
    assert.match(blocked.err, /열린 real 대기가 있다/)
    assert.match(blocked.err, /--replace-kind/)
    assert.equal(f.read().seq, 1)
    assert.deepEqual(
      f
        .read()
        .entries.filter((entry) => entry.state === "open")
        .map((entry) => entry.kind),
      ["real"],
    )
    assert.match((await f.run(["list"])).out, /^APPROVAL item real /)
    const kept = await f.add("item", "spec", ["--keep-open"])
    assert.equal(kept.code, 0)
    assert.match(kept.out, /^APPROVAL-ADD item real 1 kept$/)
    assert.deepEqual(
      f
        .read()
        .entries.filter((entry) => entry.state === "open")
        .map((entry) => entry.kind),
      ["real"],
    )
    const same = await f.add("item", "real", realArgs)
    assert.equal(same.code, 0)
    assert.match(same.out, /^APPROVAL-ADD item real 2 replaced$/)
    const replaced = await f.add("item", "post", ["--replace-kind"])
    assert.equal(replaced.code, 0)
    assert.match(replaced.out, /^APPROVAL-ADD item post 3 replaced$/)
    assert.deepEqual(
      f
        .read()
        .entries.filter((entry) => entry.state === "open")
        .map((entry) => entry.kind),
      ["post"],
    )
    const clash = await f.add("item", "spec", ["--replace-kind", "--keep-open"])
    assert.equal(clash.code, 2)
    assert.match(clash.err, /--keep-open 과 --replace-kind/)
    assert.deepEqual(
      f
        .read()
        .entries.filter((entry) => entry.state === "open")
        .map((entry) => entry.kind),
      ["post"],
    )
    const help = await f.orch(["board", "approval", "--help"])
    assert.match(help.out, /--replace-kind/)
  } finally {
    f.clean()
  }
})
test("check 는 승인 신호·미리보기·버전을 대조하고 승인 한 번만 사용한다", async () => {
  const f = fixture()
  try {
    assert.equal(splitNext((await f.run(["check", "missing"])).out).head, "APPROVAL-REJECT missing 기록 없음")
    await f.add()
    assert.match((await f.run(["check", "demo"])).out, /아직 누르지 않음\. 다음: /)
    f.approve()
    assert.match((await f.run(["check", "demo", "--version", "2"])).out, /버전이 다름\. 다음: /)
    assert.match((await f.run(["check", "demo", "--peek", "--version", "2"])).out, /버전이 다름\. 다음: /)
    assert.equal((await f.orch(["board", "approval", "check", "demo", "--version", "1"])).out, "APPROVAL-OK demo")
    assert.equal(f.read().entries[0].state, "used")
    assert.match((await f.run(["check", "demo"])).out, /이미 사용함\. 다음: /)
    for (const [state, reason] of [
      ["revise", "고쳐 달라"],
      ["cancelled", "취소됨"],
    ] as const) {
      const data = f.read()
      data.entries[0].state = state
      f.write(data)
      assert.match((await f.run(["check", "demo"])).out, new RegExp(reason + "\\. 다음: "))
    }
    const payload = f.approve()
    f.fake.setRules([{ args: ["inbox"], stdout: envelope({ messages: [{ from_handle: "worker", payload }] }) }, { args: ["released"], stdout: workers(["worker"]) }, { stdout: workers() }])
    assert.match((await f.run(["check", "demo"])).out, /worker 가 보냄\. 다음: /)
    assert.match((await f.run(["check", "demo", "--peek"])).out, /worker 가 보냄\. 다음: /)
    f.fake.setRules([{ args: ["inbox"], stdout: envelope({ messages: [{ payload: { ...payload, nonce: "other" } }] }) }, { stdout: workers() }])
    assert.match((await f.run(["check", "demo"])).out, /신호를 읽지 못함\. 다음: /)
    writeFileSync(f.preview, "바뀜")
    assert.match((await f.run(["check", "demo"])).out, /미리보기가 바뀜\. 다음: /)
    assert.match((await f.run(["check", "demo", "--peek"])).out, /미리보기가 바뀜\. 다음: /)
  } finally {
    f.clean()
  }
})
test("승인을 미리 확인하면 승인 파일을 그대로 두고 다음 확인에서 한 번만 사용한다", async () => {
  const f = fixture()
  try {
    await f.add()
    f.approve()
    const before = f.read()
    assert.equal((await f.run(["check", "demo", "--peek", "--version", "1"])).out, "APPROVAL-OK demo")
    assert.equal(before.entries[0].state, "approved")
    assert.deepEqual(f.read(), before)
    assert.equal((await f.run(["check", "demo", "--version", "1"])).out, "APPROVAL-OK demo")
    assert.equal(f.read().entries[0].state, "used")
    assert.match((await f.run(["check", "demo", "--peek"])).out, /이미 사용함\. 다음: /)
  } finally {
    f.clean()
  }
})
test("worker 는 대기를 올리거나 거둘 수 없고 조회 실패도 거절한다", async () => {
  const f = fixture()
  try {
    await f.add()
    const before = readFileSync(f.file, "utf8")
    for (const rules of [[{ stdout: workers(["term_c"]) }], [{ code: 1 }]]) {
      f.fake.setRules(rules)
      assert.equal((await f.add()).code, 1)
      assert.equal((await f.run(["cancel", "demo"])).code, 1)
      assert.equal(readFileSync(f.file, "utf8"), before)
    }
  } finally {
    f.clean()
  }
})
test("같은 단계의 keep-open 은 열린 대기를 하나만 남긴다", async () => {
  const f = fixture()
  try {
    const args = ["--item", "x", "--step", "2", "--keep-open"]
    assert.equal((await f.add("step-x-2", "step", args)).code, 0)
    assert.match((await f.add("step-x-2", "step", args)).out, /1 kept$/)
    assert.equal((await f.run(["list"])).out.split("\n").length, 1)
    assert.equal(f.read().seq, 1)
  } finally {
    f.clean()
  }
})
test("check 호출자가 worker 이면 다른 세션의 승인을 소모하지 않는다", async () => {
  const f = fixture()
  try {
    await f.add()
    const payload = f.approve()
    f.fake.setRules([{ args: ["inbox"], stdout: envelope({ messages: [{ from_handle: "term_sender", payload }] }) }, { stdout: workers(["term_worker"]) }])
    const result = await f.run(["check", "demo"], { ORCA_TERMINAL_HANDLE: "term_worker" })
    assert.equal(result.code, 1)
    assert.match(result.out, /worker 가 보냄\. 다음: /)
    assert.equal(f.read().entries[0].state, "approved")
    f.fake.setRules([{ args: ["inbox"], stdout: envelope({ messages: [{ from_handle: "term_sender", payload }] }) }, { code: 1 }])
    assert.match((await f.run(["check", "demo"], { ORCA_TERMINAL_HANDLE: "term_worker" })).out, /신호를 읽지 못함\. 다음: /)
    assert.equal(f.read().entries[0].state, "approved")
  } finally {
    f.clean()
  }
})
test("--keep-broken 을 준 add 는 깨진 파일을 옮기지 않고 1 로 끝난다", async () => {
  const f = fixture()
  try {
    assert.equal((await f.add("demo", "post", ["--keep-broken"])).code, 0)
    writeFileSync(f.file, "{")
    const refused = await f.add("demo", "post", ["--keep-broken"])
    assert.equal(refused.code, 1)
    assert.doesNotMatch(refused.err, /옮겼다/)
    assert.equal(readFileSync(f.file, "utf8"), "{")
  } finally {
    f.clean()
  }
})
test("깨진 파일은 add 만 옮겨 보존하고 쓰기 때 끝난 지 7일 넘은 기록만 정리한다", async () => {
  const f = fixture()
  try {
    await f.add()
    writeFileSync(f.file, "{")
    assert.equal((await f.run(["list"])).code, 1)
    const result = await f.add()
    assert.equal(result.code, 0)
    assert.match(result.err, /broken-/)
    const broken = readdirSync(resolve(f.file, "..")).find((name) => name.includes(".broken-"))!
    assert.equal(readFileSync(join(resolve(f.file, ".."), broken), "utf8"), "{")
    assert.ok(f.read().seq > 1)
    const data = f.read()
    const old = data.entries[0]
    old.createdAt = new Date(Date.now() - 30 * 3600000).toISOString()
    data.seq++
    data.entries.push({ ...old, id: "old", version: data.seq, state: "used", closedAt: new Date(Date.now() - 8 * 86400000).toISOString() })
    f.write(data)
    await f.add("new")
    assert.deepEqual(
      f.read().entries.map((e) => e.id),
      ["demo", "new"],
    )
  } finally {
    f.clean()
  }
})
test("잠금 기다림을 넘기면 1이고 30초 넘은 잠금은 넘겨받는다", async (t) => {
  const f = fixture()
  try {
    await f.add()
    const lock = f.file + ".lock"
    writeFileSync(lock, "other")
    const waits = fakeWaits(t)
    const result = await f.add("locked")
    assert.equal(result.code, 1)
    assert.match(result.err, /잠금을/)
    // 기한 5초를 50ms 씩 쉬며 채운 뒤 포기한다
    assert.deepEqual(waits, Array(100).fill(50))
    t.mock.restoreAll()
    const old = new Date(Date.now() - 31000)
    utimesSync(lock, old, old)
    assert.equal((await f.add("stale")).code, 0)
  } finally {
    f.clean()
  }
})
test("신호 조회 중 같은 id 로 다시 올리면 이전 승인을 쓰지 않는다", async () => {
  const f = fixture()
  try {
    await f.add()
    const payload = f.approve()
    // 신호를 읽는 동안 다른 세션이 같은 id 로 다시 올린다. 그 add 가 하는 갱신(core/approvals.ts 의 applyAdd)을 inbox 답 전에 일으킨다
    f.fake.onInbox(() => {
      const preview = { path: f.preview, sha256: previewSha(f.preview)! }
      const input: AddInput = { id: "demo", title: "새 제목", kind: "post", run: "R", terminal: "term_c", links: [], preview, item: null, step: null, then: null, real: null, command: null }
      const added = updateApprovals(f.root, (file, now) => {
        const result = applyAdd(file, input, now)
        return { file: "file" in result ? result.file : file, result }
      })
      assert.ok(!("error" in added), JSON.stringify(added))
    })
    f.fake.setRules([{ args: ["inbox"], stdout: envelope({ messages: [{ from_handle: "term_c", payload }] }) }, { stdout: workers() }])
    const result = await f.run(["check", "demo"])
    assert.equal(result.code, 1, result.err)
    assert.match(result.out, /아직 누르지 않음\. 다음: /)
    assert.deepEqual(
      f.read().entries.map((e) => e.state),
      ["approved", "open"],
    )
  } finally {
    f.clean()
  }
})
test("신호 조회 중 미리보기가 바뀌면 승인을 소모하지 않는다", async () => {
  const f = fixture()
  try {
    await f.add()
    // 승인 신호는 approve 가 정한 가짜 Orca 규칙이 낸다. 신호를 읽는 동안 미리보기 파일이 바뀐다
    f.approve()
    f.fake.onInbox(() => writeFileSync(f.preview, "바뀐 내용"))
    const result = await f.run(["check", "demo"])
    assert.equal(result.code, 1)
    assert.match(result.out, /미리보기가 바뀜\. 다음: /)
    assert.equal(f.read().entries[0].state, "approved")
  } finally {
    f.clean()
  }
})
test("previews 폴더 밖의 미리보기는 본문과 함께 복사본을 기록하고 check 와 정리가 복사본을 본다", async () => {
  const f = fixture()
  try {
    // content-preview 산출물 꼴: 한 폴더에 preview.html 과 body.md
    const outside = join(f.root, "tmp/content-preview")
    mkdirSync(join(outside, "sub"), { recursive: true })
    const source = join(outside, "preview.html")
    writeFileSync(source, marked("<p>밖</p>"))
    writeFileSync(join(outside, "body.md"), "본문")
    writeFileSync(join(outside, "sub/inner.md"), "하위")
    writeFileSync(join(outside, "big.md"), "x".repeat(BODY_COPY_MAX_BYTES + 1))
    writeFileSync(join(outside, "note.txt"), "그 밖")
    symlinkSync(join(outside, "body.md"), join(outside, "link.md"))
    const result = await f.run(["add", "cab", "--title", "제목", "--kind", "post", "--preview", source, "--run", "R"])
    assert.equal(result.code, 0, result.err)
    assert.match(result.out, /^APPROVAL-ADD cab post 1$/)
    const entry = f.read().entries.at(-1)!
    const copyDir = resolve(entry.preview!.path, "..")
    assert.equal(resolve(copyDir, ".."), join(f.root, ".orch/previews/cab"))
    assert.match(entry.preview!.path, /\/\.orch\/previews\/cab\/[a-f0-9]{12}\/preview\.html$/)
    assert.deepEqual(readdirSync(copyDir).sort(), ["body.md", "preview.html"])
    assert.equal(readFileSync(join(copyDir, "body.md"), "utf8"), "본문")
    assert.match(result.err, /big\.md/)
    assert.match(result.err, /link\.md/)
    assert.equal(readFileSync(source, "utf8"), marked("<p>밖</p>"))
    assert.ok(existsSync(join(outside, "body.md")))
    // check 는 복사본으로 sha256 을 맞춘다. 원본이 지워지거나 바뀌어도 통과하고, 복사본이 바뀌면 거절한다
    rmSync(outside, { recursive: true })
    f.approve()
    assert.equal((await f.run(["check", "cab"])).out, "APPROVAL-OK cab")
    // 미리보기가 같아도 본문만 바뀌면 새 폴더에 복사해 앞 복사본을 덮지 않는다. keep-open 으로 남은 카드도 그대로다
    mkdirSync(outside, { recursive: true })
    writeFileSync(source, marked("<p>밖</p>"))
    writeFileSync(join(outside, "body.md"), "본문 v1")
    const addCab = (extra: string[] = []) => f.run(["add", "cab", "--title", "제목", "--kind", "post", "--preview", source, "--run", "R", ...extra])
    assert.equal((await addCab()).code, 0)
    const v1 = f.read().entries.at(-1)!
    writeFileSync(join(outside, "body.md"), "본문 v2")
    assert.match((await addCab(["--keep-open"])).out, /kept$/)
    assert.equal(readFileSync(join(resolve(v1.preview!.path, ".."), "body.md"), "utf8"), "본문 v1")
    assert.equal(f.read().entries.at(-1)!.preview!.path, v1.preview!.path)
    writeFileSync(source, marked("<p>고침</p>"))
    assert.equal((await addCab(["--replace"])).code, 0)
    const next = f.read().entries.at(-1)!
    assert.notEqual(next.preview!.path, v1.preview!.path)
    assert.ok(existsSync(entry.preview!.path))
    assert.ok(existsSync(v1.preview!.path))
    f.approve()
    writeFileSync(next.preview!.path, "바뀜")
    assert.match((await f.run(["check", "cab"])).out, /미리보기가 바뀜\. 다음: /)
    // 카드가 모두 닫히면 정기 정리가 previews/cab/ 를 통째로 옮길 후보로 낸다. 열려 있으면 남긴다
    const previews = join(f.root, ".orch/previews")
    const host = { now: Date.now(), graceMs: PREVIEW_GRACE_MS, folderDays: FOLDER_DAYS }
    const cands = (h: typeof host) => previewCandidates(previews, f.read().entries, new Map(), new Set(), h).candidates
    assert.ok(!cands(host).some((c) => c.rel === "cab"))
    const closed = f.read()
    for (const e of closed.entries) {
      e.state = "used"
      e.closedAt = new Date().toISOString()
    }
    f.write(closed)
    const later = { now: Date.now() + PREVIEW_GRACE_MS + 1000, graceMs: PREVIEW_GRACE_MS, folderDays: FOLDER_DAYS }
    assert.deepEqual(
      cands(later)
        .filter((c) => c.rel === "cab")
        .map((c) => c.path),
      [join(previews, "cab")],
    )
  } finally {
    f.clean()
  }
})

// 세션 임시 폴더처럼 다른 일의 문서가 함께 있는 폴더를 만들고, 카드의 복사본 폴더에 든 이름을 돌려주는 도우미
function crowded(f: ReturnType<typeof fixture>, files: Record<string, string>) {
  const dir = join(f.root, "tmp/session")
  mkdirSync(dir, { recursive: true })
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
  const add = (preview: string, kind = "post", extra: string[] = []) => f.run(["add", "cab", "--title", "제목", "--kind", kind, "--preview", join(dir, preview), "--run", "R", "--replace", ...extra])
  const copyDir = () => {
    const preview = f.read().entries.at(-1)!.preview!
    return resolve(preview.source?.path ?? preview.path, "..")
  }
  return {
    dir,
    add,
    copyDir,
    bodies: () =>
      readdirSync(copyDir())
        .filter((name) => name.endsWith(".md"))
        .sort(),
  }
}

const embedded = (body: string) => marked(`<script type="text/markdown" id="src">${body}</script>`)
test("같은 폴더에 있는 다른 일의 문서는 복사하지 않고, 그 문서가 바뀌어도 복사본 폴더를 새로 만들지 않는다", async () => {
  const f = fixture()
  try {
    const s = crowded(f, { "preview.html": embedded("# 올릴 글\n\n본문이다\n"), "body.md": "# 올릴 글\n\n본문이다\n", "memo.md": "다른 일의 메모", "spec-login.md": "다른 worker 의 지시문" })
    assert.equal((await s.add("preview.html")).code, 0)
    assert.deepEqual(s.bodies(), ["body.md"])
    const first = s.copyDir()
    writeFileSync(join(s.dir, "memo.md"), "고친 메모")
    assert.equal((await s.add("preview.html")).code, 0)
    assert.equal(s.copyDir(), first)
    assert.equal(readFileSync(join(s.dir, "memo.md"), "utf8"), "고친 메모")
  } finally {
    f.clean()
  }
})
test("미리보기가 담은 본문은 이름이 달라도 복사하고, 그 본문이 바뀐 미리보기는 새 폴더에 복사한다", async () => {
  const f = fixture()
  try {
    // 본문 둘을 한 파일로 이어 붙여 미리보기를 만들고 등록은 각자의 파일로 하는 꼴(content-preview 의 「본문이 여럿일 때」)
    const page = (reply: string) => embedded(`# 1. 첫 댓글\n첫 본문\n둘째 줄\n\n# 2. 답글\n${reply}\n`)
    const s = crowded(f, { "all.html": page("답글 v1"), "comment-1.md": "첫 본문\r\n둘째 줄\r\n", "reply.md": "답글 v1\n", "memo.md": "첫 본문과 상관없는 메모" })
    assert.equal((await s.add("all.html")).code, 0)
    assert.deepEqual(s.bodies(), ["comment-1.md", "reply.md"])
    const first = s.copyDir()
    writeFileSync(join(s.dir, "all.html"), page("답글 v2"))
    writeFileSync(join(s.dir, "reply.md"), "답글 v2\n")
    assert.equal((await s.add("all.html")).code, 0)
    assert.notEqual(s.copyDir(), first)
    assert.equal(readFileSync(join(first, "reply.md"), "utf8"), "답글 v1\n")
    assert.equal(readFileSync(join(s.copyDir(), "reply.md"), "utf8"), "답글 v2\n")
  } finally {
    f.clean()
  }
})
test("임시 폴더의 Markdown 미리보기는 링크한 옆 문서만 함께 복사한다", async () => {
  const f = fixture()
  try {
    const s = crowded(f, { "plan.md": "# 데모\n\n[근거](evidence.md#실측)를 본다. `notes.md` 는 이름만 적었다\n", "evidence.md": "# 근거", "notes.md": "메모" })
    const added = await s.add("plan.md", "spec")
    assert.equal(added.code, 0, added.err)
    assert.deepEqual(s.bodies(), ["evidence.md", "plan.md"])
  } finally {
    f.clean()
  }
})
test("관계를 알 수 없어 복사하지 않은 문서는 개수와 이름을 한 줄로 알리고, 안내대로 --body 로 고르면 함께 복사한다", async () => {
  const f = fixture()
  try {
    const s = crowded(f, { "approval.html": marked("<p>메신저 글</p>"), "a.md": "가", "b.md": "나", "c.md": "다", "d.md": "라" })
    const result = await s.add("approval.html")
    assert.equal(result.code, 0, result.err)
    assert.deepEqual(s.bodies(), [])
    const notices = result.err.split("\n").filter((line) => line.includes("관계를 알 수 없"))
    assert.equal(notices.length, 1, result.err)
    assert.match(notices[0], /4개.*a\.md, b\.md, c\.md 외 1개/)
    assert.match(notices[0], /같은 명령에 --body <파일> 을 더해/)
    const again = await s.add("approval.html", "post", ["--body", join(s.dir, "a.md"), "--body", join(s.dir, "d.md")])
    assert.equal(again.code, 0, again.err)
    assert.match(again.err, /본문 2개 함께/)
    assert.match(again.err, /2개.*b\.md, c\.md\)/)
    assert.deepEqual(s.bodies(), ["a.md", "d.md"])
  } finally {
    f.clean()
  }
})
test("--body 로 옆의 .md 가 아닌 것을 주면 카드를 올리지 않고 이유를 알린다", async () => {
  const f = fixture()
  try {
    const s = crowded(f, { "approval.html": marked("<p>글</p>"), "note.txt": "글" })
    mkdirSync(join(s.dir, "sub"))
    writeFileSync(join(s.dir, "sub/inner.md"), "하위")
    mkdirSync(join(s.dir, "folder.md"))
    writeFileSync(join(s.dir, "big.md"), "x".repeat(BODY_COPY_MAX_BYTES + 1))
    symlinkSync(join(s.dir, "sub/inner.md"), join(s.dir, "link.md"))
    for (const body of ["missing.md", "note.txt", "sub/inner.md", "folder.md", "big.md", "link.md", "note.txt/x.md", `${"글".repeat(300)}.md`]) {
      const result = await s.add("approval.html", "post", ["--body", join(s.dir, body)])
      assert.equal(result.code, 2, body)
      assert.ok(result.err.includes(join(s.dir, body)), result.err)
    }
    assert.equal((await f.run(["add", "a", "--title", "제목", "--kind", "command", "--command", "ls", "--body", "a.md", "--run", "R"])).code, 2)
    assert.ok(!existsSync(f.file))
  } finally {
    f.clean()
  }
})
test("기능 폴더의 옆 문서가 한도를 넘으면 설계와 링크한 문서를 먼저 복사하고 넘친 문서를 알린다", async () => {
  const f = fixture()
  try {
    const dir = join(f.root, "docs/features/orch/demo")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "spec.md"), "# 데모\n\n[근거](z-linked.md)\n")
    for (const name of ["design.md", "z-linked.md", ...Array.from({ length: BODY_COPY_MAX_FILES }, (_, n) => `a-${n}.md`)]) writeFileSync(join(dir, name), name)
    const added = await f.run(["add", "cab", "--title", "제목", "--kind", "spec", "--preview", join(dir, "spec.md"), "--run", "R"])
    assert.equal(added.code, 0, added.err)
    const names = readdirSync(resolve(f.read().entries.at(-1)!.preview!.path, ".."))
    assert.ok(names.includes("design.md") && names.includes("z-linked.md"), names.join())
    assert.equal(added.err.split("\n").filter((line) => line.includes("한도 초과")).length, 2)
  } finally {
    f.clean()
  }
})
test("링크를 거친 경로로 준 --body 도 같은 폴더의 본문으로 받는다", async () => {
  const f = fixture()
  try {
    const s = crowded(f, { "approval.html": marked("<p>글</p>"), "a.md": "글" })
    const alias = join(f.root, "alias")
    symlinkSync(s.dir, alias)
    const added = await s.add("approval.html", "post", ["--body", join(alias, "a.md")])
    assert.equal(added.code, 0, added.err)
    assert.deepEqual(s.bodies(), ["a.md"])
  } finally {
    f.clean()
  }
})
test("--keep-open 으로 올린 카드는 본문을 복사시키는 옵션을 따로 안내하고, 열린 카드를 그대로 두면 복사하지 않았다고 알린다", async () => {
  const f = fixture()
  try {
    const s = crowded(f, { "approval.html": marked("<p>글</p>"), "a.md": "글" })
    const args = ["add", "cab", "--title", "제목", "--kind", "post", "--preview", join(s.dir, "approval.html"), "--run", "R"]
    const first = await f.run([...args, "--keep-open"])
    assert.match(first.err, /--keep-open 대신 --replace 와 --body <파일> 을 더해/)
    const kept = await f.run([...args, "--keep-open", "--body", join(s.dir, "a.md")])
    assert.match(kept.out, /kept$/)
    assert.match(kept.err, /복사하지 않았다.*--keep-open 대신 --replace/)
    assert.equal((await f.run([...args, "--replace", "--body", join(s.dir, "a.md")])).code, 0)
    assert.deepEqual(s.bodies(), ["a.md"])
  } finally {
    f.clean()
  }
})
test("옆 문서가 없거나 모두 관계있으면 복사하지 않은 문서를 알리지 않는다", async () => {
  const f = fixture()
  try {
    const s = crowded(f, { "preview.html": marked("<p>글</p>"), "body.md": "글" })
    assert.doesNotMatch((await s.add("preview.html")).err, /관계를 알 수 없/)
  } finally {
    f.clean()
  }
})
test("previews 안에서도 기존 확인 경로는 유지하고 비교 사본은 카드 폴더에 둔다", async () => {
  const f = fixture()
  try {
    const result = await f.orch(["board", "approval", "add", "demo", "--title", "제목", "--kind", "post", "--preview", f.preview, "--run", "R"])
    assert.equal(result.code, 0, result.err)
    assert.equal(f.read().entries.at(-1)!.preview!.path, f.preview)
    assert.deepEqual(readdirSync(join(f.root, ".orch/previews")), ["demo"])
    assert.doesNotMatch(result.err, /복사/)
  } finally {
    f.clean()
  }
})
test("command 카드에 한글 문장을 주면 저장하지 않고 --kind step 을 안내한다", async () => {
  const f = fixture()
  try {
    const result = await f.run(["add", "cmd", "--title", "명령", "--kind", "command", "--command", "다른 맥에서 배포를 확인해 주세요", "--run", "R"])
    assert.equal(result.code, 2)
    assert.match(result.err, /--kind step/)
    assert.equal(existsSync(f.file), false)
    const ok = await f.run(["add", "cmd", "--title", "명령", "--kind", "command", "--command", "gcloud auth login", "--run", "R"])
    assert.equal(ok.code, 0, ok.err)
  } finally {
    f.clean()
  }
})
test("--link 를 여러 번 받아 저장하고 list 줄 끝에 보이며 https 가 아닌 주소는 거절한다", async () => {
  const f = fixture()
  try {
    const added = await f.add("demo", "post", ["--link", "https://github.com/o/r/pull/1", "--link", "https://example.com/task/2"])
    assert.equal(added.code, 0, added.err)
    assert.deepEqual(f.read().entries.at(-1)!.links, ["https://github.com/o/r/pull/1", "https://example.com/task/2"])
    assert.match((await f.run(["list"])).out, /^APPROVAL demo post .* 제목 https:\/\/github\.com\/o\/r\/pull\/1 https:\/\/example\.com\/task\/2$/)
    const bad = await f.add("other", "post", ["--link", "http://example.com/x"])
    assert.equal(bad.code, 2)
    assert.match(bad.err, /https 주소만 받는다: http:\/\/example\.com\/x/)
    assert.equal(
      f.read().entries.some((entry) => entry.id === "other"),
      false,
    )
  } finally {
    f.clean()
  }
})
test("approval add 의 worker 판정이 Orca 시간 초과면 한 번 다시 묻고, 두 번째 판정을 쓴다", async () => {
  const sequence = (...results: SelfCheck[]) => {
    const calls: SelfCheck[] = [...results]
    let n = 0
    return {
      check: async () => {
        n++
        return calls.shift()!
      },
      count: () => n,
    }
  }
  const notes: string[] = []
  const late = sequence({ worker: null, timeout: true, ms: 33_300 }, { worker: false, timeout: false, ms: 900 })
  assert.deepEqual(await checkSelfWorkerRetrying((line) => notes.push(line), late.check), { worker: false, timeout: false, ms: 900, retried: true })
  assert.equal(late.count(), 2)
  assert.deepEqual(notes, ["worker 판정이 Orca 응답 지연으로 33초 만에 시간을 넘겼다. 한 번 다시 묻는다"])
  const twice = sequence({ worker: null, timeout: true, ms: 33_300 }, { worker: null, timeout: true, ms: 33_300 })
  assert.equal((await checkSelfWorkerRetrying(() => {}, twice.check)).worker, null)
  assert.equal(twice.count(), 2)
  for (const first of [
    { worker: null, timeout: false, ms: 10 },
    { worker: true, timeout: false, ms: 10 },
    { worker: false, timeout: false, ms: 10 },
  ]) {
    const once = sequence(first)
    const quiet: string[] = []
    assert.equal((await checkSelfWorkerRetrying((line) => quiet.push(line), once.check)).retried, false)
    assert.equal(once.count(), 1)
    assert.deepEqual(quiet, [])
  }
})

// 승인한 demo 카드가 있는 저장소. 쓰면 안 되는 호출 뒤에도 승인이 남았는지 본다
async function approvedFixture() {
  const f = fixture()
  assert.equal((await f.add()).code, 0)
  f.approve()
  return { ...f, state: () => f.read().entries[0].state }
}

test("누른 창이나 카드를 올린 창이 worker 이면 신호를 보낸 창이 worker 가 아니어도 승인을 쓰지 않는다", async (t) => {
  const f = fixture()
  t.after(f.clean)
  assert.equal((await f.run(["add", "demo", "--title", "제목", "--kind", "post", "--preview", f.preview, "--run", "R"], { ORCA_TERMINAL_HANDLE: "term_register" })).code, 0)
  const payload = f.approve()
  const inbox = { args: ["inbox"], stdout: envelope({ messages: [{ from_handle: "term_sender", payload }] }) }
  for (const worker of ["term_p", "term_register"]) {
    f.fake.setRules([inbox, { stdout: workers([worker]) }])
    const result = await f.run(["check", "demo", "--version", "1"])
    assert.equal(result.code, 1, worker)
    assert.match(result.out, /worker 가 보냄/, worker)
    assert.equal(f.read().entries[0].state, "approved", worker)
  }
})
test("모르는 동작이나 남는 이름을 주면 승인을 쓰거나 대기를 거두지 않고 사용법 오류로 끝난다", async (t) => {
  const f = await approvedFixture()
  t.after(f.clean)
  assert.equal((await f.add("second")).code, 0)
  for (const args of [
    ["approve", "demo"],
    ["check", "demo", "second"],
    ["cancel", "second", "demo"],
  ]) {
    assert.equal((await f.run(args)).code, 2, args.join(" "))
    assert.deepEqual(
      f.read().entries.map((entry) => entry.state),
      ["approved", "open"],
      args.join(" "),
    )
  }
})
test("--peek 를 붙여 거두거나 올리려 하면 실제로 거두거나 올리지 않고 사용법 오류로 끝난다", async (t) => {
  const f = fixture()
  t.after(f.clean)
  assert.equal((await f.add()).code, 0)
  const before = readFileSync(f.file, "utf8")
  assert.equal((await f.run(["cancel", "demo", "--peek"])).code, 2)
  assert.equal((await f.add("second", "post", ["--peek"])).code, 2)
  assert.equal(readFileSync(f.file, "utf8"), before)
})
test("--version 을 받지 않는 cancel 과 list 에 주면 새로 올린 카드를 거두지 않고 사용법 오류로 끝난다", async (t) => {
  const f = fixture()
  t.after(f.clean)
  for (const version of [1, 2]) assert.match((await f.add()).out, new RegExp(`^APPROVAL-ADD demo post ${version}`))
  const before = readFileSync(f.file, "utf8")
  for (const args of [
    ["cancel", "demo", "--version", "1"],
    ["cancel", "demo", "--version", "2", "--reason", "chat"],
    ["list", "--version", "2"],
  ]) {
    const result = await f.run(args)
    assert.equal(result.code, 2, args.join(" "))
    assert.equal(result.out, "", args.join(" "))
    assert.match(result.err, /--version 은 add, check, decline-check 에만 준다/, args.join(" "))
    assert.equal(readFileSync(f.file, "utf8"), before, args.join(" "))
  }
  // 버전 없이 거두는 일은 전과 같다
  assert.equal((await f.run(["cancel", "demo"])).out, "APPROVAL-CANCEL demo")
})
test("check 의 옵션을 잘못 적거나 거절 마무리 옵션을 주면 승인을 쓰지 않고 사용법 오류로 끝난다", async (t) => {
  const f = await approvedFixture()
  t.after(f.clean)
  for (const extra of [
    ["--verison", "2"],
    ["--version", "v1"],
    ["--version", "1", "--message-id", "msg_1", "--finish"],
  ]) {
    const result = await f.run(["check", "demo", ...extra])
    assert.equal(result.code, 2, extra.join(" "))
    assert.equal(result.out, "", extra.join(" "))
    assert.equal(f.state(), "approved", extra.join(" "))
  }
})
test("check 와 cancel 에 --help 를 붙이면 사용법만 내고 승인을 쓰거나 대기를 거두지 않는다", async (t) => {
  const f = await approvedFixture()
  t.after(f.clean)
  assert.equal((await f.add("second")).code, 0)
  const before = readFileSync(f.file, "utf8")
  for (const args of [
    ["check", "demo", "--version", "1"],
    ["cancel", "second"],
  ]) {
    const help = await f.run([...args, "--help"])
    assert.equal(help.code, 0)
    assert.match(help.out, new RegExp(`orch board approval ${args[0]}`))
    assert.equal(readFileSync(f.file, "utf8"), before, args[0])
  }
})
test("거절 마무리에 메시지 번호나 --finish 나 닫을 대상이 빠지면 거절 기록과 보드를 그대로 두고 사용법 오류로 끝난다", async (t) => {
  const f = await declineFixture({ item: { status: "wait", next: [postStep] }, step: 1 })
  t.after(f.clean)
  const { connection } = JSON.parse((await f.run(declineArgs)).out)
  const board = readFileSync(f.board, "utf8")
  for (const args of [
    ["decline-check", "demo", "--version", "1", "--finish"],
    [...declineArgs, ...stepArgs(connection.itemFingerprint)],
    [...declineArgs, "--finish", ...fingerprintArgs(connection.itemFingerprint)],
  ]) {
    assert.equal((await f.run(args)).code, 2, args.join(" "))
    assert.equal(f.read().entries[0].declineHandledAt, undefined, args.join(" "))
    assert.equal(readFileSync(f.board, "utf8"), board, args.join(" "))
  }
})
test("단계 진행 카드의 미리보기가 spec.md 여도 스펙 확인을 적으라는 할 일을 붙이지 않는다", async (t) => {
  const f = fixture()
  t.after(f.clean)
  const spec = join(f.root, "docs/features/demo/spec.md")
  mkdirSync(join(f.root, "docs/features/demo"), { recursive: true })
  writeFileSync(spec, "# 데모\n")
  const added = await f.run(["add", "step-x-2", "--title", "제목", "--kind", "step", "--item", "x", "--step", "2", "--preview", spec, "--run", "R"])
  assert.equal(added.code, 0, added.err)
  assert.equal(f.read().entries[0].then, null)
})
test("Orca 밖의 셸에서도 직접 실행이 아닌 승인 대기는 올린다", async (t) => {
  const f = fixture()
  t.after(f.clean)
  const added = await f.run(["add", "demo", "--title", "제목", "--kind", "post", "--preview", f.preview, "--run", "R"], { ORCA_TERMINAL_HANDLE: undefined })
  assert.equal(added.code, 0, added.err)
  assert.equal(f.read().entries[0].terminal, null)
})
test("Orca 가 답하지 않아 지금 Run 을 몰라도 열린 승인 대기는 볼 수 있다", async (t) => {
  const f = fixture()
  t.after(f.clean)
  assert.equal((await f.add()).code, 0)
  f.register("run_a", "term_old")
  f.fake.setRules([{ code: 1 }])
  const listed = await f.run(["list"])
  assert.equal(listed.code, 0, listed.out + listed.err)
  assert.match(listed.out, /^APPROVAL demo post /)
})
test("worker 인지 묻는 사이 미리보기가 바뀌면 처음 읽은 내용과 다른 카드를 올리지 않는다", async (t) => {
  const f = fixture()
  t.after(f.clean)
  f.fake.onWorkerList(() => writeFileSync(f.preview, marked("<p>그 사이 바뀐 글</p>")))
  const added = await f.add()
  assert.equal(added.code, 1, added.out)
  assert.match(added.err, /미리보기가 바뀌었다/)
  assert.equal(existsSync(f.file), false)
})
test("한도와 크기가 같은 1MB 본문은 --body 로 고를 수 있다", async (t) => {
  const f = fixture()
  t.after(f.clean)
  const s = crowded(f, { "approval.html": marked("<p>글</p>"), "big.md": "x".repeat(BODY_COPY_MAX_BYTES) })
  const added = await s.add("approval.html", "post", ["--body", join(s.dir, "big.md")])
  assert.equal(added.code, 0, added.err)
  assert.deepEqual(s.bodies(), ["big.md"])
})

// 지식 묶음 상태(knowledge.json)와 그 본문을 담은 미리보기, 보낼 후보(a)와 저장소 문서 후보(doc)가 있는 저장소
function knowledgeFixture(t: { after: (action: () => void) => void }, key = "2026-12-12-2") {
  const f = fixture()
  t.after(f.clean)
  const id = `knowledge-${key}`
  const file = join(f.root, ".orch/state/knowledge.json")
  mkdirSync(join(f.root, ".orch/state"), { recursive: true })
  mkdirSync(join(f.root, ".orch/knowledge"), { recursive: true })
  for (const [name, kind] of [
    ["a", "새 사실"],
    ["doc", "저장소 문서"],
  ])
    writeFileSync(join(f.root, `.orch/knowledge/${name}.md`), `---\n종류: ${kind}\n층: team\n주제: 주제\n상태: 후보\n---\n- 2026-12-12 | 사실 | 실측 | 코디네이터\n`)
  const state = (): KnowledgeState => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { days: {}, syncedOn: null })
  const day = (change: Partial<KnowledgeState["days"][string]>) => {
    const now = state()
    now.days[key] = { ...(now.days[key] ?? { candidates: {}, approved: null, delivery: null, run: null }), ...change }
    writeFileSync(file, JSON.stringify(now))
  }
  // 묶음을 새로 만든 것처럼 확인본과 미리보기를 함께 바꾼다
  const bundle = (markdown: string, candidates: Record<string, number> = { a: 1 }) => {
    day({ candidates, snapshot: { hash: sha256(markdown), candidates } })
    writeFileSync(f.preview, embedded(markdown))
  }
  bundle("첫 사실")
  const setCard = (change: Partial<ApprovalFile["entries"][number]>) => {
    const data = f.read()
    Object.assign(data.entries.at(-1)!, change)
    f.write(data)
  }
  return { ...f, id, state, day, bundle, setCard, raise: (extra: string[] = []) => f.add(id, "post", extra) }
}

test("지식 묶음을 올린 뒤 미리보기 파일을 다시 렌더링해도 카드는 사용자가 본 내용을 지키고 승인을 확인할 수 있다", async (t) => {
  const f = knowledgeFixture(t)
  assert.equal((await f.raise()).code, 0)
  const shown = readFileSync(f.preview, "utf8")
  f.bundle("다시 묶은 사실")
  assert.equal(readFileSync(f.read().entries[0].preview!.path, "utf8"), shown)
  f.approve()
  assert.equal((await f.run(["check", f.id, "--version", "1", "--peek"])).out, `APPROVAL-OK ${f.id}`)
})
test("지식 묶음을 올리는 사이 본문은 같고 겉 HTML 만 바뀌어도 처음 읽은 해시로 카드를 올리지 않는다", async (t) => {
  const f = knowledgeFixture(t)
  const changed = readFileSync(f.preview, "utf8").replace("<body>", "<body><p>다른 겉모습</p>")
  f.fake.onWorkerList(() => writeFileSync(f.preview, changed))
  assert.equal((await f.raise()).code, 1)
  assert.equal(existsSync(f.file), false)
})
test("지식 묶음을 글 등록이 아닌 종류로 올리면 거절한다", async (t) => {
  const f = knowledgeFixture(t)
  assert.equal((await f.add(f.id, "spec")).code, 1)
  assert.equal(existsSync(f.file), false)
})
test("승인을 쓴 카드나 채팅으로 승인한 지식 묶음은 다시 올려 두 번 보내게 하지 않는다", async (t) => {
  for (const settle of ["used", "chat"] as const) {
    const f = knowledgeFixture(t)
    assert.equal((await f.raise()).code, 0)
    f.setCard({ state: settle === "used" ? "used" : "cancelled", closedAt: new Date().toISOString() })
    if (settle === "chat") f.day({ approved: { card: f.id, version: "chat" } })
    const again = await f.raise(["--replace"])
    assert.equal(again.code, 1, settle)
    assert.match(again.err, /승인을 받은 지식 묶음/, settle)
    assert.equal(f.read().entries.length, 1, settle)
  }
})
test("고쳐 달라거나 거둔 지식 카드를 같은 내용으로 다시 올리면 닫힌 카드를 지키지 않고 새 카드를 연다", async (t) => {
  for (const state of ["revise", "cancelled"] as const) {
    const f = knowledgeFixture(t)
    assert.equal((await f.raise()).code, 0)
    f.setCard({ state, closedAt: new Date().toISOString() })
    assert.equal((await f.raise()).out, `APPROVAL-ADD ${f.id} post 2`, state)
    assert.equal(f.read().entries.at(-1)!.state, "open", state)
  }
})
test("열린 지식 카드의 미리보기 복사본이 망가졌으면 같은 내용을 다시 올릴 때 새 카드로 바꾼다", async (t) => {
  const f = knowledgeFixture(t)
  assert.equal((await f.raise()).code, 0)
  writeFileSync(f.read().entries[0].preview!.path, "망가짐")
  assert.equal((await f.raise()).out, `APPROVAL-ADD ${f.id} post 2 replaced`)
  f.approve()
  assert.equal((await f.run(["check", f.id, "--version", "2", "--peek"])).out, `APPROVAL-OK ${f.id}`)
})
test("지식 묶음의 내용이 바뀌었는데 --keep-open 을 주면 옛 카드를 최신인 것처럼 남기지 않고 거절한다", async (t) => {
  const f = knowledgeFixture(t)
  assert.equal((await f.raise()).code, 0)
  f.bundle("새 사실", { a: 2 })
  const kept = await f.raise(["--keep-open"])
  assert.equal(kept.code, 1, kept.out)
  assert.equal(kept.out, "")
  assert.match(kept.err, /--replace/)
})
test("카드를 올린 뒤 저장소 문서만 남게 다시 묶어도 그 카드에 보인 보낼 후보로 판단해 승인을 쓰지 않는다", async (t) => {
  const f = knowledgeFixture(t)
  assert.equal((await f.raise()).code, 0)
  f.bundle("문서만 남은 묶음", { doc: 1 })
  f.approve()
  const result = await f.run(["check", f.id, "--version", "1"])
  assert.equal(result.code, 1)
  assert.match(result.out, /지식 묶음은 보내기 명령이 확인함/)
  assert.equal(f.read().entries[0].state, "approved")
})
test("확인본 기록이 없던 때 올린 지식 카드의 승인도 check 가 쓰지 않고 보내기에 남긴다", async (t) => {
  const f = knowledgeFixture(t, "2026-12-12")
  f.day({ snapshot: undefined })
  assert.equal((await f.raise()).code, 0)
  f.approve()
  const result = await f.run(["check", f.id, "--version", "1"])
  assert.equal(result.code, 1)
  assert.match(result.out, /지식 묶음은 보내기 명령이 확인함/)
  assert.equal(f.read().entries[0].state, "approved")
})
test("지식 진행 표시가 깨져도 지식 묶음이 아닌 카드는 올리고 승인을 확인할 수 있다", async (t) => {
  const f = knowledgeFixture(t)
  writeFileSync(join(f.root, ".orch/state/knowledge.json"), "{")
  const added = await f.add()
  assert.equal(added.code, 0, added.err)
  f.approve()
  const checked = await f.run(["check", "demo", "--version", "1"])
  assert.equal(checked.code, 0, checked.err)
  assert.equal(checked.out, "APPROVAL-OK demo")
})

// 보드를 함께 쓰는 다른 저장소. finish.board 가 boardRoot 의 보드를 가리킨다
function sharingRepo(t: { after: (action: () => void) => void }, boardRoot: string) {
  const f = fixture()
  t.after(f.clean)
  const config = join(f.root, ".orch/config.json")
  writeFileSync(config, JSON.stringify({ finish: { board: join(boardRoot, ".orch/board.json") } }))
  // ORCH_DIR 을 지워 저장소마다 자기 .orch 를 쓰게 한다
  return { ...f, config, run: (args: string[], extra: Record<string, string | undefined> = {}, repo = f.root) => f.run(args, { ORCH_DIR: undefined, ...extra }, repo) }
}

const signal = (payload: unknown): FakeRule[] => [{ args: ["inbox"], stdout: envelope({ messages: [{ from_handle: "term_sender", payload }] }) }, { stdout: workers() }]
test("보드 주인 저장소의 지식 카드를 다른 저장소에서 확인하면 승인을 쓰지 않고 그 저장소를 알린다", async (t) => {
  const owner = knowledgeFixture(t)
  const other = sharingRepo(t, owner.root)
  assert.equal((await owner.raise()).code, 0)
  other.fake.setRules(signal(owner.approve()))
  const before = readFileSync(owner.file, "utf8")
  const result = await other.run(["check", owner.id, "--version", "1"])
  assert.equal(result.code, 1, result.out)
  assert.equal(
    result.out,
    `APPROVAL-REJECT ${owner.id} 다른 저장소의 지식 카드. 다음: 승인은 그대로 남아 있다. 카드를 올린 저장소 ${owner.root} 의 메인 세션이 orch board approval check ${owner.id} --version <신호의 버전> 을 다시 부른다`,
  )
  assert.equal(readFileSync(owner.file, "utf8"), before)
  // 알려 준 저장소에서 부르면 전처럼 보내기 명령을 안내한다
  assert.match((await owner.run(["check", owner.id, "--version", "1"])).out, /지식 묶음은 보내기 명령이 확인함/)
})
test("같은 보드를 쓰는 두 저장소는 서로의 지식 카드를 쓰지 않고, 자기 지식 카드와 지식이 아닌 카드는 전처럼 확인한다", async (t) => {
  const board = fixture()
  t.after(board.clean)
  const [mine, other] = [sharingRepo(t, board.root), sharingRepo(t, board.root)]
  const raise = (id: string) => mine.run(["add", id, "--title", "제목", "--kind", "post", "--preview", mine.preview, "--run", "R"])
  const id = /knowledge-[0-9a-f]{8}-2026-12-12/.exec((await raise("knowledge-2026-12-12")).err)![0]
  assert.equal((await raise(id)).code, 0)
  const rules = signal(board.approve())
  for (const repo of [mine, other, board]) repo.fake.setRules(rules)
  for (const repo of [other, board]) {
    const result = await repo.run(["check", id, "--version", "1"], { ORCH_DIR: undefined })
    assert.equal(result.code, 1, result.out)
    assert.ok(result.out.includes(`다른 저장소의 지식 카드. 다음: 승인은 그대로 남아 있다. 카드를 올린 저장소 ${mine.root} 의 메인 세션이 `), result.out)
    assert.equal(board.read().entries[0].state, "approved")
  }
  // 올린 저장소를 확인하지 못하면 경로를 지어내지 않고 카드를 올린 Run 을 알린다
  const config = readFileSync(mine.config, "utf8")
  writeFileSync(mine.config, "{}")
  assert.match((await other.run(["check", id, "--version", "1"])).out, /카드를 올린 저장소\(Run R\) 의 메인 세션이 orch board approval check/)
  writeFileSync(mine.config, config)
  assert.equal((await mine.run(["check", id, "--version", "1"])).out, `APPROVAL-OK ${id}`)
  assert.equal(board.read().entries[0].state, "used")
  assert.equal((await raise("demo")).code, 0)
  other.fake.setRules(signal(board.approve()))
  assert.equal((await other.run(["check", "demo", "--version", "2"])).out, "APPROVAL-OK demo")
})

// 보드를 함께 쓰는 저장소가 올려 승인받은 지식 카드. id 를 주면 옛 꼴로 올린 카드처럼 승인 파일의 id 를 바꾼다
async function approvedShared(t: { after: (action: () => void) => void }, oldId?: string) {
  const board = fixture()
  t.after(board.clean)
  const mine = sharingRepo(t, board.root)
  const raise = (id: string) => mine.run(["add", id, "--title", "지식 묶음 '첫째'", "--kind", "post", "--preview", mine.preview, "--then", "후보를 보낸다", "--run", "R"])
  const id = /knowledge-[0-9a-f]{8}-2026-12-12/.exec((await raise("knowledge-2026-12-12")).err)![0]
  assert.equal((await raise(id)).code, 0)
  if (oldId) {
    const data = board.read()
    data.entries[0].id = oldId
    board.write(data)
  }
  mine.fake.setRules(signal(board.approve()))
  return { board, mine, id: oldId ?? id, newId: id }
}

// 거절 줄이 안내한 명령을 그대로 부르고 승인받은 뒤 확인한다. 안내대로 하면 풀려야 한다
async function followRaise(card: Awaited<ReturnType<typeof approvedShared>>, out: string, newId: string, repo: string) {
  const command = /orch board approval (add .+) 로 다시 올려/.exec(out)
  assert.ok(command, out)
  const added = await card.mine.run([...shSplit(command[1]), "--run", "R"], {}, repo)
  assert.equal(added.out, `APPROVAL-ADD ${newId} post 2`, added.err)
  const [old, raised] = card.board.read().entries
  assert.deepEqual([raised.title, raised.then, raised.preview!.sha256], [old.title, old.then, old.preview!.sha256])
  card.mine.fake.setRules(signal(card.board.approve()))
  assert.equal((await card.mine.run(["check", newId, "--version", "2"], {}, repo)).out, `APPROVAL-OK ${newId}`)
}

test("보드를 함께 쓰는 저장소가 옛 꼴 id 로 올린 자기 지식 카드를 확인하면 승인을 쓰지 않고, 안내한 명령으로 새 id 의 승인을 받을 수 있다", async (t) => {
  const card = await approvedShared(t, "knowledge-2026-12-12")
  const before = readFileSync(card.board.file, "utf8")
  const result = await card.mine.run(["check", card.id, "--version", "1"])
  assert.equal(result.code, 1, result.out)
  assert.equal(splitNext(result.out).head, `APPROVAL-REJECT ${card.id} 지식 카드 id 가 지금 꼴과 다름`)
  assert.equal(readFileSync(card.board.file, "utf8"), before)
  await followRaise(card, result.out, card.newId, card.mine.root)
})
test("홈 보드로 옮기기 전에 올린 지식 묶음 카드도 안내한 명령으로 다시 올리면 보내기 명령까지 이어진다", async (t) => {
  const board = fixture()
  t.after(board.clean)
  const mine = knowledgeFixture(t)
  const here = { ORCH_DIR: undefined }
  assert.equal((await mine.raise()).code, 0)
  mine.fake.setRules(signal(mine.approve()))
  mkdirSync(join(board.root, ".orch/state"), { recursive: true })
  board.write(mine.read())
  writeFileSync(join(mine.root, ".orch/config.json"), JSON.stringify({ finish: { board: join(board.root, ".orch/board.json") } }))
  const old = await mine.run(["check", mine.id, "--version", "1"], here)
  assert.equal(old.code, 1, old.out)
  const command = /orch board approval (add .+) 로 다시 올려/.exec(old.out)
  assert.ok(command, old.out)
  const added = await mine.run([...shSplit(command[1]), "--run", "R"], here)
  const newId = /^APPROVAL-ADD (knowledge-[0-9a-f]{8}-2026-12-12-2) post 2$/.exec(added.out)?.[1]
  assert.ok(newId, added.out + added.err)
  mine.fake.setRules(signal(board.approve()))
  assert.match((await mine.run(["check", newId, "--version", "2"], here)).out, new RegExp(`지식 묶음은 보내기 명령이 확인함\\. 다음: .*orch knowledge send --card ${newId} --version`))
})
test("저장소 폴더 이름을 바꾸고 옛 경로에 링크를 두면 새 경로에서 앞서 올린 지식 카드를 새 id 로 다시 올리게 안내한다", async (t) => {
  const card = await approvedShared(t)
  const moved = `${card.mine.root}-moved`
  t.after(() => rmSync(moved, { recursive: true, force: true }))
  renameSync(card.mine.root, moved)
  symlinkSync(moved, card.mine.root)
  const newId = /knowledge-[0-9a-f]{8}-2026-12-12/.exec(
    (await card.mine.run(["add", "knowledge-2026-12-12", "--title", "제목", "--kind", "post", "--preview", card.mine.preview, "--run", "R"], {}, moved)).err,
  )![0]
  assert.notEqual(newId, card.id)
  const result = await card.mine.run(["check", card.id, "--version", "1"], {}, moved)
  assert.equal(result.code, 1, result.out)
  assert.equal(splitNext(result.out).head, `APPROVAL-REJECT ${card.id} 지식 카드 id 가 지금 꼴과 다름`)
  assert.equal(card.board.read().entries[0].state, "approved")
  await followRaise(card, result.out, newId, moved)
})
test("다른 저장소가 옛 꼴 id 로 올린 지식 카드는 자기 카드로 보지 않고 올린 저장소의 메인 세션이 부르게 안내한다", async (t) => {
  const card = await approvedShared(t, "knowledge-2026-12-12")
  const other = sharingRepo(t, card.board.root)
  const result = await other.run(["check", card.id, "--version", "1"])
  assert.equal(result.code, 1, result.out)
  assert.match(result.out, /다른 저장소의 지식 카드\. 다음: .*카드를 올린 저장소\(Run R\) 의 메인 세션이 orch board approval check/)
})
test("check 도움말이 다른 저장소의 지식 카드를 누가 확인하는지 알린다", () => {
  assert.match(APPROVAL_CHECK.purpose, /다른 저장소의 지식 카드.*그 카드를 올린 저장소의 메인 세션이 부른다/)
})

test("--then-run 은 실행할 명령을 낱말로 저장하고 승인 뒤 할 일에도 보인다", async () => {
  const f = fixture()
  try {
    const bound = ["--then-run", "HOST=a API_TOKEN=abc chat send --room '1 2'"]
    assert.equal((await f.add("demo", "post", bound)).code, 0)
    const card = f.read().entries.at(-1)
    assert.deepEqual(card?.thenRun, ["HOST=a", "chat", "send", "--room", "1 2"])
    assert.equal(card?.then, "실행할 명령: HOST=a chat send --room '1 2'")
    assert.equal((await f.add("demo", "post", [...bound, "--then", "보고한다"])).code, 0)
    assert.equal(f.read().entries.at(-1)?.then, "보고한다 / 실행할 명령: HOST=a chat send --room '1 2'")
    assert.doesNotMatch(readFileSync(f.file, "utf8"), /abc/)
    const kept = await f.add("demo", "post", ["--keep-open", "--then-run", "chat send --room 9"])
    assert.equal(kept.code, 0)
    assert.match(kept.err, /--then-run 의 명령을 묶지 않았다/)
  } finally {
    f.clean()
  }
})

test("--then-run 은 변수나 연산자가 있는 글과 command 종류를 저장하지 않고 2 로 거절한다", async () => {
  const f = fixture()
  try {
    for (const text of ["", "chat send $ROOM", "chat send 1; ls", "HOST=a", "chat send | tee x"]) {
      const bad = await f.add("demo", "post", ["--then-run", text])
      assert.equal(bad.code, 2, text)
      assert.match(bad.err, /대상까지 적는다/)
    }
    assert.match((await f.add("demo", "post", ["--then-run", "bash -c 'chat send 1'"])).err, /sh -c 의 글이 아니라/)
    const secret = await f.add("demo", "post", ["--then-run", "chat send 1 --token abc"])
    assert.match(secret.err, /비밀값이 든 인자 앞까지만/)
    const mixed = await f.add("demo", "post", ["--then-run", `CONFIG='{"host":"a","token":"fake"}' chat send 1`])
    assert.equal(mixed.code, 2)
    assert.match(mixed.err, /비밀값만 가려낼 수 없는 값/)
    assert.doesNotMatch(mixed.err, /fake/)
    assert.doesNotMatch(secret.err, /abc/)
    const command = await f.run(["add", "demo", "--title", "제목", "--kind", "command", "--command", "chat send 1", "--run", "R", "--then-run", "chat send 1"])
    assert.equal(command.code, 2)
    assert.match(command.err, /command 종류에 주지 않는다/)
    assert.equal(existsSync(f.file), false)
  } finally {
    f.clean()
  }
})

test("같은 경로에 수정본을 덮어쓴 뒤 옛 카드가 정리돼도 직전 원문과 비교하고 사본이 없으면 보류한다", async (t) => {
  const f = fixture()
  t.after(f.clean)
  const show = (text: string) => writeFileSync(f.preview, marked('<script type="text/markdown" id="src">' + text + "</script>"))
  show("처음")
  assert.equal((await f.add()).code, 0)
  assert.deepEqual(await f.compare(), { canApprove: true, kind: "new", after: "처음" })
  show("나중")
  assert.equal((await f.add("demo", "post", ["--replace"])).code, 0)
  assert.equal((await f.compare()).canApprove, false)
  const file = f.read()
  const first = file.entries.shift()!
  f.write(file)
  show("아직 등록하지 않은 글")
  assert.deepEqual(await f.compare("demo", 2), { canApprove: true, kind: "revision", before: "처음", after: "나중" })
  rmSync(join(first.preview!.archive!.current.directory, "preview"))
  assert.equal((await f.compare("demo", 2)).canApprove, false)
})

test("시안과 Markdown을 각각 검사하고 다른 저장소와 폴더 링크, 파일 링크, 경로 이탈을 거절한다", async (t) => {
  const f = fixture(),
    other = fixture()
  t.after(f.clean)
  t.after(other.clean)
  const plan = join(f.root, ".orch/previews/demo/plan.md")
  writeFileSync(plan, "# 원문\n")
  assert.equal((await f.run(["add", "demo", "--title", "글", "--kind", "spec", "--preview", plan, "--run", "R"])).code, 0)
  const file = f.read()
  const preview = file.entries[0].preview!
  const archive = preview.archive!
  const dir = archive.current.directory
  const expected = { canApprove: true, kind: "new", after: "# 원문\n" }
  assert.deepEqual(await f.compare(), expected)
  mkdirSync(join(other.root, ".orch/state"), { recursive: true })
  other.write(file)
  assert.equal((await other.compare()).canApprove, false)
  for (const name of ["source.md", "preview"]) {
    const target = join(dir, name)
    const data = readFileSync(target)
    writeFileSync(target, "다른 글")
    assert.equal((await f.compare()).canApprove, false)
    rmSync(target)
    symlinkSync(name === "source.md" ? plan : preview.path, target)
    assert.equal((await f.compare()).canApprove, false)
    rmSync(target)
    writeFileSync(target, data)
  }
  renameSync(dir, dir + "-moved")
  symlinkSync(dir + "-moved", dir)
  assert.equal((await f.compare()).canApprove, false)
  rmSync(dir)
  renameSync(dir + "-moved", dir)
  archive.current.directory = dir + "/../" + dir.split("/").at(-1)
  f.write(file)
  assert.equal((await f.compare()).canApprove, false)
  delete preview.archive
  f.write(file)
  assert.deepEqual(await f.compare(), expected)
  rmSync(plan)
  assert.equal((await f.compare()).canApprove, false)
})

test("본문이 없는 생성기 시안은 옆 문서로 채우지 않고 이유를 돌려준다", async (t) => {
  const f = fixture()
  t.after(f.clean)
  writeFileSync(join(f.root, ".orch/previews/demo/body.md"), "옆 글")
  assert.equal((await f.add()).code, 0)
  const result = await f.compare()
  assert.ok(!result.canApprove && result.reason)
})

test("원래 파일과 카드 폴더가 달라도 열린 시안은 지키고 닫힌 뒤에는 기존 기한에 맞춰 정리한다", async (t) => {
  const f = fixture()
  t.after(f.clean)
  assert.equal((await f.add("separate")).code, 0)
  const file = f.read()
  const host = { now: Date.now() + (FOLDER_DAYS + 2) * 86400000, graceMs: PREVIEW_GRACE_MS, folderDays: FOLDER_DAYS }
  const removable = () => previewCandidates(join(f.root, ".orch/previews"), file.entries, new Map(), new Set(), host).candidates.some((c) => c.rel === "separate")
  assert.equal(removable(), false)
  file.entries[0].state = "cancelled"
  file.entries[0].closedAt = new Date().toISOString()
  assert.equal(removable(), true)
})

test("하위 폴더와 연결된 워크트리에서 올린 시안은 주 저장소에서 확인한다", async (t) => {
  const f = fixture()
  t.after(f.clean)
  const sub = join(f.root, "sub"),
    work = join(f.root, "work")
  mkdirSync(sub)
  linkedWorktree(f.root, work)
  writeFileSync(f.preview, marked('<script type="text/markdown" id="src">내용</script>'))
  for (const [id, repo, version] of [
    ["sub", sub, 1],
    ["work", work, 2],
  ] as const) {
    const add = await f.run(["add", id, "--title", "글", "--kind", "post", "--preview", f.preview, "--run", "R"], { ORCH_DIR: undefined }, repo)
    assert.equal(add.code, 0, add.err)
    assert.deepEqual(await f.compare(id, version), { canApprove: true, kind: "new", after: "내용" })
  }
})

test("작업 폴더를 옮겨도 열린 사본을 지키고 수정본에서 직전 글을 읽는다", async (t) => {
  const f = fixture()
  t.after(f.clean)
  const text = (body: string) => marked('<script type="text/markdown" id="src">' + body + "</script>")
  writeFileSync(f.preview, text("처음"))
  assert.equal((await f.add("separate")).code, 0)
  const file = f.read()
  const moved = join(f.root, ".foreman")
  renameSync(join(f.root, ".orch"), moved)
  mkdirSync(join(moved, "store-gate"), { recursive: true })
  writeFileSync(join(moved, FOLDER_MARK), "{}")
  const host = { now: Date.now() + (FOLDER_DAYS + 2) * 86400000, graceMs: PREVIEW_GRACE_MS, folderDays: FOLDER_DAYS }
  const candidates = previewCandidates(join(moved, "previews"), file.entries, new Map(), new Set(), host).candidates
  assert.ok(!candidates.some((c) => c.rel === "separate"))
  assert.deepEqual(await f.compare("separate", 1), { canApprove: true, kind: "new", after: "처음" })
  const preview = join(moved, "previews/demo/preview.html")
  writeFileSync(preview, text("고침"))
  const add = await f.run(["add", "separate", "--title", "글", "--kind", "post", "--preview", preview, "--run", "R", "--replace"], { ORCH_DIR: undefined })
  assert.equal(add.code, 0, add.err)
  assert.deepEqual(await f.compare("separate", 2), { canApprove: true, kind: "revision", before: "처음", after: "고침" })
})

test("공통 화면 승인은 일반 답변으로 쓸 수 없고 재접속 후 조회해도 한 번만 쓴다", async () => {
  const f = fixture()
  try {
    await f.add()
    const payload = f.approve()
    const data = f.read()
    data.entries[0].press!.origin = "board-runtime"
    f.write(data)
    const message = { id: "receipt", from_handle: "term_sender", to_handle: "run:R", subject: "APPROVED demo 1", type: "status", payload }
    const signal = (over: Record<string, unknown>) => f.fake.setRules([{ args: ["inbox"], stdout: envelope({ messages: [{ ...message, ...over }] }) }, { stdout: workers() }])
    for (const over of [{ type: "answer" }, { from_handle: "" }, { to_handle: "run:other" }, { subject: "일반 답변" }]) {
      signal(over)
      assert.match((await f.run(["check", "demo"])).out, /신호를 읽지 못함/)
      assert.equal(f.read().entries[0].state, "approved")
    }
    signal({})
    assert.equal((await f.run(["check", "demo", "--peek"])).code, 0)
    assert.equal(f.read().entries[0].state, "approved")
    assert.equal((await f.run(["check", "demo"])).code, 0)
    assert.match((await f.run(["check", "demo"])).out, /이미 사용함/)
  } finally {
    f.clean()
  }
})
