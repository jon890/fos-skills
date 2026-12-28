// 보드의 「머지 가능」 을 막는 독립 검증 판정(board-verifications.ts)을 본다. 기록은 임시 저장소의 파일이고 git, gh 를 부르지 않는다.
//
// 실행: node --test skills/orch/scripts/lib/board-queries/board-verifications.spec.ts

import assert from "node:assert/strict"
import { mkdirSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { main as mergeQueue } from "../../../../../extensions/work-board/bin/merge-queue.ts"
import { renderVerification, type VerificationEvent } from "../../core/verifications.schema.ts"
import { moveFolder, startFolderMove } from "../../../tests/helpers/moved-folder.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { repoRunner } from "../../../tests/helpers/repo-git.ts"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { saveText } from "../fs.ts"
import { limitStateWait } from "../state-layout.ts"
import { verificationFile } from "../verification/store.ts"
import { judgeVerification, readBoardVerifications } from "./board-verifications.ts"

const HEAD = "a".repeat(40)
const OLD = "b".repeat(40)
const PULL = { number: 7, branch: "feat/x", head: HEAD }
const common = { at: "2026-12-28T00:00:00.000Z", pr: 7, round: "r1" }
const assignee = { kind: "worker" as const, dispatch: "d2", terminal: null }
const request: VerificationEvent = { ...common, id: "1", type: "request", source: "worker", key: "d1", reason: "확인" }
const assign: VerificationEvent = { ...common, id: "2", type: "assign", assignee }
const passed = (commit: string): VerificationEvent => ({ ...common, id: "3", type: "result", commit, verdict: "pass", required: "all", blocking: "none", evidence: "근거" })
const failed: VerificationEvent = { ...common, id: "3", type: "result", commit: HEAD, verdict: "fail", required: "missing", blocking: "none", evidence: "근거" }
const cancel: VerificationEvent = { ...common, id: "4", type: "cancel", cause: "unneeded", reason: "필요 없다", run: "run_1" }
const choice = (value: "needed" | "not-needed"): VerificationEvent => ({ at: common.at, pr: 7, id: "5", type: "choice", choice: value, dispatch: "d1" })

test("검증이 필요한데 지금 커밋으로 통과하지 않은 PR 은 기다리는 것이고, 통과한 뒤 커밋이 바뀐 PR 도 같다", () => {
  const waiting: Record<string, VerificationEvent[]> = {
    "맡기기 전": [request],
    "검증 중": [request, assign],
    실패: [request, assign, failed],
    "통과한 뒤 새 커밋": [request, assign, passed(OLD)],
    "필요하다고 고르고 아직 요청하지 않음": [choice("needed")],
    "PR 에 아직 연결하지 않은 요청": [{ ...request, pr: null }],
  }
  for (const [name, events] of Object.entries(waiting)) assert.equal(judgeVerification(events, PULL), "wait", name)
})

test("기록이 없거나, 필요 없다고 골랐거나, 취소했거나, 지금 커밋으로 통과한 PR 은 막지 않는다", () => {
  const clear: Record<string, VerificationEvent[] | null> = {
    "기록 없음": null,
    "필요 없음": [choice("not-needed")],
    취소: [request, cancel],
    "지금 커밋으로 통과": [request, assign, passed(HEAD)],
    "다른 PR 의 검증": [{ ...request, pr: 6 }],
  }
  for (const [name, events] of Object.entries(clear)) assert.equal(judgeVerification(events, PULL), "clear", name)
})

test("merge-queue.ts 는 자동 머지를 켜지 않은 저장소에서도 PR 마다 검증 판정을 내고, 깨진 기록은 unknown 이다", async (t) => {
  const repo = realpathSync(tempDir("board-verification-", t))
  mkdirSync(join(repo, ".git"))
  mkdirSync(join(repo, ".orch/state"), { recursive: true })
  const prs = [PULL, { ...PULL, number: 8, branch: "feat/none" }, { ...PULL, number: 9, branch: "feat/broken" }]
  const done = await inProcess(
    async () => {
      saveText(verificationFile(repo, "feat/x"), renderVerification("feat/x", [request]))
      saveText(verificationFile(repo, "feat/broken"), "{")
      return mergeQueue(["--repo", repo, "--prs", JSON.stringify(prs)])
    },
    { cwd: repo, runner: repoRunner, env: { ORCH_DIR: undefined } },
  )
  assert.equal(done.code, 0, done.stderr)
  const view = JSON.parse(done.stdout)
  assert.equal(view.enabled, false)
  assert.deepEqual(view.verifications, { 7: { head: HEAD, state: "wait" }, 8: { head: HEAD, state: "clear" }, 9: { head: HEAD, state: "unknown" } })
  const wrong = await inProcess(async () => mergeQueue(["--repo", repo, "--prs", '[{"number":1}]']), { cwd: repo, runner: repoRunner, env: { ORCH_DIR: undefined } })
  assert.equal(wrong.code, 2)
})

test("작업 폴더를 옮긴 저장소에서도 검증을 기다리는 PR 을 알아보고, 옮기는 중이면 머지할 수 있다고 하지 않는다", async (t) => {
  const repo = realpathSync(tempDir("board-verification-moved-", t))
  mkdirSync(join(repo, ".git"))
  mkdirSync(join(repo, ".orch/state"), { recursive: true })
  const read = () => readBoardVerifications(repo, [PULL])[PULL.number].state
  const states: string[] = []
  await inProcess(
    async () => {
      saveText(verificationFile(repo, PULL.branch), renderVerification(PULL.branch, [request]))
      moveFolder(repo)
      states.push(read())
      startFolderMove(repo, ".foreman")
      limitStateWait(50)
      try {
        states.push(read())
      } finally {
        limitStateWait(30_000)
      }
      return 0
    },
    { cwd: repo, runner: repoRunner, env: { ORCH_DIR: undefined } },
  )
  assert.deepEqual(states, ["wait", "unknown"])
})
