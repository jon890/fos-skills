// 주 checkout 의 기준 브랜치를 origin/<기준> 으로 fast-forward 할지 정하고 맞춘다.
// cleanup-sweep(정리 첫 단계)과 머지 큐(after-queue 를 내기 직전)가 같이 쓴다. 각자 결과를 제 말로 남긴다.
// git 은 인자로 받는다. 테스트가 메모리 가짜로 판단만 본다.
//
// 결과:
//   other-branch  주 checkout 이 기준 브랜치가 아니다(분리된 HEAD 포함). 건드리지 않는다
//   no-ref        HEAD 나 origin/<기준> 을 읽지 못했다
//   current       이미 origin/<기준> 과 같다
//   ahead         origin/<기준> 이 HEAD 의 조상이다. 로컬에만 있는 커밋이 있지만 원격의 변경은 이미 들어 있다
//   diverged      서로 조상이 아니다. 로컬에만 있는 커밋이 있어 fast-forward 할 수 없다
//   would-update  fast-forward 할 수 있다(apply 가 아닐 때)
//   updated       `git merge --ff-only` 로 맞췄다
//   failed        `git merge --ff-only` 가 실패했다. 작업 중인 변경이 받을 파일과 겹치면 git 이 거절한다. 겹치지 않는 변경은 그대로 둔 채 맞춘다

export type GitRun = (args: string[]) => { code: number; out: string; err: string }

export type FollowBase =
  | { kind: "other-branch"; current: string }
  | { kind: "no-ref" }
  | { kind: "current" }
  | { kind: "ahead" | "diverged" | "would-update" | "updated"; range: string }
  | { kind: "failed"; range: string; error: string }

export function followBase(git: GitRun, base: string, apply: boolean): FollowBase {
  const current = git(["branch", "--show-current"]).out.trim()
  if (current !== base) return { kind: "other-branch", current }
  const head = git(["rev-parse", "HEAD"])
  const remote = git(["rev-parse", "--verify", "-q", `refs/remotes/origin/${base}`])
  const headSha = head.out.trim()
  const remoteSha = remote.out.trim()
  if (head.code || remote.code || !headSha || !remoteSha) return { kind: "no-ref" }
  if (headSha === remoteSha) return { kind: "current" }
  const range = `${headSha.slice(0, 8)}..${remoteSha.slice(0, 8)}`
  if (git(["merge-base", "--is-ancestor", headSha, remoteSha]).code !== 0) {
    return { kind: git(["merge-base", "--is-ancestor", remoteSha, headSha]).code === 0 ? "ahead" : "diverged", range }
  }
  if (!apply) return { kind: "would-update", range }
  const done = git(["merge", "--ff-only", "-q", `origin/${base}`])
  return done.code === 0 ? { kind: "updated", range } : { kind: "failed", range, error: done.err.trim() || done.out.trim() || `git 종료 코드 ${done.code}` }
}
