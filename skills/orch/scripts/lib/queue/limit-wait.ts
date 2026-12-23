// 머지 큐가 GitHub API 한도가 풀리기를 기다린 기록이다. 큐(queue/steps/limit.ts)가 로그에 쓰고 상주 루프의 자동 머지가 읽는다.
//   API-WAIT <PR> ...    기다리기 시작했다
//   API-RESUME <PR> ...  다 기다려 다시 판정한다
// 마지막 API-WAIT 뒤에 API-RESUME 이 없으면 기다리는 도중에 끝난 큐다.

export const API_WAIT = "API-WAIT"
export const API_RESUME = "API-RESUME"

const tagged = (tag: string) => new RegExp(`^(?:\\d\\d:\\d\\d )?${tag} `)
const WAIT_LINE = tagged(API_WAIT)
const RESUME_LINE = tagged(API_RESUME)
const DROPPED_LINE = /^(?:STOP|CONFLICT|SKIP) (\d+)\b/

// 큐 로그의 줄에서, 한도를 기다리다 끝난 큐인지 본다. 그렇다면 기다리기 전에 이유를 내고 뺀 PR 번호를, 아니면 null 을 낸다
export function endedInLimitWait(rows: readonly string[]): Set<number> | null {
  const waited = rows.findLastIndex((row) => WAIT_LINE.test(row))
  if (waited < 0 || rows.findLastIndex((row) => RESUME_LINE.test(row)) > waited) return null
  return new Set(
    rows.slice(0, waited).flatMap((row) => {
      const dropped = DROPPED_LINE.exec(row)
      return dropped ? [Number(dropped[1])] : []
    }),
  )
}
