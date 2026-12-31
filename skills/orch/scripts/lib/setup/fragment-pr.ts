import { WriteHeld } from "../queue/protection.ts"
import { guardedGit, localPreflight, type Write } from "../pr/guarded-write.ts"
// 공통 지침 조각의 사본을 원본에 맞추는 갱신 PR 을 열거나 갱신한다. 상주 루프(loop/steps/fragment-pr.ts)가 틱마다 부른다.
// 비교 대상은 원격 기준 브랜치다. 파일을 체크아웃하지 않고 임시 색인으로 커밋을 만들어 push 하므로 주 checkout 의 파일, 브랜치, 색인은 그대로다.
// 규칙의 근거는 docs/features/repo/shared-fragments/design.md 의 「실패와 일관성」 이다.
//
// 차례:
//   1. 이미 받아 둔 기준 브랜치의 사본을 원본과 비교한다. 바꿀 사본이 없으면 네트워크를 쓰지 않고 끝낸다.
//      바꾸는 사본은 비었거나 버전 목록에 있는 것뿐이다. 모르는 내용이면 직접 고쳤거나 이 설치본보다 새로운 사본이라 이유만 낸다.
//   2. 갱신 브랜치의 PR 목록을 읽고, 그다음 기준 브랜치와 갱신 브랜치를 받아 다시 비교한다. 이 차례를 바꾸면 방금 머지된 PR 을 다시 열 수 있다.
//      머지 없이 닫힌 PR 이 올렸던 버전은 뺀다. PR 이 모르는 버전을 올린 적이 있는 조각도 뺀다. 더 새로운 설치본이 있다는 뜻이다.
//   3. 갱신 브랜치가 이미 원하는 내용이고 기준과 충돌하지 않으면 PR 만 확인한다.
//      아니면 브랜치에 다른 사람의 변경이 없는지 보고, 앞 head 와 기준 커밋을 부모로 둔 커밋을 push 한다. 강제 push 를 쓰지 않는다.
//   4. 열린 PR 이 있으면 본문의 표시를 맞추고, 없으면 연다.
// PR 본문과 커밋 메시지의 표시가 올린 조각과 지문을 담는다. 여러 맥이 같은 값을 읽어 상태 파일이 필요 없다.
import { posix } from "node:path"
import { apiTarget } from "../github/gh.ts"
import { failureText, github } from "../github/port.ts"
import type { GhFailure, RepoRef } from "../github/port.ts"
import { conflicts, git } from "../git.ts"
import type { RunResult } from "../proc.ts"
import { makeCommit } from "../records/knowledge-public-publish.ts"
import { type Edit, fragmentDigest, fragmentEdits, fragmentSources, fragmentVersions, replaceable, updatedText } from "./shared-fragments.ts"

// 모든 맥이 같은 이름을 써야 PR 이 하나만 열린다
export const FRAGMENT_BRANCH = "orch/fragment-sync"
export const FRAGMENT_PR_TITLE = "docs(agents): 공통 지침 사본을 원본에 맞춘다"

const NETWORK = { env: { GIT_TERMINAL_PROMPT: "0" }, input: "", timeoutMs: 120_000 }
const PR_FIELDS = "number,state,title,body,url,baseRefName,isCrossRepository"
const TRAILER = /^Orch-Fragments: \S/m
const PR_BLOCK = /<!-- orch-pr-fragments:([^>]*)-->[\s\S]*?<!-- orch-pr-fragments end -->/

// 이번 틱에 PR 을 쓰지 않는 이유. 부르는 쪽이 알린다
class Hold extends Error {}

type Copy = { path: string; mode: string; text: string; edits: Edit[] }
type Target = { copy: Copy; edit: Edit; digest: string }
type Pr = { number: number; state: string; title: string; body: string; url: string; base: string; marks: Map<string, string> }
export type FragmentPrResult = { action: "opened" | "updated" | null; pr: number | null; url: string; names: string[]; holds: string[] }

// GitHub 규칙 위반은 안내 주소 뒤에 어긴 규칙을 적어 200자로는 이유가 잘린다
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim().slice(0, 500)
const short = (sha: string): string => sha.slice(0, 7)
const unique = (names: string[]): string[] => [...new Set(names)].sort()

function must(done: RunResult, what: string): string {
  if (done.code !== 0) throw new Hold(`${what}: ${oneLine(done.stderr) || `종료 코드 ${done.code}`}`)
  return done.stdout
}

// gh 가 답한 이유. failureText 는 PR 본문까지 든 명령줄을 앞에 두므로 명령 이름만 남긴다.
// `gh … 종료 코드 124` 꼴은 loop/steps/errors.ts 가 연결 장애를 가를 때 읽는다. 커밋하지 않은 파일 수 경고는 이유가 아니고 수가 바뀔 때마다 새 알림이 되어 뺀다
function ghReason(failure: GhFailure): string {
  const command = failure.command.split(" ").slice(0, 3).join(" ")
  const stderr = failure.stderr.replace(/^Warning: \d+ uncommitted changes?$/gm, "")
  return oneLine(failureText({ ...failure, command, stderr })).replace(/:$/, "")
}

// 원격이 push 를 거절한 이유. 커밋은 틱마다 새로 만들어 SHA 가 다르므로 지워야 같은 이유가 같은 글이 된다. 진행률 줄도 뺀다
function pushReason(pushed: RunResult, commit: string): string {
  const answer = pushed.stderr
    .split(/[\r\n]+/)
    .filter((line) => !/^remote: [^:]+:\s+\d+% \(/.test(line))
    .join("\n")
    .replace(/\b[0-9a-f]{7,64}\b/g, (word) => (word.length >= 40 || commit.startsWith(word) ? "<커밋>" : word))
  return oneLine(answer) || `종료 코드 ${pushed.code}`
}

function treeEntries(repo: string, commit: string, paths: string[]): Map<string, { mode: string; sha: string }> {
  const listed = must(git(repo, ["ls-tree", "-z", commit, "--", ...paths]), "파일 목록을 읽지 못했다")
  const entries = new Map<string, { mode: string; sha: string }>()
  for (const row of listed.split("\0")) {
    const match = /^(\d+) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(row)
    if (match) entries.set(match[3], { mode: match[1], sha: match[2] })
  }
  return entries
}

// 커밋에 든 사본. 표지가 깨졌으면 Hold 다. 작업 폴더를 읽지 않는 것만 다르고 고르는 기준은 shared-fragments.ts 의 fragmentFiles 와 같다
function copiesAt(repo: string, commit: string, sources: string): Copy[] {
  const found = git(repo, ["grep", "--no-color", "-l", "-z", "-F", "-e", "orch-fragment", commit, "--", "*.md"])
  // 찾은 파일이 없으면 1 이다
  if (found.code !== 1) must(found, "표지가 든 파일을 찾지 못했다")
  const paths = found.stdout
    .split("\0")
    .filter(Boolean)
    .map((row) => row.slice(commit.length + 1))
  if (paths.length === 0) return []
  const entries = treeEntries(repo, commit, [...new Set([...paths, "AGENTS.md"])])
  const agents = entries.get("AGENTS.md")
  const linked = agents?.mode === "120000" ? posix.normalize(must(git(repo, ["cat-file", "blob", agents.sha]), "AGENTS.md 링크를 읽지 못했다")) : null
  const copies: Copy[] = []
  for (const path of paths) {
    const entry = entries.get(path)
    if (!entry || !entry.mode.startsWith("100")) continue
    const text = must(git(repo, ["cat-file", "blob", entry.sha]), `${path} 를 읽지 못했다`)
    let edits: Edit[]
    try {
      edits = fragmentEdits(text, sources)
    } catch (error) {
      throw new Hold(`${path} ${(error as Error).message}`)
    }
    if (edits.length === 0) continue
    if (path === linked) throw new Hold("AGENTS.md 는 일반 파일이어야 한다")
    // UTF-8 이 아닌 바이트는 글로 읽으면 바뀐다. 읽은 글의 객체 id 가 다르면 표지 밖 내용을 지킬 수 없다
    if (must(git(repo, ["hash-object", "--stdin"], { input: text }), `${path} 를 확인하지 못했다`).trim() !== entry.sha) throw new Hold(`${path} 가 UTF-8 이 아니다`)
    copies.push({ path, mode: entry.mode, text, edits })
  }
  return copies
}

// 낡은 사본을 바꿀 것과 두는 이유로 가른다
function compare(copies: Copy[], sources: string): { targets: Target[]; holds: string[] } {
  const targets: Target[] = []
  const holds: string[] = []
  for (const copy of copies) {
    for (const edit of copy.edits) {
      if (edit.before === edit.after) continue
      if (!replaceable(edit, sources)) holds.push(`${copy.path} 의 ${edit.name} 사본이 이 설치본이 아는 버전과 다르다. 직접 고쳤거나 설치본이 옛 버전이라 그대로 둔다`)
      else if (copy.mode !== "100644") holds.push(`${copy.path} 에 실행 권한이 있어 그대로 둔다`)
      else targets.push({ copy, edit, digest: fragmentDigest(edit.after) })
    }
  }
  return { targets, holds }
}

function marksOf(body: string): Map<string, string> {
  const marks = PR_BLOCK.exec(body)?.[1] ?? ""
  return new Map([...marks.matchAll(/([a-z][a-z0-9-]*)=([0-9a-f]{64})/g)].map((match) => [match[1], match[2]]))
}

// 갱신 브랜치의 PR. 포크의 같은 이름 브랜치는 뺀다. 번호가 큰 것부터다
function readPrs(repo: string): Pr[] {
  const got = github().pulls.list({ state: "all", head: FRAGMENT_BRANCH, limit: 100, fields: PR_FIELDS }, { cwd: repo, cache: false })
  if (!got.ok) throw new Hold(`갱신 PR 을 조회하지 못했다: ${ghReason(got.failure)}`)
  if (!Array.isArray(got.value)) throw new Hold("갱신 PR 목록을 읽지 못했다")
  return (got.value as Record<string, unknown>[])
    .filter((row) => row.isCrossRepository !== true)
    .map((row) => {
      const body = String(row.body ?? "")
      return {
        number: Number(row.number),
        state: String(row.state).toUpperCase(),
        title: String(row.title ?? ""),
        body,
        url: String(row.url ?? ""),
        base: String(row.baseRefName ?? ""),
        marks: marksOf(body),
      }
    })
    .sort((a, b) => b.number - a.number)
}

function remoteHead(repo: string, branch: string): string | null {
  const listed = must(git(repo, ["ls-remote", "origin", `refs/heads/${branch}`], NETWORK), `원격 브랜치 ${branch} 를 조회하지 못했다`)
  return /^([0-9a-f]{40,64})\s/m.exec(listed)?.[1] ?? null
}

// 원격 브랜치의 커밋을 받는다. FETCH_HEAD 는 주 checkout 의 사람이 쓰고 있을 수 있어 고치지 않는다
function fetchHead(repo: string, branch: string): string | null {
  const sha = remoteHead(repo, branch)
  if (sha === null) return null
  must(git(repo, ["fetch", "-q", "--no-tags", "--no-write-fetch-head", "origin", `refs/heads/${branch}`], NETWORK), `원격 브랜치 ${branch} 를 받지 못했다`)
  must(git(repo, ["cat-file", "-e", `${sha}^{commit}`]), `원격 브랜치 ${branch} 의 커밋이 없다`)
  return sha
}

// 갱신 브랜치에 루프가 만들지 않은 변경이 있으면 Hold 다. from 은 기준 브랜치와 갈라진 커밋이다
function requireOwnBranch(repo: string, from: string, base: string, head: string, sources: string): void {
  const others = (what: string) => new Hold(`갱신 브랜치 ${FRAGMENT_BRANCH} 에 ${what}. 건드리지 않는다`)
  const log = must(git(repo, ["log", "--format=%H%x1f%P%x1f%B%x1e", `${base}..${head}`]), "갱신 브랜치의 커밋을 읽지 못했다")
  for (const row of log.split("\x1e")) {
    const [sha, parents, message] = row.trimStart().split("\x1f")
    if (!sha || message === undefined) continue
    // 기준 브랜치를 합친 커밋은 최신화가 만든다. 내용은 아래에서 본다
    if (!TRAILER.test(message) && !parents.includes(" ")) throw others(`다른 커밋 ${short(sha)} 이 있다`)
  }
  const changed = must(git(repo, ["diff", "--name-only", "-z", "--no-renames", from, head]), "갱신 브랜치의 변경을 읽지 못했다")
    .split("\0")
    .filter(Boolean)
  const before = new Map(copiesAt(repo, from, sources).map((copy) => [copy.path, copy]))
  const after = new Map(copiesAt(repo, head, sources).map((copy) => [copy.path, copy]))
  for (const path of changed) {
    const old = before.get(path)
    const now = after.get(path)
    if (!old || !now || old.mode !== now.mode) throw others(`사본이 아닌 변경(${path})이 있다`)
    // 갈라진 커밋의 글에 지금 표지 사이만 옮겨 넣어 같아야 표지 밖이 그대로다
    const moved = old.edits.map((edit) => ({ ...edit, after: now.edits.find((other) => other.name === edit.name)?.before ?? edit.before }))
    if (updatedText(old.text, moved) !== now.text) throw others(`표지 밖의 변경(${path})이 있다`)
    // 브랜치가 바꾼 조각만 본다. 기준 브랜치에 이미 있던 직접 고친 사본은 compare 가 두고 간 것이다
    const touched = now.edits.filter((edit) => edit.before !== old.edits.find((other) => other.name === edit.name)?.before)
    if (touched.some((edit) => !replaceable(edit, sources))) throw others(`직접 고친 사본(${path})이 있다`)
  }
}

function markText(targets: Target[]): string {
  return unique(targets.map(({ edit, digest }) => `${edit.name}=${digest}`)).join(" ")
}

function prBlock(targets: Target[]): string {
  const rows = targets.map(({ copy, edit }) => `- \`${copy.path}\` 의 \`${edit.name}\``)
  return [`<!-- orch-pr-fragments: ${markText(targets)} -->`, ...rows, "<!-- orch-pr-fragments end -->"].join("\n")
}

function newBody(targets: Target[]): string {
  return `## 요약

fos-skills 의 공통 지침 원본이 바뀌어 이 저장소의 사본을 맞춘다. 표지 사이만 바뀌고 저장소가 직접 쓴 내용은 그대로다.

${prBlock(targets)}

## 안내

- orch 상주 루프가 만들었다. 원본이 또 바뀌면 이 PR 을 갱신한다.
- 받지 않으려면 PR 을 닫는다. 원본이 다시 바뀌기 전에는 새로 열지 않는다. 다시 받으려면 이 PR 을 다시 연다.
- 이 브랜치에 직접 커밋하면 루프가 더 갱신하지 않고 알린다.
`
}

// 사람이 본문에 더한 글은 두고 표시 구간만 바꾼다
function editedBody(body: string, targets: Target[]): string {
  const block = prBlock(targets)
  return PR_BLOCK.test(body) ? body.replace(PR_BLOCK, () => block) : `${body.trimEnd()}\n\n${block}\n`
}

function desiredFiles(targets: Target[]): { path: string; text: string }[] {
  const byCopy = new Map<Copy, Edit[]>()
  for (const { copy, edit } of targets) byCopy.set(copy, [...(byCopy.get(copy) ?? []), edit])
  return [...byCopy].map(([copy, edits]) => ({ path: copy.path, text: updatedText(copy.text, edits) }))
}

function repoRef(repo: string): RepoRef {
  const got = github().repos.info(null, "url", { cwd: repo })
  const ref = got.ok ? apiTarget(String((got.value as { url?: unknown } | null)?.url ?? "")) : null
  if (!ref) throw new Hold(got.ok ? "저장소 주소를 읽지 못했다" : `저장소 주소를 읽지 못했다: ${ghReason(got.failure)}`)
  return ref
}

function push(repo: string, commit: string, request: Write): void {
  const pushed = guardedGit(request, () => git(repo, ["push", "origin", `${commit}:refs/heads/${FRAGMENT_BRANCH}`], NETWORK))
  // 응답만 잃었을 수 있어 원격의 head 로 확인한다. 다른 맥이 먼저 push 했으면 여기서 멈추고 다음 틱이 다시 본다
  if (pushed.code !== 0 && remoteHead(repo, FRAGMENT_BRANCH) !== commit) throw new Hold(`갱신 브랜치를 push 하지 못했다: ${pushReason(pushed, commit)}`)
}

function sync(repo: string, base: string, sources: string, holds: string[]): Omit<FragmentPrResult, "holds"> {
  const none = { action: null, pr: null, url: "", names: [] }
  const tracking = must(git(repo, ["rev-parse", `refs/remotes/origin/${base}^{commit}`]), `origin/${base} 가 없다`).trim()
  const local = compare(copiesAt(repo, tracking, sources), sources)
  if (local.targets.length === 0) {
    holds.push(...local.holds)
    return none
  }

  const prs = readPrs(repo)
  const baseSha = fetchHead(repo, base)
  if (baseSha === null) throw new Hold(`원격에 기준 브랜치 ${base} 가 없다`)
  const remote = compare(copiesAt(repo, baseSha, sources), sources)
  holds.push(...remote.holds)
  const closed = prs.filter((pr) => pr.state === "CLOSED")
  // 표시를 읽을 수 없는 닫힌 PR 은 무엇을 거절했는지 모른다. 그 뒤에 연 PR 이 없으면 열지 않는다
  if (prs[0]?.state === "CLOSED" && prs[0].marks.size === 0) throw new Hold(`닫힌 갱신 PR #${prs[0].number} 의 본문에서 표시를 읽지 못했다. 다시 받으려면 그 PR 을 다시 연다`)
  const newer = (name: string) => prs.some((pr) => pr.marks.has(name) && !fragmentVersions(name, sources).has(pr.marks.get(name) as string))
  const refused = ({ edit, digest }: Target) => closed.some((pr) => pr.marks.get(edit.name) === digest)
  const targets = remote.targets.filter((target) => !newer(target.edit.name) && !refused(target))
  if (targets.length === 0) return none

  const open = prs.find((pr) => pr.state === "OPEN")
  // 열린 PR 에 더 새로운 조각이 하나라도 있으면 그 PR 은 새 설치본이 맡는다
  if (open && [...open.marks.keys()].some(newer)) return none
  if (open && open.base !== base) throw new Hold(`갱신 PR #${open.number} 의 기준 브랜치가 ${open.base} 로 바뀌어 있다`)
  const names = unique(targets.map(({ edit }) => edit.name))
  const head = fetchHead(repo, FRAGMENT_BRANCH)
  if (open && head === null) throw new Hold(`갱신 PR #${open.number} 의 브랜치가 원격에 없다`)

  let current = false
  let from = baseSha
  if (head !== null) {
    from = must(git(repo, ["merge-base", baseSha, head]), "갱신 브랜치가 기준 브랜치와 이어지지 않는다").trim()
    const now = new Map(copiesAt(repo, head, sources).map((copy) => [copy.path, copy]))
    const same = targets.every(({ copy, edit, digest }) => now.get(copy.path)?.edits.some((other) => other.name === edit.name && fragmentDigest(other.before) === digest))
    if (same && from !== head) {
      const merged = conflicts(repo, baseSha, head)
      if (!merged.ok) throw new Hold(oneLine(merged.error))
      current = !merged.conflict
    }
    // 이미 맞는 열린 PR 에 사람이 더한 커밋은 그대로 둔다. push 하거나 PR 을 새로 열 때만 브랜치의 주인을 본다
    if (!(open && current)) requireOwnBranch(repo, from, baseSha, head, sources)
  }

  if (open && current && markText(targets) === unique([...open.marks].map(([name, digest]) => `${name}=${digest}`)).join(" ")) return none
  const ref = repoRef(repo)
  if (!current) {
    const message = `${FRAGMENT_PR_TITLE}\n\nOrch-Fragments: ${markText(targets)}`
    const parents = head !== null && from !== head ? [head, baseSha] : [baseSha]
    const made = makeCommit(repo, { tree: baseSha, files: desiredFiles(targets), parents, message })
    if ("error" in made) throw new Hold(made.error)
    push(repo, made.commit, { kind: "push", cwd: repo, repo: ref, branch: FRAGMENT_BRANCH, number: open?.number, oid: head ?? undefined, detail: made.commit })
  }
  if (open) {
    localPreflight({ kind: "body", cwd: repo, repo: ref, number: open.number })
    const edited = github().pulls.edit(ref, open.number, { title: open.title, body: editedBody(open.body, targets) }, { cwd: repo })
    if (!edited.ok) throw new Hold(`갱신 PR #${open.number} 의 본문을 고치지 못했다: ${ghReason(edited.failure)}`)
    return { action: "updated", pr: open.number, url: open.url, names }
  }
  localPreflight({ kind: "create", cwd: repo, repo: ref, branch: FRAGMENT_BRANCH })
  const created = github().pulls.create(ref, { head: FRAGMENT_BRANCH, base, title: FRAGMENT_PR_TITLE, body: newBody(targets) }, { cwd: repo })
  if (!created.ok) {
    // 다른 맥이 먼저 열었으면 할 일이 없다
    if (readPrs(repo).some((pr) => pr.state === "OPEN")) return none
    throw new Hold(`갱신 PR 을 열지 못했다: ${ghReason(created.failure)}`)
  }
  const url = created.value.trim().split("\n").at(-1) ?? ""
  return { action: "opened", pr: Number(/\/pull\/(\d+)/.exec(url)?.[1]) || null, url, names }
}

// base 는 기준 브랜치 이름이다. PR 을 쓰지 않은 이유는 holds 에 둔다
export function syncFragmentPr(repo: string, base: string, sources = fragmentSources()): FragmentPrResult {
  const holds: string[] = []
  try {
    return { ...sync(repo, base, sources, holds), holds: [...new Set(holds)] }
  } catch (error) {
    if (!(error instanceof Hold || error instanceof WriteHeld)) throw error
    return { action: null, pr: null, url: "", names: [], holds: [...new Set([...holds, error.message])] }
  }
}
