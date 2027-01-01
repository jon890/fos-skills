import { syncSummary } from "../../../modules/work-board/view/index.ts"

// 「업무 상태 동기화」(u)의 결과 줄과 알림의 글. 문구는 docs/features/board/board-refresh/spec.md 의 REQ10 표가 정한다.
// 요약의 형식은 skills/orch/scripts/lib/board/refresh-summary.schema.ts 다. 요약에 없는 실패는 창이 failure 로 준다:
//   { reason, at(ms), changed(그 회차가 바꾼 것이 든 요약이나 null), success(그 앞의 마지막 성공. ISO) }

// 결과 줄에 보일 실패 이유의 글자 수. 넘으면 자른다. 전체 이유는 알림에 있다
const REASON_SHOWN = 40

const oneLine = (text) => String(text).replace(/\s+/g, " ").trim()

function short(text) {
  const chars = [...oneLine(text)]
  return chars.length > REASON_SHOWN
    ? chars
        .slice(0, REASON_SHOWN - 1)
        .join("")
        .trimEnd() + "…"
    : chars.join("")
}

// 「14:00」. 오늘이 아니면 「12/27 14:00」
function timeText(iso, now) {
  const at = new Date(iso)
  const time = String(at.getHours()).padStart(2, "0") + ":" + String(at.getMinutes()).padStart(2, "0")
  return at.toDateString() === new Date(now).toDateString() ? time : at.getMonth() + 1 + "/" + at.getDate() + " " + time
}

// 이슈를 닫았으면 그 수만 보인다. 닫으려고 넣은 체크는 따로 세어 보이지 않는다
const changedText = ({ closed, checked }) => (closed > 0 ? ["이슈 " + closed + "개 닫음"] : checked > 0 ? ["조건 " + checked + "개 체크"] : [])

const failedLine = (reason, changed, success, now) =>
  ["동기화하지 못함: " + short(reason), ...(changed ? changedText(changed) : []), ...(success ? ["마지막 성공 " + timeText(success, now)] : [])].join(" · ")

// 단축키 줄 위의 한 줄. view 는 boardSummaryReader 의 답이고, 아직 읽지 않았으면 null 이다. 그릴 것이 없으면 빈 글이다.
// failure 뒤에 끝난 회차가 있으면 그 결과를 보인다
export function refreshLine(view, failure, now) {
  const summary = view?.summary
  if (failure && !(summary && Date.parse(summary.at) > failure.at)) return failedLine(failure.reason, failure.changed, failure.success ?? summary?.success, now)
  if (!view) return ""
  if (view.missing) return "상태 동기화 기록이 아직 없어요"
  if (!summary) return "상태 동기화 기록을 읽지 못했어요: " + short(view.error)
  if (summary.error) return failedLine(summary.error, summary, summary.success, now)
  const found = [...changedText(summary), ...(summary.comparing > 0 ? ["PR " + summary.comparing + "개 대조 중"] : []), ...(summary.confirm > 0 ? ["확인할 것 " + summary.confirm + "개"] : [])]
  return ["상태 동기화 " + timeText(summary.at, now), ...(found.length ? found : ["바꿀 것이 없어요"])].join(" · ")
}

const changedToast = ({ closed, checked }) => (closed > 0 ? ["이슈 " + closed + "개를 닫았어요"] : checked > 0 ? ["조건 " + checked + "개에 체크했어요"] : [])

export const failedToast = (reason, changed) => ["동기화하지 못함: " + oneLine(reason), ...(changed ? changedToast(changed) : [])].join(" · ")

// 회차나 대조가 끝났을 때의 알림
export function refreshToast(summary) {
  if (summary.error) return failedToast(summary.error, summary)
  const found = [
    ...changedToast(summary),
    ...(summary.comparing > 0 ? ["PR " + summary.comparing + "개를 대조하는 중이에요"] : []),
    ...(summary.confirm > 0 ? ["확인할 것 " + summary.confirm + "개"] : []),
  ]
  return found.length ? found.join(" · ") : "바꿀 것이 없어요"
}

// 요약이 이 창에서 누른 회차(rounds)의 대조가 끝난 것인가. 메인이 일부만 답해 바꾼 것 없이 대조가 남았으면 아직이다
export function comparedHere(summary, rounds) {
  if (!summary?.answers?.some((round) => rounds.has(round))) return false
  return summary.comparing === 0 || summary.closed > 0 || summary.checked > 0 || Boolean(summary.error)
}

export function roundResult(view, failure, now) {
  const round = view?.round
  const summary = view?.summary
  if (!round || (failure && (round.id === failure.previous || round.start < failure.started || round.id === failure.changed?.round))) {
    if (failure && !(summary && Date.parse(summary.at) > failure.at)) {
      const details = failure.changed ? changedText(failure.changed) : []
      const success = failure.success ?? summary?.success
      if (success) details.push("마지막 성공 " + timeText(success, now))
      return { running: false, failed: true, lines: ["동기화하지 못함: " + short(failure.reason)], details, local: true }
    }
    if (!summary) return
    return syncSummary({ id: summary.round, phase: "finished", summary, missed: [] }, undefined, now)
  }
  return syncSummary(round, undefined, now)
}
