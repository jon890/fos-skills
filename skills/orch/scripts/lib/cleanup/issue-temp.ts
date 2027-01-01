// 실행 관리자가 호출할 내부 진입점. 기존 paths tmp와 발급 대상을 섞지 않는다.
import type { TempRequest } from "../../core/temp-lifecycle.ts"
import { issueTemp, type TempManager } from "./temp-lifecycle.ts"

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
