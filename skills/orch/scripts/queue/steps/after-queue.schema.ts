// store/merge/queue-turn/after-queue.json 의 형식. 읽고 쓰는 곳은 queue/steps/pending.ts 다.
// 차례 기록과 같은 폴더지만 차례 기록을 읽는 쪽은 `<pid>.json` 만 본다. after-queue 핸들러가 있을 때만, 큐 잠금을 쥔 머지 큐 하나만 읽고 쓴다
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/merge/queue-turn/after-queue.json",
  summary: "머지했거나 머지를 요청했지만 after-queue 가 끝나지 않은 PR 을 적어, 큐가 멈추거나 죽어도 다음 큐가 이어 하게 한다.",
  cleanup:
    "after-queue 가 끝나거나, 머지되지 않은 것을 확인하거나, `started` 를 알리면 그 PR 을 뺀다. 남은 PR 이 없으면 파일을 지운다. 깨져서 옆의 `after-queue.json.broken-<시각>` 으로 옮긴 파일은 명령이 지우지 않는다.",
}

//   asked    머지를 요청했다. 다음 큐가 PR 상태를 읽어 머지된 것만 이어 한다
//   merged   머지를 확인했다. 다음 큐가 이어 한다
//   started  핸들러를 부르기 시작했다. 어디까지 돌았는지 모르므로 다시 돌리지 않고 알리기만 한다
export type Stage = "asked" | "merged" | "started"

export type Pending = {
  // PR 번호
  pr: string
  // 머지한 base 브랜치
  base: string
  // 코드 PR 인가 문서 PR 인가
  kind: "code" | "docs"
  stage: Stage
}

function isPending(value: unknown): value is Pending {
  if (!isObject(value)) return false
  return (
    typeof value.pr === "string" &&
    /^\d+$/.test(value.pr) &&
    typeof value.base === "string" &&
    value.base !== "" &&
    (value.kind === "code" || value.kind === "docs") &&
    ["asked", "merged", "started"].includes(value.stage as string)
  )
}

// 목록이 아니거나 모르는 값이 하나라도 들었으면 던진다. 읽을 수 있는 것만 남기면 빠진 after-queue 를 아무도 모른다.
// 부르는 쪽은 한 번 알리고 옆의 `after-queue.json.broken-<시각>` 으로 옮긴 뒤 빈 기록으로 시작한다
export function parsePending(value: unknown): Pending[] {
  if (!Array.isArray(value) || !value.every(isPending)) throw new Error("형식이 틀렸다")
  return value
}
