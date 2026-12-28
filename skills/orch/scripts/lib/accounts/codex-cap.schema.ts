// 머신 폴더의 codex-cap.json 의 형식. 읽고 쓰는 곳은 lib/accounts/codex-cap.ts 다.
// 지워지면 사용량을 다시 읽는다. 그때 읽지 못하면 이미 상한에 이르렀던 것도 모르게 된다. 파일 옆 잠금(codex-cap.json.lock) 안에서만 고쳐 쓴다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/codex-cap.json",
  summary: "마지막으로 읽은 Codex 주간 사용량과, 설정 상한(`limits.codex_weekly`)을 두고 보낸 알림을 적어 이 컴퓨터의 루프와 명령이 함께 쓴다.",
  cleanup: "지우지 않는다. 지워지면 다음 확인이 다시 읽고, 읽지 못하면 이미 이른 상한도 풀린다.",
}

// 어느 상한과 주기에 알림을 보냈는지. 상한을 바꾸거나 주기가 바뀌면 다시 알린다
export type CapNotice = {
  // 알릴 때의 설정 상한(%)
  cap: number
  // 그 주기의 초기화 시각(ms)
  resets_at: number
}

export type CodexCapState = {
  // 마지막으로 읽기를 시작한 시각(ms). 읽기 전에 적어 여러 루프가 함께 읽지 않게 한다
  tried_at: number
  // 마지막으로 확인한 설정 상한(%). 설정 파일을 읽지 못할 때 쓴다
  cap?: number
  // 마지막 읽기가 실패한 이유. Orca 의 값 없이 세션 기록만 읽은 것도 실패다. 성공했거나 읽는 중이면 null 이다
  error: string | null
  // 이 주기에서 읽은 가장 큰 값. 한 주기의 사용량은 줄지 않는다. 읽은 적이 없거나 계정이 바뀌었으면 null 이다
  reading: {
    // 읽을 때 Orca 가 고른 Codex 계정의 id
    account: string
    // 주간 사용량(%)
    used: number
    // 주간 창의 초기화 시각(ms)
    resets_at: number
    // Orca 의 값을 마지막으로 읽은 시각(ms)
    at: number
  } | null
  // 상한에 가까워졌다고 알린 주기
  near?: CapNotice
  // 상한에 이르렀다고 알린 주기
  over?: CapNotice
  // 사용량을 읽지 못한다고 마지막으로 알린 시각(ms)
  unknown_at?: number
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)

function parseNotice(value: unknown): CapNotice | undefined {
  return isObject(value) && finite(value.cap) && finite(value.resets_at) ? { cap: value.cap, resets_at: value.resets_at } : undefined
}

// 객체가 아니거나 tried_at 이 없으면 읽은 적이 없는 것(null)이다. 틀린 칸은 없는 것으로 본다
export function parseCodexCap(value: unknown): CodexCapState | null {
  if (!isObject(value) || !finite(value.tried_at)) return null
  const { reading } = value
  const near = parseNotice(value.near)
  const over = parseNotice(value.over)
  return {
    tried_at: value.tried_at,
    ...(finite(value.cap) ? { cap: value.cap } : {}),
    error: typeof value.error === "string" ? value.error : null,
    reading:
      isObject(reading) && typeof reading.account === "string" && finite(reading.used) && finite(reading.resets_at) && finite(reading.at)
        ? { account: reading.account, used: reading.used, resets_at: reading.resets_at, at: reading.at }
        : null,
    ...(near ? { near } : {}),
    ...(over ? { over } : {}),
    ...(finite(value.unknown_at) ? { unknown_at: value.unknown_at } : {}),
  }
}
