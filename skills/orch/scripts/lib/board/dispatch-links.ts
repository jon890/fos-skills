// worker 를 이어 띄우거나 다른 Run 으로 옮겨 dispatch 가 바뀐 기록(state/dispatch-links.jsonl). 한 줄이 {at, before, after} 다.
// 새 dispatch 는 띄우기 이력에 없고 띄우기 기록(launched-workers)은 며칠 뒤 정리된다. 그 뒤에도 보드 줄이 이 저장소의 것인지 알려고 따로 남긴다.
// 띄우기 이력에 적지 않는 것은 그 이력이 모델 배정 통계의 시작 횟수로 쓰이기 때문이다.
import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { ensure, pathOf } from "../paths.ts"

const FILE = "dispatch-links.jsonl"

export function recordDispatchLink(repo: string, before: string, after: string): void {
  // 앞 쓰기가 줄 중간에서 끊겼어도 이 줄은 읽히게 줄바꿈으로 시작한다
  appendFileSync(join(ensure("state", repo), FILE), `\n${JSON.stringify({ at: new Date().toISOString(), before, after })}\n`, "utf8")
}

// dispatches 에서 이어진 새 dispatch 를 더한다. 줄은 바뀐 순서라 한 번 읽으면 여러 번 이어 띄운 것도 따라간다. 손상된 줄은 건너뛴다
export function addLinkedDispatches(repo: string, dispatches: Set<string>): void {
  let text: string
  try {
    text = readFileSync(join(pathOf("state", repo), FILE), "utf8")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return
    throw e
  }
  for (const line of text.split("\n")) {
    if (!line) continue
    try {
      const link = JSON.parse(line) as { before?: unknown; after?: unknown } | null
      if (typeof link?.before === "string" && typeof link.after === "string" && dispatches.has(link.before)) dispatches.add(link.after)
    } catch {
      /* 손상된 줄 */
    }
  }
}
