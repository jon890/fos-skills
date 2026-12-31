import { preflight, guardedGit } from "../pr/guarded-write.ts"
import { WriteHeld } from "../queue/protection.ts"
// 승인한 공개 지식 원고를 같은 PR 에 게시하고 PR 상태를 회수해 후보별로 회신한다(설계 「첫 공개와 머지 검사」, 「실패와 일관성」).
// 원고와 승인은 knowledge-public-review.ts, 처리 기록은 knowledge-public-store.ts 가 맡는다. 받는 메인의 루프만 이 모듈을 부른다.
//
// 게시 차례(묶음 하나):
//   1. 승인된 버전으로 커밋을 만든다. 작업 트리를 건드리지 않게 임시 index 로 기준 커밋 트리에 승인한 파일만 얹는다
//      이미 연 PR 을 갱신하면 앞 head 와 새 기준 커밋을 부모로 둔 합치기 커밋이다(강제 push 를 하지 않는다)
//   2. 처음 공개될 모든 커밋의 메시지와, 기준 커밋에서 바뀐 경로, PR 제목과 본문을 검사한다. 검사한 커밋만 push 한다
//   3. 예정 브랜치와 커밋은 잠금 안에서 먼저 적고 원격 호출은 잠금 밖에서 한다. 응답을 잃으면 원격 브랜치 head 와 그 브랜치의 PR 을 조회해 잇는다
//   4. 열린 PR 의 상태를 읽어 머지되면 새로 반영한 후보를 닫고, 머지 없이 닫히면 미반영으로 닫는다
// 회신: 요청의 모든 후보에 결과가 생기면 한 번에 done 으로 닫는다. 새로 머지한 PR 만 머지 증거로 남긴다.

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkDocFile, checkText, type CandidateResult, replyLine, underPublic } from "../../core/knowledge-public.ts"
import { answerRequest, readRequest, recordRequestPr } from "../coordinator/requests.ts"
import { github } from "../github/port.ts"
import type { RepoRef } from "../github/port.ts"
import { mainCheckout } from "../git.ts"
import { run } from "../proc.ts"
import {
  candidateKey,
  changedCandidates,
  closeCandidate,
  openCandidates,
  type Draft,
  type Publish,
  readStore,
  releasePublish,
  requestResults,
  requestSettled,
  type StoredBundle,
  updateStore,
} from "./knowledge-public-store.ts"

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 200)

function git(repo: string, args: string[], opts: { env?: Record<string, string>; input?: string } = {}) {
  return run(["git", "-C", repo, ...args], { timeoutMs: 120_000, ...opts })
}

// origin 주소의 호스트와 owner/repo
export function originRef(url: string): RepoRef | null {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/]+@)([^/:]+)[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim())
  return m ? { host: m[1], slug: `${m[2]}/${m[3]}` } : null
}

export type PublishPlace = { repo: string; ref: RepoRef; base: string }

export function publishPlace(repo: string): PublishPlace | { error: string } {
  const root = mainCheckout(repo)
  const url = git(root, ["remote", "get-url", "origin"])
  const ref = url.code === 0 ? originRef(url.stdout) : null
  if (!ref) return { error: "origin 원격 주소를 읽지 못했다" }
  const head = git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
  const base = head.code === 0 && head.stdout.trim().startsWith("origin/") ? head.stdout.trim().slice("origin/".length) : "main"
  return { repo: root, ref, base }
}

// ── 커밋 ──

// 기준 커밋 트리에 파일을 얹은 커밋. parents 의 첫 값이 앞 head(갱신)이거나 기준 커밋(처음)이다
export function makeCommit(repo: string, input: { tree: string; files: Draft["files"]; parents: string[]; message: string }): { commit: string } | { error: string } {
  const dir = mkdtempSync(join(tmpdir(), "kp-index-"))
  const env = { GIT_INDEX_FILE: join(dir, "index") }
  try {
    const read = git(repo, ["read-tree", input.tree], { env })
    if (read.code !== 0) return { error: `기준 트리를 읽지 못했다: ${oneLine(read.stderr)}` }
    for (const f of input.files) {
      const blob = git(repo, ["hash-object", "-w", "--stdin"], { input: f.text })
      if (blob.code !== 0) return { error: `파일을 저장하지 못했다: ${oneLine(blob.stderr)}` }
      const add = git(repo, ["update-index", "--add", "--cacheinfo", `100644,${blob.stdout.trim()},${f.path}`], { env })
      if (add.code !== 0) return { error: `파일을 index 에 넣지 못했다: ${oneLine(add.stderr)}` }
    }
    const tree = git(repo, ["write-tree"], { env })
    if (tree.code !== 0) return { error: `트리를 쓰지 못했다: ${oneLine(tree.stderr)}` }
    const commit = git(repo, ["commit-tree", tree.stdout.trim(), ...input.parents.flatMap((p) => ["-p", p]), "-m", input.message])
    if (commit.code !== 0) return { error: `커밋을 만들지 못했다: ${oneLine(commit.stderr)}` }
    return { commit: commit.stdout.trim() }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// 처음 공개될 커밋과 바뀐 경로, PR 문구를 검사한다. 통과하지 못하면 사유다(값은 담지 않는다)
export function inspectPush(repo: string, input: { commit: string; base: string; files: Array<{ path: string; text: string }>; title: string; body: string }): string | null {
  // -z 로 받아야 한글 경로가 따옴표와 바이트 이스케이프 없이 원래 이름으로 나온다(core.quotePath)
  const changed = git(repo, ["diff", "--name-only", "-z", "--no-renames", input.base, input.commit])
  if (changed.code !== 0) return "바뀐 경로를 읽지 못했다"
  const allowed = new Set(input.files.map((f) => f.path))
  const outside = changed.stdout.split("\0").filter((p) => p && !allowed.has(p))
  if (outside.length) return "승인한 공개 경로 밖의 파일이 바뀌었다"
  for (const f of input.files) {
    const file = checkDocFile(f.text, f.path)
    if (file.verdict !== "pass") return `${f.path} 공개 검사: ${file.verdict === "blocked" ? file.reasons.join(", ") : "검사 불가"}`
  }
  const fresh = git(repo, ["rev-list", input.commit, "--not", input.base, "--remotes=origin"])
  if (fresh.code !== 0) return "처음 공개될 커밋을 읽지 못했다"
  for (const sha of fresh.stdout.split("\n").filter(Boolean)) {
    const message = git(repo, ["log", "-1", "--format=%B", sha])
    if (message.code !== 0) return "커밋 메시지를 읽지 못했다"
    const verdict = checkText(message.stdout)
    if (verdict.verdict !== "pass") return `커밋 메시지 공개 검사: ${verdict.verdict === "blocked" ? verdict.reasons.join(", ") : "검사 불가"}`
  }
  const text = checkText(`${input.title}\n${input.body}`)
  if (text.verdict !== "pass") return `PR 문구 공개 검사: ${text.verdict === "blocked" ? text.reasons.join(", ") : "검사 불가"}`
  return null
}

// 원격 브랜치 head 를 부모로 쓸 수 있게 받는다. 다른 곳이 PR 브랜치를 옮겼으면 그 커밋이 로컬에 없다
function fetchHead(repo: string, ref: string, head: string): string | null {
  if (git(repo, ["cat-file", "-e", `${head}^{commit}`]).code === 0) return null
  const got = git(repo, ["fetch", "-q", "--no-tags", "origin", ref])
  return got.code === 0 ? null : oneLine(got.stderr) || `종료 코드 ${got.code}`
}

// 커밋의 파일 글. 파일이 없으면 null, 읽지 못하면 undefined 다
function textAt(repo: string, commit: string, path: string): string | null | undefined {
  const listed = git(repo, ["ls-tree", "-z", commit, "--", path])
  if (listed.code !== 0) return undefined
  const object = /^\d{6} blob ([0-9a-f]{40,64})\t/.exec(listed.stdout)?.[1]
  if (!object) return null
  const blob = git(repo, ["cat-file", "blob", object])
  return blob.code === 0 ? blob.stdout : undefined
}

// 원격 PR 브랜치의 공개 문서를 다른 곳에서 고쳤는지. 승인한 글이나 before 커밋(담당자가 원고를 확인할 때의 원격 head)의 글과 같으면 고치지 않은 것이다.
// 확인하지 못하면 고친 것으로 보고 새 승인을 받는다. 커밋을 다시 만들면 트리를 승인한 글로 덮어, 사람이 PR 에서 지운 내용이 되살아나거나 더한 문서가 사라지기 때문이다
function editedElsewhere(repo: string, head: string, draft: Draft, baseCommit: string, before: string | null): boolean {
  const base = git(repo, ["merge-base", head, baseCommit])
  if (base.code !== 0) return true
  const changed = git(repo, ["diff", "--name-only", "-z", "--no-renames", base.stdout.trim(), head])
  if (changed.code !== 0) return true
  const approved = new Map(draft.files.map((f) => [f.path, f.text]))
  const paths = new Set([...approved.keys(), ...changed.stdout.split("\0").filter(underPublic)])
  return [...paths].some((p) => {
    const now = textAt(repo, head, p)
    return now === undefined || (now !== approved.get(p) && (before === null || now !== textAt(repo, before, p)))
  })
}

// 새 커밋의 기준. 원고를 만든 뒤 PR 브랜치에 더 새 기준 브랜치가 합쳐졌으면(Update branch) 그 커밋을 쓴다.
// 원고의 옛 기준으로 트리를 만들면 그 사이 머지된 다른 PR 의 변경을 되돌린다. 새 기준이 승인한 문서도 바꿨으면 changed 다.
// 문서를 읽지 못한 것은 바뀐 것이 아니다. error 로 답해 받은 승인을 두고 다음 회차에 다시 본다
function commitBase(place: PublishPlace, head: string, draft: Draft): { commit: string } | { changed: true } | { error: string } {
  const main = remoteBranchHead(place.repo, place.base)
  if (typeof main !== "string") return { error: main?.error ?? `원격에 ${place.base} 브랜치가 없다. 기본 브랜치 이름이 바뀌었으면 git remote set-head origin -a 로 맞춘다` }
  const unread = fetchHead(place.repo, `refs/heads/${place.base}`, main)
  if (unread !== null) return { error: unread }
  const mergeBase = (a: string, b: string) => {
    const got = git(place.repo, ["merge-base", a, b])
    return got.code === 0 ? got.stdout.trim() : null
  }
  const held = mergeBase(main, head)
  const old = held === null ? null : mergeBase(draft.baseCommit, held)
  if (held === null || old === null) return { error: "공통 조상을 찾지 못했다" }
  if (held === draft.baseCommit || old !== draft.baseCommit) return { commit: draft.baseCommit }
  for (const f of draft.files) {
    const before = textAt(place.repo, draft.baseCommit, f.path)
    const now = textAt(place.repo, held, f.path)
    if (before === undefined || now === undefined) return { error: `${f.path} 를 읽지 못했다` }
    if (before !== now) return { changed: true }
  }
  return { commit: held }
}

// 담당자가 원고를 확인할 때의 PR 브랜치 head. 그 뒤에 더해진 고침은 승인한 사람이 보지 못했다. 찾지 못하면 null 이다
function headAtReview(repo: string, head: string, draft: Draft): string | null {
  const at = Date.parse(draft.review?.at ?? "")
  if (Number.isNaN(at)) return null
  const got = git(repo, ["rev-list", "-1", "--first-parent", `--before=@${Math.floor(at / 1000)}`, head])
  const sha = got.stdout.trim()
  return got.code === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null
}

function remoteBranchHead(repo: string, branch: string): string | null | { error: string } {
  const done = git(repo, ["ls-remote", "origin", `refs/heads/${branch}`])
  if (done.code !== 0) return { error: oneLine(done.stderr) || `종료 코드 ${done.code}` }
  const m = /^([0-9a-f]{40})\s/m.exec(done.stdout)
  return m ? m[1] : null
}

// ── 게시 ──

// 잠금 안에서 예상 rev 를 대조해 게시 기록을 고친다. 그 사이 누가 바꿨으면 false 다
function savePublish(repo: string, key: string, rev: number, change: (p: Publish, b: StoredBundle) => void): boolean {
  return updateStore(repo, (store) => {
    const b = store.bundles[key]
    if (!b?.publish || b.rev !== rev) return false
    change(b.publish, b)
    b.rev += 1
    return true
  })
}

export type PublishStep = { lines: string[] }

const EDITED = "다른 곳에서 PR 의 공개 문서를 고쳤다. 고친 내용을 지키려면 orch knowledge public --edit 로 원고에 옮기고, 원고에 없는 문서는 다른 PR 로 옮긴다"

// 사람이 PR 에서 고친 문서를 덮지 않게 게시를 되돌리고 원고를 새 버전으로 다시 만들게 한다
function askAgain(place: PublishPlace, key: string, rev: number, tag: string, why: string): string[] {
  const done = savePublish(place.repo, key, rev, (_p, b) => {
    releasePublish(b)
    if (b.draft) b.draft.hash = ""
  })
  return done ? [`${tag} 보류: ${why}. 새 승인을 기다린다`] : []
}

// 예정 브랜치에 이미 있는 PR. 열린 것이 앞선다. 응답을 잃은 사이 머지되거나 닫힌 PR 은 올린 커밋이 그 PR 에 들어 있을 때만 이 게시의 것이다
function branchPr(place: PublishPlace, branch: string, commit: string | null): { number: number; url: string } | null | { error: true } {
  const found = github().pulls.byHeads(place.ref, [branch], { cwd: place.repo })
  if (!found.ok) return { error: true }
  // 포크의 PR 은 브랜치 이름이 같아도 이 게시의 것이 아니다. 끝난 PR 은 머지된 것을 먼저 본다
  const own = (found.value.get(branch) ?? []).filter((r) => r.isCrossRepository !== true)
  const merged = (r: (typeof own)[number]) => String(r.state).toUpperCase() === "MERGED"
  const rows = [...own.filter(merged), ...own.filter((r) => !merged(r))]
  let row = rows.find((r) => String(r.state).toUpperCase() === "OPEN")
  for (const r of row || commit === null ? [] : rows) {
    const head = r.headRefOid
    if (typeof head !== "string") continue
    if (head !== commit) {
      // Update branch 처럼 head 가 앞으로 간 뒤 머지됐을 수 있다. 머지되면 브랜치가 지워지므로 PR ref 로 받는다
      if (fetchHead(place.repo, `refs/pull/${r.number}/head`, head) !== null) return { error: true }
      const inside = git(place.repo, ["merge-base", "--is-ancestor", commit as string, head])
      if (inside.code === 1) continue
      if (inside.code !== 0) return { error: true }
    }
    row = r
    break
  }
  return row ? { number: row.number, url: typeof row.url === "string" ? row.url : `https://${place.ref.host}/${place.ref.slug}/pull/${row.number}` } : null
}

// 승인된 묶음 하나를 게시하거나 이어서 게시한다. 잘 모르면 기다린다
export function publishOne(place: PublishPlace, key: string): PublishStep {
  try {
    return publish(place, key)
  } catch (error) {
    if (!(error instanceof WriteHeld)) throw error
    return { lines: [`KNOWLEDGE-PUBLIC ${key} 보류: ${error.message}`] }
  }
}

function publish(place: PublishPlace, key: string): PublishStep {
  const lines: string[] = []
  const store = readStore(place.repo)
  const bundle = store.bundles[key]
  const pub = bundle?.publish
  const draft = bundle?.draft
  if (!bundle || !pub || !draft) return { lines }
  const tag = `KNOWLEDGE-PUBLIC ${pub.branch}`
  if (pub.hash !== draft.hash || draft.hash === "") {
    // push 뒤 PR 응답을 잃은 채 원고가 바뀌었다. 이미 연 PR 이 있으면 이어서 그 결과를 회수한다
    const known = pub.state === "pushed" && pub.pr === null ? branchPr(place, pub.branch, pub.commit) : null
    if (known && "error" in known) lines.push(`${tag} 대기: 브랜치의 PR 을 조회하지 못했다`)
    else if (known && savePublish(place.repo, key, bundle.rev, (p) => Object.assign(p, { pr: known.number, url: known.url, state: "open" }))) lines.push(`${tag} PR ${known.url}`)
    return { lines }
  }
  const request = (remote: string | null) => ({
    kind: "push" as const,
    cwd: place.repo,
    repo: place.ref,
    number: pub.pr ?? undefined,
    branch: pub.branch,
    oid: remote ?? undefined,
    detail: pub.commit ?? undefined,
  })
  // 0. 머지 큐가 기준 브랜치 합치기를 청했고 내용이 승인한 그대로면 새 승인 없이 합치기 커밋을 만든다
  if (pub.state === "open" && pub.wantBase && pub.baseCommit !== draft.baseCommit) {
    // 게시한 기준이 원고의 기준보다 새롭다(commitBase). 원고 단계가 새 기준을 읽을 때까지 기다린다
    if (git(place.repo, ["merge-base", draft.baseCommit, pub.baseCommit]).stdout.trim() === draft.baseCommit) return { lines }
    const remote = remoteBranchHead(place.repo, pub.branch)
    const unread = typeof remote === "string" ? fetchHead(place.repo, `refs/heads/${pub.branch}`, remote) : remote === null ? "브랜치가 없다" : remote.error
    if (unread !== null) return { lines: [`${tag} 대기: 원격 브랜치를 받지 못했다(${unread})`] }
    preflight(request(remote as string))
    if (editedElsewhere(place.repo, remote as string, draft, draft.baseCommit, null)) return { lines: askAgain(place, key, bundle.rev, tag, EDITED) }
    if (!savePublish(place.repo, key, bundle.rev, (p) => Object.assign(p, { state: "ready", commit: null, baseCommit: draft.baseCommit, wantBase: false }))) return { lines }
    lines.push(`${tag} 기준 브랜치 ${draft.baseCommit.slice(0, 12)} 를 같은 PR 에 합친다`)
    return { lines: [...lines, ...publishOne(place, key).lines] }
  }
  // 1. 커밋을 정한다. 승인한 버전의 커밋이 없을 때만 만든다. 원격 브랜치가 있으면(열린 PR 갱신) 앞 head 와 기준 커밋을 부모로 둔다
  if (pub.state === "ready" && pub.commit === null) {
    const remote = remoteBranchHead(place.repo, pub.branch)
    if (typeof remote === "object" && remote !== null) {
      lines.push(`${tag} 대기: 원격 브랜치를 조회하지 못했다(${remote.error})`)
      return { lines }
    }
    const unread = typeof remote === "string" ? fetchHead(place.repo, `refs/heads/${pub.branch}`, remote) : null
    if (unread !== null) {
      lines.push(`${tag} 대기: 원격 브랜치를 받지 못했다(${unread})`)
      return { lines }
    }
    let base = draft.baseCommit
    if (typeof remote === "string") {
      const found = commitBase(place, remote, draft)
      if ("error" in found) return { lines: [...lines, `${tag} 대기: 기준 브랜치를 확인하지 못했다(${found.error})`] }
      if ("changed" in found)
        return { lines: [...lines, ...askAgain(place, key, bundle.rev, tag, "기준 브랜치에서 같은 공개 문서가 바뀌었다. PR 에서 고친 내용이 있으면 orch knowledge public --edit 로 원고에 옮긴다")] }
      base = found.commit
      if (editedElsewhere(place.repo, remote, draft, base, headAtReview(place.repo, remote, draft))) return { lines: [...lines, ...askAgain(place, key, bundle.rev, tag, EDITED)] }
    }
    const parents = typeof remote === "string" ? [remote, base] : [base]
    preflight(request(remote))
    const made = makeCommit(place.repo, { tree: base, files: draft.files, parents, message: draft.title })
    if ("error" in made) {
      lines.push(`${tag} 대기: ${made.error}`)
      return { lines }
    }
    const problem = inspectPush(place.repo, { commit: made.commit, base, files: draft.files, title: draft.title, body: draft.body })
    if (problem) {
      lines.push(`${tag} 보류: ${problem}`)
      return { lines }
    }
    if (!savePublish(place.repo, key, bundle.rev, (p) => Object.assign(p, { commit: made.commit, baseCommit: base }))) return { lines }
    return { lines: [...lines, ...publishOne(place, key).lines] }
  }
  // 2. push. 응답을 잃었으면 원격 브랜치 head 로 확인한다
  if (pub.state === "ready" && pub.commit) {
    const remote = remoteBranchHead(place.repo, pub.branch)
    if (typeof remote === "object" && remote !== null) {
      lines.push(`${tag} 대기: 원격 브랜치를 조회하지 못했다(${remote.error})`)
      return { lines }
    }
    // 열린 PR 의 다음 버전이면 push 직전에 PR 이 아직 열려 있는지 본다. 그 사이 머지되거나 닫혔으면 PR 결과(collectPr)가 옛 버전 후보로 닫는다
    if (remote !== pub.commit && pub.pr !== null) {
      const view = github().pulls.viewJson(pub.pr, "state", { cwd: place.repo })
      if (!view.ok || String(view.value.state ?? "").toUpperCase() !== "OPEN") {
        lines.push(`${tag} 대기: push 전에 PR 이 열려 있는지 확인하지 못했다`)
        return { lines }
      }
    }
    // 커밋을 만든 뒤 다른 곳이 PR 브랜치를 옮겼으면 이 커밋은 강제 push 없이 올릴 수 없다. 새 head 위에 다시 만든다
    if (typeof remote === "string" && remote !== pub.commit) {
      const ahead = git(place.repo, ["rev-list", remote, "--not", pub.commit])
      if (ahead.code !== 0 || ahead.stdout.trim()) {
        const unread = fetchHead(place.repo, `refs/heads/${pub.branch}`, remote)
        if (unread !== null) return { lines: [...lines, `${tag} 대기: 원격 브랜치를 받지 못했다(${unread})`] }
        const parent = git(place.repo, ["rev-parse", `${pub.commit}^1`])
        const found = commitBase(place, remote, draft)
        if ("error" in found) return { lines: [...lines, `${tag} 대기: 기준 브랜치를 확인하지 못했다(${found.error})`] }
        if ("commit" in found && editedElsewhere(place.repo, remote, draft, found.commit, parent.code === 0 ? parent.stdout.trim() : null))
          return { lines: [...lines, ...askAgain(place, key, bundle.rev, tag, EDITED)] }
        if (!savePublish(place.repo, key, bundle.rev, (p) => (p.commit = null))) return { lines }
        lines.push(`${tag} 원격 브랜치 ${remote.slice(0, 12)} 위에 커밋을 다시 만든다`)
        return { lines: [...lines, ...publishOne(place, key).lines] }
      }
    }
    if (remote !== pub.commit) {
      const pushed = guardedGit(request(remote), () => git(place.repo, ["push", "origin", `${pub.commit}:refs/heads/${pub.branch}`]))
      if (pushed.code !== 0) {
        const after = remoteBranchHead(place.repo, pub.branch)
        if (after !== pub.commit) {
          lines.push(`${tag} 대기: push 실패(${oneLine(pushed.stderr)})`)
          return { lines }
        }
      }
    }
    savePublish(place.repo, key, bundle.rev, (p) => {
      p.state = "pushed"
      if (p.next) {
        p.candidates = p.next
        delete p.next
      }
    })
    lines.push(`${tag} push ${pub.commit.slice(0, 12)}`)
    return { lines: [...lines, ...publishOne(place, key).lines] }
  }
  // 3. PR. 이미 연 PR 이면 문구만 맞춘다. 응답을 잃었으면 브랜치의 PR 을 조회한다
  if (pub.state === "pushed") {
    let number = pub.pr
    let url = pub.url
    if (number === null) {
      const found = branchPr(place, pub.branch, pub.commit)
      if (found && "error" in found) {
        lines.push(`${tag} 대기: 브랜치의 PR 을 조회하지 못했다`)
        return { lines }
      }
      if (found) {
        number = found.number
        url = found.url
      } else {
        preflight({ ...request(pub.commit), kind: "create" })
        const made = github().pulls.create(place.ref, { head: pub.branch, base: place.base, title: draft.title, body: draft.body }, { cwd: place.repo })
        if (!made.ok) {
          lines.push(`${tag} 대기: PR 을 열지 못했다. 다음 틱에 브랜치의 PR 을 조회해 잇는다`)
          return { lines }
        }
        url = made.value.trim().split("\n").pop() ?? ""
        number = Number(/\/pull\/(\d+)/.exec(url)?.[1] ?? NaN)
        if (!Number.isSafeInteger(number)) {
          lines.push(`${tag} 대기: PR 주소를 읽지 못했다`)
          return { lines }
        }
      }
    } else {
      preflight({ ...request(pub.commit), kind: "body" })
      const edited = github().pulls.edit(place.ref, number, { title: draft.title, body: draft.body }, { cwd: place.repo })
      if (!edited.ok) {
        lines.push(`${tag} 대기: PR 문구를 고치지 못했다`)
        return { lines }
      }
    }
    const n = number
    const u = url
    savePublish(place.repo, key, bundle.rev, (p) => {
      p.pr = n
      p.url = u
      p.state = "open"
    })
    lines.push(`${tag} PR ${u}`)
    return { lines }
  }
  return { lines }
}

// PR 의 상태를 읽는다. 머지되면 원격에 올린 버전의 후보를 merged, 닫히면 unmerged 로 닫는다.
// 다음 버전을 승인했지만 아직 push 하지 않은 동안(reserved, ready)에도 읽는다. 그 사이 옛 버전이 머지될 수 있다.
// 끝난 뒤에도 열린 후보가 남으면 게시 기록을 비워 다음 회차가 새 브랜치로 다시 게시한다
export function collectPr(place: PublishPlace, key: string): PublishStep {
  const store = readStore(place.repo)
  const bundle = store.bundles[key]
  const pub = bundle?.publish
  if (!bundle || !pub || pub.pr === null || ["merged", "closed"].includes(pub.state)) return { lines: [] }
  const got = github().pulls.viewJson(pub.pr, "state,mergeCommit,url,headRefOid", { cwd: place.repo })
  if (!got.ok) return { lines: [`KNOWLEDGE-PUBLIC ${pub.branch} 대기: PR 상태를 읽지 못했다`] }
  const state = String(got.value.state ?? "").toUpperCase()
  if (state === "OPEN") return { lines: [] }
  const merge = (got.value.mergeCommit as { oid?: unknown } | null | undefined)?.oid
  const url = pub.url ?? String(got.value.url ?? "")
  // 머지 커밋을 읽어야 요청에 머지 증거를 남긴다. 증거 없이 후보를 닫으면 회신이 검증을 통과하지 못한다
  if (state === "MERGED" && typeof merge !== "string") return { lines: [`KNOWLEDGE-PUBLIC ${pub.branch} 대기: 머지 커밋을 읽지 못했다`] }
  // 게시한 버전의 후보만 닫는다. 지금 원고는 승인 전의 다음 버전일 수 있다
  const changed = new Set(pub.candidates ?? changedCandidates(bundle.draft ?? { topics: [] }))
  // 증거를 먼저 남긴다. 후보를 닫은 뒤 끊기면 다시 남길 회차가 없다. 이 PR 이 바꾼 후보가 든 요청에만 남긴다
  if (state === "MERGED" && typeof merge === "string") {
    const mine = new Set([...changed].map((id) => candidateKey(bundle.source, id)))
    for (const n of bundle.requests) {
      // 이 요청에서만 닫은 후보(내용 충돌)는 PR 에 들어가지 않았다
      const request = store.requests[String(n)]
      if (!request?.candidates.some((ck) => mine.has(ck) && !request.results[store.candidates[ck]?.id ?? ""])) continue
      const record = readRequest(place.repo, n)
      if (record) recordRequestPr(record, { url, merge_commit: merge, deployment: "not_required", deploy_commit: null })
    }
  }
  const done = updateStore(place.repo, (s) => {
    const b = s.bundles[key]
    if (!b?.publish || b.publish.pr !== pub.pr) return false
    const merged = state === "MERGED"
    b.publish.state = merged ? "merged" : "closed"
    b.publish.mergeCommit = merged && typeof merge === "string" ? merge : null
    for (const id of changed) closeCandidate(s, b, id, merged ? { status: "merged", note: url } : { status: "unmerged", note: "PR 이 머지 없이 닫혔다. 다시 보낼지는 보내는 쪽 사용자가 정한다" })
    if (openCandidates(s, b).length) {
      b.publish = null
      b.round = (b.round ?? 1) + 1
      if (b.draft) b.draft.hash = ""
    }
    b.rev += 1
    return true
  })
  if (!done) return { lines: [] }
  // 머지돼 바뀐 기준 브랜치로 같은 주제를 기다리던 묶음이 다시 대조한다. 승인을 쓰는 중인 묶음은 원고를 비우면 게시가 멈추므로 두고, 게시 뒤 원고 단계가 다시 만든다
  if (state === "MERGED") {
    updateStore(place.repo, (s) => {
      for (const b of Object.values(s.bundles)) if (b.key !== key && b.draft?.topics.some((t) => t.action === "wait") && !["reserved", "ready"].includes(b.publish?.state ?? "")) b.draft.hash = ""
    })
  }
  return { lines: [`KNOWLEDGE-PUBLIC ${pub.branch} ${state === "MERGED" ? "머지됨" : "닫힘"} ${url}`] }
}

// 모든 후보에 결과가 생긴 요청을 한 번에 닫는다. 새로 머지한 PR 만 머지 증거다. 이미 반영된 링크는 넣지 않는다
export function replyAll(repo: string, main: string, now: string): PublishStep {
  const lines: string[] = []
  const store = readStore(repo)
  for (const request of Object.values(store.requests)) {
    if (request.replied || !requestSettled(store, request.number)) continue
    const record = readRequest(repo, request.number)
    if (!record) continue
    const results = requestResults(store, request.number)
    const summary = [...results].map(([id, r]: [string, CandidateResult]) => replyLine(id, r)).join("\n")
    // 머지 증거는 collectPr 이 이 요청의 후보를 머지한 PR 만 남긴 것이다. 다른 묶음이 머지한 후보의 링크는 요약 줄에만 남긴다.
    // 후보 결과에서 고르지 않는 까닭: 옛 버전은 묶음의 모든 요청에 증거를 남겨, 결과와 어긋나면 회신이 계속 거절된다
    const merged = (record.pr_evidence ?? []).map((pr) => pr.url)
    const done = answerRequest(repo, request.number, "done", "공개 지식 후보마다 결과가 정해졌다", main, now, {
      scopeVersion: record.scope_version ?? 1,
      result: { merged_prs: merged, deployment: "not_required", summary },
      knowledge: { mode: "auto" },
    })
    if (!done.ok) {
      lines.push(`KNOWLEDGE-PUBLIC-REPLY-FAIL ${record.id} ${done.line}`)
      continue
    }
    updateStore(repo, (s) => {
      const r = s.requests[String(request.number)]
      if (r) r.replied = true
    })
    lines.push(`KNOWLEDGE-PUBLIC-REPLY ${record.id} ${results.size}`)
  }
  return { lines }
}
