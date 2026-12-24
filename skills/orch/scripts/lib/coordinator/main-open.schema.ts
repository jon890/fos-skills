// store/loop/main-open.json 의 형식. 읽고 쓰는 곳은 lib/coordinator/open-main.ts 다. `main-open.lock` 안에서 옆 파일에 쓴 뒤 이름을 바꾼다.
// 세션을 열고 기다리는 규칙은 docs/features/orch/no-main-open/design.md 의 「연 세션 기록」 이 정한다.

export const STORED = {
  path: "store/loop/main-open.json",
  summary: "승인받아 열고 아직 메인이 되지 않은 터미널을 적는다.",
  cleanup:
    "그 터미널로 루프를 시작하거나, 보내는 쪽이 그 터미널을 메인으로 확인하면 지운다. 핸들이 null 인 기록은 보내는 쪽이 살아 있는 메인을 찾으면 지운다. Orca 가 열기를 거부하면 바로 지운다. 없어진 터미널은 새 세션을 열 때 교체한다.",
}

export type Agent = "claude" | "codex"

export type OpenRecord = {
  // 연 터미널의 핸들. 여는 중이거나 열렸는지 모르면 null
  terminal: string | null
  // 열 때 고른 에이전트와 모델. 기본 모델이면 model 은 null
  agent: Agent
  model: string | null
  // 여는 명령을 부르기 직전 시각(ISO 8601 UTC)
  opened_at: string
  // 그 터미널에서 에이전트를 확인한 적이 있는지. 기다리는 쪽이 처음 확인한 때 참으로 적는다
  agent_seen: boolean
}

export function agentOf(value: unknown): Agent | null {
  return value === "claude" || value === "codex" ? value : null
}

export function isoTime(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

// 한 칸이라도 틀리면 null 이다. 부르는 쪽은 이것을 기록 없음으로 보지 않고 오류로 멈춘다. 기록이 없는 것으로 보면 세션을 하나 더 연다
export function parseOpenRecord(value: unknown): OpenRecord | null {
  const record = value as OpenRecord | null
  if (
    !record ||
    (record.terminal !== null && (typeof record.terminal !== "string" || !record.terminal.trim())) ||
    !agentOf(record.agent) ||
    (record.model !== null && (typeof record.model !== "string" || !record.model.trim())) ||
    !isoTime(record.opened_at) ||
    typeof record.agent_seen !== "boolean" ||
    (record.terminal === null && record.agent_seen)
  )
    return null
  return record
}
