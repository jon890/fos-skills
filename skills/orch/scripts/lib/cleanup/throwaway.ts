// 쓰고 버리는 detached 워크트리를 알아본다. 리뷰 워크트리와 PR 전 검증 워크트리는 정리(cleanup/steps/worktrees.ts)가 자기 조건으로 지우고,
// 나머지 브랜치 없는 워크트리는 임시 워크트리 판정(cleanup/steps/orphan-collect.ts)이 본다. 둘이 같은 것을 맡지 않게 여기서 함께 정한다.

import { basename } from "node:path"
import { plainFile, textOf } from "../fs.ts"
import { launchesAt } from "../launch/launched.ts"
import { originBranch, reviewPrOf, reviewPrOfBranch, verifySpecOf } from "../review/review.ts"

// 리뷰 워크트리는 PR 번호, 검증 워크트리는 띄우기 기록의 지시서로 알아본다
export type Throwaway = { kind: "review"; n: number } | { kind: "verify"; spec: string }

// 만든 브랜치(originBranch)가 리뷰 브랜치이거나 띄우기 기록의 지시서가 리뷰나 PR 전 검증 지시서면 그것
export function throwawayOf(repo: string, path: string): Throwaway | null {
  const origin = originBranch(path)
  const byBranch = origin ? reviewPrOfBranch(origin) : null
  if (byBranch !== null) return { kind: "review", n: byBranch }
  for (const launch of launchesAt(repo, path)) {
    if (!launch.spec) continue
    const text = textOf(plainFile(launch.spec))
    const n = reviewPrOf(basename(launch.spec), text)
    if (n !== null) return { kind: "review", n }
    if (verifySpecOf(text)) return { kind: "verify", spec: launch.spec }
  }
  return null
}
