// 워크트리의 주인을 알려 주는 기록 가운데 있는데 읽지 못한 것. 없는 것으로 보면 살아 있는 worker 의 워크트리를 주인 없는 것으로 판정한다.
// 읽지 못한 기록은 어느 워크트리의 것인지도 몰라, 하나라도 있으면 그 저장소에서 자동으로 지우지 않는다.
// 규칙은 docs/features/orch/orphan-cleanup/design.md 의 "읽지 못한 주인 기록" 이 갖는다.

import { existsSync, readdirSync } from "node:fs"
import { launchUnreadable } from "../launch/launched.ts"
import { holdUnreadable } from "../launch/relaunch-hold.ts"
import { stateFile } from "../state-layout.ts"
import { brokenLateRecords, lateReason, type LateTarget } from "./late-records.ts"

const RECORDS = [
  ["launched-workers", launchUnreadable],
  ["relaunch-hold", holdUnreadable],
] as const

// 유예 없이 지우는 정리가 남길 이유. 모두 읽었으면 null 이다. 앞의 확인과 삭제 사이에 깨질 수 있어 워크트리나 브랜치를 지우기 바로 앞에서 부른다.
// target 은 지울 워크트리와 브랜치다. 작업 폴더를 옮기는 사이 생긴 기록(late-records.ts)에 나오면 남긴다
export function brokenOwnerReason(repo: string, target: LateTarget): string | null {
  const broken = brokenOwnerRecords(repo)
  return broken.length ? `살아 있는 worker 가 있는지 모른다. 읽지 못한 기록이 있다: ${broken.join(", ")}` : lateReason(repo, target)
}

// 읽지 못한 기록이나 폴더의 경로
export function brokenOwnerRecords(repo: string): string[] {
  const records = RECORDS.flatMap(([dir, unreadable]) => {
    const folder = stateFile(repo, dir)
    let names: string[]
    try {
      names = folder.read((path) => (existsSync(path) ? readdirSync(path) : []))
    } catch {
      return [`${folder}`]
    }
    const broken = names.filter((name) => name.endsWith(".json") && unreadable(repo, name.slice(0, -".json".length)))
    return broken.sort().map((name) => `${stateFile(repo, dir, name)}`)
  })
  return [...records, ...brokenLateRecords(repo)]
}
