// 여러 저장소의 피드백 조회와 알림 조건. collect는 읽기 전용, notify만 원래 파일을 고친다.
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join, sep } from "node:path"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { type FeedbackBoardCache, type FeedbackBoardEntry, parseFeedbackBoardCache } from "./feedback-board-cache.schema.ts"
import { acceptedPr, duplicateOf, isCore, parse, scan, type Candidate } from "./feedback.ts"
import { remoteHost } from "../github/gh.ts"
import { github, jsonResult } from "../github/port.ts"
import { jsonOf, real, realPath, saveText } from "../fs.ts"
import { mainCheckout } from "../git.ts"
import { pathOf } from "../paths.ts"
import { stateFile } from "../state-layout.ts"
import { orcaJson } from "../orca.ts"
import { findMain } from "../coordinator/main-coordinator.ts"
import { notifyRun } from "../coordinator/run-notice.ts"
import { moveToTrash } from "../spec/spec.ts"
import { run } from "../proc.ts"
import { visitOther } from "../folder-place.ts"

export type FeedbackRepo = { name: string; path: string }
export type FeedbackRow = { repo: FeedbackRepo; candidate: Candidate; group: string; detail?: string; pr?: number; version?: string; resultStatus?: string }
export type FeedbackCollected = { rows: FeedbackRow[]; errors: string[]; core: FeedbackRepo }
const BOARD_CACHE_MS = 30 * 60 * 1000
const cacheFile = (core: FeedbackRepo) => stateFile(core.path, "feedback-board-cache.json")

function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

// 후보 폴더 하나와 그것을 함께 쓰는 등록 저장소들. Orca 에는 저장소와 그 하위 폴더, 워크트리가 따로 등록될 수 있고 이들의 후보 폴더는 하나다.
// repo 는 git 루트로 등록한 저장소이고, 그런 등록이 없으면 먼저 나온 것이다. repos 는 등록된 순서다.
// unread 는 작업 폴더를 정하지 못해 읽지 못한 이유다. 그때 dir 은 비었다. 목록에서 빼면 거기 있는 대표 후보를 없는 것으로 보고 중복 후보를 기각한다
export type FeedbackFolder = { dir: string; repo: FeedbackRepo; repos: FeedbackRepo[]; unread?: string }

// 저장소마다 후보 폴더를 도는 곳은 모두 이 목록을 돈다. 등록된 이름마다 읽으면 같은 후보를 두 번 센다
export function feedbackFolders(repos: FeedbackRepo[]): FeedbackFolder[] {
  const byDir = new Map<string, { shared: FeedbackRepo[]; unread?: string }>()
  for (const repo of repos) {
    const dirOf = () => pathOf("feedback", repo.path)
    let unread: string | undefined
    // 하나만 물었으면 그 저장소의 오류를 그대로 낸다
    const dir = repos.length > 1 ? visitOther(repo.path, dirOf, (why) => void (unread = why)) : dirOf()
    // 링크로 같은 곳을 가리키는 폴더도 하나로 본다
    const key = dir === undefined ? mainCheckout(repo.path) : realPath(dir)
    byDir.set(key, { shared: [...(byDir.get(key)?.shared ?? []), repo], unread })
  }
  return [...byDir.values()].map(({ shared, unread }) => {
    const repo = shared.find((row) => real(row.path) === mainCheckout(row.path)) ?? shared[0]
    return unread === undefined ? { dir: pathOf("feedback", repo.path), repo, repos: shared } : { dir: "", repo, repos: shared, unread }
  })
}

// collect/notify의 마지막 분류만 기록한다. 후보 파일과 메시지는 건드리지 않는다.
function saveBoardCache(collected: FeedbackCollected): void {
  const entries: FeedbackBoardEntry[] = collected.rows
    .filter((row) => row.group === "보낼 알림")
    .map((row) => ({ repo: canonical(row.repo.path), slug: row.candidate.slug, status: row.candidate.values.상태 }))
  try {
    const cache: FeedbackBoardCache = { at: Date.now(), entries }
    saveText(cacheFile(collected.core), JSON.stringify(cache))
  } catch {
    /* 캐시 오류는 collect의 후보 조회를 막지 않는다 */
  }
}

// 보드에서는 파일만 읽는다. PR 결과가 필요한 알림은 최근 collect 결과에 있을 때만 센다.
export function localFeedbackCount(repoPath: string, repos: FeedbackRepo[] = feedbackRepos(), time = Date.now()): number {
  const core = repos.find((row) => row.name === "fos-skills")
  if (!core) throw new Error("Orca 저장소 목록에 fos-skills가 없다")
  const current = canonical(repoPath)
  const coreBoard = current === canonical(core.path)
  let entries: FeedbackBoardEntry[] = []
  // 저장본이 없으면 PR 판정이 필요한 알림을 세지 않는다
  const cache = parseFeedbackBoardCache(jsonOf(cacheFile(core)))
  if (cache && time - cache.at >= 0 && time - cache.at <= BOARD_CACHE_MS) entries = cache.entries
  const sendable = new Set(entries.map((row) => `${row.repo}\t${row.slug}\t${row.status}`))
  let count = 0
  for (const { dir, repo, repos: shared, unread } of feedbackFolders(coreBoard ? repos : repos.filter((row) => canonical(row.path) === current))) {
    if (unread !== undefined || !existsSync(dir)) continue
    // 하위 폴더에서 열었어도 이 저장소의 것이다. 남긴 쪽(repo)의 경로만 보면 다른 저장소로 읽힌다
    const own = shared.some((row) => canonical(row.path) === current)
    for (const candidate of scan(dir).candidates) {
      const status = candidate.values.상태
      if (existsSync(sentMarker(candidate.file))) continue
      if (status === "후보" && (coreBoard ? isCore(candidate) || own : !isCore(candidate))) count++
      // 중복으로 기각한 core 후보는 받은 알림이 아니라 대표의 결과를 기다리는 후보다(스펙 DECISION20). 보낼 수 있을 때만 아래에서 센다
      else if ((status.startsWith("반영됨 ") || (status.startsWith("기각(") && !(isCore(candidate) && duplicateOf(candidate)))) && own) count++
      else if (coreBoard && isCore(candidate) && sendable.has(`${canonical(repo.path)}\t${candidate.slug}\t${status}`)) count++
    }
  }
  return count
}

// 세션 마무리(session/report.ts)의 판정할 개선 후보. 상태가 「후보」 인 후보를 보드 개수(localFeedbackCount)와 같은 범위로 읽기만 한다.
// core 저장소(fos-skills)면 모든 저장소의 core 후보와 이 저장소의 후보, 아니면 이 저장소의 저장소 몫 후보다.
// collectFeedback 과 달리 PR 을 조회하지 않고 캐시를 쓰지 않는다. repos 에 이 저장소가 없어도(Orca 미등록) 폴더 이름으로 더해 읽는다.
// errors 는 읽지 못한 후보 파일과 폴더다. here 는 이 저장소의 것인지다
export type PendingFeedback = {
  rows: Array<{ repo: FeedbackRepo; candidate: Candidate }>
  errors: Array<{ repo: FeedbackRepo; here: boolean; reason: string }>
}

export function pendingFeedback(repoPath: string, repos: FeedbackRepo[]): PendingFeedback {
  const current = canonical(repoPath)
  const core = repos.find((row) => row.name === "fos-skills")
  const coreBoard = core !== undefined && canonical(core.path) === current
  const here = repos.find((row) => canonical(row.path) === current) ?? { name: basename(current), path: current }
  const out: PendingFeedback = { rows: [], errors: [] }
  for (const { dir, repo, repos: shared, unread } of feedbackFolders(coreBoard ? [here, ...repos.filter((row) => row !== here)] : [here])) {
    const own = shared.includes(here)
    if (unread !== undefined) {
      out.errors.push({ repo, here: own, reason: unread })
      continue
    }
    if (!existsSync(dir)) continue
    try {
      readdirSync(dir)
    } catch (error) {
      out.errors.push({ repo, here: own, reason: (error as Error).message })
      continue
    }
    const found = scan(dir)
    for (const file of found.legacy) out.errors.push({ repo, here: own, reason: `읽지 못한 후보 형식: ${basename(file)}` })
    for (const candidate of found.candidates) {
      if (candidate.values.상태 !== "후보") continue
      if (coreBoard ? isCore(candidate) || own : own && !isCore(candidate)) out.rows.push({ repo, candidate })
    }
  }
  return out
}

type Pr = { state: string; mergeCommit?: { oid?: string } }

export function sentMarker(file: string): string {
  return `${file}.sent`
}

export function feedbackRepos(): FeedbackRepo[] {
  const got = orcaJson<{ repos?: Array<{ path?: unknown; displayName?: unknown }> }>(["repo", "list"])
  if (!got.ok) throw new Error(got.error)
  if (!Array.isArray(got.data.repos)) throw new Error("orca repo list 의 repos 가 배열이 아니다")
  return got.data.repos.filter((row) => typeof row.path === "string" && typeof row.displayName === "string").map((row) => ({ path: row.path as string, name: row.displayName as string }))
}

// lib/proc 의 run 으로 부른다(테스트가 runner 로 답한다). 0 이 아니면 execFileSync 처럼 명령과 stderr 를 담은 오류를 던진다
function command(bin: string, args: string[], cwd: string): string {
  const done = run([bin, ...args], { cwd, timeoutMs: 15_000 })
  if (done.code !== 0) throw new Error(`Command failed: ${[bin, ...args].join(" ")}\n${done.stderr}`)
  return done.stdout.trim()
}

// 셸의 GH_HOST 가 다른 호스트를 가리켜도 저장소 origin 의 호스트로 조회한다. GH_REPO 도 따르지 않는다.
// origin 호스트를 읽지 못하면 gh 가 정하게 둔다.
export function originHost(repo: string): string | undefined {
  let url: string
  try {
    url = command("git", ["remote", "get-url", "origin"], repo)
  } catch {
    return undefined
  }
  const host = remoteHost(url)
  // gh 는 ssh 형식의 remote 만 ssh 설정으로 푼다. https 등 다른 형식의 호스트는 그대로 쓴다.
  const ssh = /^ssh:\/\//i.test(url) || !/^\w+:\/\//.test(url)
  return host && ssh ? sshHostname(host, repo) : host
}

// origin 의 호스트가 ssh 별칭이면 gh 가 remote 를 풀 때처럼 `ssh -G` 의 hostname 으로 바꾼다.
// 별칭을 그대로 GH_HOST 로 주면 gh 가 어느 remote 와도 맞추지 못해 조회가 실패한다.
// *.github.com 은 gh 가 github.com 으로 보므로 그대로 둔다. ssh 를 부르지 못하면 받은 이름을 쓴다.
export function sshHostname(host: string, cwd: string): string {
  if (host === "github.com" || host.endsWith(".github.com") || !/^[a-z\d][a-z\d._-]*$/i.test(host)) return host
  try {
    const resolved = command("ssh", ["-G", host], cwd).match(/^hostname (\S+)$/m)?.[1]
    if (!resolved) return host
    return resolved === "github.com" || resolved.endsWith(".github.com") ? "github.com" : resolved
  } catch {
    return host
  }
}

export function prResult(repo: string, number: number): { state: "merged" | "closed" | "open" | "unknown"; sha?: string; error?: string } {
  try {
    const host = originHost(repo)
    const got = jsonResult<Pr>(github().pulls.viewJson(String(number), "state,mergeCommit", { cwd: repo, host, repoFromCwd: true, cache: false, timeoutMs: 15_000 }))
    if (!got.ok) return { state: "unknown", error: got.error.split("\n")[0] }
    const pr = got.data
    if (pr.state === "MERGED" && pr.mergeCommit?.oid) return { state: "merged", sha: pr.mergeCommit.oid }
    if (pr.state === "CLOSED") return { state: "closed" }
    if (pr.state === "OPEN") return { state: "open" }
    return { state: "unknown", error: "PR 결과 또는 merge commit을 읽지 못했다" }
  } catch (error) {
    return { state: "unknown", error: (error as Error).message.split("\n")[0] }
  }
}

export function versionResult(repo: string, mergeSha: string): { version?: string; error?: string } {
  try {
    try {
      command("git", ["merge-base", "--is-ancestor", mergeSha, "origin/main"], repo)
    } catch (error) {
      return { error: `반영 PR을 origin/main에서 확인하지 못했다: ${(error as Error).message.split("\n")[0]}` }
    }
    // main의 첫 부모 경로만 보면 PR 전에 갈라진 브랜치의 version commit을 잘못 고르지 않는다.
    const commits = command("git", ["log", "--first-parent", "--reverse", "--format=%H", `${mergeSha}..origin/main`, "--", ".claude-plugin/plugin.json"], repo)
      .split("\n")
      .filter(Boolean)
    for (const sha of commits) {
      const current = JSON.parse(command("git", ["show", `${sha}:.claude-plugin/plugin.json`], repo)) as { version?: string }
      let previous: { version?: string } = {}
      const parents = command("git", ["rev-list", "--parents", "-n", "1", sha], repo).split(" ")
      if (parents[1]) previous = JSON.parse(command("git", ["show", `${parents[1]}:.claude-plugin/plugin.json`], repo)) as { version?: string }
      if (!current.version) throw new Error(`${sha}의 플러그인 버전이 없다`)
      if (current.version !== previous.version) return { version: current.version }
    }
  } catch (error) {
    return { error: (error as Error).message.split("\n")[0] }
  }
  return {}
}

export function releasedVersion(repo: string, mergeSha: string): string | null {
  return versionResult(repo, mergeSha).version ?? null
}

export function collectFeedback(repos = feedbackRepos(), trash = feedbackTrash()): FeedbackCollected {
  const core = repos.find((row) => row.name === "fos-skills")
  if (!core) throw new Error("Orca 저장소 목록에 fos-skills가 없다")
  const rows: FeedbackRow[] = [],
    errors: string[] = []
  type Item = { repo: FeedbackRepo; candidate: Candidate }
  const all: Item[] = []
  // 읽지 못한 폴더의 저장소 이름과 읽지 못한 후보의 key 다. 대표가 여기 있으면 없는 것으로 보지 않는다
  const unreadRepos = new Set<string>()
  const unread = new Set<string>()
  const folders = feedbackFolders(repos)
  for (const { dir, repo, unread: why } of folders) {
    if (why !== undefined) {
      unreadRepos.add(repo.name)
      errors.push(`${repo.name}\t${why}`)
      continue
    }
    if (!existsSync(dir)) continue
    try {
      readdirSync(dir)
      // scan은 깨진 개별 파일을 legacy로 보고한다. 폴더 자체 권한 오류는 명시한다.
      const found = scan(dir)
      for (const candidate of found.candidates) all.push({ repo, candidate })
      for (const file of found.legacy) {
        errors.push(`${repo.name}\t읽지 못한 후보 형식: ${basename(file)}`)
        unread.add(`${repo.name}/${basename(file, ".md")}`)
      }
    } catch (error) {
      unreadRepos.add(repo.name)
      errors.push(`${repo.name}\t${(error as Error).message}`)
    }
  }
  const bySlug = new Map(all.map((item) => [`${item.repo.name}/${item.candidate.slug}`, item]))
  // `<저장소 이름>/<slug>` 로 적은 대표. key 는 적힌 등록 이름을 남긴 저장소의 이름으로 바꾼 값이고, found 의 repo 는 적힌 이름의 저장소다.
  // 같은 이름이 여러 폴더에 있으면 남긴 저장소의 이름인 쪽, 먼저 나온 쪽 순서로 보고 대표가 있는 첫 폴더를 쓴다.
  // seen 은 지나온 후보의 key 다. 남긴 저장소의 이름으로 다시 만나면 순환이고, 다른 등록 이름이면 그 이름을 쓰는 다음 폴더를 본다.
  // from 은 저장소 이름 없이 적은 대표를 먼저 찾을 폴더다
  const locate = (written: string, seen: ReadonlySet<string>, from?: FeedbackFolder): { key: string; found: Item | null; unread: boolean; folder?: FeedbackFolder } => {
    const slash = written.lastIndexOf("/")
    const [name, slug] = [written.slice(0, slash), written.slice(slash + 1)]
    const kept = from ? [from] : folders.filter((row) => row.repo.name === name)
    let passed: string | null = null
    for (const folder of new Set([...kept, ...folders.filter((row) => row.repos.some((repo) => repo.name === name))])) {
      const key = `${folder.repo.name}/${slug}`
      if (seen.has(key)) {
        passed ??= key
        if (kept.includes(folder)) break
        continue
      }
      if (unread.has(key) || unreadRepos.has(folder.repo.name)) return { key, found: null, unread: true }
      const repo = [folder.repo, ...folder.repos].find((row) => row.name === name)!
      // 휴지통은 등록 경로의 폴더 이름으로 나뉜다. 마지막은 한 폴더를 두 번 읽던 때의 notify 가 옮긴 자리다
      const live = bySlug.get(key)?.candidate
      if (live) return { key, found: { repo, candidate: live }, unread: false, folder }
      const records = [folder.repo, repo, folder.repos[0]].flatMap((row) => {
        const candidate = trashed(row, slug)
        return candidate ? [{ candidate, shared: sharedTrash(folder, row) }] : []
      })
      const own = records.find((record) => !record.shared)
      if (own) return { key, found: { repo, candidate: own.candidate }, unread: false, folder }
      // 어느 저장소의 기록인지 모르면 남의 결과를 알리지도, 대표가 없다고 기각하지도 않는다.
      // 읽지 못한 대표처럼 여기서 멈춘다. 다음 폴더로 넘어가면 이름만 같은 다른 후보의 결과를 알릴 수 있다
      if (records.length) return { key, found: null, unread: true }
    }
    return { key: passed ?? written, found: null, unread: false }
  }
  // 휴지통의 폴더 이름만으로는 어느 저장소의 기록인지 모른다. 등록된 다른 저장소도 같은 이름으로 옮길 수 있으면 true 다.
  // 정리와 doctor 는 git 루트의 이름으로, notify 는 남긴 저장소의 이름으로 옮긴다. 루트를 나중에 등록했거나
  // 한 폴더를 두 번 읽던 때에 옮긴 기록은 먼저 등록된 이름에 있다. 하위 폴더나 워크트리의 이름을 찾을 때는 등록된 이름을 모두 본다
  const sharedTrash = (folder: FeedbackFolder, repo: FeedbackRepo): boolean => {
    const name = basename(repo.path)
    const isRoot = real(repo.path) === mainCheckout(repo.path)
    return folders.some((other) => {
      if (other === folder) return false
      const registered = isRoot ? [other.repo, other.repos[0]] : other.repos
      return registered.some((row) => basename(row.path) === name) || other.repos.some((row) => basename(mainCheckout(row.path)) === name)
    })
  }
  const trashed = (repo: FeedbackRepo, slug: string): Candidate | null => {
    const dir = join(trash, basename(repo.path))
    try {
      const names = readdirSync(dir)
        .filter((name) => name === `${slug}.md` || new RegExp(`^${slug}\\.md\\.(?:[2-9]|[1-9]\\d+)$`).test(name))
        .sort((a, b) => Number(a.split(".md.")[1] || 1) - Number(b.split(".md.")[1] || 1))
      for (const name of names.reverse()) {
        const file = join(dir, name)
        const candidate = parse(readFileSync(file, "utf8"), file, slug)
        if (!candidate) continue
        const status = candidate.values.상태
        // 저장소 몫 대표는 채택 상태 그대로 옮겨진다(trashFinished). 휴지통에 있어도 폴더에 있을 때와 같은 결과를 알린다
        if (status.startsWith("기각(") || (isCore(candidate) ? status.startsWith("반영됨 ") : acceptedPr(candidate))) return candidate
      }
    } catch {
      /* 휴지통에 대표 기록이 없으면 계속 기다린다 */
    }
    return null
  }
  // 중복 후보의 대표. 대표가 다시 중복이면 마지막 대표까지 따라간다. 서로 가리켜 끝이 없으면 처음 가리킨 후보를 쓴다.
  // name 은 상태에 적을 대표 이름이다. 처음 가리킨 대표는 적힌 이름 그대로, 따라간 대표는 저장소 이름을 붙인다
  const representativeOf = (item: Item, duplicate: string): { name: string; found: Item | null; unread: boolean } => {
    const seen = new Set([`${item.repo.name}/${item.candidate.slug}`])
    let name = duplicate
    let at = locate(duplicate.includes("/") ? duplicate : `${item.repo.name}/${duplicate}`, seen)
    let first: Item | null = null
    for (;;) {
      if (seen.has(at.key)) return { name: duplicate, found: first ?? item, unread: false }
      seen.add(at.key)
      if (at.unread) return { name, found: null, unread: true }
      const found = at.found
      first ??= found
      const next = found && duplicateOf(found.candidate)
      if (!next) return { name, found, unread: false }
      name = next.includes("/") ? next : `${found.repo.name}/${next}`
      at = locate(name, seen, next.includes("/") ? undefined : at.folder)
    }
  }
  const prCache = new Map<string, ReturnType<typeof prResult>>()
  const versionCache = new Map<string, ReturnType<typeof versionResult>>()
  const pr = (repo: FeedbackRepo, number: number) => {
    const key = `${repo.path}#${number}`
    if (!prCache.has(key)) prCache.set(key, prResult(repo.path, number))
    return prCache.get(key)!
  }
  for (const item of all) {
    const { repo, candidate } = item
    const status = candidate.values.상태
    const base = { repo, candidate }
    if (!isCore(candidate)) {
      rows.push({ ...base, group: status.startsWith("반영됨 ") || status.startsWith("기각(") ? "받은 알림" : "저장소 몫" })
      continue
    }
    if (status.startsWith("반영됨 ") || (status.startsWith("기각(") && !duplicateOf(candidate))) {
      rows.push({ ...base, group: "받은 알림" })
      continue
    }
    const duplicate = duplicateOf(candidate)
    const resolved = duplicate ? representativeOf(item, duplicate) : null
    const representative = resolved?.found ?? null
    const source = representative ?? item
    if (resolved?.unread) {
      rows.push({ ...base, group: "조회 실패", detail: `대표 후보 ${resolved.name}을 읽지 못했거나, 휴지통 기록이 어느 저장소의 것인지 알 수 없다` })
      continue
    }
    if (duplicate && !representative) {
      rows.push({ ...base, group: "보낼 알림", resultStatus: `기각(대표 없음: ${resolved!.name})` })
      continue
    }
    if (duplicate && representative?.candidate.values.상태.startsWith("기각(")) {
      rows.push({ ...base, group: "보낼 알림", resultStatus: `기각(대표 ${resolved!.name}: ${representative.candidate.values.상태})` })
      continue
    }
    const reflected = duplicate ? /^반영됨 #([1-9]\d*) \(([^()]+)\)$/.exec(source.candidate.values.상태) : null
    if (reflected && isCore(source.candidate)) {
      rows.push({ ...base, group: "보낼 알림", pr: Number(reflected[1]), ...(reflected[2] === "저장소 PR" ? {} : { version: reflected[2] }) })
      continue
    }
    const number = acceptedPr(source.candidate)
    if (number) {
      const prRepo = isCore(source.candidate) ? core : source.repo
      const result = pr(prRepo, number)
      if (result.state === "closed") rows.push({ ...base, group: "닫힌 PR", pr: number })
      else if (result.state === "unknown") rows.push({ ...base, group: "조회 실패", pr: number, detail: result.error })
      else if (result.state === "open") rows.push({ ...base, group: "PR 머지 대기", pr: number })
      // 다른 저장소의 PR 은 플러그인 버전에 들지 않는다. 머지되면 저장소 PR 로 알린다
      else if (mainCheckout(prRepo.path) !== mainCheckout(core.path)) rows.push({ ...base, group: "보낼 알림", pr: number })
      else {
        // 버전 파일의 경로는 저장소 루트 기준이라 하위 폴더에서 부르면 커밋을 찾지 못한다
        const version = versionCache.get(result.sha!) ?? versionResult(mainCheckout(core.path), result.sha!)
        versionCache.set(result.sha!, version)
        rows.push({
          ...base,
          group: version.error ? "조회 실패" : version.version ? "보낼 알림" : "버전 대기",
          pr: number,
          ...(version.version ? { version: version.version } : {}),
          ...(version.error ? { detail: version.error } : {}),
        })
      }
    } else if (duplicate) rows.push({ ...base, group: "버전 대기", detail: `대표 후보 ${resolved!.name}의 반영 대기` })
    else if (status === "후보") rows.push({ ...base, group: isCore(candidate) ? "판정할 core 후보" : "저장소 몫" })
    else if (status.startsWith("보류(")) rows.push({ ...base, group: isCore(candidate) ? "보류" : "저장소 몫" })
  }
  const collected = { rows, errors, core }
  saveBoardCache(collected)
  return collected
}

// 옮긴 후보가 모이는 휴지통. 그 아래 저장소 폴더 이름으로 나눈다
export function feedbackTrash(): string {
  return process.env.ORCH_FEEDBACK_TRASH || join(homedir(), ".Trash", "orch-feedback")
}

export type FinishedLocal = { finished: Array<{ candidate: Candidate; why: string }>; unknown: Array<{ candidate: Candidate; pr: number }> }

// 끝난 저장소 몫 후보. 기각했거나(중복 포함) 채택한 PR 이 MERGED 인 것이다. 대상 칸이 비었거나 읽지 못하는 파일은 저장소 몫으로 보지 않는다.
// states 는 PR 번호를 한 번에 받아 상태를 돌려주고, 읽지 못한 번호는 담지 않는다. 채택한 후보가 없으면 부르지 않는다
export function finishedLocal(repo: string, states: (numbers: number[]) => Map<number, string>): FinishedLocal {
  const local = scan(pathOf("feedback", repo)).candidates.filter((candidate) => !isCore(candidate))
  const numbers = local.flatMap((candidate) => acceptedPr(candidate) ?? [])
  const found = numbers.length ? states(numbers) : new Map<number, string>()
  const out: FinishedLocal = { finished: [], unknown: [] }
  for (const candidate of local) {
    const status = candidate.values.상태
    const pr = acceptedPr(candidate)
    if (status.startsWith("기각(")) out.finished.push({ candidate, why: status })
    else if (pr && found.get(pr) === "MERGED") out.finished.push({ candidate, why: `PR #${pr} MERGED` })
    else if (pr && !found.has(pr)) out.unknown.push({ candidate, pr })
  }
  return out
}

// 고른 뒤에 파일이 바뀌었거나 사라졌으면 옮기지 않고 null 이다. 휴지통에 같은 이름이 있으면 번호를 붙인다
export function trashFinished(candidate: Candidate, dir: string): string | null {
  try {
    if (readFileSync(candidate.file, "utf8") !== candidate.text) return null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
  const dest = moveToTrash(candidate.file, dir)
  // core 였을 때 남은 전송 표시가 있으면 함께 지운다. 남으면 같은 이름의 새 후보가 이미 알린 것으로 읽힌다
  rmSync(sentMarker(candidate.file), { force: true })
  return dest
}

// 후보 파일이 읽은 글 그대로 있는가. 모아 본 뒤에 다른 쪽이 고치거나 옮긴 파일을 덮거나 알리지 않으려는 것이다
function unchanged(file: string, text: string): boolean {
  try {
    return readFileSync(file, "utf8") === text
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

// 읽은 뒤에 파일이 바뀌었거나 사라졌으면 쓰지 않고 오류를 던진다. 돌려주는 값은 저장한 글이다
export function saveStatus(candidate: Candidate, status: string): string {
  // status 의 $ 가 치환 표현으로 읽히지 않게 함수로 넘긴다
  const text = candidate.text.replace(/^- 상태: .+$/m, () => `- 상태: ${status}`)
  if (!parse(text, candidate.file, candidate.slug)) throw new Error(`상태 형식이 잘못됐다: ${candidate.file}`)
  if (!unchanged(candidate.file, candidate.text)) throw new Error(`모아 본 뒤에 파일이 바뀌었거나 사라졌다: ${candidate.file}`)
  // 상태가 새로 정해졌으니 같은 이름의 옛 후보가 남긴 전송 표시는 지운다. 남으면 이 알림을 이미 보낸 것으로 읽는다
  rmSync(sentMarker(candidate.file), { force: true })
  writeFileAtomic(candidate.file, text)
  return text
}

// 전송과 표시를 저장소마다 한 프로세스만 하게 하는 잠금. Orca 를 부르는 동안 낡은 것으로 보이지 않게 넉넉히 잡는다
const NOTIFY_STALE_MS = 5 * 60 * 1000

export function notifyFeedback(collected: FeedbackCollected, trash: string, deps: NotifyDeps = { findMain, notifyRun }): string[] {
  const lines: string[] = []
  // text 는 지금 파일에 있어야 하는 글이다
  const notices = new Map<string, Notice[]>()
  const add = (row: FeedbackRow, text: string) => notices.set(row.repo.path, [...(notices.get(row.repo.path) ?? []), { row, text }])
  for (const row of collected.rows.filter((row) => row.group === "보낼 알림")) {
    const status = row.resultStatus ?? (row.version ? `반영됨 #${row.pr} (${row.version})` : `반영됨 #${row.pr} (저장소 PR)`)
    let text: string
    try {
      text = saveStatus(row.candidate, status)
    } catch (error) {
      lines.push(`UPDATE-FAIL ${row.repo.name}\t${row.candidate.slug}\t${(error as Error).message}`)
      continue
    }
    lines.push(`UPDATED ${row.repo.name}\t${row.candidate.slug}\t${status}`)
    add(row, text)
  }
  for (const row of collected.rows.filter((row) => row.group === "받은 알림" && isCore(row.candidate))) {
    const reflected = /^반영됨 #([1-9]\d*) \(([^()]+)\)$/.exec(row.candidate.values.상태)
    if (reflected) {
      row.pr = Number(reflected[1])
      row.version = reflected[2] === "저장소 PR" ? undefined : reflected[2]
    }
    add(row, row.candidate.text)
  }
  for (const [repoPath, all] of notices) {
    const name = all[0].row.repo.name
    if (!all.some(sendable)) continue
    let locked = false
    try {
      withFileLock(
        `${pathOf("feedback", repoPath)}${sep}`,
        () => {
          locked = true
          sendNotices(repoPath, name, all.filter(sendable), trash, deps, lines)
        },
        { staleMs: NOTIFY_STALE_MS },
      )
    } catch (error) {
      // 잠그지 못하면 보내지 않고 다음 저장소로 넘어간다
      if (locked) throw error
      lines.push(`MESSAGE-FAIL ${name} ${(error as Error).message}`)
    }
  }
  return lines
}

type Notice = { row: FeedbackRow; text: string }
type NotifyDeps = { findMain: typeof findMain; notifyRun: typeof notifyRun }
// 아직 보내지 않았고 파일이 그대로인 알림. 잠금을 기다리는 동안 다른 쪽이 보냈을 수 있어 잠금 안에서 다시 본다
const sendable = ({ row, text }: Notice) => !existsSync(sentMarker(row.candidate.file)) && unchanged(row.candidate.file, text)

// 저장소 하나의 알림을 한 통으로 보내고 후보를 휴지통으로 옮긴다. 저장소 잠금 안에서 부른다.
// 보낸 표시는 전송이 끝난 뒤에 만든다. 먼저 만들면 보내다 끊긴 알림을 보낸 것으로 읽어 다시 보내지 않는다
function sendNotices(repoPath: string, name: string, group: Notice[], trash: string, deps: NotifyDeps, lines: string[]): void {
  if (!group.length) return
  const main = deps.findMain(repoPath)
  if (main.kind !== "main") {
    lines.push(`MESSAGE-SKIP ${name} ${main.kind}`)
    return
  }
  const body =
    group
      .map(({ row }) =>
        (row.resultStatus ?? row.candidate.values.상태).startsWith("기각(") && (row.resultStatus || !duplicateOf(row.candidate))
          ? `${row.candidate.title}: ${row.resultStatus ?? row.candidate.values.상태}`
          : `${row.candidate.title}: PR #${row.pr}, 버전 ${row.version ?? "저장소 PR"}`,
      )
      .join("\n") + (group.some(({ row }) => row.version) ? "\n플러그인 갱신 필요" : "")
  const sent = deps.notifyRun(main.run, "FEEDBACK", body, null, { subject: `스킬 개선 결과: ${name}`, repo: repoPath, source: "orch-feedback" })
  if (!sent.ok) {
    lines.push(`MESSAGE-FAIL ${name} ${sent.error}`)
    return
  }
  lines.push(`MESSAGE-SENT ${name} ${group.length}`)
  // 보내는 동안 다른 쪽이 고치거나 옮긴 파일에는 표시를 남기지 않고 옮기지도 않는다
  const left = group.filter(({ row, text }) => unchanged(row.candidate.file, text))
  for (const { row } of left) {
    try {
      writeFileSync(sentMarker(row.candidate.file), "전송 표시\n")
    } catch (error) {
      lines.push(`MESSAGE-MARK-FAIL ${name} ${(error as Error).message}`)
    }
  }
  for (const { row } of left) {
    try {
      lines.push(`TRASHED ${name}\t${row.candidate.slug}\t${moveToTrash(row.candidate.file, join(trash, basename(row.repo.path)))}`)
      rmSync(sentMarker(row.candidate.file), { force: true })
    } catch (error) {
      lines.push(`TRASH-FAIL ${name}\t${row.candidate.slug}\t${(error as Error).message}`)
    }
  }
}
