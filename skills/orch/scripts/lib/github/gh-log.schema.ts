// store/gh/logs/<UTC 날짜>.jsonl 의 형식. 한 줄이 gh 호출 하나다. 쓰는 곳은 lib/github/gh-budget.ts, 읽는 곳은 doctor/gh-usage.ts 다.
// gh 의 인자와 응답은 남기지 않는다. 읽는 법은 `orch doctor gh-usage --help` 에 있다
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/gh/logs/<UTC 날짜>.jsonl",
  summary: "orch 가 감싼 gh 호출마다 명령, 걸린 시간, 캐시 적중, 부른 단계를 한 줄씩 적는다.",
  cleanup: "정리 작업이 `cleanup.gh_log_days` 가 지난 날짜 파일을 옮긴다.",
}

// 무엇을 물었는지 구분하는 조회 이름. 부르는 쪽이 고르고, 브랜치 이름이나 번호 같은 값이 섞이지 않게 정해진 낱말만 받는다.
//   heads-batch, numbers-batch  이름별, 번호별 묶음 조회   head-one, number-one  묶음으로 읽지 못해 하나씩 읽은 것
//   merged-head, pr-state       보드 맞추기의 브랜치별 머지 PR, PR 상태   pr-state-fresh  캐시 없이 읽는 PR 상태
//   repo-url 은 부르는 쪽이 주지 않아도 저장소 주소 조회에 붙는다
export type GhLookup = "heads-batch" | "numbers-batch" | "head-one" | "number-one" | "merged-head" | "pr-state" | "pr-state-fresh" | "pr-title" | "pr-files" | "merge-commit" | "open-prs" | "repo-url"

export type GhCall = {
  // 호출이 끝난 시각(ISO 8601 UTC)
  time: string
  // gh 의 앞 두 낱말(`pr list`). REST 호출은 `api`, GraphQL 호출은 `api graphql` 이다
  command: string
  // REST 호출의 종류. 저장소 이름, 번호, SHA, 브랜치 같은 값은 `*` 로 가린다(gh-budget.ts 의 apiEndpoint). REST 호출이 아니거나 종류를 모르면 없다
  endpoint?: string
  // 부르는 쪽이 이름을 주지 않았고 저장소 주소 조회도 아니면 없다
  lookup?: GhLookup
  // 잠금을 기다린 시간까지 더한 걸린 시간(ms)
  durationMs: number
  // 캐시로 답했으면 참이다
  cacheHit: boolean
  // 조건부 요청에 GitHub 가 304(바뀌지 않음)로 답해 앞 본문을 돌려준 호출에만 true 다. 기본 한도를 쓰지 않는다
  notModified?: true
  // 부른 단계(`loop readOpenPrs`, `queue merge`, `queue reserve`, `queue gate` 등). 이름 규칙은 lib/github/gh-caller.ts 가 정한다
  caller: string
  // API 호스트 이름. 회사용 GitHub 서버의 한도는 github.com 과 따로라 나눠 센다. 캐시를 끈 호출과 이 칸이 생기기 전의 줄에는 없다
  host?: string
  // GitHub 가 한도 초과로 거절한 호출에만 true 다. 거절된 호출도 GitHub 에 갔다
  refused?: true
  // 한도 초과 공유 표시(gh-rate-limit.schema.ts) 때문에 실행하지 않은 호출에만 true 다
  rateLimited?: true
  // 다른 서비스의 몫을 남기려고 실행하지 않은 자동 조회에만 true 다(gh-counters.ts 의 reserveHold)
  reserved?: true
}

// 시각을 읽지 못하거나 캐시 적중 여부가 없는 줄은 null 이다. 나머지 칸은 검사하지 않는다
export function parseGhCall(value: unknown): GhCall | null {
  if (!isObject(value) || !Number.isFinite(Date.parse(value.time as string)) || typeof value.cacheHit !== "boolean") return null
  return value as GhCall
}
