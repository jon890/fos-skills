// 이 PC 에서 PR 브랜치를 연 워크트리에 PR 에 없는 변경이 있는지 읽는다. 머지를 막을지는 core/merge-readiness.ts 의 local-work 조건이 정한다.
// 원격 브랜치에 base 를 합치는 상주 루프의 두 자리(최신화, 충돌 처리의 계약 머리 자동 합치기)는 localWorkHold 로 묻는다.
//
// 변경으로 보는 것: PR HEAD 에 없는 로컬 커밋(서로 갈라진 경우 포함), 추적하는 파일의 커밋하지 않은 변경.
// 변경이 아닌 것: 워크트리가 없거나 폴더가 사라짐, PR HEAD 가 로컬보다 앞서기만 함(큐가 base 를 합친 뒤), 추적하지 않는 파일.
// 그 브랜치를 rebase 중인 워크트리는 지금 HEAD 와 rebase 전 브랜치 끝의 커밋을 모두 본다.
// GitHub API 는 부르지 않는다. PR HEAD 커밋이 로컬에 없을 때만 git fetch 로 받는다.

import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs"
import { join, sep } from "node:path"
import { localWorkText } from "../../core/merge-readiness.ts"
import type { Fact, LocalWork } from "../../core/merge-readiness.ts"
import { loopCaller } from "../coordinator/main-guard-context.ts"
import { realPath } from "../fs.ts"
import { git, mainCheckout } from "../git.ts"
import { allLaunches } from "../launch/launched.ts"
import { oneLine } from "../output.ts"
import type { RunResult } from "../proc.ts"
import { APPROVAL_STATES, lookupWorkerTerminals } from "../worker/worker-terminal.ts"
import { branchWorktree } from "../worker/workers.ts"

// 막는 출력과 --allow-local 이 쓰는 상태 값의 글자 수
const STATE_CHARS = 12

const failed = (what: string, done: RunResult): { ok: false; error: string } => ({ ok: false, error: `${what}: ${oneLine(done.stderr) || `종료 코드 ${done.code}`}` })

// `git status --porcelain -z` 에서 추적하는 파일의 줄. 이름을 바꾼 줄 뒤에는 옛 경로가 따로 온다
function trackedChanges(stdout: string): { row: string; file: string }[] {
  const rows = stdout.split("\0")
  const found: { row: string; file: string }[] = []
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (!row || row.startsWith("?? ") || row.startsWith("!! ")) continue
    const renamed = /^(?:[RC].|.[RC]) /.test(row)
    found.push({ row: renamed ? `${row}\0${rows[++i] ?? ""}` : row, file: row.slice(3) })
  }
  return found
}

function contentOf(file: string): Buffer | string {
  try {
    const stat = lstatSync(file)
    return stat.isFile() ? readFileSync(file) : stat.isSymbolicLink() ? readlinkSync(file) : ""
  } catch (error) {
    // 지운 파일은 상태 줄에 이미 들어 있다
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""
    throw error
  }
}

// head 는 PR HEAD 다. fetch 는 그 커밋이 로컬에 없을 때 받는 함수다
export function readLocalWork(repo: string, branch: string, head: string, fetch: () => RunResult): Fact<LocalWork | null> {
  const listed = branchWorktree(repo, branch)
  if (!listed.ok) return { ok: false, error: `PR 브랜치의 로컬 워크트리를 확인하지 못했다: ${listed.error}` }
  const tree = listed.found
  if (!tree || !existsSync(tree.path)) return { ok: true, value: null }
  // worker 가 쓰는 색인을 잠그지 않는다
  const status = git(tree.path, ["status", "--porcelain", "-z"], { env: { GIT_OPTIONAL_LOCKS: "0" } })
  if (status.code !== 0) return failed(`로컬 워크트리의 변경을 읽지 못했다(${tree.path})`, status)
  const tips = [tree.head]
  if (tree.rebasing) {
    const tip = git(repo, ["rev-parse", "--verify", `refs/heads/${branch}`])
    if (tip.code !== 0) return failed("rebase 중인 브랜치의 커밋을 읽지 못했다", tip)
    tips.push(tip.stdout.trim())
  }
  let ahead = 0
  for (const tip of tips) {
    if (tip === head) continue
    const count = () => git(repo, ["rev-list", "--count", `${head}..${tip}`])
    let counted = count()
    if (counted.code !== 0) {
      const got = fetch()
      if (got.code !== 0) return failed("로컬 커밋과 비교할 PR HEAD 를 받지 못했다", got)
      counted = count()
    }
    const commits = Number(counted.stdout.trim() || Number.NaN)
    if (counted.code !== 0 || !Number.isInteger(commits)) return failed("로컬 커밋을 PR HEAD 와 비교하지 못했다", counted)
    ahead = Math.max(ahead, commits)
  }
  const changes = trackedChanges(status.stdout)
  if (ahead === 0 && changes.length === 0) return { ok: true, value: null }
  const hash = createHash("sha256").update(tips.join("\0"))
  try {
    for (const { row, file } of changes)
      hash.update(`\0${row}\0`).update(
        createHash("sha256")
          .update(contentOf(join(tree.path, file)))
          .digest(),
      )
  } catch (error) {
    return { ok: false, error: `로컬 워크트리의 바뀐 파일을 읽지 못했다: ${oneLine((error as Error).message)}` }
  }
  return { ok: true, value: { path: tree.path, state: hash.digest("hex").slice(0, STATE_CHARS), ahead, files: changes.length } }
}

// 원격 브랜치에 base 를 합치지 않을 이유. 합쳐도 되면 null 이다. 합치면 worker 의 다음 push 가 거절되므로, 상태를 읽지 못해도 합치지 않는다.
// head 가 낡아 방금 push 한 커밋을 로컬에만 있는 것으로 봐도 이유를 낸다. 부르는 쪽이 다음 실행에서 새 HEAD 로 다시 본다
export function localWorkHold(repo: string, branch: string, head: string): string | null {
  const work = readLocalWork(repo, branch, head, () => git(repo, ["fetch", "-q", "origin", head]))
  if (!work.ok) return work.error
  return work.value ? localWorkText(work.value) : null
}

// 로컬 변경을 넘기는 옵션(--allow-local)을 거절할 이유. 코디네이터와 사람만 쓴다. 쓸 수 있으면 null 이다.
// worker 인지는 띄우기 기록으로 먼저 보고, 기록에 없는 터미널은 Orca 에 묻는다. 확인하지 못하면 거절한다
export async function allowLocalProblem(repo: string): Promise<string | null> {
  if (loopCaller(repo) !== null) return "상주 루프는 --allow-local 을 쓸 수 없다"
  const worker = "worker 는 --allow-local 을 쓸 수 없다. 로컬 변경을 커밋해 push 하거나 되돌린다"
  const terminal = process.env.ORCA_TERMINAL_HANDLE || null
  const launches = allLaunches(repo)
  if (terminal) {
    if (launches.some((launch) => launch.terminal === terminal)) return worker
    const found = await lookupWorkerTerminals([terminal], { states: APPROVAL_STATES, deadline: Date.now() + 90_000 })
    if (!found.ok) return "부른 터미널이 worker 인지 확인하지 못해 --allow-local 을 쓰지 않는다. 잠시 뒤 다시 실행한다"
    return found.found.has(terminal) ? worker : null
  }
  const here = realPath(process.cwd())
  const main = mainCheckout(repo)
  const inside = launches.some((launch) => {
    const tree = realPath(launch.worktree)
    return tree !== main && (here === tree || here.startsWith(tree + sep))
  })
  return inside ? worker : null
}
