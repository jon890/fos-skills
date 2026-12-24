// store/board/spec-cards.json 의 형식. 읽고 쓰는 곳은 lib/spec/spec-card-raise.ts 다. 옆 잠금(spec-cards.json.lock) 안에서 다시 읽어 합친다.
// 같은 내용을 다시 올리지 않는 데와, 스펙에 확인 줄이 생긴 열린 카드를 거두는 데 쓴다. 다시 올릴 조건은 lib/spec/spec-card.ts 의 cardToRaise 가 정한다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/board/spec-cards.json",
  summary: "스펙 승인 카드 훅이 올린 카드마다 올린 때의 스펙 내용과 경로를 적는다.",
  cleanup: "명령이 지우지 않는다. 지우면 승인 파일에 남지 않은 판의 카드가 다시 올라올 수 있다.",
}

// 열쇠는 승인 카드 id
export type CardRecord = Record<
  string,
  {
    // 올린 때의 스펙 내용 해시
    sha: string
    // 스펙의 절대경로
    file: string
    // 스펙이 속한 저장소의 main checkout 기준 절대경로. 워크트리가 지워진 뒤 이 파일의 확인 줄을 본다. 저장소가 다르면 상대경로가 같아도 다른 스펙이다
    main: string
  }
>

// 객체가 아니면 빈 기록이다. 칸의 형식은 확인하지 않는다
export function parseSpecCards(value: unknown): CardRecord {
  return isObject(value) ? (value as CardRecord) : {}
}
