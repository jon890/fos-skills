// 되풀이해 묻는 단일 쪽 REST 조회를 조건부 요청으로 보낸다. 앞 응답의 ETag 를 If-None-Match 로 주면 바뀌지 않았을 때 GitHub 가 304 를 답하고,
// 304 는 기본 한도를 쓰지 않는다. 매번 GitHub 에 물으므로 cache: false 인 조회에도 쓴다. TTL 캐시(gh-budget.ts)는 묻지 않고 답하는 것이라 이 기록을 보지 않는다.
//
// `gh api` 는 304 를 종료 코드 1, 빈 stdout, stderr `gh: HTTP 304` 로 낸다(gh 2.89.0 에서 확인). -i 를 주면 stdout 에 상태 줄과 머리말이 온다.
//
// 기록은 저장소 gh 캐시 폴더의 etag-<키>.json 이고 형식은 gh-cache.schema.ts 의 Entry 다. 키는 인증 주체, 호스트, 전체 경로와 질의의 해시다.
// 응답 머리말은 ETag 만 적는다. 쓰기가 캐시를 비울 때도 남긴다. 다음 조회가 GitHub 에 다시 묻고, 바뀐 응답은 GitHub 가 새로 준다.
import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import type { RunResult } from "../proc.ts"
import { type Entry, parseEntry } from "./gh-cache.schema.ts"

// 기록 하나의 크기, 모두 더한 크기, 개수, 보관 기간의 상한. 하나의 상한을 넘는 응답은 적지 않고, 나머지를 넘으면 오래전에 받은 것부터 지운다.
// 개수는 한 바퀴에 묻는 주소보다 많아야 한다. 적으면 차례로 도는 조회가 다시 묻기 전에 모두 지워져 바뀌지 않은 응답도 매번 한도를 쓴다.
// 열린 PR 60개면 PR, 체크 실행, 커밋 상태, 실행 목록이 240개다. 리뷰 한도를 볼 때 묻는 커밋 목록과 앞 커밋 10개의 상태까지 더하면 900개다.
// 보통은 개수보다 모두 더한 크기가 먼저 걸린다. 기록의 평균이 95KB 쯤이라(2026-12-25 실측) 350개 안팎이 남는다. 240개는 들어가고 900개는 들어가지 않는다
// 열린 PR 목록은 PR 하나에 19KB 쯤이라(2026-12-25 실측: 20개에 380KB) 한 쪽 100개면 2MB 쯤이다. 본문이 긴 저장소도 들어가게 넉넉히 둔다
export const ETAG_MAX_BYTES = 8 * 1024 * 1024
export const ETAG_MAX_TOTAL_BYTES = 32 * 1024 * 1024
export const ETAG_MAX_ENTRIES = 1000
export const ETAG_KEEP_MS = 24 * 3600_000

const PREFIX = "etag-"
// PR 하나와 목록, 바뀐 파일, 커밋 목록, 커밋이 속한 PR, 커밋의 체크 실행과 상태, Actions 실행 목록과 실행 하나, 워크플로 하나의 실행 목록
const REPEATED = /^repos\/[^/]+\/[^/]+\/(?:pulls(?:\/\d+(?:\/(?:files|commits))?)?|commits\/[^/]+\/(?:check-runs|status|pulls)|actions\/runs(?:\/\d+)?|actions\/workflows\/[^/?]+\/runs)(?:\?.*)?$/

// 조건부로 물을 수 있는 조회의 경로. `gh api [--hostname <호스트>] <경로>` 꼴만 받는다. 이어 읽기, --jq, 쓰기는 null 이다
export function conditionalPath(args: readonly string[]): string | null {
  const rest = args[1] === "--hostname" ? args.slice(3) : args.slice(1)
  return args[0] === "api" && rest.length === 1 && REPEATED.test(rest[0]) ? rest[0] : null
}

// 끝까지 이어 읽는 목록(--paginate --slurp) 가운데 거의 늘 한 쪽인 것. 100행을 넘는 PR 의 커밋이나 파일, 커밋 하나가 속한 PR 이 100개를 넘는 일은 드물다
const ONE_PAGE = /^repos\/[^/]+\/[^/]+\/(?:pulls\/\d+\/(?:files|commits)|commits\/[^/]+\/pulls)\?per_page=100$/

// 첫 쪽을 조건부로 먼저 물을 목록의 경로. `gh api [--hostname <호스트>] <경로> --paginate --slurp` 꼴만 받는다
export function conditionalList(args: readonly string[]): string | null {
  const rest = args[1] === "--hostname" ? args.slice(3) : args.slice(1)
  return args[0] === "api" && rest.length === 3 && rest[1] === "--paginate" && rest[2] === "--slurp" && ONE_PAGE.test(rest[0]) ? rest[0] : null
}

export const etagKey = (account: string, host: string, path: string): string =>
  createHash("sha256")
    .update(JSON.stringify([account, host.toLowerCase(), path]))
    .digest("hex")

export type EtagRecord = { etag: string; body: string }
// 기록을 읽고 쓰는 자리. 폴더를 쓸 수 없으면 null 을 돌려주고 쓰기는 아무 일도 하지 않는다
export type EtagStore = { read(key: string): EtagRecord | null; write(key: string, record: EtagRecord): void }

const fileOf = (root: string, key: string) => join(root, "cache", `${PREFIX}${key}.json`)

export function readEtag(root: string, key: string, now = Date.now()): EtagRecord | null {
  try {
    const entry = parseEntry(JSON.parse(readFileSync(fileOf(root, key), "utf8")))
    const usable = typeof entry.etag === "string" && /^(?:W\/)?"[^"\r\n]*"$/.test(entry.etag) && Number(entry.expires) > now && entry.result?.code === 0 && typeof entry.result.stdout === "string"
    return usable ? { etag: entry.etag!, body: entry.result!.stdout } : null
  } catch {
    return null
  }
}

export function writeEtag(root: string, key: string, { etag, body }: EtagRecord, now = Date.now()): void {
  if (Buffer.byteLength(body) > ETAG_MAX_BYTES) return
  try {
    const entry: Entry = { expires: now + ETAG_KEEP_MS, fetched: now, generation: "", scopes: {}, etag, result: { code: 0, stdout: body, stderr: "", timedOut: false } }
    mkdirSync(join(root, "cache"), { recursive: true, mode: 0o700 })
    writeFileAtomic(fileOf(root, key), JSON.stringify(entry), { mode: 0o600 })
    pruneEtags(join(root, "cache"), now)
  } catch {
    /* 기록을 못 적으면 다음에 조건 없이 묻는다. */
  }
}

export const isEtagFile = (name: string): boolean => name.startsWith(PREFIX) && name.endsWith(".json")

export function pruneEtags(dir: string, now = Date.now()): void {
  const files = readdirSync(dir)
    .filter(isEtagFile)
    .map((name) => {
      const stat = statSync(join(dir, name), { throwIfNoEntry: false })
      return { path: join(dir, name), at: stat?.mtimeMs ?? 0, size: stat?.size ?? 0 }
    })
    .toSorted((a, b) => b.at - a.at)
  let total = 0
  for (const [i, file] of files.entries()) {
    total += file.size
    if (i >= ETAG_MAX_ENTRIES || total > ETAG_MAX_TOTAL_BYTES || file.at <= now - ETAG_KEEP_MS) rmSync(file.path, { force: true })
  }
}

// `gh api -i` 출력을 머리말과 본문으로 나눈다. 상태 줄이 없으면 머리말 없이 본문만 온 것이다
export function splitHeaders(stdout: string): { head: string; body: string } {
  const end = /^HTTP\/[\d.]+ \d{3}/.test(stdout) ? /\r?\n\r?\n/.exec(stdout) : null
  return end ? { head: stdout.slice(0, end.index), body: stdout.slice(end.index + end[0].length) } : { head: "", body: stdout }
}

const notModified = (result: RunResult): boolean => result.code !== 0 && (/^HTTP\/[\d.]+ 304\b/.test(result.stdout) || /^gh: HTTP 304\b/m.test(result.stderr))

const PAGE_ROWS = 100

// 배열로 읽히지 않으면 가득 찬 것으로 본다
function rowsOf(body: string): number {
  try {
    const rows: unknown = JSON.parse(body)
    return Array.isArray(rows) ? rows.length : PAGE_ROWS
  } catch {
    return PAGE_ROWS
  }
}

export type ConditionalResult = RunResult & { notModified?: true }

// 조건부로 한 번 묻는다. 304 면 기록해 둔 본문을 성공으로 돌려준다. 보낸 기록이 없는데 304 가 오면 조건 없이 한 번 다시 묻는다.
// 실패한 응답은 머리말을 붙인 채 돌려준다. 한도 초과의 초기화 시각이 거기 있다. 부르는 쪽이 읽은 뒤 splitHeaders 로 뗀다
// more 를 주면 다음 쪽이 있는 응답을 적지 않고 more 의 결과를 준다. 첫 쪽이 가득 찬 응답도 적지 않는다. 다음 쪽이 생겨도 첫 쪽의 본문은 그대로라 304 가 올 수 있다
export function conditionalRun(args: readonly string[], key: string, store: EtagStore, run: (args: string[]) => RunResult, more?: () => RunResult): ConditionalResult {
  const known = store.read(key)
  const first = run([...args, "-i", ...(known ? ["-H", `If-None-Match: ${known.etag}`] : [])])
  if (known && notModified(first)) return { code: 0, stdout: known.body, stderr: "", timedOut: false, notModified: true }
  const result = notModified(first) ? run([...args, "-i"]) : first
  if (result.code !== 0) return result
  const { head, body } = splitHeaders(result.stdout)
  if (more && (!head || /^link:.*\brel="next"/im.test(head) || !body.trimStart().startsWith("["))) return more()
  const etag = /^etag: *((?:W\/)?"[^"\r\n]*")\s*$/im.exec(head)?.[1]
  if (etag && !(more && rowsOf(body) >= PAGE_ROWS)) store.write(key, { etag, body })
  return { ...result, stdout: body }
}

// 이어 읽는 목록을 첫 쪽만 조건부로 묻고 `--paginate --slurp` 와 같은 꼴(쪽의 배열)로 돌려준다. 다음 쪽이 있거나 목록이 아니면 원래 인자로 다시 읽는다
export function conditionalListRun(args: readonly string[], key: string, store: EtagStore, run: (args: string[]) => RunResult): ConditionalResult {
  let whole: RunResult | undefined
  const done = conditionalRun(args.slice(0, -2), key, store, run, () => (whole = run([...args])))
  return whole || done.code !== 0 ? done : { ...done, stdout: `[${done.stdout.trim()}]` }
}
