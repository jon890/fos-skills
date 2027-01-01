// 전용 관리자의 내부 호출만 받는다. paths tmp, 시작 안내와 자동 루프는 기존대로 둔다.
import { basename, dirname } from "node:path"
import { isolated, label, type TempRequest } from "../../core/temp-lifecycle.ts"
import { issueTemp, type TempManager } from "./temp-lifecycle.ts"
import { matchesLease, validateIssue, type Supervisor } from "./temp-manager.ts"
import { sendNotice } from "../coordinator/run-notice.ts"

export function issueManaged(manager: TempManager & Supervisor, request: TempRequest): string {
  try {
    const { account, lease } = manager
    const valid = () => label(account) && label(lease) && manager.locked() === true && isolated(manager.service())
    if (!valid()) throw new Error("전용 배정 미확인")
    const use = issueTemp(manager, request, {
      account,
      lease,
      validate: (registry, owner) => validateIssue(manager, registry, owner),
      register: (id, owner) => valid() && manager.register(id, owner) === true,
    })
    const id = basename(dirname(use))
    if (!valid() || !matchesLease(manager).some((i) => i.id === id)) throw new Error("배정 대조 실패")
    return use
  } catch {
    manager.error(`${request.task} 임시 폴더 발급이나 등록부 확인 실패, 다음 점검 때 재확인`)
    throw new Error("전용 임시 폴더를 발급하지 못했다")
  }
}

export function tempNotice(run: string, text: string): boolean {
  if (!label(run)) return false
  sendNotice("TEMP-HELD", null, text, run)
  return true
}

export function issueTempCommand(manager: TempManager, request: TempRequest, stdout: (line: string) => void, stderr: (line: string) => void): number {
  try {
    const use = issueTemp(manager, request)
    stdout(use + "\n")
    return 0
  } catch {
    stderr("임시 폴더를 발급하지 못했다. 실행 기록과 등록부, 폴더를 확인한다.\n")
    return 2
  }
}
