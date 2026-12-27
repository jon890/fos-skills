import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/cloud/codex/<저장소 해시>/<작업 번호>.json",
  summary: "맥에만 Codex 스레드 식별자를 두고 저장소의 Codex 작업이 모두 끝나면 다음 동기화에서 폴더째 지운다.",
  cleanup: "작업 기록을 읽고 모두 끝났음을 확인한 뒤 실행 잠금 안에서 저장소별 폴더를 지운다.",
}

export type CodexThread = { thread: string }

export function parseCodexThread(value: unknown): CodexThread | null {
  return isObject(value) && typeof value.thread === "string" && value.thread ? { thread: value.thread } : null
}
