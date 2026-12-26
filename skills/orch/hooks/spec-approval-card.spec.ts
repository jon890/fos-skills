// hooks/spec-approval-card.ts 를 훅 입력으로 부르고 보드 승인 파일에 남은 카드를 본다. 프로세스를 띄우지 않는다.
// Orca 는 규칙 표로 답하는 메모리 가짜이고, 저장소 위치를 묻는 git 은 repo-git.ts 가 답한다.

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, test } from "node:test"
import { matchRule } from "../../../modules/testkit/fake-bin.ts"
import type { FakeRule } from "../../../modules/testkit/fake-bin.ts"
import { inProcess } from "../tests/helpers/in-process.ts"
import { toNewLayout } from "../tests/helpers/state-layouts.ts"
import { freshReference } from "../tests/helpers/entry-start.ts"
import { linkedWorktree, repoGit } from "../tests/helpers/repo-git.ts"
import { applyPress } from "../scripts/core/approvals.ts"
import type { Approval, ApprovalFile } from "../scripts/core/approvals.ts"
import type { RunOptions, RunResult, Runner } from "../scripts/lib/proc.ts"
import { callCaptured } from "../scripts/lib/coordinator/captured-call.ts"
import { MARKER_TEXT } from "../scripts/lib/state-layout.ts"
import { transcriptLines } from "../scripts/lib/spec/spec-transcript.ts"
import { APPROVAL_CMD } from "./approval-env.ts"
import { main } from "./spec-approval-card.ts"

const SCRIPTS = fileURLToPath(new URL("../scripts", import.meta.url))
const envelope = (result: unknown) => JSON.stringify({ ok: true, result })
const ORCA = "fake-orca"
// 카드 명령의 출력 가로채기(captured-call.ts)는 처음 부를 때 한 번 설치된다. inProcess 가 write 를 바꾸면 가로채지 못하므로
// 테스트 전에 설치하고 stop 은 passOutput 으로 부른다
callCaptured(() => 0, { timeoutMs: 1000 })

type SpecParts = { answer?: string; second?: boolean; confirmed?: boolean; goal?: string }

function specText({ answer = "소유자만", second = false, confirmed = false, goal = "소유자가 예약 작업을 취소할 수 있다." }: SpecParts = {}): string {
  return `# 작업 취소
${confirmed ? "\n확인: 2026-12-24\n" : ""}
## 목표
${goal}

## 범위
예약 작업만 취소한다.

## 요구사항과 인수 조건
| ID | 요구사항 | 관측할 인수 조건 |
| --- | --- | --- |
| REQ1 | 소유자만 취소할 수 있다 | 다른 사용자는 거부된다 |

## 결정
| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 취소 권한 | ${answer} | 사용자 2026-12-24 | 요청이 없었다 |
${second ? "| DECISION2 | 반복 취소 | 안전하게 | 사용자 2026-12-24 | 중복을 막는다 |\n" : ""}`
}

const line = (value: unknown) => JSON.stringify(value)
const toolUse = (id: string, name: string, input: unknown) => line({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } })
const toolResult = (id: string, text: string) => line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }] } })
const notice = (id: string, status: string) => line({ type: "queue-operation", content: `<task-notification>\n<tool-use-id>${id}</tool-use-id>\n<status>${status}</status>\n</task-notification>` })

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "spec-card-")))
  mkdirSync(join(root, ".git"))
  mkdirSync(join(root, ".orch"))
  const board = join(root, ".orch/board.json")
  writeFileSync(board, "{}")
  freshReference(join(root, ".orch"))
  const spec = join(root, "docs/features/cancel/spec.md")
  const transcript = join(root, "transcript.jsonl")
  const write = (file: string, text: string) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  // 이 세션이 스펙을 썼고, review 면 검토 에이전트가 결과를 냈다
  const session = (...extra: string[]) => write(transcript, [toolUse("w1", "Write", { file_path: spec, content: "" }), ...extra].join("\n") + "\n")
  const reviewCall = toolUse("r1", "Agent", { subagent_type: "fos-skills:critic", prompt: `스펙: docs/features/cancel/spec.md` })
  let questions: unknown[] = []
  let replies: unknown[] = []
  let dispatch: string | null = null
  let questionsFail = false
  const runner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
    if (argv[0] !== ORCA) return repoGit(refuse)(argv, opts)
    const rules: FakeRule[] = [
      ...(questionsFail ? [{ args: ["check", "--run", "R", "--all"], code: 1, stderr: "consumer_fenced" }] : []),
      { args: ["run-current"], stdout: envelope({ run: { id: "R" } }) },
      { args: ["check", "--terminal", "term_c", "--peek"], stdout: envelope({ dispatchId: dispatch, messages: [] }) },
      { args: ["check", "--run", "R", "--peek"], stdout: envelope({ messages: [] }) },
      { args: ["check", "--run", "R", "--all", "--types", "status"], stdout: envelope({ messages: [] }) },
      { args: ["check", "--run", "R", "--all"], stdout: envelope({ messages: questions }) },
      { args: ["inbox"], stdout: envelope({ messages: replies }) },
      { args: ["task-list"], stdout: envelope({ tasks: [] }) },
      { args: ["run-list"], stdout: envelope({ runs: [{ id: "other", coordinator_handle: "term_m" }] }) },
      { args: ["terminal", "list"], stdout: envelope({ terminals: [{ handle: "term_m", agentIdentity: "claude", connected: true }] }) },
      { stdout: envelope({ workers: [], scope: { source: "all" }, page: {} }) },
    ]
    const rule = matchRule(rules, argv.slice(1))
    return { code: rule?.code ?? 0, stdout: rule?.stdout ?? "", stderr: rule?.stderr ?? "", timedOut: false }
  }
  const env = { ORCH_DIR: join(root, ".orch"), ORCH_MACHINE_CONFIG: join(root, "machine/config.json"), ORCA, ORCA_TERMINAL_HANDLE: "term_c", ORCH_SCRIPTS_DIR: SCRIPTS, AI_SDT_APPROVAL_CMD: undefined }
  // 훅 한 번. 낸 systemMessage 를 돌려주고 없으면 빈 문자열이다
  async function stop(extra: Record<string, string | undefined> = {}, input: Record<string, unknown> = {}): Promise<string> {
    const payload = { hook_event_name: "Stop", cwd: root, transcript_path: transcript, ...input }
    let output = ""
    const collect = (text: string, done: () => void) => {
      output += text
      done()
    }
    const result = await inProcess(() => main(() => JSON.stringify(payload), collect), { cwd: root, env: { ...env, ...extra }, runner, passOutput: true })
    assert.deepEqual(result.spawned, [])
    assert.equal(result.code, 0, "훅은 늘 0 으로 끝난다")
    return output.trim() ? String(JSON.parse(output).systemMessage) : ""
  }
  const file = join(root, ".orch/state/approvals.json")
  const cards = (): Approval[] => {
    try {
      return (JSON.parse(readFileSync(file, "utf8")) as ApprovalFile).entries
    } catch {
      return []
    }
  }
  const press = (action: "approve" | "revise", note: string | null) => {
    const current = JSON.parse(readFileSync(file, "utf8")) as ApprovalFile
    const card = current.entries.find((entry) => entry.state === "open")!
    const pressed = applyPress(current, { id: card.id, version: card.version, action, terminal: "term_w", origin: "test", nonce: "n", note }, new Date())
    assert.ok("file" in pressed)
    writeFileSync(file, JSON.stringify(pressed.file))
  }
  return {
    root,
    board,
    spec,
    write,
    session,
    reviewCall,
    stop,
    cards,
    press,
    ask: (...messages: unknown[]) => (questions = messages),
    reply: (...messages: unknown[]) => (replies = messages),
    worker: (id: string) => (dispatch = id),
    failQuestions: () => (questionsFail = true),
  }
}

// 검토를 마친 스펙이 있는 세션
function reviewed(parts: SpecParts = {}) {
  const f = fixture()
  f.write(f.spec, specText(parts))
  f.session(f.reviewCall, toolResult("r1", "없음"))
  return f
}

describe("메인 세션이 쓴 스펙", () => {
  test("검토까지 마치고 카드 명령 없이 응답을 끝내면 카드가 하나 올라가고 다시 끝내도 하나다", async () => {
    const f = reviewed({ second: true })
    assert.match(await f.stop(), /^SPEC-CARD spec-cancel-[0-9a-f]{8} docs\/features\/cancel\/spec\.md 승인 카드를 올렸다$/)
    assert.equal(await f.stop(), "")
    const cards = f.cards()
    assert.equal(cards.length, 1)
    assert.equal(cards[0].kind, "spec")
    assert.equal(cards[0].state, "open")
    assert.equal(cards[0].title, "스펙 확인: 작업 취소")
    assert.equal(cards[0].run, "R")
    assert.ok(cards[0].then?.startsWith(`${f.spec} 제목 아래에 \`확인: YYYY-MM-DD\``), cards[0].then ?? "")
    assert.equal(readFileSync(f.spec, "utf8"), specText({ second: true }), "훅은 스펙 파일을 고치지 않는다")
  })

  test("훅이 올린 카드에는 스펙이 링크하지 않은 옆 문서도 함께 복사한다", async () => {
    const f = reviewed()
    writeFileSync(join(dirname(f.spec), "technical-design.md"), "# 설계")
    await f.stop()
    assert.ok(!readFileSync(f.spec, "utf8").includes("technical-design.md"))
    assert.equal(readFileSync(join(dirname(f.cards()[0].preview!.path), "technical-design.md"), "utf8"), "# 설계")
  })

  test("스펙 확인을 묻는 구조화 질문 직전에는 올리고, 검토 뒤 더 묻는 인터뷰 질문 앞에서는 올리지 않는다", async () => {
    const f = reviewed()
    const before = (question: string) => f.stop({}, { hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_input: { questions: [{ question }] } })
    await before("취소 권한을 관리자에게도 줄까요?")
    assert.deepEqual(f.cards(), [])
    await before("이대로 확정할까요?")
    assert.equal(f.cards().length, 1)
    const other = reviewed()
    await other.stop({}, { hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "이 스펙을 확인해 주시겠어요?" }] } })
    assert.equal(other.cards().length, 1, "스펙이라는 말로 확인을 묻는 질문")
  })

  test("자동 카드의 미리보기는 원문을 담은 HTML 이고, 틀만 달라진 카드는 새 판으로 올리지 않는다", async () => {
    const f = reviewed()
    await f.stop()
    const [card] = f.cards()
    assert.match(card.preview!.path, /approval-[0-9a-f]{12}\.html$/)
    assert.ok(readFileSync(card.preview!.path, "utf8").includes(specText()))
    assert.equal(card.preview!.source!.sha256, createHash("sha256").update(specText()).digest("hex"))
    const file = join(f.root, ".orch/state/approvals.json")
    const current = JSON.parse(readFileSync(file, "utf8")) as ApprovalFile
    writeFileSync(card.preview!.path, "<html><body>다른 틀</body></html>")
    writeFileSync(file, JSON.stringify({ ...current, entries: current.entries.map((entry) => ({ ...entry, preview: { ...entry.preview!, sha256: "0".repeat(64) } })) }))
    assert.equal(await f.stop(), "")
    assert.equal(f.cards().length, 1)
  })

  test("끝 줄만 지운 스펙은 옛 HTML 에 들어 있는 내용이어도 새 판으로 올린다", async () => {
    const f = reviewed({ second: true })
    await f.stop()
    f.write(f.spec, specText({ second: true }).replace(/\| DECISION2[^\n]*\n$/, ""))
    await f.stop()
    assert.deepEqual(
      f.cards().map((card) => card.state),
      ["replaced", "open"],
    )
  })

  test("HTML 로 만들지 못하는 본문은 카드를 빠뜨리지 않고 원문을 연결한 채 이유를 알린다", async () => {
    const f = reviewed({ goal: "가".repeat(400_000) })
    const lines = (await f.stop()).split("\n")
    assert.match(lines[0], /승인 카드를 올렸다$/)
    assert.match(lines[1], /^SPEC-CARD-FAIL .* 원문을 연결했다/)
    assert.equal(f.cards()[0].preview!.path.endsWith("spec.md"), true)
    assert.equal(f.cards()[0].preview!.source, undefined)
  })

  test("훅이 올린 카드에 옆 문서를 담지 못하면 빠진 문서를 알린다", async () => {
    const f = reviewed()
    writeFileSync(join(dirname(f.spec), "design.md"), "가".repeat(400_000))
    symlinkSync(f.spec, join(dirname(f.spec), "flow.md"))
    const [raised, ...missed] = (await f.stop()).split("\n")
    assert.match(raised, /승인 카드를 올렸다$/)
    assert.deepEqual(missed.map((line) => /^SPEC-CARD-FAIL docs\/features\/cancel\/spec\.md 본문 후보를 복사하지 않았다.*: (?:.*\/)?([^/]+)$/.exec(line)?.[1]).sort(), ["design.md", "flow.md"])
  })

  test("결정의 답이 비어 있는 쓰는 중인 스펙은 올리지 않는다", async () => {
    const f = reviewed({ answer: "미정" })
    assert.equal(await f.stop(), "")
    assert.deepEqual(f.cards(), [])
  })

  test("검토 에이전트가 도는 중이면 올리지 않고 완료 알림이 온 뒤에 올린다", async () => {
    const f = fixture()
    f.write(f.spec, specText())
    f.session(f.reviewCall, toolResult("r1", "Async agent launched successfully."))
    await f.stop()
    assert.deepEqual(f.cards(), [])
    f.session(f.reviewCall, toolResult("r1", "Async agent launched successfully."), notice("r1", "completed"))
    await f.stop()
    assert.equal(f.cards().length, 1)
  })

  test("검토가 실패하고 결정이 둘이면 올리지 않고, 결정이 하나뿐인 작은 스펙은 검토 없이 올린다", async () => {
    const big = fixture()
    big.write(big.spec, specText({ second: true }))
    big.session(big.reviewCall, toolResult("r1", "Async agent launched successfully."), notice("r1", "failed"))
    await big.stop()
    assert.deepEqual(big.cards(), [])
    const small = fixture()
    small.write(small.spec, specText())
    small.session()
    await small.stop()
    assert.equal(small.cards().length, 1)
  })

  test("확인 줄이 있는 스펙은 올리지 않는다", async () => {
    const f = reviewed({ confirmed: true })
    await f.stop()
    assert.deepEqual(f.cards(), [])
  })

  test("열린 카드의 스펙 내용이 바뀌면 같은 id 의 새 판으로 바꾼다", async () => {
    const f = reviewed()
    await f.stop()
    f.write(f.spec, specText({ goal: "관리자도 취소할 수 있다." }))
    await f.stop()
    const cards = f.cards()
    assert.deepEqual(
      cards.map((card) => card.state),
      ["replaced", "open"],
    )
    assert.equal(cards[1].id, cards[0].id)
  })

  test("고쳐 달라고 한 판은 내용이 바뀌기 전에 다시 올리지 않고, 바뀌면 올린다", async () => {
    const f = reviewed()
    await f.stop()
    f.press("revise", "범위를 좁혀라")
    assert.equal(await f.stop(), "")
    assert.equal(f.cards().length, 1)
    f.write(f.spec, specText({ goal: "자기 작업만 취소한다." }))
    await f.stop()
    assert.deepEqual(
      f.cards().map((card) => card.state),
      ["revise", "open"],
    )
  })

  test("승인한 판과 거둔 판은 다시 올리지 않는다", async () => {
    const approved = reviewed()
    await approved.stop()
    approved.press("approve", null)
    await approved.stop()
    assert.equal(approved.cards().length, 1)
    const withdrawn = reviewed()
    await withdrawn.stop()
    const file = join(withdrawn.root, ".orch/state/approvals.json")
    const current = JSON.parse(readFileSync(file, "utf8")) as ApprovalFile
    writeFileSync(file, JSON.stringify({ ...current, entries: current.entries.map((card) => ({ ...card, state: "cancelled", closedAt: new Date().toISOString() })) }))
    await withdrawn.stop()
    assert.equal(withdrawn.cards().length, 1)
  })

  test("사람이 다른 id 로 같은 스펙 카드를 이미 올렸으면 더 올리지 않고, 내용이 바뀌면 그 카드를 새 판으로 바꾼다", async () => {
    const f = reviewed()
    const current = {
      id: "manual",
      version: 1,
      kind: "spec",
      title: "취소 스펙",
      state: "open",
      run: "R",
      terminal: "term_c",
      preview: { path: f.spec, sha256: "" },
      item: null,
      step: null,
      then: null,
      real: null,
      command: null,
      links: [],
      createdAt: new Date().toISOString(),
      closedAt: null,
      press: null,
      note: null,
      reason: null,
    }
    const copy = join(f.root, "manual/spec.md")
    f.write(copy, specText())
    const sha256 = createHash("sha256").update(specText()).digest("hex")
    f.write(join(f.root, ".orch/state/approvals.json"), JSON.stringify({ seq: 1, entries: [{ ...current, preview: { path: copy, sha256 } }] }))
    await f.stop()
    assert.equal(f.cards().length, 1)
    f.write(f.spec, specText({ goal: "관리자도 취소할 수 있다." }))
    await f.stop()
    f.write(f.spec, specText({ goal: "자기 작업만 취소한다." }))
    await f.stop()
    assert.deepEqual(
      f.cards().map((card) => [card.id, card.state]),
      [
        ["manual", "replaced"],
        ["manual", "replaced"],
        ["manual", "open"],
      ],
    )
  })

  test("다른 Run 이 같은 제목으로 올린 카드는 덮지 않고 따로 올린다", async () => {
    const f = reviewed()
    await f.stop()
    const file = join(f.root, ".orch/state/approvals.json")
    const current = JSON.parse(readFileSync(file, "utf8")) as ApprovalFile
    const copy = join(f.root, "manual/spec.md")
    f.write(copy, specText({ goal: "다른 저장소의 스펙이다." }))
    writeFileSync(file, JSON.stringify({ ...current, entries: current.entries.map((card) => ({ ...card, id: "other-repo", run: "R2", preview: { path: copy, sha256: "x" } })) }))
    rmSync(join(f.root, ".orch/state/spec-cards.json"))
    await f.stop()
    assert.deepEqual(
      f.cards().map((card) => [card.id === "other-repo", card.state]),
      [
        [true, "open"],
        [false, "open"],
      ],
    )
  })

  test("스펙을 이전 내용으로 되돌리면 그 내용을 새 판으로 올려 옛 내용의 카드가 남지 않는다", async () => {
    const f = reviewed()
    await f.stop()
    f.write(f.spec, specText({ goal: "관리자도 취소할 수 있다." }))
    await f.stop()
    f.write(f.spec, specText())
    await f.stop()
    const cards = f.cards()
    assert.deepEqual(
      cards.map((card) => card.state),
      ["replaced", "replaced", "open"],
    )
    assert.equal(cards[2].preview?.sha256, cards[0].preview?.sha256)
  })

  test("카드를 올리고 기록이 남지 않았어도 다음 턴에 채워 확인 줄이 생기면 거둔다", async () => {
    const f = reviewed()
    await f.stop()
    rmSync(join(f.root, ".orch/state/spec-cards.json"))
    assert.equal(await f.stop(), "")
    f.write(f.spec, specText({ confirmed: true }))
    assert.match(await f.stop(), /확인 줄이 생겨 승인 카드를 거뒀다/)
  })

  test("에이전트가 다른 id 로 카드를 더 올리면 새 카드만 남기고, 확인 줄이 생기면 그 카드도 거둔다", async () => {
    const f = reviewed()
    await f.stop()
    const file = join(f.root, ".orch/state/approvals.json")
    const current = JSON.parse(readFileSync(file, "utf8")) as ApprovalFile
    const extra = { ...current.entries[0], id: "manual", version: current.seq + 1 }
    writeFileSync(file, JSON.stringify({ seq: extra.version, entries: [...current.entries, extra] }))
    assert.match(await f.stop(), /^SPEC-CARD spec-cancel-[0-9a-f]{8} 같은 스펙의 카드가 있어 거뒀다$/)
    assert.deepEqual(
      f.cards().map((card) => [card.id === "manual", card.state]),
      [
        [false, "cancelled"],
        [true, "open"],
      ],
    )
    f.write(f.spec, specText({ confirmed: true }))
    assert.match(await f.stop(), /^SPEC-CARD manual 확인 줄이 생겨 승인 카드를 거뒀다$/)
  })

  test("채팅으로 확인받아 확인 줄이 생기면 훅이 올린 열린 카드를 거둔다", async () => {
    const f = reviewed()
    await f.stop()
    f.write(f.spec, specText({ confirmed: true }))
    assert.match(await f.stop(), /확인 줄이 생겨 승인 카드를 거뒀다/)
    assert.deepEqual(
      f.cards().map((card) => [card.state, card.reason]),
      [["cancelled", "chat"]],
    )
  })
})

test("대화 기록을 조각으로 읽어도 조각 경계에 걸친 한글 줄이 깨지지 않는다", () => {
  const f = fixture()
  const file = join(f.root, "long.jsonl")
  const lines = ["첫 줄은 조각보다 긴 한글 문장이다", "", "둘째 줄", "줄바꿈 없이 끝나는 마지막 줄"]
  f.write(file, lines.join("\n"))
  assert.deepEqual([...transcriptLines(file, 4)], lines)
})

describe("worker 의 스펙 확인 요청", () => {
  const question = (body: string, extra: Record<string, unknown> = {}) => ({
    id: "msg_1",
    run_id: "R",
    type: "question",
    from_handle: "term_w",
    to_handle: "run:R",
    body,
    payload: JSON.stringify({ dispatchId: "ctx_1", taskId: "task_1", question: body }),
    ...extra,
  })

  // worker 워크트리에 스펙이 있고 코디네이터 저장소에 그 실행 기록이 있다. 코디네이터 대화 기록에는 스펙이 없다
  function asked(body: string, repo?: string) {
    const f = fixture()
    const main = repo ? join(f.root, repo) : f.root
    mkdirSync(join(main, ".git"), { recursive: true })
    const worktree = join(f.root, "worktrees/w1")
    linkedWorktree(main, worktree)
    const spec = join(worktree, "docs/features/cancel/spec.md")
    f.write(spec, specText({ second: true }))
    f.write(join(f.root, ".orch/state/launched-workers/ctx_1.json"), JSON.stringify({ dispatch: "ctx_1", worktree }))
    f.ask(question(body))
    return { ...f, spec }
  }

  test("코디네이터가 받은 확인 요청의 스펙으로 카드가 올라가고 승인 뒤 할 일에 질문 id 가 든다", async () => {
    const f = asked("스펙 확인 요청: docs/features/cancel/spec.md 를 확인해 주세요")
    await f.stop()
    const cards = f.cards()
    assert.equal(cards.length, 1)
    assert.ok(cards[0].then?.startsWith("worker 질문 msg_1 에 사용자 확인을 답해"), cards[0].then ?? "")
    assert.ok(cards[0].then?.includes(f.spec))
    await f.stop()
    assert.equal(f.cards().length, 1)
  })

  test("이미 답한 확인 요청과 결정 질문은 올리지 않는다", async () => {
    const answered = asked("스펙 확인 요청: docs/features/cancel/spec.md")
    answered.reply({ id: "msg_2", run_id: "R", thread_id: "msg_1", from_handle: "term_c", to_handle: "dispatch:ctx_1", body: "고쳐 주세요" })
    await answered.stop()
    assert.deepEqual(answered.cards(), [])
    const decision = asked("결정: 스펙 확인 전에 정할 것\n- 가\n- 나\n권장: 가\n스펙 초안: docs/features/cancel/spec.md")
    await decision.stop()
    assert.deepEqual(decision.cards(), [])
  })

  test("worker 워크트리가 지워져도 main checkout 의 같은 스펙에 확인 줄이 생기면 카드를 거둔다", async () => {
    const f = asked("스펙 확인 요청: docs/features/cancel/spec.md")
    await f.stop()
    rmSync(join(f.root, "worktrees/w1"), { recursive: true })
    f.ask()
    f.write(join(f.root, "docs/features/cancel/spec.md"), specText({ second: true, confirmed: true }))
    assert.match(await f.stop(), /확인 줄이 생겨 승인 카드를 거뒀다/)
  })

  test("다른 저장소의 스펙 카드는 워크트리가 지워지면 그 저장소의 확인 줄로만 거둔다", async () => {
    const f = asked("스펙 확인 요청: docs/features/cancel/spec.md", "other")
    await f.stop()
    rmSync(join(f.root, "worktrees/w1"), { recursive: true })
    f.ask()
    f.write(join(f.root, "docs/features/cancel/spec.md"), specText({ second: true, confirmed: true }))
    assert.equal(await f.stop(), "")
    f.write(join(f.root, "other/docs/features/cancel/spec.md"), specText({ second: true, confirmed: true }))
    assert.match(await f.stop(), /확인 줄이 생겨 승인 카드를 거뒀다/)
  })

  test("확인 요청이 아닌 worker 질문은 올리지 않는다", async () => {
    const f = asked("docs/features/cancel/spec.md 의 경로를 옮겨도 될까요?")
    await f.stop()
    assert.deepEqual(f.cards(), [])
  })
})

describe("상태 파일을 옮긴 저장소", () => {
  const saved = (f: ReturnType<typeof fixture>, name: string) => JSON.parse(readFileSync(join(f.root, ".orch/store/board", name), "utf8"))
  const states = (f: ReturnType<typeof fixture>) => (saved(f, "approvals.json") as ApprovalFile).entries.map((card) => card.state)
  // 옮기던 프로세스가 죽었고 진행 기록도 읽을 수 없어 이어서 끝내지 못하는 저장소. 상태를 여는 쪽은 기다리지 않고 바로 STATE-MOVING 을 받는다
  const stuck = (f: ReturnType<typeof fixture>, orch: string) => {
    f.write(join(orch, "store-gate/move.json"), "{}")
    f.write(join(orch, "state.moving/auto-merge.json"), "{}")
  }

  test("카드와 올린 기록이 새 폴더에 남고, 다시 끝내도 하나이며, 확인 줄이 생기면 거둔다", async () => {
    const f = reviewed()
    toNewLayout(join(f.root, ".orch"))
    assert.match(await f.stop(), /^SPEC-CARD spec-cancel-[0-9a-f]{8} .* 승인 카드를 올렸다$/)
    assert.deepEqual(states(f), ["open"])
    const [[id, row]] = Object.entries(saved(f, "spec-cards.json") as Record<string, { file: string }>)
    assert.match(id, /^spec-cancel-/)
    assert.equal(row.file, f.spec)
    assert.equal(await f.stop(), "")
    assert.deepEqual(states(f), ["open"])
    f.write(f.spec, specText({ confirmed: true }))
    assert.match(await f.stop(), /확인 줄이 생겨 승인 카드를 거뒀다/)
    assert.deepEqual(states(f), ["cancelled"])
    assert.equal(readFileSync(join(f.root, ".orch/state"), "utf8"), MARKER_TEXT, "옛 상태 폴더를 다시 만들지 않는다")
  })

  test("옮기기 전에 올린 카드는 옮긴 뒤에 다시 올리지 않는다", async () => {
    const f = reviewed()
    await f.stop()
    toNewLayout(join(f.root, ".orch"))
    assert.equal(await f.stop(), "")
    assert.deepEqual(states(f), ["open"])
  })

  test("옮기다 멈춰 이어서 끝내지 못하면 카드를 올리지 않고 실패 한 줄만 보인다", async () => {
    const f = reviewed()
    stuck(f, join(f.root, ".orch"))
    assert.match(await f.stop(), /^SPEC-CARD-FAIL .*STATE-MOVING[^\n]*$/)
    assert.deepEqual(f.cards(), [])
  })

  test("보드가 있는 다른 저장소의 상태가 옮기다 멈춰 있으면 승인 카드가 없는 것으로 보지 않고 실패 한 줄만 보인다", async () => {
    const f = reviewed()
    const other = fixture()
    f.write(join(f.root, ".orch/config.json"), JSON.stringify({ finish: { board: other.board } }))
    stuck(other, join(other.root, ".orch"))
    assert.match(await f.stop({ ORCH_DIR: undefined }), /^SPEC-CARD-FAIL 스펙 승인 카드 훅이 실패했다: STATE-MOVING[^\n]*$/)
    assert.deepEqual(other.cards(), [])
  })
})

describe("카드를 올리지 않는 환경", () => {
  test("보드가 없는 저장소, 사람 없는 원격 인스턴스, worker 터미널, 다른 승인 도구, Orca 터미널 밖에서는 아무것도 하지 않는다", async () => {
    const noBoard = reviewed()
    rmSync(noBoard.board)
    assert.equal(await noBoard.stop(), "")
    assert.deepEqual(noBoard.cards(), [])

    const unattended = reviewed()
    unattended.write(join(unattended.root, "machine/config.json"), JSON.stringify({ machine: { unattended: true } }))
    assert.equal(await unattended.stop(), "")
    assert.deepEqual(unattended.cards(), [])

    const worker = reviewed()
    worker.worker("ctx_9")
    assert.equal(await worker.stop(), "")
    assert.deepEqual(worker.cards(), [])

    const other = reviewed()
    assert.equal(await other.stop({ AI_SDT_APPROVAL_CMD: "/usr/local/bin/approval" }), "")
    assert.equal(await other.stop({ ORCA_TERMINAL_HANDLE: undefined }), "")
    assert.deepEqual(other.cards(), [])
    await other.stop({ AI_SDT_APPROVAL_CMD: APPROVAL_CMD })
    assert.equal(other.cards().length, 1, "orch 감싸기를 가리키면 올린다")
  })

  test("메인이 아닌 Run 의 세션은 실패 줄 없이 아무것도 올리지 않는다", async () => {
    const f = reviewed()
    f.write(join(f.root, ".orch/state/loop-runs/other.json"), JSON.stringify({ run: "other", coordinator_terminal: "term_m", registered_at: new Date().toISOString() }))
    assert.equal(await f.stop(), "")
    assert.deepEqual(f.cards(), [])
  })

  test("worker 질문을 읽지 못해도 이 세션이 쓴 스펙의 카드는 올리고 실패 한 줄을 보인다", async () => {
    const f = reviewed()
    f.failQuestions()
    const lines = (await f.stop()).split("\n")
    assert.match(lines[0], /^SPEC-CARD-FAIL worker 질문을 읽지 못했다/)
    assert.match(lines[1], /승인 카드를 올렸다$/)
    assert.equal(f.cards().length, 1)
  })

  test("카드를 올리지 못하면 실패 한 줄만 보이고 세션을 막지 않는다", async () => {
    const f = reviewed()
    // 승인 파일 자리에 폴더가 있으면 저장할 수 없다
    mkdirSync(join(f.root, ".orch/state/approvals.json"), { recursive: true })
    const message = await f.stop()
    assert.match(message, /^SPEC-CARD-FAIL /)
    assert.equal(message.split("\n").length, 1)
  })
})
