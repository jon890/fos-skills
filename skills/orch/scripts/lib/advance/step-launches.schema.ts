// store/records/step-launches.jsonl 의 형식. 읽고 쓰는 곳은 lib/advance/step-launches.ts 다.
export const STORED = {
  path: "store/records/step-launches.jsonl",
  summary: "자동 진행(`[auto]`) 단계로 띄운 worker 를 한 줄씩 덧붙여 같은 단계를 한 번만 띄우게 한다.",
  cleanup: "지우지 않는다.",
}

// 보드에 항목을 연결하는 쓰기와 따로 남긴다. 그 쓰기가 실패해도 "한 번만" 과 멈춤 알림을 잃지 않게 하려는 것이다.
// 보드를 정리해 단계 글이 바뀌면(board/board-edit.ts 의 clearDone) 옛 글의 줄을 새 글로 한 줄 더 적는다
export type StepLaunch = {
  // 띄운 시각(ISO 8601 UTC)
  at: string
  // 보드 항목 id
  item: string
  // 단계 번호
  number: number
  // 사건 꼬리표를 뗀 단계 글(번호 포함). item 과 함께 단계를 찾는 열쇠다
  step: string
  dispatch: string
  // 띄운 worker 의 브랜치. 모르면 null. 이 브랜치에 열린 PR 이 있으면 진행 중으로 본다
  branch: string | null
}

// 줄 하나를 읽는다. 깨졌거나 dispatch 가 비지 않은 문자열이 아니면 null 이고, 읽는 쪽은 알리지 않고 건너뛴다. branch 가 문자열이 아니면 null 로 읽는다
export function parseStepLaunch(line: string): Pick<StepLaunch, "item" | "step" | "dispatch" | "branch"> | null {
  try {
    const row = JSON.parse(line)
    if (typeof row?.dispatch !== "string" || !row.dispatch) return null
    return { item: row.item, step: row.step, dispatch: row.dispatch, branch: typeof row.branch === "string" ? row.branch : null }
  } catch {
    return null
  }
}
