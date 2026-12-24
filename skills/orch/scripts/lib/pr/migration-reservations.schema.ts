// store/merge/migration-reservations.json 의 형식. 읽고 쓰는 곳은 lib/pr/reservations.ts 다. adr-reservations.json 도 이 타입과 읽기 함수를 쓴다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/merge/migration-reservations.json",
  summary: "브랜치마다 예약한 마이그레이션 번호를 적어 두 worker 가 같은 번호로 파일을 만들지 않게 한다.",
  cleanup:
    "`orch queue reserve` 가 예약하거나 `prune` 으로 부를 때, 예약 뒤에 머지됐거나 브랜치가 없어진 항목을 지운다. 형식이 틀린 항목은 다음 쓰기에서 빠진다. 조건은 `skills/orch/scripts/queue/reserve-migration.ts` 머리 주석의 '정리 판정' 이 소유한다.",
}

// (branch, module, name) 은 한 항목에만 있다. 번호 꼴은 (module, version) 도 한 항목에만 있다
export type Reservation = {
  // 설정에 적은 모듈 이름. 마이그레이션 예약과 ADR 예약의 module 은 서로 다른 이름 공간이다
  module: string
  // 자리마다 나눈 번호. `V1_2` 는 [1, 2] 다
  version: number[]
  // 파일 이름에 쓰는 번호. 마이그레이션은 `V13`, ADR 은 `ADR-084` 다
  label: string
  // 예약한 브랜치
  branch: string
  // 받은 설명을 파일 이름 조각으로 바꾼 값(lib/pr/reservations.ts 의 migrationName). 같은 예약인지 이 값으로 가린다.
  // SQL 은 slug, Java 는 받은 이름 그대로, ADR 은 adrSlug 다
  name: string
  // 만들 파일의 저장소 루트 기준 경로
  path: string
  // 예약한 시각(ISO 8601 UTC)
  at: string
}

export type Reservations = { reservations: Reservation[] }

function isReservation(value: unknown): value is Reservation {
  if (!isObject(value)) return false
  const text = (key: string) => typeof value[key] === "string" && value[key] !== ""
  const version = value.version
  return ["module", "label", "branch", "name", "path", "at"].every(text) && Array.isArray(version) && version.length > 0 && version.every((n) => Number.isInteger(n) && n >= 0)
}

// 최상위에 reservations 목록이 없으면 null 이다. 부르는 쪽은 빈 기록으로 보지 않고 읽지 못한 것으로 다룬다.
// 형식이 틀린 항목은 빼고 skipped 로 센다. 뺀 번호를 모르고 지나가면 그보다 높은 번호의 PR 을 먼저 머지할 수 있다
export function parseReservations(value: unknown): { list: Reservation[]; skipped: number } | null {
  if (!isObject(value) || !Array.isArray(value.reservations)) return null
  const list = value.reservations.filter(isReservation)
  return { list, skipped: value.reservations.length - list.length }
}
