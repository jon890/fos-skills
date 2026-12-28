// 클라우드 시작을 판단할 때 읽은 저장소 사실의 기억. GitHub 한도가 바닥난 동안 공개 여부를 다시 읽지 못해, 이미 확인한 저장소의 시작까지 막히지 않게 한다.
// 한도 때문에 읽지 못했을 때만 쓴다. 연결 실패나 다른 오류면 지금처럼 확인하지 못한 것이고, 읽은 적이 없는 저장소도 그렇다.
// 상한(VISIBILITY_KEEP_MS)이 지나면 쓰지 않는다. 그사이 저장소를 비공개로 바꿨으면 그만큼 늦게 안다. 한도가 풀리면 다음 판단이 새 값을 읽는다.
// 저장소를 볼 수 없다는 답(404 등)이나 공개 여부를 알 수 없는 답을 받으면 기억을 지운다. 비공개로 바뀐 것일 수 있다
import { mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import type { RepoFacts } from "../github/gh.ts"
import { machineDir } from "../machine/machine.ts"
import { VISIBILITY_KEEP_MS } from "../private-words.ts"
import { parseCloudRepoFacts, type CloudRepoFactsFile } from "./cloud-repo-facts.schema.ts"

export const repoFactsFile = (): string => join(machineDir(), "cloud", "repo-facts.json")

// 상한 안에 읽은 저장소만. 앞선 시각이 적힌 값은 믿지 않는다
function load(now: number): CloudRepoFactsFile {
  try {
    const all = parseCloudRepoFacts(JSON.parse(readFileSync(repoFactsFile(), "utf8")))
    return Object.fromEntries(Object.entries(all).filter(([, { at }]) => at <= now && now - at < VISIBILITY_KEEP_MS))
  } catch {
    return {}
  }
}

// 방금 읽은 값을 적고 그대로 돌려준다. 한도 때문에 읽지 못했으면 기억한 값을 돌려준다
export function keptRepoFacts(slug: string, read: RepoFacts, now = Date.now()): RepoFacts {
  const key = slug.toLowerCase()
  if (read.limited) return load(now)[key] ?? read
  const { visibility, owner, ownerType, defaultBranch } = read
  // 연결 실패는 저장소가 바뀌었다는 뜻이 아니다. 기억을 그대로 둔다
  if (read.failure && !read.denied) return read
  const { [key]: known, ...others } = load(now)
  const usable = visibility !== "unknown" && !!defaultBranch
  if (!usable && !known) return read
  const next: CloudRepoFactsFile = usable ? { ...others, [key]: { visibility, owner, ownerType, defaultBranch, at: now } } : others
  try {
    mkdirSync(dirname(repoFactsFile()), { recursive: true })
    writeFileAtomic(repoFactsFile(), `${JSON.stringify(next)}\n`, { mode: 0o600 })
  } catch {
    // 기억하지 못해도 방금 읽은 값으로 하는 판단은 맞다
  }
  return read
}
