// 통과한 검증이 지금 HEAD 와 기준 브랜치에서도 유효한지 로컬 git 으로 판정한다(설계 docs/features/merge/verify-before-merge/design.md 의 "커밋과 기준 브랜치 판정").
// GitHub API 를 직접 부르지 않는다. 부르는 쪽이 origin/<base> 와 PR HEAD 를 받아 두고, 봇만 바꾼 겹침을 볼 때 쓸 조회(landed)를 넘긴다.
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
//   PR 이 고친 파일이 다시 검증할 경로에 없다. bot_overlap 을 적었고 겹친 파일을 기준 브랜치에서 바꾼 것이 정한 봇뿐이면 있어도 된다(botOverlapProblem)
//   M..V 와 B..R(머지될 결과)이 바꾼 경로가 같고, 막던 파일마다 더하고 뺀 줄이 같다
//   막던 파일의 내용이 H 와 R 에서 같다. 다르면 기준 브랜치를 먼저 합친다. without_base_merge 를 켜면 현재 HEAD 의 CI 를 본다
// 기준 브랜치가 SKILL.md 앞머리의 version 값만 바꾼 파일은 막던 파일에서 뺀다(설계의 "버전 번호만 바뀐 겹침"). 막던 파일이 그것뿐이면 경로와 라벨을 보지 않고
// 이어 쓴다. 누가 바꿨는지는 보지 않는다. 커밋의 이름과 메일은 누구나 적을 수 있어 M, B, V, R 의 내용만 비교한다

import type { VerificationCarryOver } from "../../core/config-keys.ts"
import { readKeys } from "../../core/config-zone.ts"
import { MERGE_BASE_FIRST } from "../../core/merge-readiness.ts"
import type { CarriedCommit, Fact } from "../../core/merge-readiness.ts"
import { isDoc, splitGlobs } from "../../core/overlap.ts"
import { loadConfig } from "../config.ts"
import { baseMergesOnly, planIndexFolder } from "../pr/feature-evidence.ts"
import { git } from "../git.ts"
import { oneLine } from "../output.ts"
import { notByBot } from "./landed.ts"
import type { LandedCommit } from "./landed-commits.schema.ts"

// carry 는 이어 쓰는 설정이다. 없거나 null 이면 겹친 파일이 있을 때 늘 다시 검증한다
// landed 는 기준 브랜치의 커밋을 넣은 PR 을 GitHub 에서 읽는다. 없으면 봇만 바꾼 겹침을 확인하지 못한 것으로 본다
export type CommitTarget = { repo: string; head: string; base: string; verified: string; carry?: VerificationCarryOver | null; landed?: (sha: string) => Fact<LandedCommit> }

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

// SKILL.md 앞머리에 있는 version 줄과 그 줄 번호. 맨 위 단계의 키이거나 metadata 바로 아래의 키만 본다. 모르는 꼴이면 null 이고 다시 검증한다.
// YAML 을 해석하지 않고 아는 꼴만 받는다. 설명 글 안의 `version:` 이나 겹친 키를 실제 버전으로 보면 검증하지 않은 글이 지나간다
//   version 꼴의 줄이 앞머리에 하나뿐이다
//   첫 줄이 맨 위 단계의 키다. 맨 위 단계의 줄과 metadata 아래의 줄이 모두 `키: 값` 이고, 따옴표와 대괄호를 그 줄에서 닫는다. metadata 아래에 더 깊은 줄이 없다.
//   값이 빈 키는 version 의 부모인 metadata 뿐이다. 다른 키는 다음 줄에서 연 따옴표가 맨 왼쪽 줄까지 이어질 수 있다
const VERSION = /\d+\.\d+\.\d+/
const VERSION_LINE = /^( *)version: *(["']?)\d+\.\d+\.\d+\2$/
const VERSION_LIKE = /\bversion["']?\s*:/i
const KEY_LINE = /^ *[\w-]+: +(?:[^\s"'[\]{}&*!?|>%@`#].*|"[^"\\]*"|'[^']*'|\[[^[\]{}"']*\]|[|>][+-]?)$/

function versionLine(text: string): { row: string; number: number } | null {
  const rows = text.split("\n")
  const end = rows.indexOf("---", 1)
  if (rows[0] !== "---" || end < 0) return null
  const head = rows.slice(1, end)
  const isTop = (row: string): boolean => /^\S/.test(row)
  const at = head.findIndex((row) => VERSION_LINE.test(row))
  if (at < 0 || !isTop(head[0]) || head.filter((row) => VERSION_LIKE.test(row)).length !== 1 || head.some((row) => isTop(row) && row !== "metadata:" && !KEY_LINE.test(row))) return null
  const found = { row: head[at], number: at + 2 }
  // 다음 줄이 들여 쓴 글이면 값이 거기까지 이어진다. 값이 빈 metadata 는 version 의 부모일 때만 받는다
  if (isTop(head[at])) return !head.includes("metadata:") && (at + 1 === head.length || isTop(head[at + 1])) ? found : null
  const parent = head.slice(0, at).findLastIndex(isTop)
  if (head[parent] !== "metadata:" || head.filter((row) => row.startsWith("metadata:")).length !== 1) return null
  const next = head.findIndex((row, i) => i > at && isTop(row))
  const indentOf = (row: string): number => row.length - row.trimStart().length
  const siblings = head.slice(parent + 1, next < 0 ? head.length : next)
  return siblings.every((row) => KEY_LINE.test(row) && indentOf(row) === indentOf(head[at])) ? found : null
}

// 두 커밋(to 는 트리도 된다) 사이에 앞머리의 version 값만 바뀌었으면 옛 줄과 새 줄, 아니면 null 이다
function versionMove(top: string, from: string, to: string, file: string): string | null {
  const shown = git(top, ["show", `${from}:${file}`])
  const before = shown.code === 0 ? versionLine(shown.stdout) : null
  if (before === null) return null
  const patch = patchOf(top, from, to, file)
  // 권한이 바뀌었거나 덩어리가 여럿이면 이 꼴이 아니다. 줄 번호를 보는 것은 본문에 같은 글이 있을 수 있어서다
  const [, removed, added] = /^@@\n-(.*)\n\+(.*)\n$/.exec(changeOf(patch) ?? "") ?? []
  if (removed !== before.row || !new RegExp(`^@@ -${before.number} \\+${before.number} @@`, "m").test(patch)) return null
  return VERSION_LINE.test(added) && added.replace(VERSION, "") === removed.replace(VERSION, "") ? `${removed}\n${added}` : null
}

// 기준 브랜치가 이 파일에서 바꾼 것이 앞머리의 version 값뿐이고, 머지될 결과(tree)도 검증한 내용에서 그 값만 다른가.
// 결과까지 보므로 여기서 참인 파일은 합친 결과에 검증하지 않은 내용이 없다. PR 도 version 을 바꿨으면 두 옛 줄이 달라 거짓이다
function onlyVersionMoved(repo: string, { from, base, verified, tree }: Record<"from" | "base" | "verified" | "tree", string>, file: string): boolean {
  if (!/(?:^|\/)SKILL\.md$/.test(file)) return false
  // 경로를 주는 git 명령은 부른 폴더를 기준으로 읽는다
  const top = read(repo, "rev-parse", "--show-toplevel").trim()
  const move = versionMove(top, from, base, file)
  return move !== null && move === versionMove(top, verified, tree, file)
}

const listed = (files: string[]): string => `${files.slice(0, 3).join(", ")}${files.length > 3 ? ` 외 ${files.length - 3}개` : ""}`

// 겹친 파일(files)을 공통 조상부터 기준 커밋까지 바꾼 것이 정한 봇의 PR 뿐이면 null, 아니면 이유다.
// 기준 브랜치의 첫 부모 이력에서 그 파일을 바꾼 커밋마다, GitHub 가 알려 준 PR 과 계정을 보고 들어온 내용이 봇의 커밋과 같은지 비교한다.
// 내용까지 보는 까닭은 봇의 PR 을 합치는 커밋을 사람이 손으로 만들어 push 해도 GitHub 가 그 PR 의 머지 커밋으로 적기 때문이다
function botOverlapProblem({ repo, carry, landed }: CommitTarget, from: string, to: string, files: string[], fetchCommit: (sha: string) => void): string | null {
  const rule = carry?.botOverlap
  if (!rule || !landed) return "봇의 변경을 확인할 수 없다"
  const outside = files.filter((file) => !rule.paths.some((path) => path.test(file)))
  if (outside.length > 0) return `봇이 바꿔도 되는 경로가 아니다: ${listed(outside)}`
  // 경로를 주는 git 명령은 부른 폴더를 기준으로 읽는다
  const top = read(repo, "rev-parse", "--show-toplevel").trim()
  const history = (format: string, ...paths: string[]): string[] =>
    lines(read(top, "--literal-pathspecs", "-c", "log.showSignature=false", "log", "--first-parent", `--format=${format}`, `${from}..${to}`, ...paths))
  const chain = history("%H %P").map((row) => row.split(" "))
  if (chain.at(-1)?.[1] !== from) return "공통 조상이 기준 브랜치의 첫 부모 이력에 없다"
  const parents = new Map(chain.map(([sha, parent]) => [sha, parent]))
  const left = new Set(files)
  for (const sha of history("%H", "--", ...files)) {
    const name = sha.slice(0, 8)
    const parent = parents.get(sha)
    if (parent === undefined) return `기준 커밋 ${name} 의 부모를 찾지 못했다`
    const got = landed(sha)
    if (!got.ok) return `기준 커밋 ${name} 를 넣은 PR 을 확인하지 못했다: ${got.error}`
    const problem = notByBot(got.value, rule.bots)
    if (problem) return `기준 커밋 ${name}: ${problem}`
    const { head } = got.value
    const known = () => git(repo, ["cat-file", "-e", `${head}^{commit}`]).code === 0
    if (!known()) fetchCommit(head)
    if (!known()) return `PR #${got.value.pr} 의 커밋을 받지 못했다`
    const [, before, ...others] = read(repo, "rev-list", "--parents", "-n", "1", head).trim().split(" ")
    if (before === undefined || others.length > 0) return `PR #${got.value.pr} 의 커밋이 부모 하나짜리가 아니다`
    for (const file of changed(repo, parent, sha).filter((one) => files.includes(one))) {
      if (!sameChange(patchOf(top, before, head, file), patchOf(top, parent, sha, file))) return `기준 커밋 ${name} 에 든 변경이 PR #${got.value.pr} 의 커밋과 다르다: ${file}`
      left.delete(file)
    }
  }
  return left.size > 0 ? `기준 브랜치에서 바꾼 커밋을 찾지 못했다: ${listed([...left])}` : null
}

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

  // 봇의 커밋을 확인하거나 기준 브랜치를 합치지 않을 때는 비교에 쓴 커밋을 고정하고, 큐가 머지 직전에 지금 기준 브랜치와 대조한다.
  const ref = carry?.withoutBaseMerge || carry?.botOverlap ? read(repo, "rev-parse", "--verify", `${baseRef}^{commit}`).trim() : baseRef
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
  // 버전 번호만 바뀐 파일은 겹친 것으로도, 검증하지 않은 내용으로도 세지 않는다. 한쪽에서만 빼면 다른 쪽이 같은 파일로 막는다
  const versions = carry ? shared.filter((file) => onlyVersionMoved(repo, { from: bases[0], base: ref, verified, tree }, file)) : []
  overlap = overlap.filter((file) => !versions.includes(file))
  const mixed = [...landed].filter((file) => unverified.has(file) && !versions.includes(file))
  // 결과가 B 와 같고 V 와 다른 PR 파일. base 에 먼저 들어온 변경을 합친 뒤 base 가 되돌리면 4번에도 mixed 에도 나오지 않는다
  const vanished = [...own].filter((file) => unverified.has(file) && !landed.has(file))
  const carried = (files: string[]): CarriedCommit => {
    const unmerged = new Set(changed(repo, head, tree))
    const needsBase = files.some((file) => unmerged.has(file))
    return { base, files, needsBase, ...(needsBase && carry?.withoutBaseMerge ? { withoutBase: ref } : {}) }
  }
  const clear = overlap.length === 0 && mixed.length === 0 && vanished.length === 0
  if (clear && versions.length === 0) return null
  const again = (refused = ""): string => {
    if (overlap.length > 0) return stale("가 PR 이 고친 파일을 바꿨다", overlap, refused)
    return mixed.length > 0 ? stale("와 합치면 검증하지 않은 내용이 되는 파일이 있다", mixed, refused) : stale("와 합치면 PR 의 변경이 사라지는 파일이 있다", vanished, refused)
  }
  if (!carry) return again()

  const refuse = (why: string, files: string[]): string => again(`앞 통과를 이어 쓰지 못한다. ${why}: ${listed(files)}. `)
  // 기준 브랜치를 합치지 않을 때는 병합이 옮긴 경로도 확인한다.
  const pathsToGuard = carry.withoutBaseMerge ? new Set([...mine, ...mergedChanges]) : mine
  const guarded = [...pathsToGuard].filter((file) => carry.paths.some((path) => path.test(file)))
  // 봇 예외는 PR 이 고친 파일에만 쓴다. 병합이 다시 검증할 경로로 옮긴 파일은 늘 막는다
  const movedIn = guarded.filter((file) => !mine.has(file))
  // 버전 파일도 정한 봇이 바꿨으면 봇만 바꾼 겹침으로 답한다. 위험한 PR 의 최신화를 면제하는 것은 봇 예외뿐이라, 번호만 바뀌었다는 답으로 덮지 않는다.
  // 봇 예외는 겹친 파일을 문서까지 모두 세므로 버전 파일만 묻지 않는다
  const asksBot = carry.botOverlap !== undefined && (guarded.length > 0 || carry.labels.length > 0)
  const versionsByBot = (): boolean => asksBot && movedIn.length === 0 && botOverlapProblem(target, bases[0], ref, shared, fetchCommit) === null
  if (clear) return { ...carried(versions), ...(versionsByBot() ? { botOnly: true } : { versions }) }
  const refused = carry.botOverlap ? movedIn : guarded
  if (refused.length > 0) return refuse("다시 검증하도록 정한 경로를 고쳤다", refused)
  const blocked = [...new Set([...overlap, ...mixed])]
  const moved = [...own].filter((file) => !landed.has(file)).concat([...landed].filter((file) => !own.has(file)))
  if (moved.length > 0) return refuse("합친 결과에서 PR 이 바꾸는 파일이 검증한 때와 다르다", moved)
  const differs = blocked.filter((file) => own.has(file) && !sameChange(patchOf(repo, bases[0], verified, file), patchOf(repo, ref, tree, file)))
  if (differs.length > 0) return refuse("PR 이 더하고 뺀 줄이 검증한 때와 다르거나 글로 비교할 수 없다", differs)
  // 위의 조건을 모두 지난 PR 에서만 GitHub 에 묻는다. 예외가 필요한지는 라벨을 읽기 전이라 라벨 설정이 있으면 함께 본다
  let bot: { botOnly: true } | { botRefused: string } | null = null
  if (asksBot) {
    const asked = [...new Set([...shared, ...blocked])].filter((file) => !versions.includes(file))
    const problem = botOverlapProblem(target, bases[0], ref, asked, fetchCommit)
    if (problem !== null && guarded.length > 0) return refuse(`봇만 바꾼 겹침이 아니고(${problem}) 다시 검증하도록 정한 경로를 고쳤다`, guarded)
    bot = problem === null ? { botOnly: true } : { botRefused: problem }
  }
  const apart = versions.length > 0 && !(bot !== null && "botOnly" in bot && versionsByBot())
  return { ...carried([...blocked, ...versions]), ...bot, ...(apart ? { versions } : {}) }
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
