// store/gh/cache/<키>.json 의 형식. 읽고 쓰는 곳은 lib/github/gh-budget.ts 다.
// 키는 인증 주체, 저장소, gh 인자와 응답을 가르는 선택지의 해시다. 브랜치에서 PR 을 추론하는 조회는 워크트리 경로도 넣는다. 기본 유지 시간은 gh-budget.ts 의 defaultTtl 이 정한다.
// 캐시하는 읽기는 store/gh/lock/ 폴더를 잡고 하나씩 한다. 기다리는 한도를 넘으면 잠금과 캐시 없이 gh 를 부른다. 그 안의 pid 는 잠금을 쥔 프로세스의 번호다
// 죽은 잠금은 store/gh/lock-reclaim/ 폴더를 만든 프로세스 하나만 지운다. pid 가 없는 잠금은 만든 지 30초가 지나야 지운다
import { isObject } from "../../core/json.ts"
import type { RunResult } from "../proc.ts"

export const STORED = {
  path: "store/gh/cache/<키>.json",
  summary: "orch 가 감싼 gh 읽기 조회의 응답과 만료 시각을 적어 같은 조회를 다시 부르지 않게 한다.",
  cleanup: "쓰기가 바꾸는 범위의 파일을 지운다. 범위를 모르는 쓰기는 조건부 요청의 기록(etag-) 말고는 모두 지운다. 지워도 된다.",
}

// 범위 이름마다 그때 읽은 표시(gh-cache-scope.schema.ts)의 글. 표시 파일이 없었으면 빈 글이다
export type Scopes = Record<string, string>

export type Entry = {
  // 이 시각(ms)이 지나면 응답으로 돌려주지 않는다
  expires: number
  // 응답을 받으려고 gh 를 실행하기 시작한 시각(ms). 틱 안의 캐시를 끈 열린 PR 목록 조회는 그 틱이 시작한 뒤에 받은 응답만 돌려받는다. 옛 버전이 적은 파일에는 없다
  fetched?: number
  // 조회를 시작할 때 읽은 세대(gh-generation.schema.ts). 지금 세대와 다르면 응답으로 돌려주지 않는다
  generation: string
  // 이 조회가 기대는 범위의 표시. 지금 표시와 하나라도 다르면 응답으로 돌려주지 않는다. 옛 버전이 적은 파일에는 없고, 무엇의 응답인지 알 수 없어 지운다
  scopes?: Scopes
  // 응답의 ETag. 조건부 요청이 쓰는 기록(파일 이름이 etag- 로 시작한다. gh-etag.ts)에만 있다. 이 기록은 GitHub 가 304 로 답했을 때만 응답으로 돌려준다
  etag?: string
  // gh 의 종료 코드와 출력
  result: RunResult
}

// 칸의 값은 검사하지 않는다. 쓸 수 있는지는 gh-budget.ts 의 entryUsable 이 판정한다. 객체가 아니면 빈 것이라 응답으로 돌려주지 않는다
export function parseEntry(value: unknown): Partial<Entry> {
  return isObject(value) ? value : {}
}
