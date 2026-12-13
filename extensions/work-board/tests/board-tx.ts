// 보드 상태 규칙을 저장소 interface(transact)로 보는 테스트의 도우미. 프로세스를 띄우지 않는다.
// 출력 글의 꼴은 board-main-run.ts 의 runIn, 프로세스 계약은 board-run.ts 의 run 으로 본다(docs/features/board-store/design.md 「테스트 옮기기」)
import { writeFileSync } from 'node:fs'
import { readBoard, transact, type BoardOp, type Item, type TxOptions, type TxResult } from '../../../modules/work-board/store.ts'

export type { BoardOp, TxResult }

// 동작들을 한 트랜잭션으로 적용한다. CLI 와 같게 다시 계산은 끈다
export function tx(file: string, ...ops: BoardOp[]): TxResult {
  return transact(file, () => ops, { recompute: false })
}

export function txWith(file: string, opts: TxOptions, ...ops: BoardOp[]): TxResult {
  return transact(file, () => ops, { recompute: false, ...opts })
}

// board-run.ts 의 write 와 같다
export function seed(file: string, ...items: Record<string, unknown>[]): void {
  writeFileSync(file, JSON.stringify({ items }))
}

// 저장된 항목(읽기 정규화 뒤). 줄은 {text, done} 이다
export function itemOf(file: string, id: string): Item | undefined {
  return readBoard(file).items.find((one) => one.id === id)
}

// 거절 종류. 반영됐으면 'ok' 다
export function kindOf(result: TxResult): string {
  return result.ok ? 'ok' : result.refusal.kind
}

// 첫 동작의 결과 값(지금 stdout JSON 과 같은 자료)
export function valueOf(result: TxResult): Record<string, unknown> | undefined {
  return result.ok ? result.outcomes[0]?.value : undefined
}
