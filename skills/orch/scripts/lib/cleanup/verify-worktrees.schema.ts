// store/workers/verify-worktrees/<이름>.json 의 형식. 읽고 쓰는 곳은 lib/cleanup/verify-records.ts 다.

export const STORED = {
  path: "store/workers/verify-worktrees/<이름>.json",
  summary: "검증 하위 에이전트가 `orch worktree verify-add` 로 만든 워크트리를 누가 언제 어느 커밋으로 만들었는지 적는다.",
  cleanup:
    "`orch worktree verify-remove` 나 정리가 워크트리를 지울 때 함께 지운다. 정리는 만들거나 HEAD 를 마지막으로 옮긴 때부터 세어 그 뒤에 검증 결과가 적혔거나, 1시간이 지났고 HEAD 가 기준 브랜치에 들어갔거나, 6시간이 지난 워크트리를 지운다. 워크트리가 이미 없으면 기록만 지운다.",
}

export type VerifyRecord = {
  // 만들 때 준 이름. 파일 이름과 폴더 이름이 되므로 [A-Za-z0-9._-] 로만 쓰고 `.` 으로 시작하지 않는다
  name: string
  // 워크트리의 실경로. `<주 checkout>/worktrees/<주 checkout 폴더 이름>/verify-<이름>` 이고, 이름이 이미 `verify-` 로 시작하면 접두사를 다시 붙이지 않는다
  path: string
  // 만들 때 꺼낸 커밋의 해시
  sha: string
  // 만든 시각(ISO 8601 UTC)
  at: string
  // 만든 쪽 세션. CLAUDE_CODE_SESSION_ID, ORCA_TERMINAL_HANDLE 가운데 먼저 있는 값이고 없으면 null
  session: string | null
  // HEAD 가 다른 검증 워크트리나 detached 워크트리와 겹친 적이 있는 커밋. 상대가 먼저 지워져도 그 커밋의 검증 결과가 누구 것인지 모른다는 사실을 남긴다. 겹친 적이 없으면 없다
  shared?: string[]
  // 정리가 이 워크트리의 빈 셸 터미널을 닫았거나 닫으려 했다. 그 셸에서 고친 것이 있을 수 있어, 다음 정리도 나이와 관계없이 변경과 멈춘 작업을 본다. 그런 적이 없으면 없다
  shellClosed?: true
}

// name, path, sha, at 이 문자열이 아니거나 shared 가 문자열 배열이 아니면 null 이고, 정리는 기록이 없는 것으로 본다. shared 가 없으면 빈 목록이다.
// shellClosed 는 무엇이든 적혀 있으면 닫은 것으로 본다
export function parseVerifyRecord(value: unknown): VerifyRecord | null {
  if (typeof value !== "object" || value === null) return null
  const r = value as Record<string, unknown>
  if (typeof r.name !== "string" || typeof r.path !== "string" || typeof r.sha !== "string" || typeof r.at !== "string") return null
  const shared = r.shared ?? []
  if (!Array.isArray(shared) || !shared.every((sha) => typeof sha === "string")) return null
  return { name: r.name, path: r.path, sha: r.sha, at: r.at, session: typeof r.session === "string" ? r.session : null, shared, ...(r.shellClosed ? { shellClosed: true } : {}) }
}
