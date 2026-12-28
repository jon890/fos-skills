import { resolve } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { apiTarget } from "../github/gh.ts"
import { github } from "../github/port.ts"
import { git } from "../git.ts"
import { implementationOf } from "./implementation-history.ts"

export function writeReviewLaunch(worktree: string, repo: string, pr: number, replacementAgent: string | null, implAgent: string | null = null): void {
  const ref = git(worktree, ["rev-parse", "--git-path", "review-launch.json"])
  if (ref.code !== 0 || !ref.stdout.trim()) throw new Error("리뷰 워크트리의 Git 경로를 읽지 못했다")
  const file = resolve(worktree, ref.stdout.trim())
  const remote = git(repo, ["remote", "get-url", "origin"])
  let slug = /[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(remote.stdout.trim())?.[1] ?? ""
  let sameProviderDueToLimit = false
  if (replacementAgent) {
    const viewed = github().pulls.viewJson(pr, "headRefName,url", { cwd: repo, repoFromCwd: true, timeoutMs: 10_000 })
    const prInfo = viewed.ok ? { ok: true as const, data: viewed.value as { headRefName: string; url: string } } : { ok: false as const }
    if (!prInfo.ok || typeof prInfo.data?.headRefName !== "string") throw new Error("리뷰 PR 의 구현 브랜치를 읽지 못했다")
    const target = apiTarget(prInfo.data.url)
    if (target) slug = target.slug
    const { found, agents, unsure } = implementationOf(repo, pr, prInfo.data.headRefName)
    // 구현한 쪽을 모르면 후보 가운데 하나라도 같을 때 같은 제공자일 수 있다고 본다
    sameProviderDueToLimit = implAgent ? implAgent === replacementAgent : unsure ? agents.includes(replacementAgent) : found?.agent === replacementAgent
  }
  writeFileAtomic(file, JSON.stringify({ repo: slug, pr, sameProviderDueToLimit }) + "\n")
}
