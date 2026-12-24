// 맥에서 이미 도는 일을 클라우드에서 또 시작하지 않게 막는다. 맥의 띄우기는 make-worktree 가 같은 브랜치를 거절하지만 클라우드 시작은 그것을 거치지 않는다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「고르는 지점」.
// 목록이나 브랜치를 읽지 못하면 없는 것으로 보지 않는다. 부르는 쪽이 unknown 을 보고 시작을 미룬다.
import { realPath } from "../fs.ts"
import { git, remoteBranch } from "../git.ts"

export type MacWork = { found: string } | { unknown: string } | null

function localBranch(repo: string, branch: string): MacWork {
  const ref = `refs/heads/${branch}`
  const listed = git(repo, ["for-each-ref", "--format=%(refname)", ref])
  if (listed.code !== 0) return { unknown: "로컬 브랜치를 읽지 못했다" }
  // 같은 이름을 폴더로 쓰는 다른 브랜치(feat/a/b)도 나온다
  return listed.stdout.split("\n").includes(ref) ? { found: `로컬 브랜치 ${branch} 가 이미 있다. 맥에서 시작한 일일 수 있다` } : null
}

// 네트워크 없이 볼 수 있는 것. live 는 살아 있는 worker 의 지시서 목록을 읽는다(실패하면 null). 조회가 여러 번이라 브랜치에서 막히지 않았을 때만 부른다
export function macWork(repo: string, spec: string, branch: string, live: () => Set<string> | null): MacWork {
  const local = localBranch(repo, branch)
  if (local) return local
  const specs = live()
  if (specs === null) return { unknown: "살아 있는 worker 의 지시서 목록을 읽지 못했다" }
  return specs.has(realPath(spec)) ? { found: "같은 지시서의 worker 가 맥에서 돌고 있다" } : null
}

export function remoteWork(repo: string, branch: string): MacWork {
  const exists = remoteBranch(repo, branch)
  if (exists === null) return { unknown: `원격에 브랜치 ${branch} 가 있는지 읽지 못했다` }
  return exists ? { found: `원격 브랜치 origin/${branch} 가 이미 있다. 이어서 하려면 대기 항목을 빼고 --resume-remote 로 맥에 띄운다` } : null
}
