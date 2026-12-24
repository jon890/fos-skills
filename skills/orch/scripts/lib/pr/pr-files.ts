// gh pr list 와 gh pr view 의 files 는 GraphQL files(first: 100) 이라 이 개수면 뒤가 빠졌을 수 있다.
// 예약, 자동 머지, 머지 전 검사, 머지 큐가 여기서 다시 읽는다. 실패하면 예약하지 않거나 그 PR 을 머지하지 않는다.
// 다시 읽기: files 가 PR_FILES_CAP 개 이상이면 `gh repo view --json url` 로 호스트와 owner/repo 를 읽고
// `gh api --hostname <호스트> --paginate repos/<owner>/<repo>/pulls/<번호>/files` 로 받는다.
// 호스트를 아는 호출자는 slug.current 를 미리 채워 repo view 를 건너뛴다.
// gh api 는 origin 을 보지 않아 호스트를 빼면 github.com 으로 간다. 두 조회 모두 캐시를 쓰지 않는다.
// pulls files 가 GITHUB_PR_FILES_MAX 개에서 잘리면 readDiffNameStatus 로 전체를 구한다. 구하지 못하면 잘린 목록을 돌려주지 않는다.

import { isObject } from "../../core/json.ts"
import { git } from "../git.ts"
import { apiTarget } from "../github/gh.ts"
import { failureText, github } from "../github/port.ts"
import { NO_LIMIT_MS } from "../proc.ts"
import type { RunOptions, RunResult } from "../proc.ts"
import { pullRequestFiles } from "./reservations.ts"

export const PR_FILES_CAP = 100

// GitHub pulls files API 는 이 개수에서 잘린다. 그 개수면 readDiffNameStatus 로 전체를 구하고, 구하지 못하면 실패한다.
// https://docs.github.com/en/rest/pulls/pulls#list-pull-requests-files
export const GITHUB_PR_FILES_MAX = 3000

export type NameStatusFile = { filename: string; previous_filename: string | null; status: string }

const NAME_STATUS: Record<string, string> = { A: "added", M: "modified", D: "removed", T: "changed" }

// `git diff --name-status -M` 출력. 한 줄이라도 읽지 못하면 null 이다. 빠뜨린 채 나머지로 통과하지 않으려는 것이다.
// 인용된 경로(core.quotepath)는 통째로 거절한다. 따옴표를 벗겨 읽으면 경로가 달라질 수 있다.
export function parseDiffNameStatus(text: string): NameStatusFile[] | null {
  const files: NameStatusFile[] = []
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw
    if (!line) continue
    const tab = line.indexOf("\t")
    if (tab <= 0) return null
    const mark = line.slice(0, tab)
    const rest = line.slice(tab + 1)
    const renamed = /^[RC]\d*$/.exec(mark)
    if (renamed) {
      const cut = rest.indexOf("\t")
      if (cut <= 0 || rest.indexOf("\t", cut + 1) !== -1) return null
      const previous = rest.slice(0, cut)
      const filename = rest.slice(cut + 1)
      if (!filename || previous.startsWith('"') || filename.startsWith('"')) return null
      files.push({ filename, previous_filename: previous, status: mark.startsWith("R") ? "renamed" : "copied" })
      continue
    }
    const status = NAME_STATUS[mark]
    if (!status || rest.includes("\t") || rest.startsWith('"')) return null
    files.push({ filename: rest, previous_filename: null, status })
  }
  return files
}

// core.quotepath 를 끄면 한글 경로가 따옴표 없이 나온다. -c 는 diff 보다 앞이다.
// git() 이 -C 를 앞에 붙이므로 실제 명령은 `git -C <repo> -c core.quotepath=off diff ...` 다.
export function diffNameStatusArgs(base: string, head: string): string[] {
  return ["-c", "core.quotepath=off", "diff", "--name-status", "-M", `origin/${base}...${head}`]
}

export type DiffRef = {
  repo: string
  base: string
  head: string
  branch: string
  number: number
  // true 면 head 가 없을 때 pull ref 만, false 면 브랜치만 받는다. 없으면 브랜치를 받은 뒤에도 없으면 pull ref 를 받는다.
  cross?: boolean
}

// 다른 프로세스가 같은 ref 를 먼저 옮겼거나, 처음 만들었거나, 잠그고 있을 때의 git 문구다. 다시 받으면 풀린다.
// 같은 `cannot lock ref` 라도 이름이 겹치는 ref(x 와 x/y)는 다시 해도 풀리지 않아 넣지 않는다
const REF_LOCK_CONFLICT = /cannot lock ref '[^']+': (?:is at [0-9a-f]+ but expected [0-9a-f]+|reference already exists|Unable to create '[^\n]+\.lock': File exists)/
// 다시 받기 전에 쉬는 시간(ms). 개수가 다시 받는 횟수다
const REF_LOCK_WAITS_MS = [100, 200, 300]

// fetch 가 ref 잠금 충돌로 실패했을 때만 다시 한다. 다른 실패는 바로, 끝까지 풀리지 않은 충돌은 마지막 결과를 그대로 돌려준다
export function retryRefLock(fetch: () => RunResult): RunResult {
  let done = fetch()
  for (const ms of REF_LOCK_WAITS_MS) {
    if (done.code === 0 || !REF_LOCK_CONFLICT.test(done.stderr)) break
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
    done = fetch()
  }
  return done
}

// PR head 를 받은 뒤 origin/<base>...<head> 의 전체 목록. 명령이 실패하거나, 한 줄이라도 깨지거나, 상한보다 짧으면 null.
// 브랜치는 refs/heads/ 로 받는다. 이름만 적으면 git 이 같은 이름의 태그를 먼저 받는다. ref 잠금 충돌이면 다시 받는다(retryRefLock).
// 짧은 diff 는 ref 가 달라 변경이 빠진 것이다. 그 목록으로 통과시키면 3000개 너머의 파일을 놓친다.
export function readDiffNameStatus(ref: DiffRef, env?: RunOptions["env"]): NameStatusFile[] | null {
  const run = (...args: string[]) => git(ref.repo, args, { timeoutMs: NO_LIMIT_MS })
  const fetched = (what: string): boolean => retryRefLock(() => git(ref.repo, ["fetch", "-q", "origin", what], { timeoutMs: NO_LIMIT_MS, ...(env ? { env } : {}) })).code === 0
  if (!fetched(`+refs/heads/${ref.base}:refs/remotes/origin/${ref.base}`)) return null
  const hasHead = (): boolean => run("cat-file", "-e", `${ref.head}^{commit}`).code === 0
  if (!hasHead()) {
    const pull = `refs/pull/${ref.number}/head`
    const branch = `refs/heads/${ref.branch}`
    if (ref.cross === true) {
      if (!fetched(pull)) return null
    } else if (ref.cross === false) {
      if (!fetched(branch)) return null
    } else if (!fetched(branch) || !hasHead()) {
      if (!fetched(pull)) return null
    }
  }
  if (!hasHead()) return null
  const diff = run(...diffNameStatusArgs(ref.base, ref.head))
  if (diff.code !== 0) return null
  const parsed = parseDiffNameStatus(diff.stdout)
  if (!parsed || parsed.length < GITHUB_PR_FILES_MAX) return null
  return parsed
}

export type RepoSlug = { slug: string; host: string }

function repositoryTarget(repo: string): { ok: true; slug: string; host: string } | { ok: false; error: string } {
  const viewed = github().repos.info(null, "url", { cwd: repo, cache: false })
  if (!viewed.ok) return { ok: false, error: failureText(viewed.failure) }
  const url = (viewed.value as { url?: unknown }).url
  const target = typeof url === "string" ? apiTarget(url) : null
  if (!target) return { ok: false, error: "저장소 주소를 읽지 못해 잘린 PR 파일 목록을 다시 읽지 못한다" }
  return { ok: true, slug: target.slug, host: target.host }
}

function textField(row: Record<string, unknown>, key: string): string | null {
  const value = row[key]
  return typeof value === "string" && value !== "" ? value : null
}

// 행에 base, head, 브랜치가 있으면 그 값을 쓴다. 없으면 3000개에 닿은 뒤에만 pr view 로 읽는다.
function diffRef(repo: string, row: Record<string, unknown>, number: number): DiffRef | null {
  const base = textField(row, "baseRefName")
  const head = textField(row, "headRefOid")
  const branch = textField(row, "headRefName")
  const cross = typeof row.isCrossRepository === "boolean" ? row.isCrossRepository : undefined
  if (base && head && branch) return { repo, base, head, branch, number, ...(cross === undefined ? {} : { cross }) }
  const viewed = github().pulls.view(number, "baseRefName,headRefOid,headRefName,isCrossRepository", { cwd: repo })
  if (!viewed.ok || !isObject(viewed.value)) return null
  const gotBase = textField(viewed.value, "baseRefName")
  const gotHead = textField(viewed.value, "headRefOid")
  const gotBranch = textField(viewed.value, "headRefName")
  if (!gotBase || !gotHead || !gotBranch) return null
  const gotCross = typeof viewed.value.isCrossRepository === "boolean" ? viewed.value.isCrossRepository : undefined
  return { repo, base: gotBase, head: gotHead, branch: gotBranch, number, ...(gotCross === undefined ? {} : { cross: gotCross }) }
}

function cappedFilesError(number: number): string {
  return `PR ${number} 의 파일이 ${GITHUB_PR_FILES_MAX}개에서 잘려 git diff 로 전체를 읽지 못했다`
}

// files 가 PR_FILES_CAP 개 미만이면 받은 목록을 그대로 돌려준다.
// 그 개수 이상이면 pulls files API 로 다시 읽는다. 그 목록이 GITHUB_PR_FILES_MAX 개 이상이면 git diff 로 전체를 읽는다.
export function completePullFiles(
  repo: string,
  row: Record<string, unknown>,
  slug: { current: RepoSlug | null },
  env?: RunOptions["env"],
): { ok: true; files: unknown } | { ok: false; error: string; capped?: boolean } {
  const files = row.files
  if (!Array.isArray(files) || files.length < PR_FILES_CAP) return { ok: true, files }
  const number = row.number
  if (typeof number !== "number" || !Number.isInteger(number) || number <= 0) {
    return { ok: false, error: "열린 PR 번호가 없어 잘린 파일 목록을 다시 읽지 못한다" }
  }
  if (!slug.current) {
    const got = repositoryTarget(repo)
    if (!got.ok) return got
    slug.current = { slug: got.slug, host: got.host }
  }
  const got = github().pulls.files(slug.current, number, "all", { cwd: repo })
  if (!got.ok) return { ok: false, error: `PR ${number} 의 잘린 파일 목록을 다시 읽지 못했다: ${failureText(got.failure)}` }
  const listed = { data: got.value }
  if (!Array.isArray(listed.data) || listed.data.length === 0) {
    return { ok: false, error: `PR ${number} 의 파일 목록을 다시 읽었지만 비었다` }
  }
  if (listed.data.length < GITHUB_PR_FILES_MAX) return { ok: true, files: pullRequestFiles(listed.data) }
  const ref = diffRef(repo, row, number)
  const parsed = ref ? readDiffNameStatus(ref, env) : null
  if (!parsed) return { ok: false, error: cappedFilesError(number), capped: true }
  return { ok: true, files: pullRequestFiles(parsed) }
}
