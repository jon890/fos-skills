// 보드 파일의 형식 검사. 저장소(store.ts), 보드 창(hooks/register.js), orch 의 보드 직접 읽기가 같은 판정과 안내를 쓴다.
// 창이 불러오므로 Node 내장 모듈을 불러오지 않는다.
//
// 옛 형식(items 를 id 로 묶은 객체, status "goal")은 더 읽지 않는다. 조용히 빈 보드로 읽지 않고, 무엇을 어떻게 고치면 되는지 안내한다.

// 형식이 맞으면 null, 아니면 안내 한 줄이다
export function boardFormatProblem(board: unknown): string | null {
  const items = board !== null && typeof board === 'object' ? (board as { items?: unknown }).items : undefined
  if (items === undefined) return null
  if (items === null || typeof items !== 'object') return '보드 items 가 목록이 아니다'
  if (!Array.isArray(items)) return '옛 보드 형식이다: items 가 id 로 묶은 객체다. items 를 항목 객체의 목록(`"items": [{"id": ...}]`)으로 바꾼다'
  const goals = items.filter((item) => item !== null && typeof item === 'object' && (item as { status?: unknown }).status === 'goal').map((item) => String((item as { id?: unknown }).id))
  if (goals.length) return `옛 보드 형식이다: status "goal" 항목이 있다(${goals.join(', ')}). 그 항목의 status 를 "doing" 으로 바꾼다`
  return null
}
