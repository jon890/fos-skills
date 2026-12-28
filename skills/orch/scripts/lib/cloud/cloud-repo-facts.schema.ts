// 머신 폴더 cloud/repo-facts.json 의 형식. 읽고 쓰는 곳은 repo-memory.ts 다. 여러 저장소의 루프가 함께 쓰므로 이름 바꾸기로 바꾸고, 잠금은 잡지 않는다.
// 동시에 쓰면 나중 것이 남는다. 놓친 저장소는 다음에 읽을 때 다시 적는다
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/cloud/repo-facts.json",
  summary: "클라우드에서 시작해도 되는지 판단할 때 읽은 저장소의 공개 여부, 소유자, 기본 브랜치를 기억해, GitHub 한도가 바닥난 동안에도 이미 확인한 저장소의 작업을 시작하게 한다.",
  cleanup: "새로 적을 때 읽은 지 6시간이 지난 저장소를 뺀다.",
}

export type CloudRepoFacts = {
  visibility: "public" | "private"
  owner: string | null
  ownerType: string | null
  defaultBranch: string
  // GitHub 에서 읽은 시각(ms)
  at: number
}

// 열쇠는 소문자 `owner/repo` 다. github.com 저장소만 적는다
export type CloudRepoFactsFile = Record<string, CloudRepoFacts>

const nullable = (value: unknown): value is string | null => value === null || typeof value === "string"

// 칸이 틀린 저장소는 뺀다. 빠진 저장소는 읽은 적이 없는 것과 같다
export function parseCloudRepoFacts(value: unknown): CloudRepoFactsFile {
  if (!isObject(value)) return {}
  const found: CloudRepoFactsFile = {}
  for (const [slug, entry] of Object.entries(value)) {
    if (!isObject(entry)) continue
    const { visibility, owner, ownerType, defaultBranch, at } = entry
    if ((visibility !== "public" && visibility !== "private") || !nullable(owner) || !nullable(ownerType) || typeof defaultBranch !== "string" || !defaultBranch || typeof at !== "number") continue
    found[slug] = { visibility, owner, ownerType, defaultBranch, at }
  }
  return found
}
