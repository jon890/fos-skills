// 통과한 검증이 지금 HEAD 와 기준 브랜치에서도 유효한지 로컬 git 으로 판정한다(설계 docs/features/merge/verify-before-merge/design.md 의 "커밋과 기준 브랜치 판정").
// GitHub API 를 부르지 않는다. 부르는 쪽이 origin/<base> 와 PR HEAD 를 받아 둔다.
//
// V 는 검증한 커밋, H 는 지금 HEAD, B 는 origin/<base> 다. 하나라도 걸리면 다시 검증해야 한다.
//   1. V 가 H 의 조상이다
//   2. V 뒤의 커밋이 충돌 없는 base 병합이거나, 문서와 계획 폴더 삭제만 담았다
//   3. V 와 B 의 공통 조상 M 이 하나다. 여럿이면 판정하지 못한 것이다
//   4. M 부터 B 까지 바뀐 파일이 PR 이 고친 파일과 겹치지 않는다. 2번에서 허용하는 docs/ 아래의 문서와 그림은 겹쳐도 된다
//   5. B 와 H 를 합친 결과에서 문서가 아닌 파일은 모두 B 나 V 가운데 한쪽과 내용이 같다. 2번의 계획 폴더 삭제는 뺀다
// 5번은 병합이 이름 변경을 따라가는 것을 막는다. 한쪽이 문서를 스킬 폴더로 옮기면 다른 쪽이 옛 경로에 한 수정이 스킬 지침에 들어간다.
// 이력의 모양을 따지지 않고 실제로 머지될 결과를 본다.
// PR 이 고친 파일은 M 부터 V 까지의 변경에 V 뒤 PR 커밋의 변경을 합친 것이다. H 의 diff 로 구하면 base 에 같은 변경이 먼저 들어왔을 때
// 그 파일이 빠져, base 를 합쳤는지에 따라 답이 달라진다.

import type { Fact } from "../../core/merge-readiness.ts"
import { baseMergesOnly, planIndexFolder } from "../pr/feature-evidence.ts"
import { git } from "../git.ts"
import { oneLine } from "../output.ts"

export type CommitTarget = { repo: string; head: string; base: string; verified: string }

const DOCUMENT = /^docs\/.+\.(?:md|mdx|txt|png|jpg|jpeg|gif|svg|webp|pdf)$/

class GitFailed extends Error {}

function read(repo: string, ...args: string[]): string {
  const done = git(repo, args)
  if (done.code !== 0) throw new GitFailed(`git ${args.find((arg) => /^[a-z]/.test(arg)) ?? ""} 실패: ${oneLine(done.stderr) || `종료 코드 ${done.code}`}`)
  return done.stdout
}

const lines = (text: string): string[] => text.split("\n").filter(Boolean)
// 이름을 바꾼 파일은 옛 경로와 새 경로가 모두 나온다
const changed = (repo: string, from: string, to: string): string[] => read(repo, "diff", "--no-renames", "-z", "--name-only", from, to).split("\0").filter(Boolean)
const under = (repo: string, commit: string, folder: string): string[] => lines(read(repo, "-c", "core.quotepath=false", "ls-tree", "-r", "--name-only", commit, "--", folder))

// 검증한 커밋에 있던 계획 폴더 가운데 HEAD 에서 통째로 없어진 것의 파일
function removedPlanFiles({ repo, head, verified }: CommitTarget): Set<string> {
  const folders = changed(repo, verified, head).flatMap((file) => (file.endsWith("/index.json") ? (planIndexFolder(repo, verified, file) ?? []) : []))
  return new Set(folders.filter((folder) => under(repo, head, folder).length === 0).flatMap((folder) => under(repo, verified, folder)))
}

function judge(target: CommitTarget, fetchCommit: (sha: string) => void): string | null {
  const { repo, head, base, verified } = target
  const ref = `refs/remotes/origin/${base}`
  const known = () => git(repo, ["cat-file", "-e", `${verified}^{commit}`]).code === 0
  if (!known()) fetchCommit(verified)
  const lost = "검증한 커밋이 지금 PR 이력에 없다"
  if (!known()) return lost
  const ancestor = git(repo, ["merge-base", "--is-ancestor", verified, head])
  if (ancestor.code === 1) return lost
  if (ancestor.code !== 0) throw new GitFailed(`git merge-base 실패: ${oneLine(ancestor.stderr) || `종료 코드 ${ancestor.code}`}`)

  const removed = removedPlanFiles(target)
  if (verified !== head && !baseMergesOnly(repo, head, verified, base, null, (file) => DOCUMENT.test(file) || removed.has(file))) return "검증한 뒤 코드나 설정이 바뀌었거나 충돌을 푼 병합이 있다"

  const bases = lines(read(repo, "merge-base", "--all", verified, ref))
  if (bases.length !== 1) throw new GitFailed(`검증한 커밋과 ${base} 의 공통 조상이 ${bases.length}개다`)
  // 부르는 쪽이 이 글 뒤에 검증을 요청하는 명령을 붙인다. 합치지 않고 요청하면 풀리지 않아 순서를 여기서 알린다
  const stale = (why: string, files: string[]): string =>
    `기준 브랜치 ${base} ${why}: ${files.slice(0, 3).join(", ")}${files.length > 3 ? ` 외 ${files.length - 3}개` : ""}. 같은 커밋을 다시 검증해도 풀리지 않는다. 기준 브랜치를 합친 커밋으로 검증해야 풀리므로, 최신 기준 브랜치를 합친다`
  const mine = new Set(changed(repo, bases[0], verified))
  for (const commit of lines(read(repo, "rev-list", "--no-merges", head, "--not", verified, ref))) for (const file of changed(repo, `${commit}^`, commit)) mine.add(file)
  const overlap = changed(repo, bases[0], ref).filter((file) => mine.has(file) && !DOCUMENT.test(file))
  if (overlap.length > 0) return stale("가 PR 이 고친 파일을 바꿨다", overlap)

  const merged = git(repo, ["-c", "core.quotepath=false", "merge-tree", "--write-tree", "--name-only", "--no-messages", ref, head])
  const [tree = "", ...conflicted] = lines(merged.stdout)
  // 없는 커밋을 받아도 1 로 끝난다. 트리 id 가 없으면 충돌이 아니라 실패다
  if (merged.code > 1 || !/^[0-9a-f]{40,64}$/.test(tree)) throw new GitFailed(`git merge-tree 실패: ${oneLine(merged.stderr) || `종료 코드 ${merged.code}`}`)
  if (merged.code === 1) return stale("와 충돌하는 파일이 있다", conflicted)
  const unverified = new Set(changed(repo, verified, tree))
  const mixed = changed(repo, ref, tree).filter((file) => unverified.has(file) && !DOCUMENT.test(file) && !removed.has(file))
  return mixed.length > 0 ? stale("와 합치면 검증하지 않은 내용이 되는 파일이 있다", mixed) : null
}

// 값이 null 이면 통과가 유효하고, 글이면 다시 검증해야 하는 이유다. git 이 실패하면 ok: false 다
export function judgeVerifiedCommit(target: CommitTarget, fetchCommit: (sha: string) => void): Fact<string | null> {
  try {
    return { ok: true, value: judge(target, fetchCommit) }
  } catch (error) {
    if (!(error instanceof GitFailed)) throw error
    return { ok: false, error: `독립 검증한 커밋을 판정하지 못했다: ${error.message}` }
  }
}
