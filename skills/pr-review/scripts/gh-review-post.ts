#!/usr/bin/env node
// 인라인 리뷰를 검증한 뒤 등록한다.
//
// usage: node gh-review-post.ts <owner/repo> <PR번호> <파일경로> <줄번호> <본문.md> <핵심낱말>...
//   reply 모드: gh-review-post.ts --reply <owner/repo> <PR번호> <댓글id> <본문.md> <핵심낱말>...
//   요약 모드: gh-review-post.ts --summary <owner/repo> <PR번호> <본문.md> <핵심낱말>...
//   묶음 모드: gh-review-post.ts --batch <owner/repo> <PR번호> <요약.md> <핵심낱말>... -- <파일경로>:<줄번호>:<본문.md>...
//     요약과 인라인 여러 건을 리뷰 하나로 등록한다. `--` 뒤에 인라인을 하나 이상 적는다.
//     핵심 낱말은 `--` 앞에만 둔다. `--` 뒤의 인자는 모두 인라인으로 읽어, 낱말을 두면 줄 번호 오류로 끝난다.
//     낱말은 요약과 인라인 본문을 합친 것에서 찾으므로 인라인에만 있는 낱말도 통과한다.
//   수정 모드: gh-review-post.ts --edit <owner/repo> <PR번호> <댓글id> <본문.md> <핵심낱말>...
//     이미 등록한 인라인 리뷰의 본문을 바꾼다. 검증은 인라인 리뷰와 같다.
//     그 PR 의 댓글이고 내가 쓴 것일 때만 바꾼다. 확인하지 못하면 바꾸지 않는다.
//
// 인라인 리뷰의 첫 줄은 `🟠 **P2 높음**` 처럼 색 원과 등급이어야 한다. 표기는 references/grades.md 가 소유한다.
// 요약의 첫 줄은 `## 코드 리뷰` 로 시작해야 한다.
// 인라인 리뷰와 요약에는 AI 가 작성했다는 안내를 본문 끝에 붙인다. 이미 있으면 다시 붙이지 않는다.
// 안내 문구는 기본이 「AI 가 작성했습니다」 다. 사람이 미리보기를 보고 등록을 확인한 흐름(pr-review)만
//   맨 앞에 `--human-reviewed` 를 붙여 「등록 전에 사람이 확인했습니다」 를 쓴다. 자동 등록(리뷰 worker)은 붙이지 않는다.
//   예: gh-review-post.ts --human-reviewed --batch <owner/repo> ...
// `--reviewed-commit <SHA>` 는 리뷰한 커밋(40자리)이다. 다른 옵션보다 앞에 두고 `--human-reviewed` 와는 순서를 가리지 않는다.
//   지금 PR head 와 다르면 줄 번호가 어긋났을 수 있어 등록하지 않고 1 로 끝난다. 같으면 리뷰를 그 커밋에 묶어 등록한다.
//   주지 않으면 head 를 확인하지 않는다. 답글과 수정 모드는 커밋을 쓰지 않으므로 받지 않는다.
//
// 핵심 낱말은 하나 이상 필수다. 그 리뷰에만 있는 문구를 넣는다.
// 등급 접두사만 보면 접두사가 같은 옛 payload 가 그대로 통과한다.
// 단건과 묶음 인라인은 PR head 의 새 파일 쪽 diff 범위에 있는 줄인지 등록 전에 확인한다.
// DRY_RUN=1 도 같은 검사를 하며 등록하지 않는다. 이때도 GitHub 조회를 위한 네트워크와 gh 인증이 필요하다.
// gh api --paginate --slurp 를 지원하는 gh 를 쓴다. patch 가 없는 파일은 파일 단위 댓글을 안내하며 거절한다.
//
// 호스트는 gh_host.ts 가 저장소 이름으로 찾는다. GH_HOST 로 덮어쓸 수 있다.
// payload 는 매번 새 임시 파일에 쓰고, 등록 직전에 본문을 검증한다.
//
// 종료 코드: 0 등록했다(또는 DRY_RUN 검증을 통과했다), 1 인자 오류·본문/줄 위치 검증 거부·리뷰한 커밋이 head 가 아님·등록 뒤 줄에 붙은 인라인이 모자람,
//   그 밖에는 gh 가 낸 코드

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { spawnSync, write } from "./kit/io.ts"
import { PY_SPACE, pyInt, pyJson, pyReadText, pyStr } from "./kit/py.ts"
import { isMain } from "./kit/is-main.ts"
import { findings } from "./check_reply_body.ts"
import { HostError, resolveHost } from "./gh_host.ts"

const GRADE_RE = /^(🔴 \*\*P0 긴급|🔴 \*\*P1 치명|🟠 \*\*P2 높음|🟡 \*\*P3 보통|🔵 \*\*P4 낮음|⚪ \*\*P5 참고)\*\*$/
const LAUNCH_FILE = "review-launch.json"
const SAME_PROVIDER_NOTICE = "같은 제공자 리뷰(한도)"

// 작업을 맡긴 도구가 이 워크트리의 리뷰를 시작할 때 남긴 값이다. 수동 리뷰에서는 파일이 없다.
// 옛 버전은 앞에 다른 낱말이 붙은 이름으로 적었다. 새 이름이 있으면 그것만 읽는다.
function reviewLimitNotice(repo: string, pr: string): boolean {
  const found = spawnSync("git", ["rev-parse", "--git-path", LAUNCH_FILE], { encoding: "utf8", timeout: 2000 })
  if (found.status !== 0 || !found.stdout.trim()) return false
  try {
    const dir = dirname(found.stdout.trim())
    const files = readdirSync(dir).filter((name) => name.endsWith(LAUNCH_FILE))
    const file = files.includes(LAUNCH_FILE) ? LAUNCH_FILE : files.sort()[0]
    if (!file) return false
    const value = JSON.parse(readFileSync(join(dir, file), "utf8"))
    return value?.sameProviderDueToLimit === true && value.pr === Number(pr) && typeof value.repo === "string" && value.repo.toLowerCase() === repo.toLowerCase()
  } catch {
    return false
  }
}

const AI_NOTICE = "🤖 이 리뷰는 AI 가 작성했습니다."
const HUMAN_NOTICE = "🤖 이 리뷰는 AI 가 작성했고, 등록 전에 사람이 확인했습니다."
const RSTRIP = new RegExp(`${PY_SPACE}+$`)
const INT = new RegExp(`^${PY_SPACE}*([+-]?)(\\p{Nd}+)${PY_SPACE}*$`, "u")

// Python int(str). 부호와 앞뒤 공백을 받고 정수가 아니면 던진다
function pyIntOf(text: string): number {
  const m = INT.exec(text)
  if (!m) throw new Error(`invalid literal for int() with base 10: ${JSON.stringify(text)}`)
  return (m[1] === "-" ? -1 : 1) * pyInt(m[2])
}

type Mode = "review" | "reply" | "summary" | "batch" | "edit"

class Exit extends Error {
  code: number
  constructor(code: number) {
    super(`종료 ${code}`)
    this.code = code
  }
}

// 봇을 다시 부르는 글이 있는가. 코드 스팬과 코드 블록을 빼는 기준은 회신 검사와 같게 check_reply_body.ts 가 소유한다
const callsBot = (text: string) => findings(Buffer.from(text)).some(([, kind]) => kind === "재트리거 토큰")

function die(message: string): never {
  write(2, `${message}\n`)
  throw new Exit(1)
}

const firstLine = (text: string) => text.split("\n")[0]

const nonEmpty = (path: string) => {
  try {
    return statSync(path).size > 0
  } catch {
    return false
  }
}

const rstrip = (text: string) => text.replace(RSTRIP, "")

function gh(host: string, args: string[], capture = true): string {
  const done = spawnSync("gh", args, { encoding: "utf8", env: { ...process.env, GH_HOST: host }, maxBuffer: 256 * 1024 * 1024, stdio: ["inherit", "pipe", "inherit"] })
  if (done.status !== 0) throw new Exit(done.status ?? 1)
  return capture ? done.stdout.replace(/\n+$/, "") : done.stdout
}

// 등록한 인라인이 모두 줄에 붙었는지 확인한다.
// reviews/{id}/comments 는 줄에 붙은 댓글도 line 을 null 로 준다(실측). 판정에 쓰지 않고
// pulls/{N}/comments 에서 pull_request_review_id 로 골라 path:line 을 본다.
// 줄이 diff 에 없어 line 이 null 로 붙은 댓글은 이 목록에서 빠지므로 수가 모자라면 실패한다.
function verifyInline(host: string, repo: string, pr: string, reviewId: string, expected: number): void {
  const jq = `.[] | select(.pull_request_review_id == ${reviewId} and .line != null)\n              | "  댓글 \\(.id)  \\(.path):\\(.line)  첫 줄: \\(.body | split("\\n")[0])"`
  const found = gh(host, ["api", "--paginate", `repos/${repo}/pulls/${pr}/comments`, "--jq", jq])
  if (found !== "") write(1, `${found}\n`)
  const count = found.split("\n").filter((line) => line !== "").length
  if (count !== expected) {
    write(2, `경고: 인라인 ${expected}건을 등록했지만 줄에 붙은 것은 ${count}건입니다. 줄이 diff 에 없을 수 있습니다.\n`)
    throw new Exit(1)
  }
}

function need(value: string | undefined, label: string): string {
  if (value === undefined || value === "") die(`gh-review-post: ${label}`)
  return value
}

function parseLine(value: string): number {
  try {
    return pyIntOf(value)
  } catch (error) {
    die(`ValueError: ${(error as Error).message}`)
  }
}

type InlineSpec = { path: string; line: number; file: string }

function parseInline(spec: string): InlineSpec {
  const at = spec.lastIndexOf(":")
  const file = spec.slice(at + 1)
  const rest = at < 0 ? spec : spec.slice(0, at)
  const split = rest.lastIndexOf(":")
  const line = rest.slice(split + 1)
  if (!/^[0-9]+$/.test(line)) die(`줄 번호를 읽지 못했습니다: ${spec}`)
  return { path: split < 0 ? "" : rest.slice(0, split), line: pyIntOf(line), file }
}

// patch 의 새 파일 쪽 범위에는 추가한 줄과 앞뒤 문맥 줄이 포함된다.
function validateInlineLocations(host: string, repo: string, pr: string, locations: { path: string; line: number }[]): void {
  const pages: { filename: string; patch?: string }[][] = JSON.parse(gh(host, ["api", "--paginate", "--slurp", `repos/${repo}/pulls/${pr}/files?per_page=100`]))
  const files = pages.flat()
  for (const location of locations) {
    const file = files.find((entry) => entry.filename === location.path)
    if (!file) die(`PR 의 변경 파일에 없습니다: ${location.path}:${location.line} — 새 파일 쪽 경로를 확인하세요.`)
    if (!file.patch) {
      die(`diff patch 가 없어 인라인 위치를 확인할 수 없습니다: ${location.path}:${location.line} — GitHub 화면에서 파일 단위 댓글로 남기세요.`)
    }
    const ranges = [...file.patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)]
    const inside = ranges.some((match) => {
      const start = Number(match[1])
      const count = match[2] === undefined ? 1 : Number(match[2])
      return location.line >= start && location.line < start + count
    })
    if (!Number.isSafeInteger(location.line) || location.line < 1 || !inside) {
      die(`인라인 위치를 확인할 수 없습니다: ${location.path}:${location.line} — PR head 의 새 파일 쪽 diff 범위에 있는 줄을 지정하세요.`)
    }
  }
}

// 고칠 댓글이 이 PR 에 내가 쓴 것인지 본다.
// GitHub 의 수정 주소에는 PR 번호가 없고, 쓰기 권한이 있으면 다른 사람의 댓글도 고쳐지므로 여기서 막는다.
function validateEditTarget(host: string, repo: string, pr: string, commentId: string): void {
  const id = gh(host, ["api", `repos/${repo}/pulls/comments/${commentId}`, "--jq", ".node_id"])
  const query = "query($id:ID!) { node(id:$id) { ... on PullRequestReviewComment { viewerDidAuthor pullRequest { number } } } }"
  const node = JSON.parse(gh(host, ["api", "graphql", "-f", `query=${query}`, "-f", `id=${id}`])).data?.node
  if (node?.pullRequest?.number !== Number(pr)) die(`PR #${pr} 의 댓글인지 확인하지 못했습니다: 댓글 ${commentId}. 고치지 않았습니다.`)
  if (node.viewerDidAuthor !== true) die(`내가 쓴 댓글인지 확인하지 못했습니다: 댓글 ${commentId}. 고치지 않았습니다.`)
}

// 리뷰를 준비하는 동안 새 커밋이 올라왔으면 멈춘다. 앞 커밋의 줄 번호가 새 diff 범위에 들면 위치 검사로는 거르지 못한다
function validateReviewedCommit(host: string, repo: string, pr: string, reviewed: string): void {
  const head = gh(host, ["api", `repos/${repo}/pulls/${pr}`, "--jq", ".head.sha"])
  if (head === reviewed) return
  die(`리뷰한 커밋이 지금 PR head 가 아닙니다: 리뷰한 커밋 ${reviewed}, 지금 head ${head || "읽지 못함"}. 새 커밋을 보고 줄 번호를 맞춘 뒤 다시 등록하세요. 등록하지 않았습니다.`)
}

export function run(argv: string[], env: NodeJS.ProcessEnv = process.env): void {
  const args = [...argv]
  let mode: Mode = "review"
  let humanReviewed = false
  let reviewed = ""
  while (args[0] === "--human-reviewed" || args[0] === "--reviewed-commit") {
    if (args.shift() === "--human-reviewed") {
      humanReviewed = true
      continue
    }
    reviewed = (args.shift() ?? "").toLowerCase()
    if (!/^[0-9a-f]{40}$/.test(reviewed)) die("--reviewed-commit 에는 리뷰한 커밋의 SHA 40자리를 넘기세요.")
  }
  const notice = humanReviewed ? HUMAN_NOTICE : AI_NOTICE
  if (args[0] === "--reply") {
    mode = "reply"
    args.shift()
  }
  if (args[0] === "--summary") {
    mode = "summary"
    args.shift()
  }
  if (args[0] === "--batch") {
    mode = "batch"
    args.shift()
  }
  if (args[0] === "--edit") {
    mode = "edit"
    args.shift()
  }

  if (reviewed && (mode === "reply" || mode === "edit")) die("--reviewed-commit 은 답글과 수정 모드에서 쓰지 않습니다.")

  let repo: string, pr: string, bodyFile: string
  let filePath = ""
  let line = ""
  let commentId = ""
  if (mode === "review") {
    repo = need(args[0], "owner/repo")
    pr = need(args[1], "PR 번호")
    filePath = need(args[2], "파일 경로")
    line = need(args[3], "줄 번호")
    bodyFile = need(args[4], "본문 파일")
    args.splice(0, 5)
  } else if (mode === "summary" || mode === "batch") {
    repo = need(args[0], "owner/repo")
    pr = need(args[1], "PR 번호")
    bodyFile = need(args[2], "본문 파일")
    args.splice(0, 3)
  } else {
    repo = need(args[0], "owner/repo")
    pr = need(args[1], "PR 번호")
    commentId = need(args[2], "댓글 id")
    bodyFile = need(args[3], "본문 파일")
    args.splice(0, 4)
  }
  const keywords: string[] = []
  let inlines: string[] = []
  while (args.length) {
    if (mode === "batch" && args[0] === "--") {
      inlines = args.slice(1)
      break
    }
    keywords.push(args.shift() as string)
  }
  if (keywords.length < 1) die("핵심 낱말을 하나 이상 넘기세요. 그 리뷰에만 있는 문구여야 옛 본문을 거릅니다.")

  if (!nonEmpty(bodyFile)) die(`본문 파일이 비어 있습니다: ${bodyFile}`)
  let host: string
  try {
    const [owner, name] = repo.split("/")
    host = resolveHost(owner, name)
  } catch (error) {
    if (!(error instanceof HostError)) throw error
    if (error.message) write(2, `${error.message}\n`)
    return die("저장소의 호스트를 찾지 못했습니다. GH_HOST 를 지정하세요.")
  }

  // 본문 검증 — 옛 payload 가 등록되는 사고를 막는 마지막 검사
  let body = pyReadText(bodyFile)
  const bodies = [body]
  let parsedInlines: InlineSpec[] = []
  if (mode === "batch") {
    if (inlines.length < 1) die("묶음 모드는 '--' 뒤에 <파일경로>:<줄번호>:<본문.md> 를 하나 이상 받습니다.")
    parsedInlines = inlines.map(parseInline)
    for (const { file: inlineFile } of parsedInlines) {
      if (!nonEmpty(inlineFile)) die(`본문 파일이 비어 있습니다: ${inlineFile}`)
      const text = pyReadText(inlineFile)
      bodies.push(text)
      if (!GRADE_RE.test(firstLine(text))) die(`${inlineFile} 의 첫 줄이 색 원과 등급(예: 🟠 **P2 높음**)이 아닙니다.`)
      body += `\n${text.replace(/\n+$/, "")}`
    }
  }
  const bodyHead = firstLine(bodies[0])
  if (mode === "review" || mode === "edit") {
    if (!GRADE_RE.test(bodyHead)) die("본문 첫 줄이 색 원과 등급(예: 🟠 **P2 높음**)이 아닙니다. references/grades.md 의 표기를 확인하세요.")
  } else if (mode === "summary" || mode === "batch") {
    if (!bodyHead.startsWith("## 코드 리뷰")) die("요약 첫 줄이 '## 코드 리뷰' 로 시작하지 않습니다.")
  }
  for (const kw of keywords) {
    if (!body.includes(kw)) die(`본문에 '${kw}' 가 없습니다. 다른 본문일 수 있습니다.`)
  }
  if (bodies.some(callsBot)) die("본문에 봇 재트리거 토큰이 있습니다. 백틱으로 감싸세요.")

  if (reviewed) validateReviewedCommit(host, repo, pr, reviewed)
  if (mode === "review" || mode === "batch") {
    const locations = mode === "review" ? [{ path: filePath, line: parseLine(line) }] : parsedInlines
    validateInlineLocations(host, repo, pr, locations)
  }
  if (mode === "edit") validateEditTarget(host, repo, pr, commentId)

  write(1, `호스트  : ${host}\n`)
  write(1, `대상    : ${repo} PR #${pr}\n`)
  switch (mode) {
    case "review":
      write(1, `위치    : ${filePath}:${line}\n`)
      break
    case "summary":
      write(1, "위치    : 리뷰 요약\n")
      break
    case "batch":
      write(1, `위치    : 리뷰 요약과 인라인 ${inlines.length}건\n`)
      break
    case "edit":
      write(1, `수정 대상: 댓글 ${commentId}\n`)
      break
    default:
      write(1, `답글 대상: 댓글 ${commentId}\n`)
  }
  write(1, `첫 줄   : ${bodyHead}\n`)
  write(1, "검증    : 통과\n")

  if (env.DRY_RUN === "1") {
    write(1, "DRY_RUN=1 이므로 등록하지 않고 종료합니다.\n")
    return
  }

  const dir = mkdtempSync(join(tmpdir(), "gh-review-payload."))
  const payload = join(dir, "payload.json")
  try {
    const send = (data: Record<string, unknown>) => {
      writeFileSync(payload, `${pyJson(reviewed ? { commit_id: reviewed, ...data } : data)}\n`)
      return JSON.parse(gh(host, ["api", `repos/${repo}/pulls/${pr}/reviews`, "-X", "POST", "--input", payload]))
    }
    const withNotice = (text: string, wrap: (notice: string) => string) => (text.includes(AI_NOTICE) || text.includes(HUMAN_NOTICE) ? text : text + wrap(notice))
    const summaryBody = () => {
      const text = rstrip(pyReadText(bodyFile))
      const marked = reviewLimitNotice(repo, pr) && !text.includes(SAME_PROVIDER_NOTICE) ? `${text}\n\n${SAME_PROVIDER_NOTICE}` : text
      return withNotice(marked, (n) => `\n\n---\n\n${n}`)
    }
    if (mode === "batch") {
      const comments = parsedInlines.map(({ path, line, file }) => ({
        path,
        line,
        side: "RIGHT",
        body: withNotice(rstrip(pyReadText(file)), (n) => `\n\n<sub>${n}</sub>`),
      }))
      const result = send({ event: "COMMENT", body: summaryBody(), comments })
      write(1, `등록 완료: 리뷰 ${pyStr(result.id)}\n`)
      verifyInline(host, repo, pr, pyStr(result.id), inlines.length)
    } else if (mode === "edit") {
      writeFileSync(payload, `${pyJson({ body: withNotice(rstrip(pyReadText(bodyFile)), (n) => `\n\n<sub>${n}</sub>`) })}\n`)
      const jq = '"수정 완료: 댓글 \\(.id)  \\(.path)  첫 줄: \\(.body | split("\\n")[0])"'
      write(1, gh(host, ["api", `repos/${repo}/pulls/comments/${commentId}`, "-X", "PATCH", "--input", payload, "--jq", jq], false))
    } else if (mode === "summary") {
      const result = send({ event: "COMMENT", body: summaryBody() })
      write(1, `등록 완료: 요약 리뷰 ${pyStr(result.id)} ${pyStr(result.html_url)}\n`)
    } else if (mode === "review") {
      const text = withNotice(rstrip(pyReadText(bodyFile)), (n) => `\n\n<sub>${n}</sub>`)
      const lineNumber = parseLine(line)
      const result = send({ event: "COMMENT", comments: [{ path: filePath, line: lineNumber, side: "RIGHT", body: text }] })
      write(1, `등록 완료: 리뷰 ${pyStr(result.id)}\n`)
      verifyInline(host, repo, pr, pyStr(result.id), 1)
    } else {
      const result = JSON.parse(gh(host, ["api", `repos/${repo}/pulls/${pr}/comments/${commentId}/replies`, "-X", "POST", "-F", `body=@${bodyFile}`]))
      write(1, `등록 완료: 답글 ${pyStr(result.id)} (in_reply_to ${pyStr(result.in_reply_to_id)})\n`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function main(argv: string[]): number {
  try {
    run(argv)
    return 0
  } catch (error) {
    if (error instanceof Exit) return error.code
    throw error
  }
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
