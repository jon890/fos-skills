// 승인을 채팅으로만 묻고 끝낸 응답을 알리는 훅(approval-ask-notice.ts)이 언제 알리고 언제 조용한지 본다. Orca 는 worker 목록만 답하는 메모리 가짜다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { applyAdd, applyCancel, emptyFile, type AddInput } from "../scripts/core/approvals.ts"
import { inProcess } from "../tests/helpers/in-process.ts"
import { repoGit } from "../tests/helpers/repo-git.ts"
import { asksApproval, main } from "./approval-ask-notice.ts"

const ORCA = "fake-orca"
const CARD: AddInput = { id: "send", kind: "command", title: "보내기", run: "R", terminal: null, preview: null, item: null, step: null, then: null, real: null, command: "chat send" }

let repo: string
let approvalsFile: string
let workers: string[] = []
before(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "approval-notice-")))
  approvalsFile = join(repo, ".orch/state/approvals.json")
  mkdirSync(join(repo, ".git"))
  mkdirSync(join(repo, ".orch/state"), { recursive: true })
  writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ approval: { commands: ["chat send"] } }))
})
after(() => rmSync(repo, { recursive: true, force: true }))

const stop = (last: string, extra: Record<string, unknown> = {}, env: Record<string, string> = {}) =>
  inProcess(() => main(() => JSON.stringify({ hook_event_name: "Stop", stop_hook_active: false, cwd: repo, last_assistant_message: last, ...extra })), {
    cwd: repo,
    env: { ORCH_DIR: undefined, ORCH_MACHINE_CONFIG: join(repo, "machine.json"), CLAUDE_PROJECT_DIR: undefined, ORCA, ORCA_TERMINAL_HANDLE: "term_c", ...env },
    runner: (argv, opts, refuse) => {
      if (argv[0] !== ORCA) return repoGit(refuse)(argv, opts)
      const listed = { workers: workers.map((agentTerminalHandle) => ({ agentTerminalHandle, dispatchId: "ctx_w" })), scope: { source: "all" }, page: {} }
      return { code: 0, stdout: JSON.stringify({ ok: true, result: listed }), stderr: "", timedOut: false }
    },
  })

describe("응답 끝의 알림", () => {
  const ASK = "초안을 붙입니다.\n\n이 내용으로 보내도 될까요?"

  test("승인을 구하며 끝났는데 열린 카드가 없으면 막지 않고 한 줄로 알린다", async () => {
    const done = await stop(ASK)
    assert.deepEqual(Object.keys(JSON.parse(done.stdout)), ["systemMessage"])
    assert.match(done.stdout, /APPROVAL-ASK-NO-CARD/)
  })

  test("열린 카드가 있거나, 설정이 꺼졌거나, 이어 간 응답이거나, worker 면 알리지 않는다", async () => {
    assert.equal((await stop(ASK, { stop_hook_active: true })).stdout, "")
    assert.equal((await stop(ASK, { last_assistant_message: undefined })).stdout, "")
    workers = ["term_w"]
    assert.equal((await stop(ASK, {}, { ORCA_TERMINAL_HANDLE: "term_w" })).stdout, "")
    workers = []
    assert.notEqual((await stop(ASK)).stdout, "")
    const open = applyAdd(emptyFile(), CARD, new Date())
    writeFileSync(approvalsFile, JSON.stringify(open.file))
    assert.equal((await stop(ASK)).stdout, "")
    const closed = applyCancel(open.file, CARD.id, "chat", new Date())
    writeFileSync(approvalsFile, JSON.stringify("file" in closed ? closed.file : null))
    assert.notEqual((await stop(ASK)).stdout, "")
    writeFileSync(approvalsFile, "{")
    assert.equal((await stop(ASK)).stdout, "")
    writeFileSync(join(repo, ".orch/config.json"), "{}")
    assert.equal((await stop(ASK)).stdout, "")
  })

  test("밖으로 나가는 일을 묻는 문장만 고르고 기술 질문, 보고, 인용은 고르지 않는다", () => {
    for (const text of [
      "방에 올려도 될까요?",
      "이 글로 올릴까요?",
      "댓글을 게시할까요?",
      "운영에 배포해도 괜찮을까요?",
      "승인해 주시면 보내겠습니다.",
      "위 내용은 승인이 필요합니다.",
      "회신해도 되겠습니까?",
    ])
      assert.ok(asksApproval(text), text)
    for (const text of [
      "이대로 진행할까요?",
      "A 안과 B 안 가운데 무엇이 좋을까요?",
      "승인받은 글을 올렸습니다.",
      "카드가 승인되면 알려 드립니다.",
      "PR 을 올렸고 CI 가 통과했습니다.",
      "안내 문구를 `보내도 될까요?` 로 바꿨습니다.",
      "```\n보내도 될까요?\n```",
      "> 보내도 될까요?\n\n위 문장을 지웠습니다.",
      "보내도 될까요? 라고 물었던 일입니다.\n\n그 뒤 보냈습니다.\n\n지금은 모두 끝났습니다.",
    ])
      assert.ok(!asksApproval(text), text)
  })
})
