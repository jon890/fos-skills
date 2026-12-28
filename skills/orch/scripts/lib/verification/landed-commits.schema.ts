// store/merge/landed-commits.json 의 형식. lib/verification/landed.ts 만 읽고 쓴다.
// 여러 프로세스(머지 큐, 상주 루프, 머지 전 검사)가 쓸 수 있어 옆 잠금(landed-commits.json.lock) 안에서 다시 읽고 바꾼다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/merge/landed-commits.json",
  summary: "기준 브랜치의 커밋을 넣은 PR 과 그 PR 의 커밋을 만든 GitHub 계정을 적어, 같은 커밋을 GitHub 에 다시 묻지 않게 한다.",
  cleanup: "새 커밋을 적을 때 최근에 적은 500개만 남긴다.",
}

// 계정은 lib/github/rest-pr.ts 의 authorOf 가 낸 이름이다. 봇은 `app/<이름>` 이고 사람은 이름 그대로다
export type LandedCommit = {
  // 머지된 PR 번호와 그 PR 의 마지막 커밋
  pr: number
  head: string
  // PR 을 연 계정
  opener: string
  // PR 의 커밋. 여럿인지만 알면 되어 둘까지만 적는다
  commits: { sha: string; author: string; committer: string }[]
}

// `<호스트>/<owner>/<repo> <기준 브랜치> <커밋>` 에서 그 커밋을 넣은 PR 로 간다. 머지된 뒤 바뀌지 않는 사실만 적는다.
// 봇을 믿을지는 설정에 달려 있어 적지 않는다. 읽지 못했거나 PR 이 없거나 계정이 연결되지 않은 답도 적지 않는다
export type LandedCommits = Record<string, LandedCommit>

// 칸이 틀린 항목은 뺀다. 빠진 커밋은 GitHub 에 다시 묻는다
export function parseLandedCommits(value: unknown): LandedCommits {
  if (!isObject(value)) return {}
  const found: LandedCommits = {}
  for (const [key, entry] of Object.entries(value)) {
    if (!isObject(entry) || !Array.isArray(entry.commits)) continue
    const { pr, head, opener } = entry
    const commits = entry.commits.flatMap((row: unknown) =>
      isObject(row) && typeof row.sha === "string" && typeof row.author === "string" && typeof row.committer === "string" ? [{ sha: row.sha, author: row.author, committer: row.committer }] : [],
    )
    if (typeof pr !== "number" || typeof head !== "string" || typeof opener !== "string" || commits.length === 0 || commits.length !== entry.commits.length) continue
    found[key] = { pr, head, opener, commits }
  }
  return found
}
