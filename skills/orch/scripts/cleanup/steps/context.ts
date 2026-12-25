// 정리 단계의 입력과 누적 결과. 단계는 하지 못한 일의 이유를 failures 에 넣기만 하고 앞 단계의 것을 지우지 않는다.
import type { Args, Log, Owners, Report, Terminal, VerifyOverlaps } from "./shared.ts"
import type { WorkerRow } from "../../lib/cleanup/ownership.ts"

export type StepContext = { repo: string; args: Args; workers: WorkerRow[]; terminals: Terminal[]; log: Log }
export type StepState = {
  report: Report
  listed: [string, string][]
  remaining: Set<string>
  specsDir: string | null
  owners: Owners
  workerBranches: Set<string>
  // 정리를 2 로 끝내는 이유. 하나라도 있으면 2 다(cleanup-sweep.ts 의 executeMain). 상주 루프가 알림에 적는다
  failures: string[]
  overlaps?: VerifyOverlaps | null
}
export type StepResult = Partial<StepState>
