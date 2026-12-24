// 상주 루프가 알렸거나 처리했지만 기록 파일에 적지 못한 것을 다음 틱에 넘긴다. 없으면 기록 쓰기가 계속 실패하는 동안 같은 알림이 틱마다 간다.
// 틱은 저마다 새 프로세스라 모듈 변수로는 남지 않는다. 결과 줄의 errors 는 루프 부모가 메모리에 들고 loop.json 으로 다음 틱에 주므로 그 길을 쓴다.
// 열쇠는 `told:<출처>` 이고 값은 JSON 이다. `@` 가 없어 주 Run 이 바뀌어도 남고(loop/steps/errors.ts 의 dropStaleErrors), 다 적으면 null 이 된다.
// loop.json 도 쓰지 못하면 넘기지 못한다.
import { isObject } from "../../core/json.ts"

const keyOf = (source: string): string => `told:${source}`

export function readTold(previous: Record<string, unknown>, source: string): Record<string, unknown> {
  const text = previous[keyOf(source)]
  if (typeof text !== "string") return {}
  try {
    const value: unknown = JSON.parse(text)
    return isObject(value) ? { ...value } : {}
  } catch {
    return {}
  }
}

// 단계 결과의 errors 에 합칠 값. 앞 틱에도 이번 틱에도 없으면 열쇠를 만들지 않는다
export function toldErrors(previous: Record<string, unknown>, source: string, told: Record<string, unknown>): Record<string, string | null> {
  if (Object.keys(told).length > 0) return { [keyOf(source)]: JSON.stringify(told) }
  return typeof previous[keyOf(source)] === "string" ? { [keyOf(source)]: null } : {}
}
