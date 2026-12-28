// PR 의 HEAD 가 정하는 값(바뀐 파일, 최근 커밋, Actions 실행의 종류)을 여러 PR 묶음으로 읽고 head-facts.json 에 적는다.
// 쓰는 자리와 언제 다시 읽는지는 queue/steps/head-facts.ts 가 정한다. 응답 캐시를 끈 실행(ORCH_GH_CACHE=0)은 파일을 읽지도 쓰지도 않는다.

import { github } from "../github/port.ts"
import type { Got, HeadFacts, RepoRef } from "../github/types.ts"
import { jsonOf, saveText } from "../fs.ts"
import { withOwnerLock } from "../owner-lock.ts"
import { stateFile } from "../state-layout.ts"
import { parseHeadFactsFile, type StoredHeadFacts } from "./head-facts.schema.ts"

// 질의 하나에 묶는 PR 수. 점수는 docs/features/orch/github-port/design.md 에 있다
export const FACTS_BATCH = 20
const KEEP = 200

const factsFile = (repo: string) => stateFile(repo, "head-facts.json")
const shared = (): boolean => process.env.ORCH_GH_CACHE !== "0"

export const factsKey = (ref: RepoRef, n: number | string): string => `${ref.host}/${ref.slug}#${n}`.toLowerCase()

export function storedFacts(repo: string): StoredHeadFacts {
  return shared() ? parseHeadFactsFile(jsonOf(factsFile(repo))) : {}
}

export function storeFacts(repo: string, rows: StoredHeadFacts): void {
  if (!shared() || Object.keys(rows).length === 0) return
  try {
    withOwnerLock(factsFile(repo).beside(".lock"), () => {
      const known = Object.entries(parseHeadFactsFile(jsonOf(factsFile(repo)))).filter(([key]) => !Object.hasOwn(rows, key))
      saveText(factsFile(repo), `${JSON.stringify(Object.fromEntries([...known, ...Object.entries(rows)].slice(-KEEP)))}\n`)
    })
  } catch {
    // 적지 못하면 다음에 다시 물을 뿐이다
  }
}

export type HeadRead = { state: string; facts: HeadFacts | null }

// 묶음마다 GraphQL 한 번으로 읽는다. 하나라도 실패하면 그 실패를 준다
export function readHeadFacts(repo: string, ref: RepoRef, numbers: readonly number[]): Got<Map<number, HeadRead>> {
  const found = new Map<number, HeadRead>()
  for (let i = 0; i < numbers.length; i += FACTS_BATCH) {
    const got = github().pulls.headFacts(ref, numbers.slice(i, i + FACTS_BATCH), { cwd: repo })
    if (!got.ok) return got
    for (const [n, row] of got.value) found.set(n, row)
  }
  return { ok: true, value: found }
}
