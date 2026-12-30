// dispatch 가 이 컴퓨터의 어느 저장소 이력에도 없는지. 사건 대기와 배포 뒤 확인이 맡을 저장소를 모르는 항목을 찾을 때 쓴다(lib/advance/wait-events.ts 의 itemOwners).
// 이력은 저장소마다 띄우기 이력(launch-history), 띄우기 기록(launched-workers), dispatch 가 바뀐 기록(dispatch-links)이다.
// 저장소는 Orca 에 등록된 것과 이 저장소다. 다른 저장소의 이력은 이 셸의 ORCH_DIR 이 아니라 그 저장소의 기본 자리에서 읽는다.
// 목록이나 이력을 하나라도 읽지 못하면 「없다」 로 정하지 않는다. 다른 저장소가 맡은 항목을 잘못 알리지 않으려는 것이다.
import { existsSync } from "node:fs"
import { registeredCheckouts } from "../coordinator/main-coordinator.ts"
import { savedText } from "../fs.ts"
import { mainCheckout } from "../git.ts"
import { parseLaunchHistory } from "../launch/launch-history.schema.ts"
import { orchDir } from "../paths.ts"
import { stateFile } from "../state-layout.ts"
import { linkedDispatches } from "./dispatch-links.ts"
import { folderDoubt } from "../folder-place.ts"

function dispatchesAt(root: string): Set<string> {
  const history = savedText(stateFile({ root }, "launch-history.jsonl")) ?? ""
  return new Set([...history.split("\n").flatMap((line) => (line.trim() ? (parseLaunchHistory(line)?.dispatch ?? []) : [])), ...linkedDispatches({ root })])
}

const launchedAt = (root: string, dispatch: string): boolean => /^[\w-][\w.-]*$/.test(dispatch) && stateFile({ root }, "launched-workers", `${dispatch}.json`).read(existsSync)

// 저장소 목록과 이력은 처음 물을 때 한 번 읽는다
export function dispatchCheckouts(repo: string): (dispatch: string) => { matches: string[]; hasOther: boolean } | null {
  let known: { checkout: string; root: string; dispatches: Set<string> }[] | null | undefined
  let hasOther = false
  const read = () => {
    const listed = registeredCheckouts()
    if (!listed.ok) return null
    const here = mainCheckout(repo)
    hasOther = listed.repos.some((one) => one !== here)
    if (listed.repos.some((one) => one !== here && folderDoubt(one) !== null)) return null
    return [...new Set([here, ...listed.repos])].flatMap((checkout) => {
      const root = checkout === here ? orchDir(repo) : orchDir(checkout, "")
      return existsSync(root) ? [{ checkout, root, dispatches: dispatchesAt(root) }] : []
    })
  }
  return (dispatch) => {
    try {
      if (known === undefined) known = read()
      return known ? { hasOther, matches: known.filter(({ root, dispatches }) => dispatches.has(dispatch) || launchedAt(root, dispatch)).map(({ checkout }) => checkout) } : null
    } catch {
      known = null
      return null
    }
  }
}

export function dispatchUnknown(repo: string): (dispatch: string) => boolean {
  const checkouts = dispatchCheckouts(repo)
  return (dispatch) => checkouts(dispatch)?.matches.length === 0
}
