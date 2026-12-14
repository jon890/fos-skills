// 알려진 리뷰 장애: 상주 루프의 CI 감시(loop/steps/ci.ts)가 리뷰 계정의 사용 한도로만 실패한 PR 을 코디네이터에게 알린 기록.
// 한도는 PR 하나가 아니라 리뷰 계정 전체의 장애라, 같은 장애로 다른 PR 이나 새 HEAD 가 또 실패해도 다시 알리지 않는다.
//
// 기록은 state/review-outage.json 의 { key, at } 하나다. key 는 읽은 초기화 시각들을 정렬해 쉼표로 이은 것이고 모르면 빈 문자열이다.
// 같은 key 의 기록이 OUTAGE_SEC 안에 있으면 알려진 장애다. 초기화 시각이 「6am」 처럼 날짜 없이 되풀이되므로 시간으로도 끊는다.
// 읽거나 쓰지 못하면 알려진 장애가 아닌 것으로 본다. 알림을 한 번 더 보내는 쪽이 안전하다
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeParent, pathOf } from '../paths.ts'

export const OUTAGE_SEC = 12 * 60 * 60

const fileOf = (repo: string) => join(pathOf('state', repo), 'review-outage.json')

export function outageKey(resets: readonly string[]): string {
  return [...resets].sort().join(', ')
}

export function knownReviewOutage(repo: string, resets: readonly string[], now = Date.now()): boolean {
  try {
    const file = fileOf(repo)
    if (!existsSync(file)) return false
    const data = JSON.parse(readFileSync(file, 'utf8')) as { key?: unknown; at?: unknown }
    const at = Date.parse(String(data.at))
    return data.key === outageKey(resets) && Number.isFinite(at) && now - at < OUTAGE_SEC * 1000
  } catch {
    return false
  }
}

export function recordReviewOutage(repo: string, resets: readonly string[], now = Date.now()): void {
  try {
    const file = fileOf(repo)
    makeParent(file, repo)
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify({ key: outageKey(resets), at: new Date(now).toISOString() })}\n`)
    renameSync(tmp, file)
  } catch (e) {
    console.error(`review-outage: 기록을 쓰지 못했다: ${(e as Error).message.replace(/\s+/g, ' ')}`)
  }
}
