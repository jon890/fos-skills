// 저장소가 묶기를 막는지 읽는다. 묶음은 사람의 승인 없이 머지 커밋으로 머지하므로, 승인을 요구하거나 머지 커밋을 막은 저장소에서는 시작하지 않는다
// (스펙 docs/features/merge/batch-merge/spec.md 의 DECISION8). 규칙을 하나라도 읽지 못하면 막힌 것으로 본다.
//
// 읽는 것은 셋이다. 저장소 설정(기본 브랜치, allow_merge_commit), 저장소 규칙(rules/branches/<base>), 옛 브랜치 보호(branches/<base>/protection).
// 브랜치 보호는 관리자 권한이 있어야 읽힌다. 보호하지 않는 브랜치면 묻지 않아 권한이 없어도 된다.
// 무료 플랜의 비공개 저장소는 두 규칙을 쓸 수 없어 GitHub 가 플랜을 올리라고 답한다. 읽지 못한 것이 아니라 규칙이 없는 것이다(rulesPlanLimited)

import { MERGE_COMMIT_BLOCKED, protectionBlocks, rulesetBlocks } from "../../core/batch.ts"
import { isObject } from "../../core/json.ts"
import { rulesPlanLimited } from "../github/gh-call.ts"
import { failureText, github } from "../github/port.ts"
import type { GhFailure, RepoRef } from "../github/types.ts"

// blocks 가 비면 묶을 수 있는 저장소다
export type BatchRepo = { ok: true; defaultBranch: string; blocks: string[] } | { ok: false; error: string }

const unread = (what: string, why: string): BatchRepo => ({ ok: false, error: `${what} 읽지 못했다: ${why}` })
const why = (failure: GhFailure): string => failureText(failure)

export function readBatchRepo(ref: RepoRef, cwd: string): BatchRepo {
  const read = { cwd, cache: false } as const
  const info = github().repos.rest(ref.host, `repos/${ref.slug}`, read, false)
  if (!info.ok) return unread("저장소 설정을", why(info.failure))
  const facts = info.value
  if (!isObject(facts) || typeof facts.default_branch !== "string" || !facts.default_branch || typeof facts.allow_merge_commit !== "boolean") {
    return unread("저장소 설정을", "기본 브랜치나 allow_merge_commit 이 응답에 없다")
  }
  const base = facts.default_branch
  const done = (more: string[]): BatchRepo => ({ ok: true, defaultBranch: base, blocks: [...new Set([...(facts.allow_merge_commit ? [] : [MERGE_COMMIT_BLOCKED]), ...more])] })

  const path = encodeURIComponent(base)
  const rules = github().repos.rest(ref.host, `repos/${ref.slug}/rules/branches/${path}?per_page=100`, read, true)
  if (!rules.ok) return rulesPlanLimited(rules.failure.stderr) ? done([]) : unread("저장소 규칙을", why(rules.failure))
  const ruled = Array.isArray(rules.value) ? rulesetBlocks(rules.value.flat()) : null
  if (ruled === null) return unread("저장소 규칙을", "응답의 꼴을 알 수 없다")

  const branch = github().repos.rest(ref.host, `repos/${ref.slug}/branches/${path}`, read, false)
  if (!branch.ok) return unread("브랜치 보호를", why(branch.failure))
  if (!isObject(branch.value) || typeof branch.value.protected !== "boolean") return unread("브랜치 보호를", "응답의 꼴을 알 수 없다")
  if (!branch.value.protected) return done(ruled)

  const protection = github().repos.rest(ref.host, `repos/${ref.slug}/branches/${path}/protection`, read, false)
  if (!protection.ok) {
    // 저장소 규칙만 걸린 브랜치도 protected 가 참일 수 있다. 이때는 권한이 있는 계정에 이 글로 답한다
    const none = protection.failure.stderr.includes("Branch not protected") || rulesPlanLimited(protection.failure.stderr)
    return none ? done(ruled) : unread("브랜치 보호를", `${why(protection.failure)}. 저장소 관리자 권한이 있는 계정이어야 읽을 수 있다`)
  }
  const blocks = protectionBlocks(protection.value)
  return blocks === null ? unread("브랜치 보호를", "응답의 꼴을 알 수 없다") : done([...ruled, ...blocks])
}
