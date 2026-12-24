// store/merge/merged-prs.json 의 형식. 읽고 쓰는 곳은 lib/pr/pr-lookup.ts 다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/merge/merged-prs.json",
  summary: "로컬 브랜치마다 머지가 확인된 PR 을 적어 끝 커밋이 그대로인 브랜치를 GitHub 에 다시 조회하지 않게 한다.",
  cleanup: "정리가 로컬 브랜치가 사라진 항목을 지운다. 파일을 지워도 된다. 지우면 다음 정리가 GitHub 에서 다시 읽는다.",
}

export type MergedPr = {
  // 이 PR 의 것으로 확인한 로컬 브랜치 끝 커밋. 지금 끝 커밋과 다르면 쓰지 않는다. 같은 이름으로 새로 만든 브랜치를 옛 PR 로 읽지 않으려는 것이다
  tip: string
  // state 가 MERGED 인 PR. `gh pr list --json` 과 같은 꼴이고 본문(body)은 크고 판정에 쓰지 않아 뺀다. MERGED 는 다시 바뀌지 않는다
  pr: Record<string, unknown> & { number: number; state: string }
}

// 열쇠는 로컬 브랜치 이름이다
export type MergedPrs = Record<string, MergedPr>

// 객체가 아니면 빈 기록이다. 항목은 확인하지 않는다. 쓰는 때에 cachedMerged 가 그 항목만 확인한다
export function parseMergedPrs(value: unknown): MergedPrs {
  return isObject(value) ? (value as MergedPrs) : {}
}
