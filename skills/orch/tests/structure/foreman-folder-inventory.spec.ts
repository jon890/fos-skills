// 설계의 저장된 경로 표가 다음 PR 이 따라갈 필드와 함수를 빠뜨리면 실패한다.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const design = join(fileURLToPath(new URL(".", import.meta.url)), "../../../../docs/features/orch/foreman-folder/design.md")
const HEADERS = ["파일", "필드", "절대 경로인지", "키인지", "쓰는 함수", "읽는 함수"]

type Row = Record<(typeof HEADERS)[number], string>

function cells(line: string): string[] {
  return line
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.replaceAll("`", "").trim())
}

function inventory(text: string): Row[] {
  const lines = text.split("\n")
  const header = lines.findIndex((line) => HEADERS.every((name) => cells(line).includes(name)))
  assert.notEqual(header, -1, "저장된 경로 표의 머리가 없다")
  const rows: Row[] = []
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith("|")) break
    const values = cells(line)
    assert.equal(values.length, HEADERS.length, `칸 수가 머리와 다르다: ${line}`)
    rows.push(Object.fromEntries(HEADERS.map((name, index) => [name, values[index]])) as Row)
  }
  return rows
}

function rowOf(rows: Row[], field: string): Row {
  const found = rows.find((row) => row.필드.includes(field))
  assert.ok(found, `필드 행이 없다: ${field}`)
  return found!
}

test("저장된 경로 표가 필수 필드와 함수를 그 파일에 적는다", () => {
  const text = readFileSync(design, "utf8")
  const rows = inventory(text)
  assert.ok(rows.length > 1, "표에 데이터 행이 하나뿐이다")

  const finish = rowOf(rows, "finish.board")
  assert.match(finish.파일, /board-file\.ts/)
  assert.match(finish["읽는 함수"], /boardPath/)
  assert.doesNotMatch(finish["읽는 함수"], /cleanupSettings/)

  const cleanup = rowOf(rows, "cleanup.board")
  assert.match(cleanup.파일, /cleanup-settings\.ts/)
  assert.match(cleanup.파일, /handoff-cleanup\.ts/)
  assert.match(cleanup["읽는 함수"], /cleanupSettings/)
  assert.doesNotMatch(cleanup.파일, /board-file\.ts/)

  const wait = rowOf(rows, "LaunchRequest.spec")
  assert.match(wait.파일, /launch-wait-row\.ts/)

  const cloud = rowOf(rows, "CloudRecord.spec")
  assert.match(cloud.파일, /cloud-sessions\.schema\.ts/)
  assert.match(cloud["쓰는 함수"], /newCloudRecord/)
  assert.match(cloud["읽는 함수"], /cloudRecords/)

  const active = rowOf(rows, "CloudActive.root")
  assert.match(active.파일, /cloud-active\.schema\.ts/)
  assert.match(active["쓰는 함수"], /noteActive/)
  assert.match(active["읽는 함수"], /untrackedClouds/)
  assert.doesNotMatch(active.필드, /폴더 이름으로 끝/)

  const preview = rowOf(rows, "Preview.path")
  assert.match(preview.파일, /approvals\.schema\.ts/)
  assert.match(preview["읽는 함수"], /cardRoot/)
  assert.match(preview["쓰는 함수"], /keepPreview/)
  assert.match(preview["쓰는 함수"], /htmlPreview/)
  assert.match(preview["쓰는 함수"], /saveCardPreview/)

  const pending = rowOf(rows, "undelivered.spec")
  assert.match(pending.파일, /launched-workers\.schema\.ts/)
  assert.match(pending["쓰는 함수"], /saveUndelivered/)
  assert.match(pending["읽는 함수"], /readLaunch/)

  const assignment = rowOf(rows, "WorkAssignment.spec")
  assert.match(assignment.파일, /work-assignments\.schema\.ts/)
  assert.match(assignment["쓰는 함수"], /claimAssignment/)
  assert.match(assignment["읽는 함수"], /claimAssignment/)
  assert.match(assignment["읽는 함수"], /recoverAssignment/)
  assert.match(assignment["읽는 함수"], /executeMain/)
  assert.equal(assignment["절대 경로인지"], "아니오")
  assert.equal(assignment["키인지"], "예")

  const measured = rowOf(rows, "InputSize.sources.spec.path")
  assert.match(measured.파일, /work-assignments\.schema\.ts/)
  assert.match(measured["쓰는 함수"], /measureInput/)
  assert.match(measured["읽는 함수"], /workAssignments/)

  const requestKey = rowOf(rows, "RequestEvent.key")
  assert.match(requestKey.파일, /verifications\.schema\.ts/)
  assert.match(requestKey["절대 경로인지"], /spec 출처만/)
  assert.match(requestKey["쓰는 함수"], /registerFrom/)
  assert.match(requestKey["읽는 함수"], /requestsOf/)

  const choice = rowOf(rows, "ChoiceEvent.spec.path")
  assert.match(choice.파일, /verifications\.schema\.ts/)
  assert.match(choice["쓰는 함수"], /registerSpecChoice/)
  assert.match(choice["읽는 함수"], /eventProblem/)

  const history = rowOf(rows, "LaunchHistory.spec")
  assert.match(history.파일, /launch-history\.schema\.ts/)
  assert.match(history["쓰는 함수"], /recordHistory/)
  assert.match(history["읽는 함수"], /launchHistory/)
  assert.match(history["읽는 함수"], /launchedBefore/)
  assert.match(history["읽는 함수"], /claimAssignment/)

  const oldInput = rowOf(rows, "first_input.spec")
  assert.match(oldInput.파일, /launch-history\.schema\.ts/)
  assert.match(oldInput["쓰는 함수"], /지금 쓰는 함수 없음/)
  assert.match(oldInput["읽는 함수"], /restoreFirstInput/)

  const hold = rowOf(rows, "RelaunchHold.spec")
  assert.match(hold.파일, /relaunch-hold\.schema\.ts/)
  assert.match(hold["쓰는 함수"], /holdRelaunch/)
  assert.match(hold["읽는 함수"], /parseRelaunchHold/)

  const specsDir = rowOf(rows, "RunEntry.specs_dir")
  assert.match(specsDir.파일, /loop-runs\.schema\.ts/)
  assert.equal(specsDir["절대 경로인지"], "둘 다")
  assert.equal(specsDir["키인지"], "아니오")
  assert.match(specsDir["쓰는 함수"], /fillContext/)
  assert.match(specsDir["쓰는 함수"], /\bcontext\b/)
  assert.match(specsDir["쓰는 함수"], /registerRun/)
  assert.match(specsDir["읽는 함수"], /registeredRuns/)
  assert.match(specsDir["읽는 함수"], /tickRuns/)

  const queueLog = rowOf(rows, "queue.log")
  assert.match(queueLog.파일, /auto-merge\.schema\.ts/)
  assert.equal(queueLog["절대 경로인지"], "예")
  assert.equal(queueLog["키인지"], "아니오")
  assert.match(queueLog["쓰는 함수"], /openQueueLog/)
  assert.match(queueLog["쓰는 함수"], /autoMergeStep/)
  assert.match(queueLog["읽는 함수"], /queueEndLine/)
  assert.match(queueLog["읽는 함수"], /forgetUndecided/)
  assert.match(queueLog["읽는 함수"], /readView/)
  assert.match(queueLog["읽는 함수"], /activeAutoLog/)

  const joinLog = rowOf(rows, "joins[].log")
  assert.match(joinLog.파일, /auto-merge\.schema\.ts/)
  assert.equal(joinLog["절대 경로인지"], "예")
  assert.match(joinLog["쓰는 함수"], /joinRunning/)
  assert.match(joinLog["읽는 함수"], /joinEndLine/)
  assert.match(joinLog["읽는 함수"], /endJoins/)

  const botLog = rowOf(rows, "entries[].log")
  assert.match(botLog.파일, /bot-prs\.schema\.ts/)
  assert.equal(botLog["절대 경로인지"], "예")
  assert.match(botLog["쓰는 함수"], /botPrStep/)
  assert.match(botLog["읽는 함수"], /settle/)
  assert.match(botLog["읽는 함수"], /announce/)

  const pidFile = rowOf(rows, "pid_file")
  assert.match(pidFile.파일, /followups\.schema\.ts/)
  assert.equal(pidFile["절대 경로인지"], "예")
  assert.match(pidFile["쓰는 함수"], /지금 쓰는 함수 없음/)
  assert.match(pidFile["읽는 함수"], /restartFinish/)

  const finishArgs = rowOf(rows, "finish_args")
  assert.match(finishArgs.파일, /followups\.schema\.ts/)
  assert.match(finishArgs["절대 경로인지"], /받은 경로 인자/)
  assert.match(finishArgs["쓰는 함수"], /지금 쓰는 함수 없음/)
  assert.match(finishArgs["읽는 함수"], /restartFinish/)
  assert.match(finishArgs["읽는 함수"], /boardOptionsOf/)

  const historyPlan = rowOf(rows, "first_input.plan[].path")
  assert.match(historyPlan.파일, /launch-history\.schema\.ts/)
  assert.equal(historyPlan["절대 경로인지"], "아니오")
  assert.equal(historyPlan["키인지"], "아니오")
  assert.match(historyPlan["쓰는 함수"], /지금 쓰는 함수 없음/)
  assert.match(historyPlan["읽는 함수"], /restoreFirstInput/)

  const measuredPlan = rowOf(rows, "InputSize.sources.plan[].path")
  assert.match(measuredPlan.파일, /work-assignments\.schema\.ts/)
  assert.equal(measuredPlan["절대 경로인지"], "아니오")
  assert.match(measuredPlan["쓰는 함수"], /measureInput/)
  assert.match(measuredPlan["읽는 함수"], /workAssignments/)

  const batchArgs = rowOf(rows, "members[].finishArgs")
  assert.match(batchArgs.파일, /batches\.schema\.ts/)
  assert.match(batchArgs["절대 경로인지"], /pid 파일과 받은 경로 인자/)
  assert.equal(batchArgs["키인지"], "아니오")
  assert.match(batchArgs["쓰는 함수"], /finishBaseArgs/)
  assert.match(batchArgs["쓰는 함수"], /openBatch/)
  assert.match(batchArgs["읽는 함수"], /keepFinish/)

  const reply = rowOf(rows, "JoinEntry.reply")
  assert.match(reply.파일, /queue-join\.schema\.ts/)
  assert.equal(reply["절대 경로인지"], "예")
  assert.equal(reply["키인지"], "아니오")
  assert.match(reply["쓰는 함수"], /reply/)
  assert.match(reply["읽는 함수"], /settleJoin/)

  const report = rowOf(rows, "Progress.lastReport")
  assert.match(report.파일, /night-log\.schema\.ts/)
  assert.equal(report["절대 경로인지"], "예")
  assert.match(report["쓰는 함수"], /nightStep/)
  assert.match(report["읽는 함수"], /brief/)

  const handler = rowOf(rows, "HookLogLine.handler")
  assert.match(handler.파일, /hooks-log\.schema\.ts/)
  assert.match(handler["절대 경로인지"], /작업 폴더만/)
  assert.equal(handler["키인지"], "아니오")
  assert.match(handler["쓰는 함수"], /fire/)
  assert.match(handler["읽는 함수"], /지금 쓰는 함수 없음/)

  const movedFrom = rowOf(rows, "Move.from")
  assert.match(movedFrom.파일, /from-workers-moves\.schema\.ts/)
  assert.equal(movedFrom["절대 경로인지"], "예")
  assert.equal(movedFrom["키인지"], "아니오")
  assert.match(movedFrom["쓰는 함수"], /migrateLegacyHandoff/)
  assert.match(movedFrom["읽는 함수"], /readMoves/)
  assert.match(movedFrom["읽는 함수"], /legacyHandoffRefusal/)

  const movedTo = rowOf(rows, "Move.to")
  assert.match(movedTo.파일, /from-workers-moves\.schema\.ts/)
  assert.match(movedTo["절대 경로인지"], /작업 폴더와 휴지통/)
  assert.equal(movedTo["키인지"], "아니오")
  assert.match(movedTo["쓰는 함수"], /migrateLegacyHandoff/)
  assert.match(movedTo["읽는 함수"], /readMoves/)
  assert.match(movedTo["읽는 함수"], /pruneMoves/)
  assert.match(movedTo["읽는 함수"], /legacyHandoffRefusal/)

  const ready = rowOf(rows, "boardKey")
  assert.match(ready.파일, /step-ready\.ts/)
  assert.match(ready.필드, /realpathSync/)
  assert.match(ready.필드, /resolve/)

  // 필드 이름이 다른 행의 일부와 겹치거나 짧아, 파일과 필드가 모두 맞는 행을 찾는다
  for (const [file, field, writer, reader] of [
    ["config-keys.ts", "finish.specs_dir", "updateConfig", "context"],
    ["config-keys.ts", "cleanup.orch_dir", "updateConfig", "cleanupSettings"],
    ["config-keys.ts", "cleanup.previews", "updateConfig", "cleanupSettings"],
    ["approvals.schema.ts", "source.path", "htmlPreview", "intactSha"],
    ["launched-workers.schema.ts", "spec", "recordLaunch", "readLaunch"],
    ["launch-wait-row.ts", "LaunchRequest.args", "deferLaunch", "launchWaits"],
    ["gate.ts", "active/ 의 파일 이름. orch 루트의 해시", "noteActive", "countActive"],
    ["refresh-state.ts", "board-refresh/ 의 폴더 이름. 보드 실경로의 해시", "refreshStore", "refreshStore"],
    ["board-auto-notified.schema.ts", "<보드>#<항목>", "notifyAuto", "notifyAuto"],
    ["board-checks.schema.ts", "checks 의 열쇠. <보드># 로 시작한다", "boardKey", "boardKey"],
    ["wait-events.schema.ts", "WaitEventRecords.boards", "checkWaitEvents", "remapWaitEventNotices"],
    ["issues.schema.ts", '["spec", ...] 열쇠의 지시서', "prepareIssue", "prepareIssue"],
    ["Orca 의 작업 글", '"원본 지시서 경로(정리용)"', "workerSpecLine", "specPaths"],
  ]) {
    const row = rows.find((one) => one.파일 === file && one.필드 === field)
    assert.ok(row, `행이 없다: ${file} ${field}`)
    assert.ok(row["쓰는 함수"].includes(writer) && row["읽는 함수"].includes(reader), `함수가 다르다: ${file} ${field}`)
  }

  const copy = rows.find((row) => row.파일.includes("worker-spec-copy.ts"))
  assert.ok(copy, "worker-spec-copy.ts 행이 없다")
  assert.match(copy.필드, /copyWorkerSpec/)
})

test("ORCH_DIR 로 정한 위치와 링크는 옮기지 않는다는 문단이 있다", () => {
  const text = readFileSync(design, "utf8")
  const kept = text.split(/\n\s*\n/).find((paragraph) => paragraph.includes("ORCH_DIR") && paragraph.includes("링크") && paragraph.includes("옮기지 않는다"))
  assert.ok(kept, "ORCH_DIR, 링크, 옮기지 않는다 가 한 문단에 없다")
  const skipped = text.split(/\n\s*\n/).find((paragraph) => paragraph.includes("finish.repo") && paragraph.includes("행으로 두지 않았다"))
  assert.ok(skipped, "작업 폴더 조각이 없는 경로 키를 행으로 두지 않았다는 문단이 없다")
  const sameWork = text.split(/\n\s*\n/).find((paragraph) => paragraph.includes("WorkAssignment.spec") && paragraph.includes("같은 작업"))
  assert.ok(sameWork, "작업 배정 경로로 같은 작업을 찾는 문단이 없다")
  const joined = text.split(/\n\s*\n/).find((paragraph) => paragraph.includes("executeMain") && paragraph.includes("키와 같은 폴더 형식"))
  assert.ok(joined, "배정 경로 비교를 키 형식으로 맞추라는 문단이 없다")
  const historyKey = text.split(/\n\s*\n/).find((paragraph) => paragraph.includes("이력의 절대 경로") && paragraph.includes("키 형식"))
  assert.ok(historyKey, "이력 경로를 배정 키와 비교하는 문단이 없다")
  const keyScope = text.split(/\n\s*\n/).find((paragraph) => paragraph.includes("RequestEvent.key") && paragraph.includes("경로가 아니다"))
  assert.ok(keyScope, "검증 키 가운데 경로가 아닌 출처를 적은 문단이 없다")
  const opened = text.split(/\n\s*\n/).find((paragraph) => paragraph.includes("first_input.spec") && paragraph.includes("restoreFirstInput"))
  assert.ok(opened, "옛 이력의 지시서 경로를 여는 문단이 없다")
  const keptOriginal = text
    .split(/\n\s*\n/)
    .find((paragraph) => paragraph.includes("보관한 원본") && paragraph.includes("stateFile") && paragraph.includes("keptOriginal") && paragraph.includes("옛 자리"))
  assert.ok(keptOriginal, "정리 표시의 보관 경로를 적은 문단이 없다")
})
