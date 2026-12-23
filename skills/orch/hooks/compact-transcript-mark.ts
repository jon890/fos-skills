// 압축 직전 기록. PreCompact 훅 입력의 session_id, transcript_path, trigger 와 그 순간의 파일 크기를
// <orch 루트>/state/compact/<session_id>.json 에 남긴다(lib/records/knowledge-harvest.ts 의 writeCompactMark).
// 압축 직후 훅(compact-board-context.ts)이 같은 세션 id 로 읽어 지식 점검 안내에 압축 전 대화 기록 위치를 보인다.
// 근거는 docs/features/knowledge/knowledge-harvest/design.md 의 「압축 직전 기록과 직후 안내」 다.
//
// Orca 조회 없이 파일만 쓴다. 터미널 handle 이 없는 세션(사람의 셸)은 아무것도 하지 않는다.
// 세션 id 가 영문, 숫자, -, _ 만이 아니면 쓰지 않는다. 출력은 내지 않고, 압축을 막지 않게 늘 0 으로 끝난다.
import { readFileSync, statSync } from "node:fs"
import { limitStateWait } from "../scripts/lib/state-layout.ts"
import { writeCompactMark } from "../scripts/lib/records/knowledge-harvest.ts"

// 훅 입력이 압축 직전이면 기록을 쓰고 그 경로를, 아니면 null 을 돌려준다
export function mark(input: unknown, now = new Date()): string | null {
  const event = input as { hook_event_name?: unknown; session_id?: unknown; transcript_path?: unknown; trigger?: unknown; cwd?: unknown } | null
  if (event?.hook_event_name !== "PreCompact" || typeof event.cwd !== "string") return null
  if (typeof event.session_id !== "string" || typeof event.transcript_path !== "string" || event.transcript_path === "") return null
  let size: number | null = null
  try {
    size = statSync(event.transcript_path).size
  } catch {
    /* 크기를 읽지 못해도 위치는 남긴다 */
  }
  const trigger = typeof event.trigger === "string" ? event.trigger : null
  const mark = writeCompactMark(event.cwd, { sessionId: event.session_id, transcriptPath: event.transcript_path, trigger, size }, now)
  return mark && String(mark)
}

// readInput 은 훅 입력(stdin)을 읽는다. 테스트가 입력 글을 바로 준다
export function main(readInput: () => string = () => readFileSync(0, "utf8")): number {
  try {
    if (process.env.ORCA_TERMINAL_HANDLE) mark(JSON.parse(readInput()))
  } catch {
    /* 기록하지 못해도 압축을 계속한다 */
  }
  return 0
}

// 직접 실행할 때만 돈다. 테스트는 main 과 mark 를 import 해 부른다
if (import.meta.main) {
  limitStateWait()
  process.exitCode = main()
}
