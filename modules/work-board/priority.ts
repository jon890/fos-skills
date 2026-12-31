export function isBoardPriority(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

// 목록에 보일 순서의 상태 순위. 진행 중이 맨 앞이고, 모르는 상태는 맨 뒤다
const STATUS_ORDER = ["doing", "decide", "wait", "done"]

// 진행 중 항목을 먼저, 그다음 결정 필요, 대기, 완료 순으로 놓고, 같은 상태 안에서는 우선순위 숫자순(없으면 뒤), 같으면 파일 순서다.
// 원본 배열을 바꾸지 않는다.
export function sortBoardItems<T extends object>(items: readonly T[]): T[] {
  const statusRank = (item: T) => {
    const index = STATUS_ORDER.indexOf(String((item as { status?: unknown }).status))
    return index === -1 ? STATUS_ORDER.length : index
  }
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => statusRank(a.item) - statusRank(b.item) || byPriority(a.item, b.item) || a.index - b.index)
    .map(({ item }) => item)
}

export function byPriority(a: object, b: object) {
  const rank = (item: object) => {
    const { priority } = item as { priority?: unknown }
    return isBoardPriority(priority) ? priority : Number.MAX_SAFE_INTEGER + 1
  }
  return rank(a) - rank(b)
}
