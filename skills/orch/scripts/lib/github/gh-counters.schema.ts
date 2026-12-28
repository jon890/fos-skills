// 머신 폴더 github/counters.json 의 형식. 읽고 쓰는 곳은 lib/github/gh-counters.ts 다.
// GitHub 는 한 계정의 같은 자원(core)을 카운터 여럿으로 센다. 어느 조회가 어느 카운터인지는 문서에 없어, 받은 응답 헤더로 배운 것을 여기 적는다.
// budget-headers.json 에 칸을 더하지 않은 것은, 옛 버전이 그 파일을 다시 쓰며 5분이 지난 항목과 모르는 칸을 버리기 때문이다.
// 임시 파일을 쓴 뒤 이름을 바꾼다. 동시에 적으면 나중 것이 남고, 놓친 값은 다음 응답이 다시 적는다
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/github/counters.json",
  summary: "GitHub 응답 헤더로 배운 한도 카운터마다의 사용 수와, 어느 조회가 어느 카운터에 드는지와, 몫을 남기려고 쉬게 한 조회에 알려 준 시각을 적어 이 머신의 orch 프로세스가 함께 쓴다.",
  cleanup: "초기화 시각이 지난 카운터는 새 값을 알 때나 한 시간 뒤에, 쉬게 한 조회에 알려 준 시각은 하루 뒤에 뺀다. 지워도 된다. 지우면 다음 응답부터 다시 배운다.",
}

export type GhCounter = {
  // 이 파일 안에서 카운터를 가리키는 이름. 뜻은 없다
  id: string
  // 헤더의 x-ratelimit-resource(core, graphql, search)
  resource: string
  limit: number
  // 이 창에서 본 가장 큰 사용 수와 가장 적은 남은 수. 늦게 도착한 옛 응답이 되돌리지 않는다
  used: number
  remaining: number
  // 초기화 시각(epoch 초)
  reset: number
  // 마지막 응답을 받은 시각(ms)
  at: number
}

// id 는 응답이 든 카운터, remaining 은 이 종류가 그 카운터에서 직접 받은 가장 적은 남은 수
export type KindSeen = { id: string; remaining: number }

export type GhCounterShare = {
  // 인증 주체. 머신 폴더의 github/rate-limit.json 과 같은 해시(machineAccountKey)다
  account: string
  // API 호스트 이름. 소문자다
  host: string
  counters: GhCounter[]
  // 조회 종류(gh-counters.ts 의 queryKind)마다 마지막 응답. 저장소 이름, 번호, SHA 는 `*` 로 가려 있다
  kinds: Record<string, KindSeen>
  // 몫을 남기려고 쉬게 한 조회(부른 곳, 저장소, 인자의 해시)마다 알려 준 시각(ms). 그 시각이 지나면 한 번 보낸다
  told: Record<string, number>
}

const isCounter = (value: unknown): value is GhCounter =>
  isObject(value) &&
  typeof value.id === "string" &&
  typeof value.resource === "string" &&
  [value.limit, value.used, value.remaining, value.reset, value.at].every((number) => typeof number === "number" && Number.isFinite(number))

// 목록이 아니면 빈 목록이고, 형식이 다른 항목은 뺀다. 카운터를 모르면 조회를 멈추지 않는다
export function parseCounterShares(value: unknown): GhCounterShare[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((share) => {
    if (!isObject(share) || typeof share.account !== "string" || typeof share.host !== "string" || !Array.isArray(share.counters) || !isObject(share.kinds)) return []
    const kinds = Object.fromEntries(
      Object.entries(share.kinds).filter((entry): entry is [string, KindSeen] => isObject(entry[1]) && typeof entry[1].id === "string" && typeof entry[1].remaining === "number"),
    )
    const told = Object.fromEntries(Object.entries(isObject(share.told) ? share.told : {}).filter((entry): entry is [string, number] => Number.isFinite(entry[1])))
    return [{ account: share.account, host: share.host, counters: share.counters.filter(isCounter), kinds, told }]
  })
}
