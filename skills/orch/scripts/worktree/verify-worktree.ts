// 검증 하위 에이전트가 PR 전 브랜치 head 를 볼 워크트리를 만들고 지운다. 스펙: docs/features/repo/verify-worktree/spec.md.
// 자리와 기록은 lib/cleanup/verify-records.ts 머리 주석이 소유한다. 끊겨 남은 것의 자동 정리는 cleanup/steps/worktrees.ts 의 「기록한 검증 워크트리」 다.
//
// 사용법:
//     orch worktree verify-add --name <이름> --sha <커밋> [--repo DIR]
//         그 커밋에 detached 워크트리를 만들고 기록을 남긴다. 커밋은 주 checkout 에서 `<커밋>^{commit}` 으로 푼다(브랜치 이름도 받는다).
//         출력: `VERIFY-WORKTREE <경로> <40자리 SHA>` 와 의존성 설치 안내 한 줄. 기록을 쓰지 못하면 워크트리를 되돌리고 1 이다.
//         같은 커밋의 검증 워크트리가 있으면 겹쳤다는 것을 양쪽 기록에 적는다(lib/cleanup/verify-records.ts 의 noteOverlaps).
//         같은 이름의 기록이나 폴더가 있으면 `VERIFY-WORKTREE-EXISTS <경로>` 와 1 이다. 먼저 verify-remove 로 지운다
//     orch worktree verify-remove --name <이름> [--repo DIR]
//         워크트리를 `git worktree remove --force` 로 지우고 기록을 지운다. 검증이 만든 빌드 산출물과 설치한 의존성은 함께 지운다.
//         verify-add 의 기록이 없거나 기록의 경로가 다르면 `VERIFY-WORKTREE-UNRECORDED <경로>` 와 1 로 거부한다. worker 의 워크트리일 수 있다.
//         HEAD 가 기록한 커밋에서 움직였고 그 커밋이 원격 추적 브랜치에 없으면 잃지 않게 `VERIFY-WORKTREE-MOVED <경로> <HEAD>` 와 1 로 거부한다.
//         지우기 전에 원격을 한 번 받아 받은 브랜치만 근거로 쓴다(cleanup/steps/shared.ts 의 RemoteProof). 받지 못하면 같은 줄과 1 이다.
//         받는 동안 커밋이 생겼을 수 있어, 받았으면 HEAD 와 거쳐 간 커밋을 다시 읽는다.
//         원격이 없어도 잃을 커밋이 없으면(HEAD 가 그대로이고 거쳐 간 커밋이 로컬 브랜치에 있으면) 받지 않는다.
//         원격에 있으면 지운다. 다만 움직인 워크트리에 git 이 추적하는 파일의 변경이 있거나 그 변경을 읽지 못하면 같은 줄과 1 로 거부한다.
//         HEAD 가 거쳐 간 커밋(HEAD reflog)이 어느 브랜치에도 없거나, HEAD 나 reflog 를 읽지 못해도 같은 줄과 1 이다.
//         처음 만든 커밋은 보지 않는다. 진행 중인 rebase, git am, merge, cherry-pick, revert, bisect 가 커밋 안 된 변경을 담아 두었을 수 있어도 같은 줄과 1 이다
//         (cleanup/remove-worktree.ts 의 stoppedWork). 안에 다른 워크트리가 있으면 `VERIFY-WORKTREE-INNER <경로> <안쪽 경로>` 와 1 로 거부한다.
//         지우기 전에 같은 커밋의 다른 검증 워크트리에 겹쳤다는 것을 적는다. 적지 못하면 `VERIFY-WORKTREE-UNMARKED <경로>` 와 1 로 거부한다.
//         출력: `VERIFY-WORKTREE-REMOVED <경로>`. 워크트리가 이미 없으면 등록을 prune 하고 기록을 지운 뒤 `VERIFY-WORKTREE-ABSENT <경로>` 다
//
// 종료 코드: 0 성공, 1 만들거나 지우지 못함, 2 사용법 오류

import { existsSync } from "node:fs"
import { parseArgs } from "node:util"
import { stoppedWork } from "../cleanup/remove-worktree.ts"
import { RemoteProof } from "../cleanup/steps/shared.ts"
import { expandArgs } from "../lib/args.ts"
import { real, realPath } from "../lib/fs.ts"
import { git, mainCheckout, repoArgProblem } from "../lib/git.ts"
import type { VerifyHead } from "../lib/cleanup/verify-records.ts"
import {
  dropVerifyRecord,
  innerWorktree,
  listedWorktrees,
  lostCommit,
  noteOverlaps,
  readVerifyRecord,
  sessionId,
  trackedChanges,
  verifyHead,
  verifyName,
  verifyPath,
  writeVerifyRecord,
} from "../lib/cleanup/verify-records.ts"
import { renderHelp } from "../lib/help/format.ts"
import { next, VERIFY_ADD, VERIFY_REMOVE, WORKTREE_NEXT } from "../lib/help/tools.ts"

const USAGE = `사용: orch worktree verify-add --name <이름> --sha <커밋> [--repo DIR]
      orch worktree verify-remove --name <이름> [--repo DIR]`

const OPTIONS = {
  name: { type: "string" },
  sha: { type: "string" },
  repo: { type: "string" },
  help: { type: "boolean" },
} as const

class Usage extends Error {}

// HEAD 가 겹친 검증 워크트리를 기록에 적는다. 워크트리 목록을 읽지 못하거나 적지 못하면 false 다
function noted(repo: string): boolean {
  const listed = listedWorktrees(repo)
  return listed !== null && noteOverlaps(repo, listed, true).saved
}

function unmarked(path: string): number {
  console.log(`VERIFY-WORKTREE-UNMARKED ${path}`)
  process.stderr.write("verify-worktree: 같은 커밋의 다른 검증 워크트리와 겹쳤다는 것을 적지 못해 지우지 않는다. 기록 폴더에 쓸 수 있는지 보고 다시 돌린다\n")
  return 1
}

function add(repo: string, name: string, sha: string | undefined): number {
  if (!sha) throw new Usage("--sha 가 필요하다")
  const path = verifyPath(repo, name)
  if (readVerifyRecord(repo, name) || existsSync(path)) {
    console.log(`VERIFY-WORKTREE-EXISTS ${path}`)
    process.stderr.write(`verify-worktree: 같은 이름이 이미 있다. 쓰지 않는 것이면 orch worktree verify-remove --name ${name} 로 지운다\n`)
    return 1
  }
  const commit = git(repo, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`])
  if (commit.code !== 0) {
    process.stderr.write(`verify-worktree: 커밋을 찾지 못했다: ${sha}. 먼저 git fetch 한다\n`)
    return 1
  }
  const full = commit.stdout.trim()
  const made = git(repo, ["worktree", "add", "--detach", path, full])
  if (made.code !== 0) {
    process.stderr.write(`${next(`verify-worktree: 워크트리를 만들지 못했다: ${made.stderr.trim()}`, WORKTREE_NEXT)}\n`)
    return 1
  }
  try {
    writeVerifyRecord(repo, { name, path, sha: full, at: new Date().toISOString(), session: sessionId() })
    if (!noted(repo)) throw new Error("같은 커밋의 다른 검증 워크트리와 겹쳤는지 적지 못했다")
  } catch (e) {
    // 기록 없는 워크트리는 정리가 지우지 않아 남는다. 만든 것을 되돌린다
    git(repo, ["worktree", "remove", "--force", path])
    dropVerifyRecord(repo, name)
    process.stderr.write(`verify-worktree: 기록을 쓰지 못해 워크트리를 되돌렸다: ${(e as Error).message}\n`)
    return 1
  }
  console.log(`VERIFY-WORKTREE ${path} ${full}`)
  console.log(
    `의존성은 이 워크트리 안에서 lockfile 로 설치한다(예: cd ${path} && npm ci). 작성자 워크트리의 node_modules 를 링크하거나 빌려 쓰지 않는다. 끝나면 orch worktree verify-remove --name ${name} 로 지운다`,
  )
  return 0
}

function remove(repo: string, name: string): number {
  const record = readVerifyRecord(repo, name)
  // 기록이 있으면 기록의 경로를 지운다. 접두사 규칙을 바꾸기 전에 verify-verify-<이름> 으로 만든 워크트리도 찾게 한다
  const path = record?.path ?? verifyPath(repo, name)
  if (!existsSync(path)) {
    if (record && !noted(repo)) return unmarked(path)
    git(repo, ["worktree", "prune"])
    dropVerifyRecord(repo, name)
    console.log(`VERIFY-WORKTREE-ABSENT ${path}`)
    return 0
  }
  if (!record || record.path !== realPath(path)) {
    console.log(next(`VERIFY-WORKTREE-UNRECORDED ${path}`, WORKTREE_NEXT))
    process.stderr.write(`verify-worktree: verify-add 의 기록이 없는 워크트리라 지우지 않는다. worker 나 다른 하위 에이전트가 쓰는 것일 수 있다\n`)
    return 1
  }
  const proof = new RemoteProof(repo)
  // 원격이 없어도 잃을 것이 없으면 받지 않는다. 받아야 알 수 있으면 받은 ref 만 근거로 쓴다
  const check = (head: VerifyHead | null) => (head && lostCommit(path, record, head, []) ? proof.lost((refs) => lostCommit(path, record, head, refs)) : null)
  let head = verifyHead(path, record)
  let missing = check(head)
  // 원격을 받는 동안(원격마다 최대 2분) 커밋이 생겼을 수 있다. 받았으면 HEAD 부터 다시 본다. 원격마다 한 번만 받으므로 곧 끝난다
  for (let seen = 0; head && !missing && proof.fetches !== seen;) {
    seen = proof.fetches
    head = verifyHead(path, record)
    missing = check(head)
  }
  const lost = missing && (missing.left ?? head!.sha)
  // 멈춘 동안 git status 가 깨끗할 수 있어 HEAD 가 움직이지 않았어도 본다. 추적 변경은 HEAD 가 움직였을 때만 본다
  const stopped = stoppedWork(path)
  const changes = head?.moved ? trackedChanges(path) : null
  const unread = changes?.kind === "unread" ? changes.line : null
  if (!head || lost || stopped || changes?.kind === "dirty" || unread) {
    console.log(`VERIFY-WORKTREE-MOVED ${path} ${head?.sha ?? ""}`)
    const why = !head
      ? "HEAD 나 HEAD 를 옮긴 기록(reflog)을 읽지 못했다"
      : missing?.why
        ? `커밋 ${lost} 이 원격에 있는지 확인하지 못했다(${missing.why}). \`git -C ${repo} fetch\` 가 되는지 보고 다시 실행한다`
        : lost
          ? lost === head.sha
            ? `HEAD 가 만든 커밋 ${record.sha} 에서 원격에 없는 커밋으로 움직였다`
            : `HEAD 가 거쳐 간 커밋 ${lost} 이 어느 브랜치에도 없다`
          : stopped
            ? // 끝내면 담아 둔 변경이 작업 폴더로 돌아오고 HEAD 는 만든 커밋이라, 다음 실행은 그 변경을 산출물로 보고 지운다
              `${stopped}. 끝낸 뒤 돌아온 변경은 다음 실행이 지우므로 남길 것은 먼저 커밋해 push 하거나 옮긴다`
            : unread
              ? `HEAD 가 만든 커밋 ${record.sha} 에서 움직였고 git 이 추적하는 파일의 변경을 읽지 못했다 (${unread})`
              : `HEAD 가 만든 커밋 ${record.sha} 에서 움직였고 git 이 추적하는 파일에 변경이 있다`
    process.stderr.write(`verify-worktree: ${why}. 남길 것이 없으면 git worktree remove --force ${path} 로 직접 지운다\n`)
    return 1
  }
  const listed = listedWorktrees(repo)
  const inner = listed && innerWorktree(listed, path)
  if (!listed || inner) {
    console.log(`VERIFY-WORKTREE-INNER ${path} ${inner ?? ""}`)
    process.stderr.write(`verify-worktree: ${inner ? `안에 다른 워크트리가 있다: ${inner}. 그것을 먼저 정리한다` : "워크트리 목록을 읽지 못했다"}\n`)
    return 1
  }
  if (!noted(repo)) return unmarked(path)
  const done = git(repo, ["worktree", "remove", "--force", path])
  if (done.code !== 0) {
    process.stderr.write(`${next(`verify-worktree: 워크트리를 지우지 못했다: ${done.stderr.trim()}`, WORKTREE_NEXT)}\n`)
    return 1
  }
  dropVerifyRecord(repo, name)
  console.log(`VERIFY-WORKTREE-REMOVED ${path}`)
  return 0
}

export function main(argv: string[]): number {
  let parsed
  try {
    parsed = parseArgs({ args: expandArgs(argv, OPTIONS), options: OPTIONS, allowPositionals: true })
  } catch (e) {
    process.stderr.write(`verify-worktree: ${(e as Error).message}\n${USAGE}\n다음: orch worktree verify-add --help 로 옵션을 확인한다\n`)
    return 2
  }
  const { values, positionals } = parsed
  if (values.help) {
    const doc = { add: VERIFY_ADD, remove: VERIFY_REMOVE }[positionals[0] ?? ""]
    console.log(doc ? renderHelp(doc) : USAGE)
    return 0
  }
  const repoArg = values.repo ?? "."
  const problem = repoArgProblem(repoArg)
  if (problem) {
    process.stderr.write(`verify-worktree: ${problem}\n`)
    return 2
  }
  const repo = mainCheckout(real(repoArg))
  const [verb, ...rest] = positionals
  try {
    if (rest.length) throw new Usage(`모르는 인자: ${rest.join(" ")}`)
    const name = values.name ?? ""
    const bad = verifyName(name)
    if (bad) throw new Usage(bad)
    if (verb === "add") return add(repo, name, values.sha)
    if (verb === "remove") return remove(repo, name)
    throw new Usage(`모르는 동작: ${verb ?? "(없음)"}`)
  } catch (e) {
    if (!(e instanceof Usage)) throw e
    process.stderr.write(`verify-worktree: ${e.message}\n${USAGE}\n다음: orch worktree verify-add --help 로 옵션을 확인한다\n`)
    return 2
  }
}

// 직접 실행할 때만 돈다. 테스트는 main 을 함수로 부른다
if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (e) {
    process.stderr.write(`verify-worktree: ${(e as Error).message}\n`)
    process.exitCode = 1
  }
}
