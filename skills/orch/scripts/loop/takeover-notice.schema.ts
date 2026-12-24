// store/notices/takeover-notice.json 의 형식. 읽고 쓰는 곳은 loop/takeover.ts 의 notifyOldWorkers 다.
import { objectOr } from "../core/json.ts"

export const STORED = {
  path: "store/notices/takeover-notice.json",
  summary: "메인을 넘겨받은 뒤 옛 Run 에 남은 worker 를 `OLD-RUN-WORKER` 로 마지막으로 알린 내용의 지문을 적어 같은 목록을 두 번 알리지 않게 한다.",
  cleanup: "명령이 지우지 않고 새 내용으로 덮는다. 지우면 지금 남은 worker 를 한 번 더 알린다.",
}

// 전송에 성공한 뒤에만 적는다. 알릴 worker 가 없어졌으면 보내지 않고 hash 를 null 로 적는다
export type TakeoverNotice = {
  // 알림을 받은 메인 Run. 메인이 바뀌면 같은 목록도 다시 알린다
  run: string
  // 알린 글의 SHA-256. 글은 옛 Run 에 남은 worker 와 그 마지막 보고, 읽지 못한 Run 의 오류 줄이다. 남은 worker 가 없어졌으면 null
  hash: string | null
}

// 객체가 아니면 알린 적이 없는 것이다. 칸은 확인하지 않는다
export function parseTakeoverNotice(value: unknown): Partial<TakeoverNotice> {
  return objectOr(value)
}
