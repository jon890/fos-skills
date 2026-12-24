// orch paths layout [revert|enable]. 상태 파일의 배치를 보고, 옛 위치로 되돌리고, 자동 옮기기를 다시 켠다.
//   (없음)   루트마다 LAYOUT 줄과 마지막 결과, 못 옮기고 있는 이유, 자동 옮기기가 꺼졌는지를 낸다
//   revert   옛 위치로 되돌리고 자동 옮기기를 끈다. 상주 루프, 머지 큐, 마무리가 돌면 거절한다. 이미 옛 위치면 자동 옮기기만 끈다.
//            상주 루프의 잠금은 저장소 자신의 루트에만 있으므로 그 루프가 돌면 기본 .orch 도 되돌리지 않는다
//   enable   자동 옮기기를 다시 켠다. 옮기는 일은 상주 루프가 조건이 맞을 때 한다
// 종료 코드: 0 했거나 냈다, 3 되돌리지 않았거나 자동 옮기기를 끄지 못했다
import { existsSync } from "node:fs"
import { readState } from "../lib/state-layout.ts"
import { loopRuns, moveWhenIdle, rootOf, type Place } from "../lib/layout/move-check.ts"
import { layoutOf, placesOf, resultText, trashOf } from "../lib/layout/move-report.ts"
import { holdOld, readHold, readLast, removeHold, updateLast } from "../lib/state-move.ts"

export const LAYOUT_ACTIONS = ["revert", "enable"] as const
export type LayoutAction = (typeof LAYOUT_ACTIONS)[number] | null

// 죽은 옮기기가 있으면 구간을 열면서 이어서 끝낸 뒤의 배치다
function open(place: Place): "new" | "old" | null {
  if (!existsSync(rootOf(place))) return null
  readState(place, () => {})
  return layoutOf(rootOf(place))
}

export function stateLayout(repo: string, action: LayoutAction, out: (line: string) => void): number {
  let code = 0
  const looping = action === "revert" && open({ repo }) !== null && loopRuns({ repo })
  for (const place of placesOf(repo)) {
    const root = rootOf(place)
    const layout = open(place)
    if (action === null) show(root, layout, out)
    else if (layout === null) out(`LAYOUT-NONE ${root} 에 상태 파일이 없다`)
    else if (action === "enable") out(removeHold(root) ? `LAYOUT-ENABLED ${root} 상주 루프가 조건이 맞을 때 옮긴다` : `LAYOUT-ENABLED ${root} 이미 켜져 있다`)
    else if (layout === "old") {
      if (holdOld(root)) out(`LAYOUT-OLD ${root} 이미 옛 위치에 있다. 자동 옮기기를 껐다. 다시 켜기: orch paths layout enable`)
      else {
        out(`LAYOUT-KEPT ${root} 다른 프로세스가 상태를 옮기는 중이라 자동 옮기기를 끄지 못했다. 잠시 뒤 다시 부른다`)
        code = 3
      }
    } else {
      const answer = looping ? { kind: "deferred" as const, reason: "상주 루프가 돈다" } : moveWhenIdle(place, { to: "old", trash: trashOf(repo) })
      if (answer.kind === "deferred") {
        out(`LAYOUT-KEPT ${root} 되돌리지 않았다. ${answer.reason}. 멈춘 뒤 다시 부른다(상주 루프는 orch loop stop)`)
        code = 3
      } else {
        out(`LAYOUT-REVERTED ${resultText(root, answer.result)}`)
        // 부른 사람이 결과를 봤다. 루프가 다시 알리지 않는다
        updateLast(root, (last) => (last.result ? { ...last, result: { ...last.result, notified: true } } : last))
      }
    }
  }
  return code
}

function show(root: string, layout: "new" | "old" | null, out: (line: string) => void): void {
  out(`LAYOUT ${layout === "new" ? "new(store/)" : layout === "old" ? "old(state/)" : "none(상태 파일 없음)"} ${root}`)
  if (layout === null) return
  const { result, pending } = readLast(root)
  if (result) out(`LAYOUT-LAST ${resultText(root, result)}`)
  if (pending && layout === "old") out(`LAYOUT-WAIT ${pending.reason}`)
  if (readHold(root) !== null) out("LAYOUT-HOLD 자동으로 옮기지 않는다. 다시 켜기: orch paths layout enable")
}
