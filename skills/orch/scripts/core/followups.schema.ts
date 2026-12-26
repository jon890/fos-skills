// store/board/followups.json 의 형식. 지금 마무리(finish-pr)는 새 항목을 만들지 않고, 남은 항목을 루프와 `orch followup done` 이 끝낸다.
// 값을 정하는 규칙은 core/followups.ts, 읽고 쓰는 곳은 lib/advance/followups.ts 다.
// 저장소마다 하나고 워크트리끼리 함께 쓴다. 옆 잠금(followups.json.lock) 안에서 고친다.

// 끝난 항목을 남기는 날 수. 그 안에 마무리를 다시 돌려도 후속 검증을 끝난 것으로 본다
export const DONE_KEEP_DAYS = 30

export const STORED = {
  path: "store/board/followups.json",
  summary: "옛 마무리가 옮긴 기능 PR 의 배포 뒤 할 일과 배포 확인, 알림, 끝남을 적는다.",
  cleanup: "쓰기마다 끝난 지 30일이 지난 항목을 지운다. JSON 이 아닌 파일은 옮기거나 고치지 않고 오류로 멈춘다. 예전 버전이 옮겨 둔 `followups.json.broken-<시각>` 도 명령이 지우지 않는다.",
}

// success(배포 성공), none(배포 설정 없음, 머지 즉시 확인한 것으로 본다), failure, timeout
export type FollowupDeploy = "success" | "none" | "failure" | "timeout"
const FOLLOWUP_DEPLOYS: readonly FollowupDeploy[] = ["success", "none", "failure", "timeout"]

// 기능 PR 하나의 「후속 검증: 대기 | <글>」. 시각은 모두 ISO 8601 UTC 다
export type Followup = {
  // PR 번호
  pr: number
  // PR 제목. 알림과 보드 제목에 쓴다
  title: string
  // 후속 검증 줄의 `대기 |` 뒤 글
  text: string
  // 머지 커밋. 루프가 배포를 다시 확인할 때 쓴다
  merge_commit: string
  deploy: FollowupDeploy
  // 목록에 옮긴 시각
  added_at: string
  // 코디네이터에게 알린 시각. 알린 항목은 다시 알리지 않는다
  notified_at: string | null
  // 끝낸 시각. 코디네이터의 `orch followup done` 이나 배포 뒤 확인의 통과가 적는다
  done_at: string | null
  // 끝낼 때 남긴 한 줄
  note: string | null
  // 처음 마무리에 준 옵션(옛 마무리가 남긴 값). `orch followup done` 이 그 보드에 쓰고 마무리를 다시 띄울 때 그대로 준다. 옛 항목에는 없어 빈 목록으로 읽는다
  finish_args: string[]
  // 처음 마무리의 pid 파일 절대경로. `orch followup done` 이 마무리를 다시 띄울 때 같은 자리를 쓴다. 이미 도는지는 이 파일이 아니라 실행권으로 본다.
  // 마무리가 --finish-log-dir 로 다른 곳에 썼을 수 있다(PR 558 리뷰). 없으면 null 이고 <orch 루트>/queue/finish-<PR>.pid 를 쓴다
  pid_file: string | null
  // 배포 뒤 확인 단계를 붙인 보드 항목 id. 없으면 별도 항목(followup-<PR>)을 쓴다
  board_item?: string
}

export type Followups = { items: Followup[] }

const str = (value: unknown): string => (typeof value === "string" ? value : "")
const optional = (value: unknown): string | null => (typeof value === "string" && value ? value : null)

// 파일의 값을 항목 목록으로 읽는다. PR 번호가 없거나 글이 빈 항목은 버리고, 모르는 배포 값은 timeout 으로 읽는다. 그 밖의 틀린 칸은 빈 값이다
export function parseFollowups(data: unknown): Followup[] {
  const items = data && typeof data === "object" && Array.isArray((data as { items?: unknown }).items) ? (data as { items: unknown[] }).items : []
  return items.flatMap((raw) => {
    if (!raw || typeof raw !== "object") return []
    const row = raw as Record<string, unknown>
    const pr = Number(row.pr)
    if (!Number.isInteger(pr) || pr < 1 || !str(row.text)) return []
    const deploy = FOLLOWUP_DEPLOYS.includes(row.deploy as FollowupDeploy) ? (row.deploy as FollowupDeploy) : "timeout"
    return [
      {
        pr,
        title: str(row.title),
        text: str(row.text),
        merge_commit: str(row.merge_commit),
        deploy,
        added_at: str(row.added_at),
        notified_at: optional(row.notified_at),
        done_at: optional(row.done_at),
        note: optional(row.note),
        finish_args: Array.isArray(row.finish_args) ? row.finish_args.filter((arg): arg is string => typeof arg === "string") : [],
        pid_file: optional(row.pid_file),
        ...(typeof row.board_item === "string" && row.board_item ? { board_item: row.board_item } : {}),
      },
    ]
  })
}
