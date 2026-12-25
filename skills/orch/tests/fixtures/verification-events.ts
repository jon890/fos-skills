// 독립 검증 사건을 만드는 도우미. 테스트가 이름 순서대로 읽히게 id 는 부를 때마다 새로 매긴다.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { hasChoice } from "../../scripts/core/verification.ts"
import { renderVerification, type VerificationEvent } from "../../scripts/core/verifications.schema.ts"

let sequence = 0
const common = (pr: number | null) => ({ id: `event-${(sequence += 1)}`, at: "2026-12-01T00:00:00.000Z", pr })
const worker = (dispatch: string) => ({ kind: "worker" as const, dispatch, terminal: null })

export const request = (pr: number | null, round = "r1"): VerificationEvent => ({ ...common(pr), type: "request", round, source: "coordinator", key: "k", reason: "위험한 변경" })
export const assign = (pr: number | null, round = "r1", dispatch = "ctx_a"): VerificationEvent => ({ ...common(pr), type: "assign", round, assignee: worker(dispatch) })
export const pass = (pr: number | null, commit: string, round = "r1"): VerificationEvent => ({
  ...common(pr),
  type: "result",
  round,
  commit,
  verdict: "pass",
  required: "all",
  blocking: "none",
  evidence: "실행 기록",
})
export const fail = (pr: number | null, commit: string, round = "r1", blocking: "none" | "found" = "none"): VerificationEvent => ({
  ...common(pr),
  type: "result",
  round,
  commit,
  verdict: "fail",
  required: "missing",
  blocking,
  evidence: "실행 기록",
})
export const stopped = (pr: number | null, round = "r1", dispatch = "ctx_a"): VerificationEvent => ({ ...common(pr), type: "stopped", round, assignee: worker(dispatch), reason: "결과 없이 끝났다" })
export const cancel = (pr: number | null, round = "r1"): VerificationEvent => ({ ...common(pr), type: "cancel", round, cause: "unneeded", reason: "필요 없다", run: "run_x" })
export const choice = (pr: number, value: "needed" | "not-needed" = "not-needed"): VerificationEvent => ({ ...common(pr), type: "choice", choice: value, dispatch: "ctx_impl" })
// 클라우드 작업의 지시서가 고른 선택
export const specChoice = (pr: number, value: "needed" | "not-needed" = "not-needed", reason = "문서만 고친다"): VerificationEvent =>
  ({ ...common(pr), type: "choice", choice: value, dispatch: "job0", spec: { path: "/specs/a.md", reason } })
export const merge = (pr: number | null, step: "attempt" | "done" | "failed", head = "abc"): VerificationEvent => ({ ...common(pr), type: "merge", head, step })

// 저장소 폴더의 기록 파일. 큐와 루프를 띄우기 전에 기록을 두거나 끝난 뒤 읽을 때 쓴다. 파일 이름 규칙은 lib/verification/store.ts 가 갖는다
export function recordFile(orchRoot: string, branch: string): string {
  return join(orchRoot, "state", "verifications", `${createHash("sha256").update(branch).digest("hex").slice(0, 32)}.json`)
}

export function putRecord(orchRoot: string, branch: string, events: readonly VerificationEvent[]): string {
  const file = recordFile(orchRoot, branch)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, renderVerification(branch, events))
  return file
}

export function addToRecord(orchRoot: string, branch: string, ...events: VerificationEvent[]): void {
  putRecord(orchRoot, branch, [...recordEvents(orchRoot, branch), ...events])
}

// 자동 머지의 다른 조건을 보는 테스트가 쓴다. 준비됨을 보고한 worker 의 PR 처럼 선택을 남긴다. 테스트가 깨뜨려 둔 기록은 그대로 둔다
export function chooseOnce(orchRoot: string, branch: string, pr: number): void {
  let events: VerificationEvent[]
  try {
    events = recordEvents(orchRoot, branch)
  } catch {
    return
  }
  if (!hasChoice(events, pr)) putRecord(orchRoot, branch, [...events, choice(pr)])
}

export function recordEvents(orchRoot: string, branch: string): VerificationEvent[] {
  const file = recordFile(orchRoot, branch)
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { events: VerificationEvent[] }).events : []
}
