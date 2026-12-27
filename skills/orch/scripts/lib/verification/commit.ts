// 통과한 검증이 지금 HEAD 와 기준 브랜치에서도 유효한지 로컬 git 으로 판정한다(설계 docs/features/merge/verify-before-merge/design.md 의 "커밋과 기준 브랜치 판정").
// GitHub API 를 부르지 않는다. 부르는 쪽이 origin/<base> 와 PR HEAD 를 받아 둔다.
//
// V 는 검증한 커밋, H 는 지금 HEAD, B 는 origin/<base> 다. 하나라도 걸리면 다시 검증해야 한다.
//   1. V 가 H 의 조상이다
//   2. V 뒤의 커밋이 충돌 없는 base 병합이거나, 문서와 계획 폴더 삭제만 담았다
//   3. V 와 B 의 공통 조상 M 이 하나다. 여럿이면 판정하지 못한 것이다
//   4. M 부터 B 까지 바뀐 파일이 PR 이 고친 파일과 겹치지 않는다. 2번에서 허용하는 docs/ 아래의 문서와 그림은 겹쳐도 된다
//   5. B 와 H 를 합친 결과에서 문서가 아닌 파일은 모두 B 나 V 가운데 한쪽과 내용이 같다. 2번의 계획 폴더 삭제는 뺀다.
//      M 부터 V 까지 PR 이 고친 파일은 V 와 같아야 한다. B 와 같으면 PR 의 변경이 사라진 것이다
// 5번은 병합이 이름 변경을 따라가는 것을 막는다. 한쪽이 문서를 스킬 폴더로 옮기면 다른 쪽이 옛 경로에 한 수정이 스킬 지침에 들어간다.
// 이력의 모양을 따지지 않고 실제로 머지될 결과를 본다.
// PR 이 고친 파일은 M 부터 V 까지의 변경에 V 뒤 PR 커밋의 변경을 합친 것이다. H 의 diff 로 구하면 base 에 같은 변경이 먼저 들어왔을 때
// 그 파일이 빠져, base 를 합쳤는지에 따라 답이 달라진다.
//
// 저장소가 queue.verification_carry_over 를 켰으면(carry) 4번이나 5번의 파일 비교에 걸린 PR 을 한 번 더 본다(설계의 "앞 통과를 이어 쓰는 판정").
// 막던 파일은 4번과 5번에 걸린 파일을 합친 것이다. 아래를 모두 만족하면 이어 쓴다. CI 와 라벨은 core/merge-readiness.ts 의 verification 조건이 본다.
//   PR 이 고친 파일이 다시 검증할 경로에 없다
//   M..V 와 B..R(머지될 결과)이 바꾼 경로가 같고, 막던 파일마다 더하고 뺀 줄이 같다
//   막던 파일의 내용이 H 와 R 에서 같다. 다르면 기준 브랜치를 먼저 합친다. without_base_merge 를 켜면 현재 HEAD 의 CI 를 본다

import type { VerificationCarryOver } from "../../core/config-keys.ts"
import { readKeys } from "../../core/config-zone.ts"
import { MERGE_BASE_FIRST } from "../../core/merge-readiness.ts"
import type { CarriedCommit, Fact } from "../../core/merge-readiness.ts"
import { isDoc, splitGlobs } from "../../core/overlap.ts"
import { loadConfig } from "../config.ts"
import { baseMergesOnly, planIndexFolder } from "../pr/feature-evidence.ts"
import { git } from "../git.ts"
import { oneLine } from "../output.ts"

// carry 는 이어 쓰는 설정이다. 없거나 null 이면 겹친 파일이 있을 때 늘 다시 검증한다
export type CommitTarget = { repo: string; head: string; base: string; verified: string; carry?: VerificationCarryOver | null }

const DOCUMENT = /(?:^|\/)docs\/.+\.(?:md|mdx|txt|png|jpg|jpeg|gif|svg|webp|pdf)$/
// docs/ 밖에서는 queue.docs_glob 에 맞는 Markdown 만 문서로 본다. 숨은 폴더와 에이전트가 지침으로 읽는 폴더, 파일은 뺀다
const OUTSIDE_DOCUMENT = /\.md$/
const OUTSIDE_INSTRUCTIONS = /(?:^|\/)(?:\.[^/]+\/|(?:agents|commands|rules|prompts|instructions)\/|[^/]*instructions\.md$)/i
const INSTRUCTIONS = /(?:^|\/)(?:(?:skills|\.claude|\.agents|\.codex)\/|(?:agents(?:\.override)?|claude|gemini|skill|[^/]+\.local)\.md$)/i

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

// 대소문자가 다른 SKILL.md 도 같은 폴더의 지침으로 본다.
const skillFolder = (file: string): string | undefined => (/(?:^|\/)skill\.md$/i.test(file) ? file.slice(0, Math.max(0, file.lastIndexOf("/"))) : undefined)

function documentCheck(repo: string, refs: readonly string[]): (file: string, mergedPaths?: ReadonlySet<string>) => boolean {
  const docsGlobs = splitGlobs(readKeys(loadConfig(repo), "queue", ["docs_glob"]).docs_glob ?? "")
  const folders = new Map<string, boolean>()
  const hasSkill = (folder: string): boolean => {
    const known = folders.get(folder)
    if (known !== undefined) return known
    const found = refs.some((ref) =>
      // 저장소 루트 기준으로 읽고, ls-tree 가 내보낸 항목의 타입과 폴더가 맞는지 대조한다.
      read(repo, "--literal-pathspecs", "ls-tree", "--full-tree", "-z", ref, ...(folder ? ["--", `${folder}/`] : []))
        .split("\0")
        .some((entry) => /^\d+ blob [0-9a-f]+\t/.test(entry) && skillFolder(entry.slice(entry.indexOf("\t") + 1)) === folder),
    )
    folders.set(folder, found)
    return found
  }
  return (file, mergedPaths) => {
    if (INSTRUCTIONS.test(file)) return false
    if (!DOCUMENT.test(file) && (!OUTSIDE_DOCUMENT.test(file) || OUTSIDE_INSTRUCTIONS.test(file))) return false
    if (!file.startsWith("docs/") && !isDoc(file, docsGlobs)) return false
    const parts = file.split("/").slice(0, -1)
    const ancestors = ["", ...parts.map((_, i) => parts.slice(0, i + 1).join("/"))]
    // 작업 디렉터리의 상태와 관계없이, 비교하는 트리 중 어디서든 스킬에 속하면 검증한다.
    return !ancestors.some((folder) => hasSkill(folder) || mergedPaths?.has(folder))
  }
}

// 검증한 커밋에 있던 계획 폴더 가운데 HEAD 에서 통째로 없어진 것의 파일
function removedPlanFiles({ repo, head, verified }: CommitTarget): Set<string> {
  const folders = changed(repo, verified, head).flatMap((file) => (file.endsWith("/index.json") ? (planIndexFolder(repo, verified, file) ?? []) : []))
  return new Set(folders.filter((folder) => under(repo, head, folder).length === 0).flatMap((folder) => under(repo, verified, folder)))
}

// 한 경로의 바뀐 줄. 사용자의 색, 외부 diff, textconv 설정이 비교를 바꾸지 않게 한다
const patchOf = (repo: string, from: string, to: string, file: string): string =>
  read(repo, "--literal-pathspecs", "diff", "-U0", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", from, to, "--", file)

// 패치에서 더하고 뺀 줄과 파일의 생성, 삭제, 권한만 남긴다. 줄 번호와 내용 id 는 뺀다. 글로 비교할 수 없으면 null 이다.
// 머리는 첫 @@ 앞까지다. 그 뒤의 `--- `, `+++ ` 로 시작하는 줄은 내용이다(SQL 주석을 지운 줄)
function changeOf(patch: string): string | null {
  if (patch === "" || patch.includes("\ufffd")) return null
  const rows = patch.split("\n")
  const at = rows.findIndex((row) => row.startsWith("@@ "))
  const header = at < 0 ? rows : rows.slice(0, at)
  if (header.some((row) => row.startsWith("Binary files ") || row === "GIT binary patch")) return null
  const body = at < 0 ? [] : rows.slice(at).map((row) => (row.startsWith("@@ ") ? "@@" : row))
  return [...header.filter((row) => !/^(?:diff --git |index |--- |\+\+\+ )/.test(row)), ...body].join("\n")
}

// 두 패치가 같은 변경인가. 앞뒤 내용이 모두 같으면 글로 읽지 못하는 파일도 같다
function sameChange(before: string, after: string): boolean {
  if (before !== "" && before === after) return true
  const change = changeOf(before)
  return change !== null && change === changeOf(after)
}

const listed = (files: string[]): string => `${files.slice(0, 3).join(", ")}${files.length > 3 ? ` 외 ${files.length - 3}개` : ""}`

function judge(target: CommitTarget, fetchCommit: (sha: string) => void): string | CarriedCommit | null {
  const { repo, head, base, verified, carry } = target
  const baseRef = `refs/remotes/origin/${base}`
  const known = () => git(repo, ["cat-file", "-e", `${verified}^{commit}`]).code === 0
  if (!known()) fetchCommit(verified)
  const lost = "검증한 커밋이 지금 PR 이력에 없다"
  if (!known()) return lost
  const ancestor = git(repo, ["merge-base", "--is-ancestor", verified, head])
  if (ancestor.code === 1) return lost
  if (ancestor.code !== 0) throw new GitFailed(`git merge-base 실패: ${oneLine(ancestor.stderr) || `종료 코드 ${ancestor.code}`}`)

  // 기준 브랜치를 합치지 않을 때는 비교에 쓴 커밋을 고정하고, 큐가 머지 직전에 지금 기준 브랜치와 대조한다.
  const ref = carry?.withoutBaseMerge ? read(repo, "rev-parse", "--verify", `${baseRef}^{commit}`).trim() : baseRef
  const bases = lines(read(repo, "merge-base", "--all", verified, ref))
  if (bases.length !== 1) throw new GitFailed(`검증한 커밋과 ${base} 의 공통 조상이 ${bases.length}개다`)
  const document = documentCheck(repo, [...new Set([bases[0], verified, head, ref])])
  const removed = removedPlanFiles(target)
  if (verified !== head && !baseMergesOnly(repo, head, verified, base, null, (file) => document(file) || removed.has(file))) return "검증한 뒤 코드나 설정이 바뀌었거나 충돌을 푼 병합이 있다"
  // 부르는 쪽이 이 글 뒤에 검증을 요청하는 명령을 붙인다. 합치지 않고 요청하면 풀리지 않아 순서를 여기서 알린다
  const stale = (why: string, files: string[], refused = ""): string => `기준 브랜치 ${base} ${why}: ${listed(files)}. ${refused}${MERGE_BASE_FIRST}`
  const mine = new Set(changed(repo, bases[0], verified))
  for (const commit of lines(read(repo, "rev-list", "--no-merges", head, "--not", verified, ref))) for (const file of changed(repo, `${commit}^`, commit)) mine.add(file)
  const shared = changed(repo, bases[0], ref).filter((file) => mine.has(file))
  let overlap = shared.filter((file) => !document(file))
  if (overlap.length > 0 && !carry) return stale("가 PR 이 고친 파일을 바꿨다", overlap)

  const merged = git(repo, ["-c", "core.quotepath=false", "merge-tree", "--write-tree", "--name-only", "--no-messages", ref, head])
  const [tree = "", ...conflicted] = lines(merged.stdout)
  // 없는 커밋을 받아도 1 로 끝난다. 트리 id 가 없으면 충돌이 아니라 실패다
  if (merged.code > 1 || !/^[0-9a-f]{40,64}$/.test(tree)) throw new GitFailed(`git merge-tree 실패: ${oneLine(merged.stderr) || `종료 코드 ${merged.code}`}`)
  if (merged.code === 1) return stale("와 충돌하는 파일이 있다", conflicted)
  const unverified = new Set(changed(repo, verified, tree))
  // 병합이 폴더 이름 변경을 따라가면서 SKILL.md 를 새 위치에 놓을 수 있다.
  const mergedPaths = new Set([...unverified].map(skillFolder).filter((folder) => folder !== undefined))
  if (mergedPaths.size > 0) overlap = shared.filter((file) => !document(file, mergedPaths))
  const code = (files: string[]): string[] => files.filter((file) => !document(file, mergedPaths) && !removed.has(file))
  const own = new Set(code(changed(repo, bases[0], verified)))
  const mergedChanges = changed(repo, ref, tree)
  const landed = new Set(code(mergedChanges))
  const mixed = [...landed].filter((file) => unverified.has(file))
  // 결과가 B 와 같고 V 와 다른 PR 파일. base 에 먼저 들어온 변경을 합친 뒤 base 가 되돌리면 4번에도 mixed 에도 나오지 않는다
  const vanished = [...own].filter((file) => unverified.has(file) && !landed.has(file))
  if (overlap.length === 0 && mixed.length === 0 && vanished.length === 0) return null
  const again = (refused = ""): string => {
    if (overlap.length > 0) return stale("가 PR 이 고친 파일을 바꿨다", overlap, refused)
    return mixed.length > 0 ? stale("와 합치면 검증하지 않은 내용이 되는 파일이 있다", mixed, refused) : stale("와 합치면 PR 의 변경이 사라지는 파일이 있다", vanished, refused)
  }
  if (!carry) return again()

  const refuse = (why: string, files: string[]): string => again(`앞 통과를 이어 쓰지 못한다. ${why}: ${listed(files)}. `)
  // 기준 브랜치를 합치지 않을 때는 병합이 옮긴 경로도 확인한다.
  const pathsToGuard = carry.withoutBaseMerge ? new Set([...mine, ...mergedChanges]) : mine
  const guarded = [...pathsToGuard].filter((file) => carry.paths.some((path) => path.test(file)))
  if (guarded.length > 0) return refuse("다시 검증하도록 정한 경로를 고쳤다", guarded)
  const blocked = [...new Set([...overlap, ...mixed])]
  const moved = [...own].filter((file) => !landed.has(file)).concat([...landed].filter((file) => !own.has(file)))
  if (moved.length > 0) return refuse("합친 결과에서 PR 이 바꾸는 파일이 검증한 때와 다르다", moved)
  const differs = blocked.filter((file) => own.has(file) && !sameChange(patchOf(repo, bases[0], verified, file), patchOf(repo, ref, tree, file)))
  if (differs.length > 0) return refuse("PR 이 더하고 뺀 줄이 검증한 때와 다르거나 글로 비교할 수 없다", differs)
  const unmerged = new Set(changed(repo, head, tree))
  const needsBase = blocked.some((file) => unmerged.has(file))
  return { base, files: blocked, needsBase, ...(needsBase && carry.withoutBaseMerge ? { withoutBase: ref } : {}) }
}

// 값이 null 이면 통과가 유효하고, 글이면 다시 검증해야 하는 이유, 객체면 설정에 따라 이어 쓰는 통과다. git 이 실패하면 ok: false 다
export function judgeVerifiedCommit(target: CommitTarget, fetchCommit: (sha: string) => void): Fact<string | CarriedCommit | null> {
  try {
    return { ok: true, value: judge(target, fetchCommit) }
  } catch (error) {
    if (!(error instanceof GitFailed)) throw error
    return { ok: false, error: `독립 검증한 커밋을 판정하지 못했다: ${error.message}` }
  }
}
