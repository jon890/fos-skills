#!/usr/bin/env node
// PR 의 Claude 리뷰를 준비하고 게시한다. .github/workflows/claude-review.yml 이 부른다.
//
//   node claude-review.ts prepare <폴더>    볼 범위를 정하고 모델이 읽을 파일을 폴더에 쓴다. PR head 를 받은 저장소에서 돈다
//   node claude-review.ts record <폴더>     부분 하나의 모델 출력이나 답하지 못한 이유를 폴더에 쓴다. 답하지 못했으면 1 로 끝난다
//   node claude-review.ts publish <폴더>    부분마다 낸 JSON 을 합쳐 리뷰 한 건으로 게시한다. 종료 코드가 claude-review 체크의 결과다
//
// publish 는 지금 HEAD 를 끝까지 봤고 P0, P1, P2 지적이 남지 않았을 때만 0 으로 끝난다.
// 머지 큐는 이 체크의 성공을 리뷰로 인정한다(설정 queue.auto_review.review_checks). 실패한 이유는 job 로그와 요약에 쓴다.
// 한도로 실패했으면 Claude Code 의 문구를 그대로 쓴다. 머지 큐가 로그의 그 문구로 한도인지 안다(core/merge-readiness.ts 의 REVIEW_QUOTA_PHRASES).
//
// diff 가 크면 파일 단위로 나눠 부분마다 모델을 따로 부른다. 작으면 부분이 하나라 한 번만 부른다.
// 모델은 읽기만 하고 게시는 이 스크립트가 한다. 모델을 부르는 job 에는 쓰기 권한이 없다.
// 의존 설치 없이 돌아 npm 패키지를 쓰지 않는다. 저장소의 다른 폴더를 import 하면 workflow 의 sparse-checkout 목록에도 더한다.
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { isMain } from "../../modules/kit/is-main.ts"
import { contains, git, readDiff, renderDiff, reviewRange, splitFiles, type DiffFile, type Git, type Range } from "./review-range.ts"
import { RESULT_SCHEMA, buildReview, mergeResults, needsCheck, readMark, stillBlocking, type Mark, type Output, type Part, type Thread } from "./review-report.ts"

export const REVIEW_MODEL = "claude-opus-5-6"
// GITHUB_TOKEN 으로 단 글의 작성자다. REST 와 GraphQL 이 이름을 다르게 준다
const BOT = "github-actions[bot]"
const BOT_GRAPHQL = "github-actions"
// 이 스크립트와 같은 커밋의 지시문. 리뷰 실행에서는 기본 브랜치를 받은 폴더에 있다
const PROMPT = join(import.meta.dirname, "../../.github/prompts/claude-review.md")
// 부분이 맡은 파일의 목록. 준비할 때 쓰고 결과를 기록할 때 읽는다
const PART_FILES = "paths.json"

type Author = { login: string; __typename: string } | null
type Pull = {
  title: string
  body: string | null
  head: { sha: string; repo: { full_name: string } | null }
  base: { sha: string }
}

/** GraphQL 이름에는 [bot] 이 없어 같은 이름의 사용자 계정과 섞이지 않게 종류도 본다. */
function isOurBot(author: Author): boolean {
  return author?.login === BOT_GRAPHQL && author.__typename === "Bot"
}

/** 모델을 부르지 않은 까닭. 생성 파일뿐인 PR 을 리뷰한 것처럼 적지 않는다. */
export function skipReason(mode: Range["mode"], changed: number): string {
  if (changed === 0) return "이미 리뷰한 커밋 뒤로 새로 볼 변경이 없어 모델을 부르지 않는다"
  return mode === "full" ? "바뀐 파일이 생성 파일뿐이라 리뷰하지 않는다" : "새 변경이 생성 파일뿐이라 모델을 부르지 않는다"
}

/** 볼 변경이 있거나, 닫혔지만 고쳐졌는지 아직 확인하지 않은 지적이 있으면 모델을 부른다. */
export function needsModel(files: number, threads: Thread[]): boolean {
  return files > 0 || threads.some(({ resolved }) => resolved)
}

type PartInput = Part & { files: string[]; diff: string; index: string }

/**
 * 부분마다 모델이 읽을 입력을 만든다. 앞 지적은 그 파일을 보는 부분이, 어느 부분에도 없는 파일의 지적은 첫 부분이 확인한다.
 * 나머지 파일도 이름은 알려 준다. 함께 바뀐 파일을 저장소에서 찾아 읽을 수 있게 하려는 것이다.
 */
export function partInputs(changes: DiffFile[], threads: Thread[], limit?: number): PartInput[] {
  const split = splitFiles(changes, limit)
  const ownerOf = (path: string) =>
    Math.max(
      0,
      split.findIndex((files) => files.some((file) => file.path === path)),
    )
  return split.map((files, at) => {
    const { diff, index } = renderDiff(files)
    const inPart = new Set(files)
    const rest = renderDiff(changes.filter((file) => !inPart.has(file))).index.replace(/: diff\.txt \d+~\d+줄$/gm, ": 다른 부분이 본다")
    return {
      number: at + 1,
      files: files.map(({ path }) => path),
      threads: threads.filter(({ path }) => ownerOf(path) === at).map(({ id }) => id),
      diff: files.length > 0 ? diff : "",
      index: [index, rest].filter((text) => text.trim()).join(""),
    }
  })
}

/** 부분 하나의 결과. key 는 준비한 실행의 번호다. 다시 돌렸을 때 앞 준비의 결과를 섞지 않는다. */
export type Recorded = { key: string; number: number; used: string } & Output

/** 이번 준비에서 나온 결과만 고른다. */
export function outputsOf(records: Recorded[], key: string) {
  const mine = records.filter((record) => key !== "" && record.key === key)
  return {
    results: new Map(mine.map((record) => [record.number, record])),
    used: [...new Set(mine.flatMap(({ used }) => used.split(", ")))].toSorted().join(", "),
  }
}

type PostedReview = { user: { login: string } | null; body: string | null }

/** 우리 봇이 남긴 가장 최근 기록. 누구나 리뷰를 달 수 있어 작성자를 먼저 본다. */
export function lastMark(reviews: PostedReview[]): Mark | null {
  return (
    reviews
      .filter(({ user }) => user?.login === BOT)
      .map(({ body }) => readMark(body ?? ""))
      .findLast((mark) => mark !== null) ?? null
  )
}

type ThreadNode = {
  isResolved: boolean
  path: string
  line: number | null
  comments: { nodes: { databaseId: number; url: string; body: string; author: Author; authorAssociation: string }[] }
}

// 공개 저장소라 누구나 답글을 단다. 저장소에 쓸 수 있는 사람과 우리 봇의 답글만 모델에 준다
const TRUSTED = ["OWNER", "MEMBER", "COLLABORATOR"]

/** 우리 봇이 연 스레드 가운데 아직 확인이 끝나지 않은 것. 열린 것은 언제나, 닫힌 막는 지적은 한 번 확인할 때까지 본다. */
export function openThreads(nodes: ThreadNode[], settled: number[]): Thread[] {
  return nodes.flatMap(({ isResolved, path, line, comments }) => {
    const [first, ...replies] = comments.nodes
    if (!first || !isOurBot(first.author)) return []
    if (isResolved && settled.includes(first.databaseId)) return []
    if (!needsCheck({ body: first.body, resolved: isResolved })) return []
    return [
      {
        id: first.databaseId,
        url: first.url,
        path,
        line,
        resolved: isResolved,
        body: first.body,
        replies: replies
          .filter(({ author, authorAssociation }) => TRUSTED.includes(authorAssociation) || isOurBot(author))
          .map(({ author, body }) => ({ author: author?.login ?? "알 수 없음", body })),
      },
    ]
  })
}

// Claude Code 실행 기록의 한 줄. 이 스크립트가 읽는 칸만 적는다
export type Message = {
  type?: string
  subtype?: string
  model?: string
  is_error?: boolean
  result?: string
  errors?: string[]
  message?: { model?: string; content?: { type?: string; text?: string }[] }
}

// 모델이 답하지 않고 Claude Code 가 만든 글의 모델 이름은 `<synthetic>` 이다. 한도와 인증 실패를 이 글로 알린다
const synthetic = (message: Message) => message.type === "assistant" && Boolean(message.message?.model?.startsWith("<"))

/**
 * 실제로 답한 모델. 답하는 중에 모델이 바뀌었으면 답한 순서대로 모두 적는다.
 * Claude Code 는 짧은 보조 작업에 작은 모델도 부른다. 그 호출은 답변으로 남지 않아 적지 않는다.
 */
export function modelsUsed(messages: Message[]): string {
  const answered = messages.flatMap((message) => (message.type === "assistant" && message.message?.model && !synthetic(message) ? [message.message.model] : []))
  if (answered.length > 0) return [...new Set(answered)].join(", ")
  return messages.find(({ type, subtype }) => type === "system" && subtype === "init")?.model ?? "읽지 못함"
}

const REASON_CHARS = 300

/**
 * 모델이 답을 내지 못한 이유. 실행 기록에서 Claude Code 가 쓴 오류의 첫 줄을 읽는다.
 * 공개되는 로그에 남으므로 모델이 쓴 글은 옮기지 않는다. 한도 문구는 줄 끝에 그대로 둬야 머지 큐가 초기화 시각까지 읽는다.
 */
export function failureReason(messages: Message[] | null, tokenReady: boolean): string {
  if (!tokenReady) return "저장소 secret CLAUDE_CODE_OAUTH_TOKEN 이 없어 Claude 를 부르지 못했다. 토큰을 넣고 실패한 job 을 다시 돌린다"
  if (!messages) return "Claude 를 시작하지 못했다. 같은 실행의 claude-review-run 로그를 본다"
  const result = messages.findLast(({ type }) => type === "result")
  const notice = messages.findLast(synthetic)?.message?.content?.find(({ type }) => type === "text")?.text
  const text = (result?.is_error ? result.result : undefined) || notice || result?.errors?.[0]
  const line = text?.split(/\r?\n/).find((part) => part.trim())
  if (line) return `Claude 가 답하지 못했다: ${line.trim().slice(0, REASON_CHARS)}`
  return `Claude 가 구조화 출력을 내지 않았다(${result?.subtype ?? "결과 없음"})`
}

function gh(args: string[], input?: string): string {
  return execFileSync("gh", args, { encoding: "utf8", input, maxBuffer: 256 * 1024 * 1024, stdio: ["pipe", "pipe", "inherit"] })
}

/** 밖과 주고받는 자리. 테스트는 환경 변수와 가짜 gh, git 을 넘긴다. */
export type Outside = { env: NodeJS.ProcessEnv; gh: typeof gh; git: Git }

function loadLastMark({ gh }: Outside, repo: string, number: string): Mark | null {
  const pages = JSON.parse(gh(["api", "--paginate", "--slurp", `repos/${repo}/pulls/${number}/reviews?per_page=100`])) as PostedReview[][]
  return lastMark(pages.flat())
}

function loadThreads({ gh }: Outside, repo: string, number: string, settled: number[]): Thread[] {
  const [owner, name] = repo.split("/")
  const query = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
    repository(owner: $owner, name: $name) { pullRequest(number: $number) {
      reviewThreads(first: 50, after: $endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes { isResolved path line comments(first: 50) { nodes { databaseId url body author { login __typename } authorAssociation } } }
      }
    } }
  }`
  const result = JSON.parse(gh(["api", "graphql", "--paginate", "--slurp", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`])) as {
    data: { repository: { pullRequest: { reviewThreads: { nodes: ThreadNode[] } } } }
  }[]
  return openThreads(
    result.flatMap(({ data }) => data.repository.pullRequest.reviewThreads.nodes),
    settled,
  )
}

function loadPull({ gh }: Outside, repo: string, number: string): Pull {
  return JSON.parse(gh(["api", `repos/${repo}/pulls/${number}`])) as Pull
}

function prepare(directory: string, outside: Outside): void {
  const { env, git } = outside
  const { repo, number } = target(env)
  const pull = loadPull(outside, repo, number)
  if (pull.head.repo?.full_name !== repo) throw new Error("포크 PR 은 리뷰하지 않는다")
  const head = git(".", ["rev-parse", "HEAD"]).trim()
  const last = loadLastMark(outside, repo, number)
  const again = env.REVIEW_FULL !== "true" && last?.reviewed && last.ancestor ? { reviewed: last.reviewed, ancestor: last.ancestor } : null
  // 강제 push 로 브랜치에서 빠진 커밋도 GitHub 가 갖고 있으면 받는다. 없으면 reviewRange 가 전체를 고른다
  if (again) git(".", ["fetch", "--quiet", "--no-tags", "origin", again.reviewed], [0, 1, 128])
  const range = reviewRange(".", pull.base.sha, head, again, git)
  const changes = readDiff(".", range.from, head, git)
  const { count } = renderDiff(changes)
  const threads = loadThreads(outside, repo, number, last?.settled ?? [])
  const scope = range.mode === "full" ? "PR 전체" : `${again!.reviewed.slice(0, 7)} 뒤의 변경`

  const inputs = partInputs(changes, threads)
  for (const part of inputs) {
    const folder = join(directory, String(part.number))
    mkdirSync(folder, { recursive: true })
    const write = (name: string, text: string) => writeFileSync(join(folder, name), text)
    const mine = threads.filter(({ id }) => part.threads.includes(id))
    write("diff.txt", part.diff)
    write("files.txt", part.index)
    write(PART_FILES, JSON.stringify(part.files))
    write("previous.json", JSON.stringify(mine, null, 2) + "\n")
    write("pr.md", `# ${pull.title}\n\n${pull.body ?? ""}\n`)
  }

  const prompt = readFileSync(PROMPT, "utf8")
  const needed = needsModel(count, threads)
  const skipped = needed ? "" : skipReason(range.mode, changes.length)
  const many = inputs.length > 1
  output(env, {
    needed: String(needed),
    skipped,
    head,
    ancestor: range.ancestor,
    model: REVIEW_MODEL,
    scope: range.mode === "full" ? "" : scope,
    schema: JSON.stringify(RESULT_SCHEMA),
    key: randomUUID(),
    parts: JSON.stringify(inputs.map((part) => ({ number: part.number, threads: part.threads }))),
    // 부분마다 job 하나가 돈다. label 은 단계 이름에, prompt 는 모델에 준다
    matrix: JSON.stringify(
      inputs.map((part) => ({
        number: part.number,
        label: many ? ` ${part.number}/${inputs.length}` : "",
        prompt: prompt
          .replaceAll("{{INPUT}}", join(directory, String(part.number)))
          .replaceAll("{{SCOPE}}", many ? `${scope}(파일 단위로 나눈 ${inputs.length}개 가운데 ${part.number}번째 부분)` : scope),
      })),
    ),
  })
  summary(env, needed ? `리뷰 범위: ${scope}, 파일 ${count}개, 확인할 앞 지적 ${threads.length}건. 부를 모델: \`${REVIEW_MODEL}\`, 부르는 횟수: ${inputs.length}` : `${skipped}.`)
}

/** 실행 기록을 읽는다. Claude 를 시작하지 못했으면 기록이 없다. */
function readExecution(file: string | undefined): Message[] | null {
  if (!file || !existsSync(file)) return null
  try {
    return [JSON.parse(readFileSync(file, "utf8"))].flat() as Message[]
  } catch {
    return null
  }
}

function record(directory: string, { env }: Outside): void {
  const number = Number(env.REVIEW_PART)
  if (!Number.isInteger(number) || number < 1) throw new Error("부분 번호는 양의 정수여야 한다")
  const messages = readExecution(env.EXECUTION_FILE)
  const result = env.REVIEW_RESULT ?? ""
  const recorded: Recorded = {
    key: env.REVIEW_KEY ?? "",
    number,
    result,
    files: JSON.parse(readFileSync(join(dirname(directory), "input", String(number), PART_FILES), "utf8")) as string[],
    used: modelsUsed(messages ?? []),
    error: result ? "" : failureReason(messages, env.REVIEW_TOKEN_READY === "true"),
  }
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, `result-${number}.json`), JSON.stringify(recorded))
  if (recorded.error) throw new Error(recorded.error)
  summary(env, `실제로 쓴 모델: \`${recorded.used}\``)
}

function readRecords(directory: string): Recorded[] {
  if (!existsSync(directory)) return []
  return readdirSync(directory)
    .filter((name) => /^result-\d+\.json$/.test(name))
    .map((name) => JSON.parse(readFileSync(join(directory, name), "utf8")) as Recorded)
}

function blockedText(count: number): string {
  return `머지 전에 고칠 지적(P0, P1, P2)이 ${count}건 있다. 고쳐서 push 하거나, 고칠 것이 없으면 근거를 답글로 달고 스레드를 해결한 뒤 실행 전체를 다시 돌린다`
}

function publish(directory: string, outside: Outside): void {
  const { env, gh, git } = outside
  const { repo, number } = target(env)
  if (env.REVIEW_PREPARE !== "success") throw new Error(`리뷰를 준비하지 못했다(${env.REVIEW_PREPARE}). 같은 실행의 claude-review-prepare 로그를 본다`)
  const pull = loadPull(outside, repo, number)
  const head = env.REVIEW_HEAD ?? ""
  if (pull.head.sha !== head) throw new Error("리뷰하는 동안 PR 에 새 커밋이 올라왔다")
  git(".", ["fetch", "--quiet", "--no-tags", "origin", head])
  const ancestor = git(".", ["merge-base", pull.base.sha, head]).trim()
  // base 를 바꾸기 전에 준비한 실행을 나중에 다시 돌려도, 새로 들어온 변경을 보지 않은 결과로 성공하지 않게 한다
  const reviewedFrom = env.REVIEW_ANCESTOR ?? ""
  if (!contains(".", reviewedFrom, ancestor, git)) throw new Error("준비한 뒤 PR 의 base 가 바뀌어 새로 들어온 변경을 보지 않았다. 실행 전체를 다시 돌린다")
  const last = loadLastMark(outside, repo, number)
  const threads = loadThreads(outside, repo, number, last?.settled ?? [])
  if (env.REVIEW_NEEDED === "false") {
    const left = stillBlocking(threads, last?.settled ?? [])
    if (left.length > 0) throw new Error(blockedText(left.length))
    // 준비한 뒤에 닫힌 지적이다. openThreads 가 확인이 끝난 것과 닫힌 P3 을 이미 뺐다
    const unchecked = threads.filter(({ resolved }) => resolved).length
    if (unchecked > 0) throw new Error(`닫혔지만 확인하지 않은 지적이 ${unchecked}건 있다. 실패한 job 만 다시 돌리지 말고 실행 전체를 다시 돌린다`)
    summary(env, `${env.REVIEW_SKIPPED}. 머지를 막는 앞 지적도 없다.`)
    return
  }
  const key = env.REVIEW_KEY ?? ""
  if (key !== "" && last?.key === key) throw new Error("이 실행의 리뷰는 이미 게시했다. 실패한 job 만 다시 돌리지 말고 실행 전체를 다시 돌린다")

  const { results, used } = outputsOf(readRecords(directory), key)
  const result = mergeResults(JSON.parse(env.REVIEW_PARTS || "[]") as Part[], results, threads)
  if (env.REVIEW_JOB !== "success") throw new Error(`모델 job 이 성공하지 못했다(${env.REVIEW_JOB}). 같은 실행의 claude-review-run 로그를 본다`)
  const { blocking, ...review } = buildReview({
    result,
    threads,
    last,
    files: readDiff(".", ancestor, head, git),
    head,
    ancestor: reviewedFrom,
    key,
    scope: env.REVIEW_SCOPE ?? "",
    model: used,
  })
  const request = JSON.stringify({ commit_id: head, event: "COMMENT", ...review })
  const posted = JSON.parse(gh(["api", `repos/${repo}/pulls/${number}/reviews`, "--method", "POST", "--input", "-"], request)) as { html_url: string }
  summary(env, `리뷰를 게시했다: ${posted.html_url}`)
  if (!result.complete) throw new Error(`모델이 볼 범위를 끝까지 보지 못했다(파일 ${result.unfinished.length}개, 리뷰를 시작한 뒤 생긴 앞 지적 ${result.late}건). 실행 전체를 다시 돌린다`)
  if (blocking > 0) throw new Error(blockedText(blocking))
}

function target(env: NodeJS.ProcessEnv): { repo: string; number: string } {
  const repo = env.GITHUB_REPOSITORY ?? ""
  const number = env.PR_NUMBER ?? ""
  if (!/^[1-9]\d*$/.test(number)) throw new Error("PR 번호는 양의 정수여야 한다")
  return { repo, number }
}

function output(env: NodeJS.ProcessEnv, values: Record<string, string>): void {
  const file = env.GITHUB_OUTPUT
  if (!file) return
  for (const [name, value] of Object.entries(values)) {
    const end = randomUUID()
    appendFileSync(file, `${name}<<${end}\n${value}\n${end}\n`)
  }
}

function summary(env: NodeJS.ProcessEnv, text: string): void {
  console.log(text)
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text + "\n\n")
}

/** 하위 명령을 돌고 종료 코드를 돌려준다. 실패한 이유는 오류 줄, 실행 요약, 단계 출력 reason 에 쓴다. */
export function main([command, argument]: string[], outside: Outside = { env: process.env, gh, git }): number {
  const { env } = outside
  try {
    if (command === "prepare" && argument) prepare(argument, outside)
    else if (command === "record" && argument) record(argument, outside)
    else if (command === "publish" && argument) publish(argument, outside)
    else throw new Error("사용법: claude-review.ts prepare <폴더> | record <폴더> | publish <폴더>")
    return 0
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).replace(/\s*\n\s*/g, " ")
    console.log(`::error title=Claude 리뷰::${message}`)
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `실패: ${message}\n\n`)
    output(env, { reason: message })
    return 1
  }
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
