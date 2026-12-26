// store/board/fix-drafts.json 의 형식. 읽고 쓰는 곳은 lib/board/fix-hold.ts 다. 옆 잠금(fix-drafts.json.lock) 안에서 고친다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/board/fix-drafts.json",
  summary: "`orch worker send --fix-pr` 가 수정이 끝날 때까지 Draft 로 둔 PR 을 적는다.",
  cleanup:
    "수정을 마친 worker 의 준비 보고가 PR 을 Ready 로 되돌리면 그 기록을 지운다. 원래 Draft 였던 PR 은 Draft 로 둔 채 지운다. 루프의 정리 단계가 GitHub 에서 닫힘이나 머지를 확인한 PR 의 기록도 지운다.",
}

// 커밋 해시 40자
export const SHA = /^[a-f0-9]{40}$/i

// 기록의 열쇠 `<host>/<owner>/<repo>#<PR>`. 적을 때 소문자로 맞춘다
export const FIX_KEY = /^([^/#]+)\/([^/#]+\/[^/#]+)#([1-9][0-9]*)$/

export type FixDraft = {
  // 수정을 맡은 worker 의 dispatch. 다른 dispatch 의 수정 요청은 `--take-over` 없이 거절한다
  dispatch: string
  // 요청할 때의 원격 head 커밋. 준비 보고 때 원격 head 가 이와 같으면 기록과 Draft 를 모두 남긴다. wasDraft 면 같아도 기록을 지운다
  head: string
  // 요청마다 새로 만드는 값. 준비 보고 사이에 새 요청이 들어왔는지 이 값으로 안다
  nonce: string
  // 요청한 시각(ISO 8601 UTC)
  at: string
  // 요청하기 전부터 Draft 였다. 준비 보고가 와도 Ready 로 바꾸지 않는다. 아니면 칸이 없다
  wasDraft?: true
}

// 열쇠는 FIX_KEY 꼴이다
export type FixDrafts = Record<string, FixDraft>

// 열쇠나 칸이 하나라도 틀리면 null 이고 읽는 쪽이 던진다. 빈 기록으로 보면 Draft 로 남은 PR 을 아무도 되돌리지 못한다
export function parseFixDrafts(value: unknown): FixDrafts | null {
  if (
    !isObject(value) ||
    Object.entries(value).some(
      ([key, row]) =>
        !FIX_KEY.test(key) ||
        !isObject(row) ||
        typeof row.dispatch !== "string" ||
        typeof row.head !== "string" ||
        !SHA.test(row.head) ||
        typeof row.nonce !== "string" ||
        typeof row.at !== "string" ||
        (row.wasDraft !== undefined && row.wasDraft !== true),
    )
  )
    return null
  return value as FixDrafts
}
