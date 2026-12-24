// 머지한 HEAD 뒤에 그 브랜치로 올라온 커밋을 받아 둔 Git 객체로만 찾는다. GitHub 호출과 fetch 는 하지 않는다.
// 클라우드 세션은 PR 이 머지된 것을 모른 채 같은 브랜치에 고침을 더 올릴 수 있다. 그 커밋은 어느 PR 에도 들어가지 않는다.
// 근거와 확인하는 기간은 docs/features/merge/unread-commits/design.md 에 있다.

import { oneLine } from "../output.ts"
import { git } from "../git.ts"

export type LateCommits = { ok: true; commits: string[] } | { ok: false; error: string }

// 알림에 제목까지 적는 커밋의 수와 한 줄의 길이
const LISTED = 5
const ROW_MAX = 80

// tip 에 있고 머지한 HEAD 와 bases(기준 브랜치의 ref)에 없는 커밋을 `<짧은 번호> <제목>` 으로 새것부터 낸다.
// 머지한 HEAD 와 비교하므로 스쿼시로 머지해 기준 브랜치에 원래 커밋이 없어도 이미 머지한 커밋을 새 커밋으로 세지 않는다.
// 머지한 뒤 rebase 해 다시 push 한 커밋은 번호가 달라도 바꾼 내용이 같으면 뺀다(git cherry). 병합 커밋은 세지 않는다
export function lateCommits(repo: string, merged: string, tip: string, bases: string[]): LateCommits {
  if (merged === tip) return { ok: true, commits: [] }
  const cherry = git(repo, ["cherry", merged, tip])
  if (cherry.code !== 0) return { ok: false, error: oneLine(cherry.stderr) || `git cherry 종료 코드 ${cherry.code}` }
  const fresh = new Set(cherry.stdout.split("\n").flatMap((line) => (line.startsWith("+ ") ? [line.slice(2).trim()] : [])))
  if (fresh.size === 0) return { ok: true, commits: [] }
  const log = git(repo, ["log", "--format=%H %h %s", tip, "--not", merged, ...bases])
  if (log.code !== 0) return { ok: false, error: oneLine(log.stderr) || `git log 종료 코드 ${log.code}` }
  const rows = log.stdout.split("\n").filter((line) => fresh.has(line.split(" ")[0]))
  return { ok: true, commits: rows.map((line) => line.slice(line.indexOf(" ") + 1)) }
}

// 알림과 큐 출력에 쓰는 글
export function lateText(commits: string[]): string {
  const shown = commits.slice(0, LISTED).map((row) => row.slice(0, ROW_MAX))
  return `커밋 ${commits.length}개(${shown.join(", ")}${commits.length > LISTED ? ` 외 ${commits.length - LISTED}개` : ""})`
}
