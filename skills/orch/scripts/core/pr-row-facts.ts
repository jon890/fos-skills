// PR 줄의 자동 상태에 넘길 사실을 만든다(docs/features/board/board-feature-pr-rows 의 REQ4). 입출력은 부르는 쪽(loop/steps/pr-rows.ts)이 맡는다.
//   - 열린 PR 하나의 상태는 머지 전 검사(core/merge-readiness.ts)의 이유로 정한다. CI 를 기다리거나 실패하면 CI 대기,
//     CI 는 통과했고 리뷰나 미해결 스레드가 남으면 리뷰 대기, 둘 다 통과하면 머지 대기다
//   - 조회에 실패했거나 검사 중 HEAD 가 바뀌었으면 null 이다. 부르는 쪽은 그 줄의 사실을 보내지 않아 마지막 상태가 남는다
//   - 한 줄에 실제 PR 이 여럿이면 가장 앞선 병목(CI, 리뷰, 머지 순)을 고르고 기다림에 그 PR 번호를 적는다
//   - draft 와 머지 없이 닫힌 PR 은 머지됨으로 세지 않고 기다림에 이유를 적는다

export type RowReason = { code: string; kind: string; text: string }
// status 가 빈 글이면 열린 PR 의 상태가 없다는 뜻이다(닫힌 PR 만 남은 줄). 보드가 워커 유무로 상태를 정한다
export type OpenFact = { status: string; wait?: string }
export type RowFact = { open?: OpenFact | null; decision?: boolean }

const ORDER = ["CI 대기", "리뷰 대기", "머지 대기"]

export function openState(reasons: RowReason[], pr: number): OpenFact | null {
  if (reasons.some((reason) => reason.kind === "lookup" || reason.kind === "head" || reason.kind === "mergeable")) return null
  const draft = reasons.some((reason) => reason.kind === "draft")
  const ci = reasons.filter((reason) => reason.kind === "ci")
  const review = reasons.filter((reason) => reason.kind === "threads" || reason.kind === "review")
  const notes: string[] = []
  if (draft) notes.push("draft")
  let status = ORDER[2]
  if (ci.length > 0) {
    status = ORDER[0]
    // 기다리는 중이면 기본 기다림을 두고, 확인된 실패만 이유로 보인다
    const failed = ci.find((reason) => reason.code === "ci-failed")
    if (failed) notes.push(failed.text)
  } else if (review.length > 0) {
    status = ORDER[1]
    const threads = review.find((reason) => reason.kind === "threads")
    if (threads) notes.push(threads.text)
  }
  return notes.length > 0 ? { status, wait: `#${pr} ${notes.join(", ")}` } : { status }
}

// 줄에 걸린 미머지 PR 들의 상태를 한 줄의 사실로 모은다. states 의 값이 null 인 PR(조회 실패)이 있으면 null 이다.
// closed 는 머지 없이 닫힌 PR 번호다
export function rowOpenFact(states: Map<number, OpenFact | null>, closed: number[]): OpenFact | null | undefined {
  if ([...states.values()].some((state) => state === null)) return undefined
  const known = [...states.entries()].map(([pr, state]) => ({ pr, state: state as OpenFact })).sort((a, b) => ORDER.indexOf(a.state.status) - ORDER.indexOf(b.state.status) || a.pr - b.pr)
  const closedNote = closed.map((pr) => `#${pr} 머지 없이 닫힘`)
  if (known.length === 0) return closed.length > 0 ? { status: "", wait: closedNote.join(", ") } : null
  const first = known[0]
  // 병목인 PR 의 이유를 앞에 두고, 실제 PR 이 여럿이면 이유가 없어도 어느 PR 인지 적는다
  const many = known.length + closed.length > 1
  const waits = [first.state.wait ?? (many && first.state.status !== ORDER[2] ? `#${first.pr}` : ""), ...closedNote].filter(Boolean)
  return waits.length > 0 ? { status: first.state.status, wait: waits.join(", ") } : { status: first.state.status }
}
