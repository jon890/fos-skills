// PreToolUse(Bash): worker 터미널이 재리뷰 상한에 닿은 PR에 설정의 리뷰 요청 댓글을 다는 호출을 거부한다.
// worker 터미널이 코디네이터 확인 표지(lib/review/review-bot.ts 의 REVIEW_CAP_CONFIRM_PREFIX)를 담은 댓글을 다는 호출도 거부한다.
// 그 표지는 on_cap: coordinator 에서 상한 회차를 넘기는 근거라 코디네이터만 단다.
// 회차를 읽지 못하거나 worker 인지 확인하지 못하면 막지 않는다(fail-open).
// 훅 프로세스가 시간을 넘겨 죽으면 Claude Code 도 명령을 실행한다. gh 조회는 그 전에 끊는다.
//
// 읽는 명령: `gh pr comment`, `gh pr review <번호> --comment --body ...`, `gh api` 의 댓글 POST. `gh pr -R o/r comment` 처럼 저장소 옵션이 사이에 와도,
// `timeout 5 gh ...` 로 감싸도 읽는다.
// 읽지 못하는 것: `gh issue comment`, `gh pr review -c`, `env -u X gh`, 따옴표로 감싼 gh, `bash -c` 의 글, timeout 이 아닌 실행 도구 뒤의 gh,
// `cd ~/repo` 로 옮긴 폴더. 실수를 막는 장치이고 일부러 피하는 것은 막지 않는다.
//
// 요청 댓글이나 확인 표지로 확정되기 전에는 설정만 본다. orca 와 gh 는 그 뒤에, worker 로 확인된 뒤에만 부른다.
import { readFileSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"
import { autoMergeConfig, DEFAULT_REVIEW_MAX_ROUNDS } from "../scripts/core/auto-merge.ts"
import { loadConfig } from "../scripts/lib/config.ts"
import { apiTarget } from "../scripts/lib/github/gh.ts"
import { github } from "../scripts/lib/github/port.ts"
import { loadBotReviewSnapshot, REVIEW_CAP_CONFIRM_PREFIX, reviewRounds } from "../scripts/lib/review/review-bot.ts"
import type { ReviewTarget } from "../scripts/lib/review/review-bot.ts"
import { limitStateWait } from "../scripts/lib/state-layout.ts"
import { activeWorkers } from "../scripts/lib/worker/worker-terminal.ts"
import { commandStart, directRun, hookInvocation, literalHeredocs, mask, pieces, stripHeredocs } from "./shell-text.ts"
import { enterFolder } from "./lib/worktree-path.ts"

const COMMENT_PATH = /(?:^|\/)repos\/([^/]+)\/([^/]+)\/(?:issues|pulls)\/(\d+)\/comments\/?$/
const PULL_URL = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/
// 붙여 쓴 값에는 줄바꿈도 든다
const FIELD_FLAG = /^(?:-f|-F|--field|--raw-field)(?:=([^]*))?$/
const BODY_FLAG = /^(?:--body|--body-file|-b|-F)(?:=([^]*))?$/
const LOOKUP_MS = 4000
const WORKER_MS = 3000
const BUDGET_MS = 8000

// pr 은 gh pr view 에 넘길 선택자(번호, 브랜치 이름)다. 빈 문자열이면 지금 브랜치의 PR 이다.
// repo 는 gh --repo 에 넘길 [HOST/]OWNER/REPO 다. null 이면 cwd 의 저장소다.
// cwd 는 앞선 cd 를 따라간 실행 폴더다. cd 대상을 모르면 훅의 작업 폴더다.
export type ReviewCommentPost = { pr: string; repo: string | null; cwd: string; bodies: string[]; uncertain: boolean }

function unquoteWord(token: string): string | null {
  let out = ""
  for (let i = 0; i < token.length; i++) {
    const ch = token[i]
    if (ch === "'") {
      const end = token.indexOf("'", i + 1)
      if (end < 0) return null
      out += token.slice(i + 1, end)
      i = end
      continue
    }
    if (ch === '"') {
      let end = i + 1
      while (end < token.length && token[end] !== '"') end += token[end] === "\\" ? 2 : 1
      if (end >= token.length) return null
      const inner = token.slice(i + 1, end)
      // 역슬래시로 막은 $ 와 백틱은 글자다
      if (/[$`]/.test(inner.replace(/\\[^]/g, ""))) return null
      out += inner.replace(/\\([$`"\\])/g, "$1")
      i = end
      continue
    }
    if (ch === "\\") {
      if (i + 1 >= token.length) return null
      out += token[i + 1]
      i++
      continue
    }
    if (ch === "$" || ch === "`") return null
    out += ch
  }
  return out
}

// cwd 가 null 이면 앞선 cd 의 대상을 몰라 상대 경로를 읽지 않는다.
function readLiteralFile(path: string, cwd: string | null): string | null {
  if (!path || path === "-" || /[$`]/.test(path)) return null
  if (cwd === null && !isAbsolute(path)) return null
  try {
    return readFileSync(cwd === null ? path : resolve(cwd, path), "utf8")
  } catch {
    return null
  }
}

type Token = { raw: string }

function tokensOf(original: string, masked: string, start: number, end: number): Token[] {
  const out: Token[] = []
  // `(gh ...)`, `x=$(gh ...)` 의 닫는 괄호는 마지막 값의 글자가 아니다. 따옴표 안의 괄호는 가려져 있다
  // `a;b` 처럼 연산자가 낱말에 붙어 있어도 조각 끝에서 자른다. 조각만 떼어 읽어야 조각마다 뒤의 글을 다시 읽지 않는다
  for (const match of masked.slice(start, end).matchAll(/[^\s()]+/g)) out.push({ raw: original.slice(start + match.index, start + match.index + match[0].length) })
  return out
}

function findGh(tokens: Token[]): number {
  let timed = false
  for (let i = 0; i < tokens.length; i++) {
    const word = tokens[i].raw
    if (word === "timeout") timed = true
    if (timed && /^(?:timeout$|-|[\d.]+[smhd]?$)/.test(word)) {
      if (word === "-s" || word === "--signal") i++
      continue
    }
    if (/^\w+=\S+$/.test(word) || word === "command" || word === "env") continue
    return /(?:^|\/)gh$/.test(word) ? i : -1
  }
  return -1
}

// gh api 는 메서드를 적지 않아도 필드 인자(-f, -F, --input)가 있으면 POST 로 보낸다.
// 명시한 메서드가 있으면 그것을 따른다.
function isPost(tokens: Token[], from: number): boolean {
  let method: string | null = null
  let fields = false
  for (let i = from; i < tokens.length; i++) {
    const word = unquoteWord(tokens[i].raw)
    if (word === null) continue
    const glued = /^(?:-X|--method=)(.+)$/.exec(word)
    if (glued) method = glued[1]
    else if (word === "-X" || word === "--method") method = unquoteWord(tokens[++i]?.raw ?? "") ?? ""
    else if (FIELD_FLAG.test(word) || /^-[fF]\S/.test(word) || word === "--input" || word.startsWith("--input=")) fields = true
  }
  return method === null ? fields : method.toUpperCase() === "POST"
}

type Located = { pr: string; repo: string | null }

function slugOf(owner: string, name: string, host: string | null): string | null {
  // {owner}/{repo} 자리표시는 gh 가 작업 폴더의 저장소로 바꾼다.
  if (/[{}]/.test(owner + name)) return null
  return host ? `${host}/${owner}/${name}` : `${owner}/${name}`
}

// gh api 의 REST 경로에서 PR 번호와 저장소를 읽는다. 전체 URL 이면 그 호스트를, 아니면 --hostname 을 쓴다.
function commentTarget(token: string, hostname: string | null): Located | null {
  const word = unquoteWord(token)
  if (!word) return null
  const url = /^https?:\/\/([^/]+)/.exec(word)
  const path = word.replace(/^https?:\/\/[^/]+/, "").split("?")[0]
  const match = COMMENT_PATH.exec(path)
  if (!match) return null
  const host = url ? (url[1] === "api.github.com" ? "github.com" : url[1]) : hostname
  return { pr: match[3], repo: slugOf(match[1], match[2], host) }
}

// word 는 따옴표를 푼 글이다. 한 번 더 풀면 본문의 아포스트로피와 `$` 를 셸 글자로 읽는다
function fieldBody(word: string | null, cwd: string | null, file: boolean): string | null | undefined {
  if (word === null) return null
  if (!word.startsWith("body=")) return undefined
  const value = word.slice("body=".length)
  // -F/--field 만 @경로를 파일로 읽는다. -f/--raw-field 의 @codex review 는 글 그대로다.
  if (file && value.startsWith("@")) return readLiteralFile(value.slice(1), cwd)
  return value
}

function inputBody(path: string, cwd: string | null): string | null {
  const text = readLiteralFile(path, cwd)
  if (text === null) return null
  try {
    const parsed: unknown = JSON.parse(text)
    const body = parsed && typeof parsed === "object" ? (parsed as { body?: unknown }).body : undefined
    return typeof body === "string" ? body : null
  } catch {
    return null
  }
}

function collectBodies(tokens: Token[], from: number, cwd: string | null, api: boolean): { bodies: string[]; uncertain: boolean } {
  const bodies: string[] = []
  let uncertain = false
  const keep = (body: string | null) => {
    if (body === null) uncertain = true
    else bodies.push(body)
  }
  for (let i = from; i < tokens.length; i++) {
    const word = unquoteWord(tokens[i].raw)
    if (word === null) continue
    if (api) {
      // --input 은 요청 본문 파일이다. JSON 의 body 를 읽고, 읽지 못하면 본문을 모른다고 남긴다.
      const input = /^--input(?:=(.*))?$/.exec(word)
      if (input) {
        const path = input[1] ?? (tokens[i + 1] ? unquoteWord(tokens[++i].raw) : null)
        keep(path === null ? null : inputBody(path, cwd))
        continue
      }
      const gluedRaw = /^-f(body=[^]*)$/.exec(word)
      const gluedFile = /^-F(body=[^]*)$/.exec(word)
      if (gluedRaw || gluedFile) {
        keep(fieldBody((gluedRaw ?? gluedFile)![1], cwd, Boolean(gluedFile)) ?? null)
        continue
      }
      const field = FIELD_FLAG.exec(word)
      if (!field) continue
      const file = word === "-F" || word === "--field" || word.startsWith("-F=") || word.startsWith("--field=")
      if (field[1] !== undefined) {
        if (field[1].startsWith("body=")) keep(fieldBody(field[1], cwd, file) ?? null)
        continue
      }
      const next = tokens[++i]
      if (!next) {
        uncertain = true
        continue
      }
      const parsed = fieldBody(unquoteWord(next.raw), cwd, file)
      if (parsed !== undefined) keep(parsed)
      continue
    }
    const gluedBody = /^-b([^]+)$/.exec(word)
    if (gluedBody && !word.startsWith("-b=")) {
      keep(gluedBody[1])
      continue
    }
    const bodyFlag = BODY_FLAG.exec(word)
    if (!bodyFlag) continue
    const file = word.startsWith("--body-file") || word.startsWith("-F")
    const attached = bodyFlag[1]
    const value = attached !== undefined ? attached : tokens[++i] ? unquoteWord(tokens[i].raw) : null
    if (file) keep(value === null ? null : readLiteralFile(value, cwd))
    else keep(value)
  }
  return { bodies, uncertain }
}

// `gh pr comment` 의 comment 나 `gh pr review --comment` 의 review 의 자리. 아니면 -1 이다. 사이에는 저장소 옵션 하나만 온다
function verbAt(tokens: Token[], pr: number, reviewComment: boolean): number {
  const option = tokens[pr + 1]?.raw ?? ""
  const at = pr + (option === "-R" || option === "--repo" ? 3 : /^(?:-R|--repo=)/.test(option) ? 2 : 1)
  const verb = tokens[at]?.raw
  return verb === "comment" || (verb === "review" && reviewComment) ? at : -1
}

// gh pr comment 의 대상 PR 과 저장소를 읽는다. PR URL 이 저장소를 정하고, 없으면 --repo 를 쓴다.
// 선택자는 번호, URL, 브랜치 이름이고 생략하면 지금 브랜치의 PR 이다.
function prFromComment(tokens: Token[], from: number): Located {
  let pr: string | null = null
  let fromUrl: string | null = null
  let flagRepo: string | null = null
  for (let i = from; i < tokens.length; i++) {
    const word = unquoteWord(tokens[i].raw)
    if (word === null) continue
    if (word.startsWith("-")) {
      const repoFlag = /^(?:--repo=|-R=?)(.+)$/.exec(word)
      if (repoFlag) flagRepo = repoFlag[1]
      else if (word === "--repo" || word === "-R") flagRepo = unquoteWord(tokens[++i]?.raw ?? "")
      else if (!word.includes("=") && /^(?:--body|--body-file|-b|-F)$/.test(word)) i++
      continue
    }
    if (pr !== null) continue
    const pull = PULL_URL.exec(word)
    if (pull) {
      pr = pull[4]
      fromUrl = `${pull[1]}/${pull[2]}/${pull[3]}`
    } else pr = word
  }
  return { pr: pr ?? "", repo: fromUrl ?? flagRepo }
}

function hostnameFlag(tokens: Token[], from: number): string | null {
  for (let i = from; i < tokens.length; i++) {
    const word = unquoteWord(tokens[i].raw)
    if (word === null) continue
    if (word.startsWith("--hostname=")) return word.slice("--hostname=".length)
    if (word === "--hostname") return unquoteWord(tokens[i + 1]?.raw ?? "")
  }
  return null
}

function cdTarget(dir: string | null, raw: string | undefined): string | null {
  const target = raw === undefined ? null : unquoteWord(raw)
  if (!target || target === "-" || target.startsWith("~") || target.startsWith("-")) return null
  if (isAbsolute(target)) return target
  return dir === null ? null : enterFolder(dir, target)
}

export function reviewCommentPosts(command: string, cwd: string): ReviewCommentPost[] {
  // 따옴표 구분자의 cat heredoc 은 본문을 알 수 있어 작은따옴표 글로 바꿔 읽는다
  const text = stripHeredocs(literalHeredocs(command, (body) => `'${body.replaceAll("'", "'\\''")}'`))
  const masked = mask(text)
  const posts: ReviewCommentPost[] = []
  // 앞 조각의 cd 를 따라가 실행 폴더를 정한다. 대상이 리터럴이 아니면 null(모름)이다.
  let dir: string | null = cwd
  for (const piece of pieces(masked)) {
    const start = commandStart(masked, piece)
    const tokens = tokensOf(text, masked, start, piece.end)
    // 괄호 안의 cd 는 바깥 명령의 폴더를 바꾸지 않아 따라가지 않는다
    if (unquoteWord(tokens[0]?.raw ?? "") === "cd" && !masked.slice(piece.start, start).includes("(")) {
      dir = cdTarget(dir, tokens[1]?.raw)
      continue
    }
    const ghAt = findGh(tokens)
    if (ghAt < 0) continue
    const reviewComment = tokens.some((token) => token.raw === "--comment")
    const prAt = tokens.findIndex((token, index) => index > ghAt && token.raw === "pr" && verbAt(tokens, index, reviewComment) >= 0)
    if (prAt >= 0) {
      const args = tokens.toSpliced(verbAt(tokens, prAt, reviewComment), 1)
      const located = prFromComment(args, prAt + 1)
      const collected = collectBodies(args, prAt + 1, dir, false)
      if (collected.bodies.length === 0 && !collected.uncertain) continue
      posts.push({ ...located, cwd: dir ?? cwd, ...collected })
      continue
    }
    if (!tokens.some((token, index) => index > ghAt && token.raw === "api")) continue
    if (!isPost(tokens, ghAt + 1)) continue
    const hostname = hostnameFlag(tokens, ghAt + 1)
    let located: Located | null = null
    for (let i = ghAt + 1; i < tokens.length && !located; i++) located = commentTarget(tokens[i].raw, hostname)
    if (!located) continue
    const collected = collectBodies(tokens, ghAt + 1, dir, true)
    if (collected.bodies.length === 0 && !collected.uncertain) continue
    posts.push({ ...located, cwd: dir ?? cwd, ...collected })
  }
  return posts
}

export function bodyMatchesRequest(body: string, comments: readonly string[]): boolean {
  const wanted = new Set(comments.map((comment) => comment.trim()).filter((comment) => comment.length > 0))
  if (wanted.has(body.trim())) return true
  return body.split(/\r?\n/).some((line) => {
    const trimmed = line.trim()
    return trimmed.length > 0 && wanted.has(trimmed)
  })
}

function denial(pr: string, rounds: number, limit: number): string {
  return `PR #${pr} 재리뷰 ${rounds}/${limit}회차가 상한에 닿았다. worker 는 요청 댓글을 직접 달지 않는다. 코디네이터에게 ask 로 넘기고, 답이 없으면 기다린다.`
}

const CONFIRM_DENIAL = "코디네이터 확인 표지(orch-review-cap-confirm)는 코디네이터만 단다. worker 는 상한 회차의 지적을 고치고 스레드를 해결한 뒤 준비됨을 보낸다."

async function isWorkerTerminal(deadline: number): Promise<boolean> {
  const handle = process.env.ORCA_TERMINAL_HANDLE
  if (!handle) return false
  try {
    const workers = await activeWorkers([handle], { deadline })
    return workers.ok && workers.found.has(handle)
  } catch {
    return false
  }
}

async function blockReason(command: string, cwd: string): Promise<string | null> {
  const posts = reviewCommentPosts(command, cwd).filter((post) => post.bodies.length > 0)
  if (posts.length === 0) return null
  const confirming = posts.some((post) => post.bodies.some((body) => body.includes(REVIEW_CAP_CONFIRM_PREFIX)))
  if (confirming && (await isWorkerTerminal(Date.now() + WORKER_MS))) return CONFIRM_DENIAL
  let comments: string[] = []
  let limit = DEFAULT_REVIEW_MAX_ROUNDS
  try {
    const review = autoMergeConfig(loadConfig(cwd)).review
    comments = (review?.trustedBots ?? []).flatMap((bot) => (bot.requestComment ? [bot.requestComment] : []))
    limit = review?.maxRounds ?? DEFAULT_REVIEW_MAX_ROUNDS
  } catch {
    return null
  }
  const matched = posts.filter((post) => post.bodies.some((body) => bodyMatchesRequest(body, comments)))
  if (matched.length === 0) return null
  const handle = process.env.ORCA_TERMINAL_HANDLE
  if (!handle) return null
  const started = Date.now()
  const left = () => BUDGET_MS - (Date.now() - started)
  let workers: Awaited<ReturnType<typeof activeWorkers>>
  try {
    workers = await activeWorkers([handle], { deadline: Date.now() + Math.min(WORKER_MS, Math.max(left(), 0)) })
  } catch {
    return null
  }
  if (!workers.ok || !workers.found.has(handle)) return null
  let looked = false
  for (const post of matched) {
    const timeoutMs = Math.min(LOOKUP_MS, left())
    if (timeoutMs < 200) continue
    try {
      const got = github().pulls.viewJson(post.pr || null, "headRefOid,url,number", { ...(post.repo ? { repo: post.repo } : {}), cwd: post.cwd, cache: false, timeoutMs })
      if (!got.ok) continue
      const viewed = { data: got.value as { headRefOid?: unknown; url?: unknown; number?: unknown } }
      const head = typeof viewed.data.headRefOid === "string" ? viewed.data.headRefOid : ""
      const url = typeof viewed.data.url === "string" ? viewed.data.url : ""
      const located = apiTarget(url)
      const number = typeof viewed.data.number === "number" ? String(viewed.data.number) : ""
      if (!/^[0-9a-f]{40}$/i.test(head) || !located || !number) continue
      const target: ReviewTarget = { ...located, number }
      const snapshot = loadBotReviewSnapshot(post.cwd, target, head, false, Math.min(LOOKUP_MS, left()))
      if (!snapshot.ok) continue
      looked = true
      const counted = reviewRounds(snapshot.data, autoMergeConfig(loadConfig(cwd)).review?.trustedBots ?? [], limit)
      if (counted.rounds >= counted.limit) return denial(number, counted.rounds, counted.limit)
    } catch {
      continue
    }
  }
  if (!looked) return null
  return null
}

function finish(reason: string | null): Promise<void> {
  const decision = {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: reason,
  }
  const text = reason === null ? "" : `${JSON.stringify({ hookSpecificOutput: decision })}\n`
  return new Promise((resolve) => process.stdout.write(text, () => resolve()))
}

// 훅 입력을 읽어 막을 이유가 있으면 거절 JSON 을 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export async function main(readInput?: () => string): Promise<number> {
  let reason: string | null = null
  try {
    const invocation = hookInvocation(readInput?.())
    reason = invocation ? await blockReason(invocation.command, invocation.cwd) : null
  } catch {
    reason = null
  }
  await finish(reason)
  return 0
}

if (directRun(import.meta)) {
  limitStateWait()
  void main().then(() => process.exit(0))
}
