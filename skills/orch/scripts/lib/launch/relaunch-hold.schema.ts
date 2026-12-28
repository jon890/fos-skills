// store/workers/relaunch-hold/<옛 dispatch>.json 의 형식. 읽고 쓰는 곳은 lib/launch/relaunch-hold.ts 다.

export const STORED = {
  path: "store/workers/relaunch-hold/<옛 dispatch>.json",
  summary: "`orch worker relaunch` 가 다시 띄우는 동안 정리가 그 워크트리를 지우지 않게 하는 표시다.",
  cleanup:
    "새 worker 가 뜨면 그 워크트리의 유효한 표시를 모두 지운다. 옛 dispatch 를 끝내지 못했고 아직 살아 있으면 바로 지운다. 그 밖에 남은 표시는 24시간과 `cleanup.state_days` 가 모두 지나면 휴지통으로 옮기고, 빈 폴더는 지운다.",
}

export type RelaunchHold = {
  // 다시 띄우려고 끝낸 옛 dispatch id
  dispatch: string
  // 지킬 워크트리의 실경로
  worktree: string
  // 다시 띄울 지시서의 경로. 모르면 null
  spec: string | null
  // 표시를 적은 시각(ISO 8601 UTC). 여기서부터 HOLD_MS(24시간) 동안만 지킨다
  at: string
  // 돌던 worker 를 끄고 적은 표시다. 다시 부른 relaunch 가 그 자리를 이어받는다. 옛 표시에는 없다
  stopped?: true
}

// dispatch, worktree, at 가운데 하나라도 문자열이 아니면 null 이고, 읽는 쪽은 그 표시를 건너뛴다. 문자열이 아닌 spec 은 null 이다.
// at 이 시각인지와 유효 시간이 지났는지는 읽는 쪽이 본다
export function parseRelaunchHold(value: unknown): RelaunchHold | null {
  if (typeof value !== "object" || value === null) return null
  const v = value as Record<string, unknown>
  if (typeof v.dispatch !== "string" || typeof v.worktree !== "string" || typeof v.at !== "string") return null
  return { dispatch: v.dispatch, worktree: v.worktree, spec: typeof v.spec === "string" ? v.spec : null, at: v.at, ...(v.stopped === true ? { stopped: true as const } : {}) }
}
