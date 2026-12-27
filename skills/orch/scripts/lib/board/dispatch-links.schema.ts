// store/workers/dispatch-links.jsonl 의 형식. 읽고 쓰는 곳은 lib/board/dispatch-links.ts 다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/workers/dispatch-links.jsonl",
  summary: "worker 를 이어 띄우거나 다른 Run 으로 옮겨 dispatch 가 바뀐 기록을 한 줄에 하나씩 적는다.",
  cleanup: "정리하지 않는다. 지우면 이어 띄운 항목이 배포 반영에서 빠지고, 이어 띄운 worker 를 기다리는 임시 워크트리의 주인을 찾지 못할 수 있다.",
}

// 한 줄. 여러 저장소가 보드를 함께 쓸 때 바뀐 worker 줄이 이 저장소의 것인지 정하는 데 읽는다. 임시 워크트리의 판정은 옛 dispatch 에서 이어진 것을 찾는 데 읽는다. 파일이 없으면 빈 기록이다.
// 이 저장소가 worker 를 다시 띄울 때만 쓰므로 before 와 after 가 모두 이 저장소의 dispatch 다.
// 앞 쓰기가 줄 중간에서 끊겼어도 다음 줄은 읽히게 줄마다 앞에 줄바꿈을 하나 더 쓴다. 그래서 빈 줄이 섞여 있다
export type DispatchLink = {
  // 적은 시각(ISO 8601 UTC)
  at: string
  // 옛 dispatch id
  before: string
  // 새 dispatch id
  after: string
  // 끝난 dispatch 에 지시서 없이 보낸 글이면 "message". 칸이 없으면 이어 띄우기이거나, 이 칸을 남기기 전의 기록이다
  kind?: "message"
}

// 한 줄을 읽는다. 문자열이 아닌 칸은 빼고, 한쪽 dispatch 만 읽혀도 그것은 낸다. JSON 이 깨진 줄은 읽는 쪽이 건너뛴다
export function parseDispatchLink(value: unknown): Partial<DispatchLink> {
  if (!isObject(value)) return {}
  const { at, before, after, kind } = value
  return {
    ...(typeof at === "string" ? { at } : {}),
    ...(typeof before === "string" ? { before } : {}),
    ...(typeof after === "string" ? { after } : {}),
    ...(kind === "message" ? { kind } : {}),
  }
}
