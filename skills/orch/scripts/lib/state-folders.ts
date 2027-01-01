// 상태 파일의 이름과 용도 폴더의 표, 두 배치의 이름. 경로를 만드는 일은 lib/state-layout.ts, 옮기는 일은 lib/state-move.ts 가 한다.
// 두 모듈이 함께 쓰므로 따로 둔다. lib/state-layout.ts 는 죽은 옮기기를 이어 하려고 lib/state-move.ts 를 부른다.

// 폴더마다 드는 이름. 이름 뒤에 `.` 과 글자가 붙은 것(잠금, 임시 파일, `.1` 로그)은 원래 이름을 따라간다.
// 상태 파일을 새로 만들면 여기에 더한다
export const STATE_FOLDERS = {
  loop: [
    "loop.json",
    "loop.lock",
    "loop-runs",
    "loop-runs.lock",
    "loop.log",
    "handover.err",
    "takeover.json",
    "takeover.lock",
    "main-open.json",
    "main-open.lock",
    "run-rebind.lock",
    "movement.json",
    "hooks",
    "hooks.jsonl",
    "config-reference.json",
  ],
  workers: [
    "launched-workers",
    "resume",
    "relaunch-hold",
    "relaunch-lock",
    "work-assignments.json",
    "branch-writes",
    "work-assignments.lock",
    "continue-stops.json",
    "stall-retries.json",
    "verify-worktrees",
    "temp-worktrees",
    "temp-lifecycle",
    "temp-lifecycle-started",
    "dispatch-links.jsonl",
    "cloud-sessions.json",
  ],
  merge: [
    "merge-queue.lock",
    "queue-turn",
    "queue-join",
    "auto-merge.json",
    "auto-merge",
    "bot-prs.json",
    "bot-prs",
    "external-prs.json",
    "pr-claims",
    "finish-started",
    "finish-wait",
    "finish-rerun",
    "routing-retry",
    "merged-at",
    "merged-prs.json",
    "gate-waits",
    "gate-activity",
    "bot-review-requests",
    "review-requests.json",
    "review-outage.json",
    "refresh.json",
    "hook-update-limit.json",
    "unread-holds.json",
    "verifications",
    "verification-holds.json",
    "landed-commits.json",
    "batches",
    "migration-reservations.json",
    "migration-reservations.lock",
    "adr-reservations.json",
  ],
  notices: [
    "merged-notified.json",
    "orphans.json",
    "orphans.lock",
    "remote-branches-notified.json",
    "orphan-removed.json",
    "notify-conflicts.json",
    "queue-dropped.json",
    "queue-stuck.json",
    "board-stale-notified.json",
    "test-times-notified.json",
    "approval-expired.json",
    "finish-missing.json",
    "questions-seen.json",
    "questions-closed.json",
    "notice-digest",
    "done-seen",
    "unanswered",
    "decision-pending",
    "address-notice.json",
    "takeover-notice.json",
    "wait-important-lost.json",
    "verification-notices.json",
    "stuck-prs.json",
  ],
  board: [
    "approvals.json",
    "board-follow.json",
    "board-tidy.json",
    "board-unmatched.json",
    "board-checks.json",
    "issues.json",
    "issue-compare.json",
    "issue-conditions.json",
    "refresh-summary.json",
    "task-links.json",
    "fix-drafts.json",
    "spec-cards.json",
    "followups.json",
    "requests",
    "handoffs",
    "relay",
    "distribute.json",
  ],
  notes: ["night-log.json", "night-log-hook", "board-tidy-hook", "knowledge.json", "knowledge-harvest.json", "compact", "feedback-board-cache.json", "from-workers-moves.json", "from-workers-moved"],
  records: [
    "orphan-history.jsonl",
    "remote-branches-history.jsonl",
    "launch-history.jsonl",
    "routing-log.jsonl",
    "routing-log.lock",
    "routing-corrections.json",
    "routing-closed.json",
    "test-times.jsonl",
    "test-times-skipped.json",
    "remote-runs.jsonl",
    "local-checks.jsonl",
    "limit-cycles.json",
    "limit-stops.jsonl",
    "account-switches.jsonl",
    "step-launches.jsonl",
    "codex-token-factor.json",
    "common-rules",
  ],
  // 새 배치에서 폴더와 이름이 하나다(store/gh/)
  gh: ["gh"],
} as const

// 쓰는 코드가 없어 옮길 때 없애는 이름. 옛 배치에 남은 것을 읽고 치우는 코드만 쓴다. 새 배치에서는 넘기지 못한 것만 unknown/ 에 있다
export const RETIRED_NAMES = ["review-fallback", "review-fallback.json", "board-decisions.json", "wait", "no-wait", "heavy-slot", "loop-events", "loop-events.jsonl", "step-ready.json"] as const

export type StateFolder = keyof typeof STATE_FOLDERS
export type StateName = (typeof STATE_FOLDERS)[StateFolder][number] | (typeof RETIRED_NAMES)[number]

export const UNKNOWN = "unknown"

const FOLDER_OF: ReadonlyMap<string, string> = new Map<string, string>([
  ...Object.entries(STATE_FOLDERS).flatMap(([folder, names]) => names.map((name): [string, string] => [name, folder])),
  ...RETIRED_NAMES.map((name): [string, string] => [name, UNKNOWN]),
])

// 이름이 들 새 폴더. 표에 없으면 null
export function folderOf(name: string): string | null {
  const exact = FOLDER_OF.get(name)
  if (exact) return exact
  // `approvals.json.lock` 처럼 뒤에 붙은 것을 하나씩 떼어 본다
  for (let cut = name.lastIndexOf("."); cut > 0; cut = name.lastIndexOf(".", cut - 1)) {
    const folder = FOLDER_OF.get(name.slice(0, cut))
    if (folder) return folder
  }
  return null
}

// 폴더 이름이 곧 상태 이름인 것. store/<폴더>/<이름> 이 아니라 store/<이름> 에 있다
export const isWholeFolder = (name: string): boolean => (STATE_FOLDERS as Record<string, readonly string[]>)[name]?.includes(name) === true

export type Layout = "old" | "new"

export const MARKER_TEXT = `orch 상태 파일은 옆의 store/ 폴더로 옮겼다. 이 파일은 옛 버전이 여기에 새 기록을 만들지 못하게 막으므로 지우지 않는다.
파일의 지금 위치: orch paths state/<옛 이름>
되돌리는 방법: orch paths layout revert
`
