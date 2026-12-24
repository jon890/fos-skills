// 머신 폴더의 distribute/ledger.json 의 형식. 읽고 쓰는 곳은 lib/distribution/handoff-ledger.ts 다.
// 저장소 여럿이 같은 상대를 고르므로 인스턴스마다의 상한은 저장소의 인계 기록이 아니라 이 장부로 맥 전체에서 센다.
// 쓰기는 distribute/lock 안에서 다시 읽고 고친 뒤 옆 파일에 쓰고 이름을 바꾼다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/distribute/ledger.json",
  summary: "이 맥이 다른 인스턴스로 넘겨 두고 끝나지 않은 기능을 적어 인스턴스마다의 상한을 모든 저장소가 함께 센다.",
  cleanup: "끝난 줄은 최근 50개만 남긴다. 장부를 잃으면 각 저장소의 상주 루프가 보낸 인계 기록으로 줄을 다시 만든다.",
}

// issue-closed 는 이슈가 닫혔다, returned 는 기능이 이 맥으로 되돌아왔다, record-gone 은 인계 기록이 사라졌다
export type EndReason = "issue-closed" | "returned" | "record-gone"

// 줄의 열쇠는 repo 와 item 이다. 자동 넘김은 고를 때 issue 와 handoff 없이 먼저 쓴다(예약)
export type LedgerRow = {
  // 넘긴 인스턴스. 머신 정책의 peers[].id 다
  instance: string
  // 주 checkout 의 실제 경로
  repo: string
  // 보드 항목 id
  item: string
  // 이슈 주소. 이슈를 만들면 예약 줄에 채운다
  issue?: string
  // 인계 번호. 송신 함수가 채운다. 없는 예약은 실패하면 바로 지우고, 루프가 죽어 남으면 RESERVE_STALE_MS 뒤 같은 항목의 인계 기록이 없을 때 지운다
  handoff?: string
  // 예약하거나 보낸 ISO 시각. 장부를 잃고 다시 만든 줄은 인계 기록의 시각이다
  recordedAt: string
  // 끝난 ISO 시각과 이유. 끝나지 않은 줄에는 없다
  endedAt?: string
  endReason?: EndReason
}

export type Ledger = {
  // 장부를 새로 만들 때 정하는 값. 저장소 루프는 자기가 본 id 와 다르면 장부를 잃고 새로 만든 것으로 보고 보낸 기록으로 줄을 다시 만든다. 아직 쓰지 않은 장부는 빈 문자열이다
  id: string
  rows: LedgerRow[]
  // 끝내기 조회를 마지막으로 한 ISO 시각
  checkedAt?: string
}

function isRow(value: unknown): value is LedgerRow {
  return isObject(value) && typeof value.instance === "string" && typeof value.repo === "string" && typeof value.item === "string" && typeof value.recordedAt === "string"
}

// 꼴이 다르면 빈 장부로 읽고, 꼴이 다른 줄은 뺀다. 잃어도 되는 값이라 저장소 루프가 인계 기록으로 다시 만든다
export function parseLedger(value: unknown): Ledger {
  const data = isObject(value) ? value : {}
  return {
    id: typeof data.id === "string" ? data.id : "",
    rows: Array.isArray(data.rows) ? data.rows.filter(isRow) : [],
    ...(typeof data.checkedAt === "string" ? { checkedAt: data.checkedAt } : {}),
  }
}
