// store/notes/compact/<세션 id>.json 의 형식. 읽고 쓰는 곳은 lib/records/knowledge-harvest.ts 다.
// 압축 직전 훅(skills/orch/hooks/compact-transcript-mark.ts)이 쓰고, 압축 직후 훅(compact-board-context.ts)이 같은 세션 id 로 읽어 지식 점검 안내에 보인다
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/notes/compact/<세션 id>.json",
  summary: "압축 직전 훅이 남긴 압축 전 대화 기록의 위치와 크기를 적어 압축 직후 지식 점검 안내에 보인다.",
  cleanup: "정기 정리가 `cleanup.state_days` 가 지난 기록을 옮긴다. 기록을 쓸 때도 수정 시각이 7일 지난 기록을 지운다.",
}

export type CompactMark = {
  version: 1
  // 압축한 세션의 id. 파일 이름과 같고, 영문, 숫자, `-`, `_` 만이 아니면 파일을 만들지 않는다
  session_id: string
  // 압축 전 대화 기록 파일의 경로
  transcript_path: string
  // 훅 입력이 알린 압축의 계기(`auto` 등). 없으면 null
  trigger: string | null
  // 압축 때 대화 기록 파일의 바이트 수. 읽지 못했으면 null
  size: number | null
  // 적은 시각(ISO 8601 UTC)
  at: string
}

// 다른 세션의 기록이거나 대화 기록 위치가 없으면 null 이다. trigger 와 size 는 형식이 다르면 null, at 은 글로 바꾼 값이다
export function parseCompactMark(value: unknown, sessionId: string): CompactMark | null {
  if (!isObject(value) || value.session_id !== sessionId || typeof value.transcript_path !== "string") return null
  return {
    version: 1,
    session_id: sessionId,
    transcript_path: value.transcript_path,
    trigger: typeof value.trigger === "string" ? value.trigger : null,
    size: typeof value.size === "number" ? value.size : null,
    at: String(value.at ?? ""),
  }
}
