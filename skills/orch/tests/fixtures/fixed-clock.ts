// 고정 입력 실행 전용 시계. 제품 코드는 실제 Date 를 그대로 쓴다.
// withFixedClock 안에서만 Date 가 2026-11-10T00:00:00Z 에 멈추고 randomUUID 가 1 부터 차례 번호를 낸다. 끝나면 되돌린다.
// 캐시 무효화 식별자도 고정 입력이다. 결과를 지우거나 정규화하지 않는다.
import crypto from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'

const OriginalDate = Date
const instant = OriginalDate.parse('2026-11-10T00:00:00.000Z')
class FixedDate extends OriginalDate {
  constructor(value?: string | number) {
    super(value === undefined ? instant : value)
  }
  static now(): number {
    return instant
  }
}

export async function withFixedClock<T>(action: () => Promise<T>): Promise<T> {
  const savedDate = globalThis.Date
  const savedUuid = crypto.randomUUID
  let sequence = 0
  globalThis.Date = FixedDate as DateConstructor
  crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`
  syncBuiltinESMExports()
  try {
    return await action()
  } finally {
    globalThis.Date = savedDate
    crypto.randomUUID = savedUuid
    syncBuiltinESMExports()
  }
}
