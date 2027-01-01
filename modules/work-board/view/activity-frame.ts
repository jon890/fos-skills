// boardActivity가 확인한 활동만 받는다. 과거 기록과 추정한 머지 순서는 넘기지 않는다.
type ActivityRow = {
  kind: "step" | "pr" | "worker"
  ended: boolean
  working?: boolean
  answering?: boolean
}
type CardActivity = {
  status: "doing" | "wait" | "decide" | "done"
  expanded: boolean
  active: boolean
  rows: readonly ActivityRow[]
}

// 실제로 그리는 카드와 그 안의 보이는 행만 넣는다. 연결할 수 없는 활동은 카드에만 표시한다.
export function activityPlaces(card: CardActivity) {
  const done = card.status === "done"
  const item = !done && card.active ? (card.expanded ? "title" : "bar") : null
  const rows = card.rows.map((row) => {
    if (!card.expanded || row.ended || (done && row.kind !== "worker")) return null
    if (!row.working && !row.answering) return null
    return { working: !!row.working, answering: !!row.answering }
  })
  return { item, rows, moving: item !== null || rows.some((r) => r?.working) }
}

const frames = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"] as const
const interval = 120

type Pending = Readonly<{ afterMs: number }>
export type FrameState = Readonly<{ index: number; pending: Pending | null }>
type Screen = { visible: boolean; interactive: boolean; reducedMotion: boolean; moving: boolean }

// 한 화면에서 한 번만 호출한다. 예약 객체 자체가 콜백의 신원이라 닫기 직전의 늦은 응답도 구분한다.
// next.pending이 바뀔 때만 호스트가 기존 예약을 취소하고 새 예약을 건다. 콜백은 그 객체를 그대로 돌려준다.
export function activityFrame(previous: FrameState | null, screen: Screen, elapsed?: Pending) {
  const shown = screen.visible && screen.moving
  const animate = shown && screen.interactive && !screen.reducedMotion
  const tick = previous !== null && elapsed === previous.pending
  const index = !animate ? 0 : tick ? (previous.index + 1) % frames.length : (previous?.index ?? 0)
  const pending = !animate ? null : !tick && previous?.pending ? previous.pending : { afterMs: interval }
  const text = shown ? (animate ? frames[index] : "●") + " 작업 중" : ""
  return { index, pending, text }
}

// 다음 그리기 전에는 다시 예약하지 않는다. 가려진 창이 그리기를 쉬면 시계도 함께 쉰다.
export function createMotion(after: (ms: number, tick: () => void) => () => void, redraw: () => void) {
  let previous: FrameState | null = null
  let elapsed: Pending | undefined
  let cancel: (() => void) | undefined
  function stop() {
    cancel?.()
    cancel = undefined
    previous = null
    elapsed = undefined
  }

  function update(screen: Screen) {
    const next = activityFrame(previous, screen, elapsed)
    elapsed = undefined
    const ticket = next.pending
    if (ticket !== previous?.pending) {
      cancel?.()
      cancel = undefined
      if (ticket)
        cancel = after(ticket.afterMs, () => {
          if (previous?.pending !== ticket || elapsed) return
          elapsed = ticket
          cancel = undefined
          redraw()
        })
    }
    previous = next
    return next.text
  }

  return { update, stop }
}
