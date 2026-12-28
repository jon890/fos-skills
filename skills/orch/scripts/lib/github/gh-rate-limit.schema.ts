// store/gh/rate-limit.json 의 형식. 읽고 쓰는 곳은 lib/github/gh-rate-limit.ts 다.
// 머신 폴더의 github/rate-limit.json 도 이 형식이다. 머신 폴더의 파일에는 machineAccount 칸이 없고, 같은 값이 account 에 든다.
// 저장소의 파일만 읽는 옛 버전과 함께 돌 때를 위해 같은 표시를 두 파일에 모두 적는다. 읽을 때도 둘 다 본다
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/gh/rate-limit.json",
  summary: "이 저장소의 호출이 받은 GitHub API 한도 초과를 계정, 호스트, 자원마다 적어 풀릴 때까지 gh 를 부르지 않게 한다.",
  cleanup: "새 표시를 적을 때 지난 항목을 뺀다. 지워도 된다.",
}

export type RateLimitMark = {
  // 인증 주체. 저장소 파일은 인증 환경 변수만의 해시(accountKey), 머신 폴더의 파일은 gh 로그인 파일의 위치와 고친 시각까지 넣은 해시(machineAccountKey)다
  account: string
  // 머신 폴더의 account 와 같은 값. 저장소 파일에만 있다. 옛 버전이 적은 표시에는 없고, 옛 버전은 이 칸을 보지 않는다
  machineAccount?: string
  // API 호스트 이름. 소문자다
  host: string
  // 한도의 종류(graphql, core, search)
  resource: string
  // 거절된 조회 종류(gh-budget.ts 의 queryKind). 이 종류와 다른 카운터인 조회는 막지 않는다(gh-budget.ts 의 sharedMark). 어느 카운터인지 모르는 거절과
  // 옛 버전이 적은 표시에는 없고, 그런 표시는 자원 전체를 막는다. 옛 버전은 이 칸을 보지 않는다
  kind?: string
  // 이 시각(ms)까지 같은 인증 주체, 호스트, 자원의 gh 호출을 실행하지 않는다
  until: number
  // 적은 시각(ms)
  at: number
}

// 목록이 아니면 빈 목록이고, 형식이 다른 항목은 뺀다. 놓친 표시는 다음 한도 초과가 다시 적는다
export function parseMarks(value: unknown): RateLimitMark[] {
  if (!Array.isArray(value)) return []
  return value.filter(
    (mark): mark is RateLimitMark =>
      isObject(mark) &&
      typeof mark.account === "string" &&
      typeof mark.host === "string" &&
      typeof mark.resource === "string" &&
      (mark.kind === undefined || typeof mark.kind === "string") &&
      Number.isFinite(mark.until) &&
      Number.isFinite(mark.at),
  )
}
