// PR 찾기 (브랜치마다):
//     로컬 브랜치 이름과 PR 의 head 브랜치 이름이 다르면(`<user>/<접두>-<주제>` 와 `<접두>/<주제>`) 이름 하나로는 못 찾는다.
//     아래 순서로 `gh pr list --head` 를 부르고 처음 나온 PR 을 쓴다. fork 에서 온 PR 은 건너뛴다.
//     열린 PR 이 있으면 그것을 먼저 쓰고, 있는지 모르면 닫힌 PR 로 지우지 않는다.
//       1. 브랜치의 upstream 에서 읽은 원격 브랜치 이름
//       2. `git config branch.<b>.merge`
//       3. 로컬 브랜치 이름
//       4. 이름 변형(사용자 접두 제거, 첫 하이픈을 슬래시로). 지시서의 브랜치 이름으로 만들지 않은 옛 워크트리용이다
//     어느 이름으로 찾았든 브랜치 끝 커밋이 PR HEAD 와 같거나 그 조상일 때만 그 PR 을 쓴다.
//     base 위 커밋이 0 개인 브랜치는 끝 커밋이 PR HEAD 와 정확히 같을 때만 쓴다.
//     단, 머지 큐의 update-branch 뒤 merge commit 으로 머지돼 base 위 커밋이 0 개가 된 브랜치는 끝 커밋이
//     `gh pr view --json commits` 의 커밋 목록에 있을 때 그 PR 의 브랜치로 본다. 막 만든 브랜치의 끝 커밋은
//     base 의 옛 커밋이라 목록에 없고, 목록을 읽지 못해도 인정하지 않는다.
//     예전에 머지된 PR 과 이름만 같은 새 브랜치를 「머지됨」 으로 읽어 일하는 워크트리를 지우지 않으려는 것이다.
//     이름은 맞는데 이 검사에 걸린 PR 만 있으면 「이름만 같은 PR」 로 보고 PR 없음과 같이 다룬다.
//     조회 결과는 JSON 으로 읽는다. 빈 목록이면 「PR 없음」 이고, JSON 이 아니거나 필드가 없으면 「조회 실패」 다.
//     둘 다 머지로 읽지 않는다. PR HEAD 를 끝내 받지 못해 이 브랜치의 것인지 모르는 PR 도 「조회 실패」 와 같이 다룬다.
//     PR HEAD 가 로컬에 없으면(머지 큐의 update-branch 로 앞서 간 경우) `refs/pull/<번호>/head` 를 받아 온다.
//     조회 필드의 title, isDraft, url 은 before-cleanup 의 pr 입력을 채우는 데만 쓰고 판정에는 쓰지 않는다.
//     author 는 그 입력과, CLOSED PR 이 내 PR 인지 가리는 데 쓴다(prs.ts 파일 맨 위 설명의 「내 PR」).
//
// 내 PR:
//     lib/github/gh.ts 의 ownAuthors 와 isOwnPr 로 가린다. 작성자는 config.json 의 pipeline.authors, 없으면 그 호스트의 gh 현재 사용자다.
//     호스트는 `gh repo view --json url` 의 URL 을 apiTarget 으로 읽는다.
//     목록은 --remote-branches 를 받았거나, 이 Run 의 끝난 worker 가 있는 CLOSED PR 을 처음 만났을 때 저장소마다 한 번 읽는다.
//     무조건 읽으면 pipeline.authors 가 없는 저장소의 모든 정리가 gh 현재 사용자를 조회하고, 그 조회가 실패하면 2 로 끝난다.
//     읽지 못하면(null 이거나 ConfigError) 그 저장소에서 원격 브랜치 정리와 CLOSED PR 의 터미널 정리를 하지 않고
//     stderr 에 이유를 내고 종료 코드를 2 로 둔다. 누가 내 PR 인지 모른 채 지우거나 닫지 않는다.
//
// 열린 PR 의 head:
//     같은 브랜치로 연 PR 가운데 하나가 머지됐어도 다른 하나는 열려 있을 수 있다. 원격 브랜치를 지우면 그 PR 이 닫힌다.
//     그래서 브랜치를 지우기 직전에 열린 PR 의 head 를 새로 읽고(openHeadsNow), 그 이름이 있거나 읽지 못했으면 남긴다.
//     조회는 지울 브랜치를 모두 모은 뒤 한 번만 한다. 워크트리 정리와 로컬 브랜치 정리가 지울 것이 있을 때 각각 한 번이다.
//     워크트리 정리에서는 워크트리를 모두 지운 뒤 원격 브랜치를 지우기 직전이다. 워크트리를 지우기 전에는 열린 PR 을 새로 읽지 않는다.
//     워크트리는 하나씩 기다리며 지우므로, 지우기 직전에 보려면 워크트리마다 GitHub 를 조회해야 한다. 커밋은 이미 원격이나 머지된 PR 에 있고,
//     워크트리의 로컬 브랜치는 remove-worktree.ts 가 그 이름의 열린 PR 을 새로 읽어 없을 때만 지운다.
//
import { brokenOwnerReason } from "../../lib/cleanup/owner-records.ts"
import { BY_PR, baseIsStale, git, lines, revArgs, run, trustedRefs, truthy } from "./shared.ts"
import { ConfigError } from "../../lib/config.ts"
import type { Log, Owners, Pr } from "./shared.ts"
import { PrLookup, cachedMerged, rememberMerged } from "../../lib/pr/pr-lookup.ts"
import { apiTarget, isOwnPr, readOwnAuthors, reservedError, withGhReserveErrors } from "../../lib/github/gh.ts"
import { github, jsonResult } from "../../lib/github/port.ts"
import { isObject } from "../../core/json.ts"
import { defaultBase } from "../../lib/git.ts"
import { withNext } from "../../lib/help/next.ts"
import { rewrittenInto } from "../remove-worktree.ts"

const MAX_VARIANTS = 4

// 삭제 직전에 읽는 열린 PR 수. 이만큼 찼으면 뒤가 잘렸을 수 있어 읽지 못한 것으로 본다
const OPEN_HEADS_LIMIT = 1000

// title, isDraft, url 은 before-cleanup 의 pr 입력용이다. author 는 그 입력과 CLOSED PR 의 내 PR 판정에 쓴다
const PR_FIELDS = "number,state,headRefOid,headRefName,baseRefName,isCrossRepository,title,author,isDraft,url,body"

// 저장소마다 PR 조회를 묶는다(lib/pr/pr-lookup.ts). 한 실행 안에서 같은 저장소는 같은 것을 쓴다
const lookups = new Map<string, PrLookup>()

// 저장소마다 GitHub 기본 브랜치를 한 번만 읽는다. 로컬의 origin/HEAD 를 읽고 GitHub 를 조회하지 않는다. 읽지 못하면 null 이다
const defaultBranches = new Map<string, string | null>()

// 실행이 시작될 때 비운다. 운영은 실행마다 새 프로세스라 늘 비어 있고, 같은 프로세스에서 main 을 다시 부르는 테스트만 차이가 난다
export function forgetLookups(): void {
  lookups.clear()
  defaultBranches.clear()
}

export function lookupOf(repo: string): PrLookup {
  let found = lookups.get(repo)
  if (!found) {
    found = new PrLookup(repo, PR_FIELDS)
    lookups.set(repo, found)
  }
  return found
}

// 그 이름을 head 로 둔 PR 목록. 빈 목록은 ok 와 [] 다.
// JSON 이 아니거나 목록이 아니거나 state 가 모르는 값이면 ok 가 false 다. `null` 같은 문자열이 PR 로 읽히지 않게 한다.
export function prList(repo: string, head: string): { ok: boolean; prs: Pr[] } {
  return lookupOf(repo).list(head)
}

// prList 로 물을 이름들을 한 번에 읽어 둔다. 읽지 못한 이름은 prList 가 하나씩 읽는다.
// 아직 읽지 않은 이름이 하나면 묶어도 조회 수가 줄지 않고 저장소 주소 조회만 늘 수 있어 prList 에 맡긴다
export function prefetchHeads(repo: string, names: Iterable<string>): void {
  const lookup = lookupOf(repo)
  const unread = lookup.unread(names)
  if (unread.length > 1) lookup.prefetch(unread)
}

// 로컬 브랜치 `<user>/<접두>-<주제>` 에 대응할 법한 PR head 이름. `<접두>/<주제>` 가 대표적이다.
function nameVariants(branch: string): string[] {
  const slash = branch.indexOf("/")
  const rest = slash >= 0 ? branch.slice(slash + 1) : branch
  const names = rest !== branch ? [rest] : []
  let pos = -1
  const more = MAX_VARIANTS - names.length
  for (let i = 0; i < more; i++) {
    pos = rest.indexOf("-", pos + 1)
    if (pos <= 0) break
    names.push(`${rest.slice(0, pos)}/${rest.slice(pos + 1)}`)
  }
  return names
}

// [PR head 이름, 이름이 확실한지]. upstream, branch.<b>.merge, 로컬 이름이 확실하고 변형은 확인이 필요하다.
export function prCandidates(repo: string, branch: string): [string, boolean][] {
  const names: [string, boolean][] = []
  const remote = git(repo, "config", "--get", `branch.${branch}.remote`).out
  const upstream = git(repo, "for-each-ref", "--format=%(upstream)", `refs/heads/${branch}`).out
  const prefix = `refs/remotes/${remote || "origin"}/`
  if (upstream.startsWith(prefix)) names.push([upstream.slice(prefix.length), true])
  const merge = git(repo, "config", "--get", `branch.${branch}.merge`).out
  if (merge.startsWith("refs/heads/")) names.push([merge.slice("refs/heads/".length), true])
  names.push([branch, true])
  for (const name of nameVariants(branch)) names.push([name, false])
  const seen = new Set<string>()
  return names.filter(([name]) => {
    if (!name || seen.has(name)) return false
    seen.add(name)
    return true
  })
}

// PR HEAD 가 로컬에 없으면 `refs/pull/<번호>/head` 로 받아 온다. 머지 큐의 update-branch 로 앞서 간 HEAD 가 그런 경우다.
export function ensureCommit(repo: string, pr: Pr): void {
  const head = pr.headRefOid
  if (!truthy(head) || git(repo, "cat-file", "-e", `${String(head)}^{commit}`).code === 0) return
  git(repo, "fetch", "-q", "origin", `refs/pull/${pr.number}/head`)
}

// 그 PR 이 이 브랜치의 것인지. 커밋을 받지 못했거나 git 이 답하지 못했으면 unknown 이고, 부르는 쪽은 PR 이 없는 것으로 세지 않는다
export type Belongs = "own" | "other" | "unknown"

// a 가 b 의 조상인지. git 은 아니면 1, 커밋이 없거나 읽지 못하면 그 밖의 값으로 끝난다. 확인하지 못했으면 null 이다.
// 출력 한도 초과와 실행 실패도 1 이라 이유로 가린다(lib/proc.ts). 얕은 클론은 이력이 끊겨 있어 조상인데도 1 을 낼 수 있다
export function isAncestor(repo: string, a: string, b: string): boolean | null {
  if (!a || !b) return null
  const { code, err } = git(repo, "merge-base", "--is-ancestor", a, b)
  if (code === 0) return true
  if (code !== 1 || /^ENOBUFS:|를 실행하지 못했다:/m.test(err)) return null
  return git(repo, "rev-parse", "--is-shallow-repository").out === "false" ? false : null
}

// `gh pr view --json commits` 가 돌려주는 PR 의 커밋 해시 집합. 조회가 실패하거나 모양이 다르면 null 이다.
// update-branch 로 합친 머지 커밋도 목록에 든다. gh 는 커밋을 앞쪽 100 개까지만 준다.
// 다른 서비스의 몫을 남기려고 자동 정리가 조회를 쉬었으면 "reserved" 다
function prCommitOids(repo: string, pr: Pr): Set<string> | "reserved" | null {
  let done
  try {
    done = withGhReserveErrors(() => github().pulls.viewJson(String(pr.number), "commits", { cwd: repo }))
  } catch (error) {
    if (reservedError(error)) return "reserved"
    throw error
  }
  if (!done.ok) return null
  const data: unknown = done.value
  if (!isObject(data) || !Array.isArray(data.commits)) return null
  const oids = new Set<string>()
  for (const commit of data.commits) if (isObject(commit) && typeof commit.oid === "string") oids.add(commit.oid)
  return oids
}

// 그 PR 이 이 브랜치의 것인지. 끝 커밋이 PR HEAD 와 같거나 그 조상이어야 한다.
//
// base 위 커밋이 0 개면 막 만든 브랜치일 수 있다. 그 끝 커밋은 옛 PR HEAD 의 조상(base 의 옛 커밋)이기도 하므로
// PR HEAD 와 정확히 같을 때만 인정하는 것이 기본이다. 다만 머지 큐의 update-branch 로 PR HEAD 가 앞서 가고
// 저장소가 merge commit 으로 머지하면, 머지 뒤 브랜치의 커밋이 모두 base 에 들어가 0 개이면서 끝 커밋이 PR HEAD 와 다르다.
// 이때는 끝 커밋이 그 PR 의 커밋 목록에 있을 때만 인정한다. 막 만든 브랜치의 끝 커밋은 base 의 옛 커밋이라 목록에 없다.
// 목록을 읽지 못하면 인정하지 않는다. 열린 PR 이면 모름이다. 조회를 쉰 것이면 닫힌 PR 도 모름이다. "PR 이 없다" 로 읽혀 터미널이 닫히지 않게 한다.
function belongsTo(repo: string, ref: string, base: string, pr: Pr): Belongs {
  const head = pr.headRefOid
  if (!truthy(head)) return "unknown"
  const tip = git(repo, "rev-parse", "--verify", "-q", `${ref}^{commit}`)
  if (tip.code !== 0) return "unknown"
  if (tip.out === head) return "own"
  // 어느 확인을 할지만 고르고 이 값으로 지우지 않는다. 기준 브랜치를 받지 못한 회차에도 MERGED PR 은 정리하게 shared.ts 의 git 을 거치지 않는다
  const count = run(["git", "-C", repo, "rev-list", "--count", `origin/${base}..${ref}`])
  if (count.code !== 0) return "unknown"
  if (count.out === "" || count.out === "0") {
    const oids = prCommitOids(repo, pr)
    if (oids === "reserved") return "unknown"
    if (!oids) return pr.state === "OPEN" ? "unknown" : "other"
    return oids.has(tip.out) ? "own" : "other"
  }
  const inside = isAncestor(repo, ref, String(head))
  return inside === null ? "unknown" : inside ? "own" : "other"
}

export function branchTip(repo: string, branch: string): string {
  const tip = git(repo, "rev-parse", "--verify", "-q", `refs/heads/${branch}^{commit}`)
  return tip.code === 0 ? tip.out : ""
}

// 그 브랜치의 PR. 열린 PR 을 먼저 고른다. 열린 PR 이 있는지 모르면(조회 실패, 이 브랜치의 것인지 모르는 열린 PR) blocked 이고, 닫힌 PR 을 찾았어도 내지 않는다.
// 조회 실패나 이 브랜치의 것인지 모르는 PR 이 있었으면 그 이유(failed), 이름만 같은 PR 이 있었는지(foreign)도 낸다.
// 끝 커밋이 그대로인 브랜치의 MERGED PR 은 남긴 것을 쓰고 gh 를 부르지 않는다(lib/pr/pr-lookup.ts 의 cachedMerged)
type Found = { pr: Pr | null; failed: string | null; blocked: boolean; foreign: boolean }

function findPr(repo: string, branch: string, base: string): Found {
  const tip = branchTip(repo, branch)
  const cached = tip ? cachedMerged(repo, branch, tip) : null
  if (cached) return { pr: cached, failed: null, blocked: false, foreign: false }
  let found: Pr | null = null
  let unread: string | null = null
  let unsure: string | null = null
  let foreign = false
  for (const [name] of prCandidates(repo, branch)) {
    const listed = prList(repo, name)
    if (!listed.ok) {
      unread = "조회 실패"
      continue
    }
    for (const pr of listed.prs) {
      // 닫힌 PR 을 찾은 뒤에는 열린 PR 이 더 있는지만 본다
      if (truthy(pr.isCrossRepository) || (found && pr.state !== "OPEN")) continue
      ensureCommit(repo, pr)
      const belongs = belongsTo(repo, `refs/heads/${branch}`, base, pr)
      if (belongs === "own") {
        if (pr.state === "OPEN") return { pr, failed: null, blocked: false, foreign }
        found = pr
      } else if (belongs === "other") foreign = true
      else {
        const reason = `#${pr.number} 이 이 브랜치의 것인지 확인하지 못했다`
        if (pr.state === "OPEN") unread ??= reason
        else unsure ??= reason
      }
    }
    // MERGED PR 을 찾았으면 뒤의 이름은 묻지 않는다. 커밋은 그 PR 에 다 들어 있고, 이 브랜치가 쓰는 이름의 열린 PR 은 브랜치를 지우기 직전에 다시 본다(파일 맨 위 설명의 「열린 PR 의 head」). 워크트리를 지우기 전에는 다시 보지 않는다
    if (found?.state === "MERGED") break
  }
  if (unread) return { pr: null, failed: unread, blocked: true, foreign }
  if (found?.state === "MERGED") rememberMerged(repo, branch, tip, found)
  return { pr: found, failed: unsure, blocked: false, foreign }
}

// 이번 실행에서 PR 을 찾을 브랜치들의 이름을 한 번에 읽어 둔다. 끝 커밋이 그대로인 MERGED 브랜치는 뺀다
export function prefetchPrs(repo: string, branches: Iterable<string>): void {
  const names: string[] = []
  for (const branch of branches) {
    const tip = branchTip(repo, branch)
    if (!tip || cachedMerged(repo, branch, tip)) continue
    for (const [name] of prCandidates(repo, branch)) names.push(name)
  }
  lookupOf(repo).prefetch(names)
}

// noPr: PR 이 없어서 정리하지 않은 것(조회 실패는 아니다). 「PR 없이 끝난 워크트리」 판정의 대상이다
type Merged = { ok: boolean; mergedHead: string | null; why: string; pr: Pr | null; noPr?: boolean }

export function merged(repo: string, branch: string, base: string, orphan = false): Merged {
  const { pr, failed, blocked, foreign } = findPr(repo, branch, base)
  if (pr && pr.state === "MERGED") {
    return { ok: true, mergedHead: truthy(pr.headRefOid) ? String(pr.headRefOid) : null, why: BY_PR, pr }
  }
  const state = pr ? pr.state : failed ? failed : foreign ? "이름만 같은 PR(이 브랜치의 커밋이 아니다)" : "없음"
  if (baseIsStale(repo, base)) return { ok: false, mergedHead: null, why: `PR ${state}, origin/${base} 을 받지 못해 머지됐는지 판단하지 않는다`, pr }
  if (orphan) {
    if (pr?.state !== "OPEN" && !blocked && git(repo, "merge-base", "--is-ancestor", `refs/heads/${branch}`, `refs/remotes/origin/${base}`).code === 0) {
      return { ok: true, mergedHead: null, why: `origin/${base} 에 머지됨`, pr }
    }
    return { ok: false, mergedHead: null, why: `PR ${state}, origin/${base} 에 머지됐는지 확인하지 못했다`, pr }
  }
  const track = git(repo, "for-each-ref", "--format=%(upstream:track)", `refs/heads/${branch}`).out
  if (track !== "[gone]") return { ok: false, mergedHead: null, why: `PR ${state}, upstream 이 남아 있다`, pr, noPr: !pr && !failed }
  // 원격 브랜치가 없어도 이 브랜치의 열린 PR 이 있을 수 있다
  if (pr?.state === "OPEN" || blocked) return { ok: false, mergedHead: null, why: `upstream gone, PR ${state}`, pr }
  const change = sameChangesInBase(repo, branch, base)
  if (change.kind !== "same") {
    const why = change.kind === "missing" ? `upstream gone 이지만 ${change.why}` : change.kind === "unverified" ? `upstream gone, ${change.why}` : change.why
    return { ok: false, mergedHead: null, why, pr }
  }
  return { ok: true, mergedHead: null, why: "upstream gone, base 에 없는 커밋 0 개", pr }
}

type BaseChanges = { kind: "same" } | { kind: "cherry-failed" | "merge-count-failed" | "missing" | "unverified"; why: string }

// cherry 로 후보를 거른 뒤 커밋을 다시 얹은 트리까지 확인한다. cherry 만으로는 공백과 고친 위치의 차이를 놓친다.
export function sameChangesInBase(repo: string, branch: string, base: string): BaseChanges {
  const tip = `refs/heads/${branch}`
  const baseRef = `refs/remotes/origin/${base}`
  const cherry = git(repo, "cherry", baseRef, tip)
  if (cherry.code !== 0) return { kind: "cherry-failed", why: "git cherry 실패" }
  const rows = lines(cherry.out)
  const plus = rows.filter((line) => line.startsWith("+")).length
  if (plus) return { kind: "missing", why: `base 에 없는 커밋 ${plus} 개` }
  if (!rows.every((line) => line.startsWith("-"))) return { kind: "cherry-failed", why: "git cherry 결과를 읽지 못했다" }
  const merges = mergeCommits(repo, branch, base)
  if (merges < 0) return { kind: "merge-count-failed", why: "머지 커밋 확인 실패" }
  if (merges > 0) return { kind: "missing", why: `base 에 없는 머지 커밋 ${merges} 개` }
  if (rows.length && !rewrittenInto(repo, tip, [baseRef])) return { kind: "unverified", why: "같은 변경으로 보이지만 확인하지 못했다" }
  return { kind: "same" }
}

// base 에 없는 머지 커밋 수. git cherry 는 머지 커밋을 보지 않아, 충돌을 풀며 고친 내용처럼 거기에만 있는 변경을 놓친다. 확인하지 못하면 -1 이다.
function mergeCommits(repo: string, branch: string, base: string): number {
  const range = `refs/remotes/origin/${base}..refs/heads/${branch}`
  const all = git(repo, "rev-list", "--count", range)
  const plain = git(repo, "rev-list", "--count", "--no-merges", range)
  return all.code === 0 && plain.code === 0 ? Number(all.out) - Number(plain.out) : -1
}

// 원격에도 머지된 PR HEAD 에도 없는 커밋 수. cherry 로 판정했으면 이미 base 에 있으므로 0 이다. 확인하지 못하면 -1 이다.
// 원격 브랜치를 모두 받지 못한 회차에는 받은 것만 원격으로 센다. dir 은 ref 를 읽을 워크트리다
export function unpushed(repo: string, ref: string, base: string, mergedHead: string | null, byCherry: boolean, dir = repo): number {
  if (byCherry) return 0
  const args = ["rev-list", ref, "--not", ...revArgs(trustedRefs(repo, base))]
  if (mergedHead && git(dir, "cat-file", "-e", `${mergedHead}^{commit}`).code === 0) args.push(mergedHead)
  const done = git(dir, ...args)
  return done.code === 0 ? lines(done.out).length : -1
}

// 기준 브랜치가 아니어도 배포나 통합에 오래 쓰는 브랜치 이름. 이 브랜치를 head 로 둔 PR 이 머지돼도 지우지 않는다.
// machine-cleanup 의 KEEP_BRANCHES 와 겹치지만, 그 스킬은 자기 폴더 밖을 import 하지 못해 각자 둔다(docs/code-architecture.md 의 「import 범위」)
const LONG_LIVED = new Set(["main", "master", "develop", "dev", "staging", "production", "alpha", "beta"])

function defaultBranch(repo: string): string | null {
  let found = defaultBranches.get(repo)
  if (found === undefined) {
    found = defaultBase(repo)
    defaultBranches.set(repo, found)
  }
  return found
}

// 이름만으로 지키는 브랜치의 이유. 로컬 삭제, deleteRemote, --remote-branches 가 모두 이 판정을 쓴다
export function longLivedReason(repo: string, branch: string, base: string): string | null {
  if (branch === base || branch.startsWith("release/")) return "기준 브랜치나 release 브랜치"
  if (LONG_LIVED.has(branch)) return "오래 쓰는 브랜치"
  if (branch === defaultBranch(repo)) return "저장소의 기본 브랜치"
  return null
}

export function protectedReason(repo: string, branch: string, base: string): string | null {
  const longLived = longLivedReason(repo, branch, base)
  if (longLived) return longLived
  // 열린 PR 의 base 목록을 저장소마다 한 번 읽는다. 읽지 못했거나 잘렸으면 이 이름만 따로 묻는다
  const bases = lookupOf(repo).openBases()
  if (bases) return bases.has(branch) ? "다른 열린 PR 의 base 이거나 조회 실패" : null
  const done = github().pulls.list({ state: "open", base: branch, fields: "number", jq: "length" }, { cwd: repo, cache: false })
  // 옛 판정 그대로: 0 이 아닌 종료나 빈 줄도 0 도 아닌 출력이면 막는다. 빈 출력은 해석 실패로 오지만 막지 않는다
  const out = done.ok ? String(done.value) : done.failure.kind === "parse" ? done.failure.stdout.trim() : null
  if (out === null || (out !== "" && out !== "0")) return "다른 열린 PR 의 base 이거나 조회 실패"
  return null
}

// 열린 PR 의 head 브랜치 이름. 캐시와 이 실행이 앞서 읽은 목록을 쓰지 않고 새로 읽는다. fork 의 브랜치는 이 저장소의 것이 아니라 뺀다.
// 읽지 못했거나 목록이 잘렸으면 null 이다
export function openHeadsNow(repo: string): Set<string> | null {
  const query = { state: "open", limit: OPEN_HEADS_LIMIT, fields: "headRefName,isCrossRepository" }
  const done = jsonResult<unknown>(github().pulls.list(query, { cwd: repo, cache: false, refresh: true, repoFromCwd: true, lookup: "open-prs" }))
  if (!done.ok || !Array.isArray(done.data) || done.data.length >= OPEN_HEADS_LIMIT) return null
  const heads = new Set<string>()
  for (const pr of done.data) {
    if (!isObject(pr) || typeof pr.headRefName !== "string") return null
    if (!truthy(pr.isCrossRepository)) heads.add(pr.headRefName)
  }
  return heads
}

// 열린 PR 때문에 그 이름의 브랜치를 남기는 이유. heads 는 openHeadsNow 의 결과다
export function openHeadReason(heads: ReadonlySet<string> | null, names: readonly string[]): string | null {
  if (!heads) return "열린 PR 을 다시 읽지 못했다"
  const open = names.find((name) => heads.has(name))
  return open === undefined ? null : `열린 PR 의 head 다 (${open})`
}

export type RemotePlan = { names: string[]; expect: string | null }

// 지울 원격 브랜치 이름과, 그 끝점이 가져야 할 커밋. 커밋을 읽지 못했으면 null 이고 deleteRemote 가 남긴다. 로컬 브랜치를 지우기 전에 만든다.
export function remotePlan(repo: string, branch: string, pr: Pr | null): RemotePlan {
  const names = prCandidates(repo, branch)
    .filter(([, exact]) => exact)
    .map(([name]) => name)
  if (pr && !truthy(pr.isCrossRepository) && truthy(pr.headRefName)) names.unshift(String(pr.headRefName))
  const expect = pr && pr.state === "MERGED" ? (truthy(pr.headRefOid) ? String(pr.headRefOid) : null) : branchTip(repo, branch) || null
  return { names: [...new Set(names)], expect }
}

// heads 는 지우기 직전에 읽은 openHeadsNow 의 결과다
export function deleteRemote(repo: string, plan: RemotePlan, heads: ReadonlySet<string> | null, base: string, apply: boolean, log: Log): void {
  for (const name of plan.names) {
    const protectedBy = protectedReason(repo, name, base)
    const unread = protectedBy ? null : brokenOwnerReason(repo, { branch: name })
    const reason = protectedBy ?? openHeadReason(heads, [name]) ?? unread
    if (reason) {
      // 로컬 브랜치는 이미 지웠을 수 있어 그냥 다시 돌리면 이 원격 브랜치를 찾지 못한다
      const next = apply && (!heads || unread) && !protectedBy ? "`orch cleanup sweep --remote-branches` 로 대상을 보고 `--apply` 를 붙여 다시 돌린다" : null
      log(withNext(`  원격 브랜치 남김 ${name}: ${reason}`, next))
      continue
    }
    const listed = git(repo, "ls-remote", "--heads", "origin", `refs/heads/${name}`)
    if (listed.code !== 0) {
      log(`  원격 브랜치 확인 실패 ${name}`)
      continue
    }
    if (!listed.out) {
      log(`  원격 브랜치 이미 없음 ${name}`)
      continue
    }
    const tip = listed.out.split(/\s+/)[0]
    if (!plan.expect) {
      log(`  원격 브랜치 남김 ${name}: 끝점과 견줄 커밋을 읽지 못했다`)
      continue
    }
    if (tip !== plan.expect) {
      log(`  원격 브랜치 남김 ${name}: 끝점이 머지된 커밋과 다르다`)
      continue
    }
    if (apply) {
      // 확인한 끝점일 때만 지운다. 그사이 push 된 커밋이 있으면 거부된다. 이름만 적으면 이름이 같은 원격 태그를 지울 수 있다
      const done = git(repo, "push", "-q", `--force-with-lease=refs/heads/${name}:${tip}`, "origin", "--delete", `refs/heads/${name}`)
      // 실패 줄로 내면 도움말이 조건 없는 삭제를 권하므로(lib/help/cleanup.ts) 남김 줄로 낸다
      if (done.code !== 0 && done.err.includes("stale info")) log(`  원격 브랜치 남김 ${name}: 확인한 뒤 원격 끝점이 바뀌었다`)
      else log(done.code === 0 ? `  원격 브랜치 삭제 ${name}` : `  원격 브랜치 삭제 실패 ${name}: ${done.err}`)
    } else {
      log(`  원격 브랜치를 지울 것 ${name}`)
    }
  }
}

// 작성자 목록을 저장소마다 처음 쓸 때 한 번 읽는다. prs.ts 파일 맨 위 설명의 「내 PR」 이 정한다.
// 읽지 못하면(null 이거나 ConfigError) onFail 을 한 번 부르고, 그 뒤로도 null 을 돌려준다
export function ownersOf(repo: string, onFail: (why: string) => void): Owners {
  let read = false
  let found: string[] | null = null
  return () => {
    if (read) return found
    read = true
    try {
      const view = jsonResult<unknown>(github().repos.info(null, "url", { cwd: repo }))
      const url = view.ok && isObject(view.data) && typeof view.data.url === "string" ? view.data.url : ""
      const host = apiTarget(url)?.host
      if (!view.ok) onFail(view.error)
      else if (!host) onFail(`gh repo view 의 URL 을 읽지 못했다: ${JSON.stringify(url)}`)
      else {
        const own = readOwnAuthors(repo, host)
        found = own.authors
        if (!own.authors) onFail(`${host} 의 gh api user 실패. config.json 의 pipeline.authors 로 준다${own.why && `: ${own.why}`}`)
      }
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e
      onFail(e.message)
    }
    return found
  }
}

// 작성자를 읽지 못한 PR 은 내 PR 로 보지 않는다
export function ownPr(pr: Pr, authors: string[]): boolean {
  const login = isObject(pr.author) && typeof pr.author.login === "string" ? pr.author.login : ""
  return login !== "" && isOwnPr({ author: { login } }, authors)
}

export function hasCommit(repo: string, oid: string): boolean {
  return git(repo, "cat-file", "-e", `${oid}^{commit}`).code === 0
}
