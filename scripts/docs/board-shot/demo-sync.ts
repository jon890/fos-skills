// sync 장면 넷의 요약. 단축키 줄과 그 위의 상태 동기화 줄을 사용자가 승인한 사진(2026-12-28)과 비교할 때 쓴다. 보드는 overview 와 같다.
//   sync-idle     평소. 문서 사진의 overview 도 이 요약을 쓴다
//   sync-running  u 를 눌러 회차가 도는 중이다. capture.ts 가 u 를 누르고, 가짜 gh 가 늦게 답한다
//   sync-compare  조회를 마쳤고 메인 세션의 대조가 남았다
//   sync-fail     동기화하지 못했다

import type { RefreshSummary } from "../../../skills/orch/scripts/lib/board/refresh-summary.schema.ts"

export type SyncScene = "sync-idle" | "sync-running" | "sync-compare" | "sync-fail"
export const SYNC_SCENES: readonly SyncScene[] = ["sync-idle", "sync-running", "sync-compare", "sync-fail"]

export function syncSummary(scene: SyncScene, now: Date): RefreshSummary {
  // 찍는 때와 상관없이 같은 시각이 보이게 오늘(한국 시간)의 정한 때를 쓴다
  const day = new Date(now.getTime() + 9 * 3_600_000).toISOString().slice(0, 10)
  const at = (time: string) => new Date(`${day}T${time}:00+09:00`).toISOString()
  const idle = { round: "demo", at: at("14:00"), success: at("14:00"), closed: 3, checked: 0, comparing: 0, confirm: 2 }
  if (scene === "sync-compare") return { ...idle, at: at("15:12"), success: at("15:12"), closed: 0, comparing: 3 }
  if (scene === "sync-fail") return { ...idle, at: at("15:12"), closed: 0, error: "GitHub 조회 한도가 모자람" }
  return idle
}
