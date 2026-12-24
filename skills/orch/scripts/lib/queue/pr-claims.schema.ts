// store/merge/pr-claims/<종류>-<PR>/owner 의 형식. 읽고 쓰는 곳은 lib/queue/pr-claim.ts 다.
// 실행권은 디렉터리 하나고 안에 이 파일만 있다. <종류>는 `queue`(머지 큐 실행)나 `finish`(머지 뒤 마무리), <PR>은 앞의 0 을 뗀 번호다.
// 같은 폴더의 `<이름>.new-<토큰>`(잡는 중)과 `<이름>.dead-<해시>`(놓았거나 회수한 묘비)는 이름만 다른 같은 모양이다(lib/owner-lock.ts)
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/merge/pr-claims/<종류>-<PR>/owner",
  summary: "PR 하나의 머지 큐 실행이나 마무리를 지금 맡은 프로세스를 적어 둘이 함께 맡지 않게 한다.",
  cleanup:
    "쥔 프로세스가 놓으면 묘비 이름으로 바뀐다. 쥔 채 죽은 실행권은 다음에 잡는 쪽이 회수한다. 한 시간이 지난 묘비와 임시 폴더는 다음 잡기가 지우고, 한 시간이 지난 죽은 실행권은 묘비로 바꾼다. 다음 잡기가 없으면 정기 정리가 `cleanup.state_days`(적어도 한 시간)가 지난 묘비와 임시 폴더를 휴지통으로 옮긴다.",
}

export type ClaimOwner = {
  // 쥔 프로세스
  pid: number
  // 그 프로세스의 시작 시각과 명령줄(lib/process.ts 의 identity). pid 가 다른 프로세스에 다시 쓰이면 죽은 것으로 본다
  identity: string
  // 쥔 쪽을 가리키는 난수. 래퍼(merge-with-finish.ts)가 자식 머지 큐에 넘겨, 자식이 부모의 실행권을 제 것으로 읽는다
  token: string
  // 잡은 시각(ISO 8601 UTC)
  at: string
  // 진행 중인 쪽을 알릴 때 붙이는 글(명령과 Run)
  note: string
}

// pid, identity, token 이 틀리면 null 이고, 부르는 쪽은 죽은 실행권으로 본다. at 과 note 는 알림에만 쓰므로 없으면 빈 문자열이다
export function parseClaimOwner(value: unknown): ClaimOwner | null {
  if (!isObject(value)) return null
  const { pid, identity, token, at, note } = value
  if (!Number.isInteger(pid) || Number(pid) < 1 || typeof identity !== "string" || typeof token !== "string") return null
  return { pid: pid as number, identity, token, at: typeof at === "string" ? at : "", note: typeof note === "string" ? note : "" }
}
