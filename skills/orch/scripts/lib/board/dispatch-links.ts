// worker 를 이어 띄우거나 다른 Run 으로 옮겨 dispatch 가 바뀐 기록(state/dispatch-links.jsonl). 형식은 dispatch-links.schema.ts 가 정의한다.
// 새 dispatch 는 띄우기 이력에 없고 띄우기 기록(launched-workers)은 며칠 뒤 정리된다. 그 뒤에도 보드 줄이 이 저장소의 것인지 알려고 따로 남긴다.
// 띄우기 이력에 적지 않는 것은 그 이력이 모델 배정 통계의 시작 횟수로 쓰이기 때문이다.
import { appendFileSync } from "node:fs"
import { stateFile, type StatePlace } from "../state-layout.ts"
import { savedText } from "../fs.ts"
import { parseDispatchLink, type DispatchLink } from "./dispatch-links.schema.ts"

const FILE = "dispatch-links.jsonl"

export function recordDispatchLink(repo: string, before: string, after: string): void {
  const link: DispatchLink = { at: new Date().toISOString(), before, after }
  // 앞 쓰기가 줄 중간에서 끊겼어도 이 줄은 읽히게 줄바꿈으로 시작한다
  stateFile(repo, FILE).write((file) => appendFileSync(file, `\n${JSON.stringify(link)}\n`, "utf8"))
}

// 기록의 dispatch 모두. 그 저장소가 worker 를 다시 띄울 때만 쓰는 파일이라 옛것과 새것이 모두 그 저장소의 dispatch 다. 손상된 줄은 건너뛴다
export function linkedDispatches(place: StatePlace): Set<string> {
  const dispatches = new Set<string>()
  const text = savedText(stateFile(place, FILE)) ?? ""
  for (const line of text.split("\n")) {
    if (!line) continue
    try {
      const { before, after } = parseDispatchLink(JSON.parse(line))
      for (const dispatch of [before, after]) if (dispatch !== undefined) dispatches.add(dispatch)
    } catch {
      /* 손상된 줄 */
    }
  }
  return dispatches
}

export function addLinkedDispatches(repo: string, dispatches: Set<string>): void {
  for (const dispatch of linkedDispatches(repo)) dispatches.add(dispatch)
}
