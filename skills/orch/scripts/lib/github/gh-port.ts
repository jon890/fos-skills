// GitHub 포트의 gh 구현. 메서드마다 옮기기 전 호출부와 같은 인자와 옵션으로 gh() 를 한 번 부르고 응답을 사실로 읽는다.
// 인자와 옵션은 ghArgv 의 순수 함수가 만든다. 옛 값은 고정 입력 기록(tests/golden)의 ghCalls 가 원본이다.
// 캐시, 틱 건너뛰기, 연결 실패와 한도는 gh() 가 처리한다. 여기서는 결과를 실패 종류로 나누고 출력을 해석한다.
// 타입은 types.ts 에서 가져온다. port.ts 가 기본 포트로 이 파일을 import 하므로 여기서 port.ts 를 import 하지 않는다.

import { AsyncLocalStorage } from "node:async_hooks"
import { protectionArgs } from "./review-only.ts"
import { execFile } from "node:child_process"
import { BATCH_BRANCH_PREFIX } from "../../core/batch.ts"
import { currentChecks, judgeChecks } from "../../core/checks.ts"
import { gh, ghBin, heldQuery, parseNames, RULES_JQ, rulesPlanLimited, throwOnGhRateLimit } from "./gh-call.ts"
import { headerBudget, reservedBudget } from "./gh-rate-limit.ts"
import type { GhOptions, GhResult } from "./gh-call.ts"
import { commentRows } from "../private-words.ts"
import { NO_LIMIT_MS, runAsync } from "../proc.ts"
import type {
  BatchRead,
  CallRead,
  CheckSnapshot,
  GhFailure,
  GitHub,
  Got,
  IssueComment,
  IssueRow,
  ListFlag,
  RepoFile,
  PrFacts,
  PrFilesShape,
  PrListQuery,
  PrTextKind,
  PrViewRead,
  Read,
  ReplyKind,
  RepoInfoShape,
  RepoRef,
  TitleKey,
} from "./types.ts"
import { closedQuery, headsQuery, numbersQuery, parseHeads, parseNumbers, parseTitles, refsQuery, titlesQuery } from "./pr-queries.ts"
import { readReviewPages, withCause } from "./review-pages.ts"
import type { ReviewPageRequest } from "./review-pages.ts"

export type GhCall = (args: string[], opts: GhOptions) => GhResult
export type Invocation = { args: string[]; opts: GhOptions }

const calls = new AsyncLocalStorage<GhCall>()

// 테스트가 gh() 대신 녹화를 돌려주는 자리
export function withGhCall<T>(call: GhCall, action: () => T): T {
  return calls.run(call, action)
}

function ghCall(args: string[], opts: GhOptions): GhResult {
  return (calls.getStore() ?? gh)(args, opts)
}

// 대시보드의 비동기 읽기. gh() 의 캐시와 틱을 거치지 않고 실행 파일을 바로 부른다(lib/usage/dashboard-pr-titles.ts 가 쓴다).
// 실패해도 stdout 만 본다. 테스트는 withGhExecAsync 로 이 자리를 바꾼다
export type ExecAsyncOptions = { cwd: string; env: NodeJS.ProcessEnv; timeout: number; killSignal: NodeJS.Signals }
export type GhExecAsync = (file: string, args: string[], opts: ExecAsyncOptions) => Promise<string>
const execs = new AsyncLocalStorage<GhExecAsync>()

export function withGhExecAsync<T>(exec: GhExecAsync, action: () => T): T {
  return execs.run(exec, action)
}

const realExec: GhExecAsync = (file, args, opts) =>
  new Promise((resolve) => {
    execFile(file, args, opts, (_error, stdout) => resolve(String(stdout ?? "")))
  })

async function ghJsonAsync(cwd: string, args: string[]): Promise<unknown> {
  const env = { ...process.env }
  delete env.GH_REPO
  delete env.GH_HOST
  const stdout = await (execs.getStore() ?? realExec)(ghBin(), args, { cwd, env, timeout: 2_500, killSignal: "SIGKILL" })
  try {
    return JSON.parse(stdout)
  } catch {
    return null
  }
}

const BOT_REVIEW_QUERY = `
query($owner:String!, $repo:String!, $number:Int!,
    $readComments:Boolean!, $readReviews:Boolean!, $readThreads:Boolean!,
    $readTimeline:Boolean!, $commentsAfter:String, $reviewsAfter:String, $threadsAfter:String, $timelineBefore:String) {
  repository(owner:$owner, name:$repo) {
    pullRequest(number:$number) {
      headRefOid
      headRefName
      files(first:100) { totalCount nodes { path } }
      author { __typename login }
      commits(last:100) { nodes { commit { oid } } }
      reactionGroups { content reactors(first:20) { nodes { __typename ... on Bot { login } ... on User { login } } } }
      state
      isDraft
      comments(first:50, after:$commentsAfter) @include(if:$readComments) {
        pageInfo { hasNextPage endCursor }
        nodes { id author { __typename login } body createdAt updatedAt }
      }
      reviews(first:50, after:$reviewsAfter) @include(if:$readReviews) {
        pageInfo { hasNextPage endCursor }
        nodes { id author { __typename login } body submittedAt state commit { oid } comments(first:1) { totalCount } }
      }
      timelineItems(last:50, before:$timelineBefore, itemTypes:[ISSUE_COMMENT,PULL_REQUEST_REVIEW,PULL_REQUEST_COMMIT,HEAD_REF_FORCE_PUSHED_EVENT,REVIEW_REQUESTED_EVENT,REVIEW_REQUEST_REMOVED_EVENT]) @include(if:$readTimeline) {
        pageInfo { hasPreviousPage startCursor }
        nodes {
          __typename
          ... on IssueComment { id }
          ... on PullRequestReview { id }
          ... on PullRequestCommit { commit { oid } }
          ... on HeadRefForcePushedEvent { afterCommit { oid } }
          ... on ReviewRequestedEvent { requestedReviewer { __typename ... on Bot { login } } }
          ... on ReviewRequestRemovedEvent { requestedReviewer { __typename ... on Bot { login } } }
        }
      }
      reviewThreads(first:50, after:$threadsAfter) @include(if:$readThreads) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved
          comments(first:1) { nodes { id author { __typename login } createdAt body originalCommit { oid } pullRequestReview { id } } }
          replies: comments(last:20) { nodes { author { __typename login } pullRequestReview { commit { oid } } } }
        }
      }
    }
  }
}`

const TEXT_PATHS: Record<PrTextKind, string> = { comments: "issues", reviews: "pulls", lineComments: "pulls" }
const TEXT_TAILS: Record<PrTextKind, string> = { comments: "comments", reviews: "reviews", lineComments: "comments" }
const VIEW_SHAPES = { mergeCommit: '.mergeCommit.oid // ""', summary: "{title, author: .author.login, isDraft} | tojson" } as const
const BOOLEAN_FIELDS = new Set(["isCrossRepository", "isDraft"])

const api = (ref: RepoRef, ...rest: string[]) => ["api", "--hostname", ref.host, ...rest]
const readOpts = (read: Read = {}): GhOptions => ({ ...read })
// 준 칸만 호출부가 적은 차례 그대로 옮긴다. shape 와 repo 는 gh 인자라 옵션이 아니다
const CALL_KEYS = new Set(["cwd", "cache", "timeoutMs", "killSignal", "repoFromCwd", "prHistory", "refresh", "host", "cacheKey", "ttlSeconds", "lookup", "hostLoginOnly"])
const callOpts = (read: CallRead = {}): GhOptions => Object.fromEntries(Object.entries(read).filter(([key, value]) => CALL_KEYS.has(key) && value !== undefined)) as GhOptions

const STATE_FIRST: readonly ListFlag[] = ["state", "head", "base", "search", "author", "limit", "json", "jq"]
const HEAD_FIRST: readonly ListFlag[] = ["head", "state", "json", "limit", "jq"]

function listArgs(q: PrListQuery): string[] {
  const order = q.order === "head-first" ? HEAD_FIRST : q.order === undefined || q.order === "state-first" ? STATE_FIRST : q.order
  const values: Record<ListFlag, string | undefined> = {
    state: q.state,
    head: q.head,
    base: q.base,
    search: q.search,
    author: q.author,
    limit: q.limit === undefined ? undefined : String(q.limit),
    json: q.fields,
    jq: q.jq,
  }
  return ["pr", "list", ...order.flatMap((flag) => (values[flag] === undefined ? [] : [`--${flag}`, values[flag]!]))]
}

// 메서드마다 옛 호출부의 인자와 옵션
export const ghArgv = {
  protection: protectionArgs,
  requiredChecks: (ref: RepoRef, base: string): Invocation => ({ args: api(ref, `repos/${ref.slug}/rules/branches/${base}`, "--jq", RULES_JQ), opts: { cache: false } }),
  currentUser: (host: string | undefined, read: { cwd?: string } & Pick<CallRead, "cache" | "timeoutMs"> = {}): Invocation => ({
    args: ["api", "user", "--jq", ".login"],
    opts: callOpts({ host: host ?? undefined, cwd: read.cwd, cache: read.cache, timeoutMs: read.timeoutMs }),
  }),
  permission: (ref: RepoRef, login: string, read: { cwd: string }): Invocation => ({ args: api(ref, `repos/${ref.slug}/collaborators/${login}/permission`), opts: { cwd: read.cwd, cache: false } }),
  permissionText: (slug: string, login: string, read: CallRead): Invocation => ({ args: ["api", `repos/${slug}/collaborators/${login}/permission`, "--jq", ".permission"], opts: callOpts(read) }),
  issueView: (slug: string, n: number, read: CallRead, shape?: "title"): Invocation => ({
    args: ["api", `repos/${slug}/issues/${n}`, ...(shape === "title" ? ["--jq", ".title"] : [])],
    opts: callOpts(read),
  }),
  issuesByCreator: (slug: string, login: string, since: string, read: CallRead): Invocation => ({
    args: ["api", `repos/${slug}/issues?creator=${encodeURIComponent(login)}&since=${encodeURIComponent(since)}&state=all&per_page=100`, "--paginate", "--jq", ".[] | {html_url, body}"],
    opts: callOpts(read),
  }),
  issueCreate: (slug: string, title: string, body: string, read: CallRead): Invocation => ({ args: ["issue", "create", "--repo", slug, "--title", title, "--body", body], opts: callOpts(read) }),
  issueEditBody: (slug: string, n: number, body: string, read: CallRead): Invocation => ({ args: ["api", "-X", "PATCH", `repos/${slug}/issues/${n}`, "-f", `body=${body}`], opts: callOpts(read) }),
  issueComments: (slug: string, n: number, read: CallRead): Invocation => ({
    args: ["api", `repos/${slug}/issues/${n}/comments`, "--paginate", "--jq", ".[] | {id, login: .user.login, body}"],
    opts: callOpts(read),
  }),
  issueComment: (slug: string, n: number, body: string, read: CallRead): Invocation => ({
    args: ["api", `repos/${slug}/issues/${n}/comments`, "-f", `body=${body}`, "--jq", ".id"],
    opts: callOpts(read),
  }),
  issueEditComment: (slug: string, id: number, body: string, read: CallRead, jqId = false): Invocation => ({
    args: ["api", "-X", "PATCH", `repos/${slug}/issues/comments/${id}`, "-f", `body=${body}`, ...(jqId ? ["--jq", ".id"] : [])],
    opts: callOpts(read),
  }),
  issueAssign: (slug: string, n: number, login: string, add: boolean, read: CallRead): Invocation => ({
    args: ["api", "-X", add ? "POST" : "DELETE", `repos/${slug}/issues/${n}/assignees`, "-f", `assignees[]=${login}`, "--jq", ".number"],
    opts: callOpts(read),
  }),
  issueClose: (url: string, reason: string, read: CallRead): Invocation => ({ args: ["issue", "close", url, "--reason", reason], opts: callOpts(read) }),
  repoFile: (slug: string, path: string, branch: string, read: CallRead): Invocation => ({ args: ["api", `repos/${slug}/contents/${path}?ref=${encodeURIComponent(branch)}`], opts: callOpts(read) }),
  info: (ref: RepoRef | null, shape: RepoInfoShape, read: Read): Invocation => {
    if (shape === "api") return { args: ["api", `repos/${ref?.slug ?? ""}`], opts: readOpts(read) }
    return { args: ["repo", "view", "--json", shape], opts: readOpts(read) }
  },
  view: (n: number | string, fields: string, shape = ".", cwd?: string): Invocation => ({
    args: ["pr", "view", String(n), "--json", fields, "--jq", shape],
    opts: cwd === undefined ? { cache: false } : { cwd, cache: false },
  }),
  files: (ref: RepoRef, n: number | string, shape: PrFilesShape, read: { cwd?: string } = {}): Invocation =>
    shape === "lines"
      ? { args: api(ref, `repos/${ref.slug}/pulls/${n}/files?per_page=100`, "--paginate", "--jq", ".[] | {filename, previous_filename, status} | @json"), opts: { cache: false } }
      : { args: api(ref, "--paginate", `repos/${ref.slug}/pulls/${n}/files`), opts: { cwd: read.cwd, cache: false } },
  texts: (ref: RepoRef, n: number | string, kind: PrTextKind): Invocation => ({
    args: api(ref, `repos/${ref.slug}/${TEXT_PATHS[kind]}/${n}/${TEXT_TAILS[kind]}?per_page=100`, "--paginate", "--jq", '.[] | [.id, (.body // "")] | @json'),
    opts: { cache: false },
  }),
  reviewPage: (ref: RepoRef, n: number | string, request: ReviewPageRequest, read: { cwd: string; timeoutMs?: number }): Invocation => {
    const [owner, name] = ref.slug.split("/")
    const args = [
      "api",
      "graphql",
      "--hostname",
      ref.host,
      "-f",
      `query=${BOT_REVIEW_QUERY}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `repo=${name}`,
      "-F",
      `number=${n}`,
      "-F",
      `readComments=${request.read.includes("comments")}`,
      "-F",
      `readReviews=${request.read.includes("reviews")}`,
      "-F",
      `readThreads=${request.read.includes("reviewThreads")}`,
      "-F",
      `readTimeline=${request.read.includes("timelineItems")}`,
    ]
    for (const [key, field] of [
      ["comments", "commentsAfter"],
      ["reviews", "reviewsAfter"],
      ["reviewThreads", "threadsAfter"],
      ["timelineItems", "timelineBefore"],
    ] as const) {
      const cursor = request.cursors[key]
      if (cursor) args.push("-f", `${field}=${cursor}`)
    }
    return { args, opts: { cwd: read.cwd, cache: false, ...(read.timeoutMs === undefined ? {} : { timeoutMs: read.timeoutMs }) } }
  },
  behindBy: (ref: RepoRef, base: string, head: string): Invocation => ({ args: api(ref, `repos/${ref.slug}/compare/${base}...${head}`, "--jq", ".behind_by"), opts: { cache: false } }),
  viewJson: (n: number | string | null, fields: string, read: PrViewRead = {}): Invocation => {
    const repo = read.repo === undefined ? [] : ["--repo", read.repo]
    return {
      args: [
        "pr",
        "view",
        ...(n === null ? [] : [String(n)]),
        ...(read.repoFirst ? repo : []),
        "--json",
        fields,
        ...(read.shape === undefined ? [] : ["--jq", read.shape]),
        ...(read.repoFirst ? [] : repo),
      ],
      opts: callOpts(read),
    }
  },
  byHeads: (ref: RepoRef, heads: readonly string[], read: BatchRead): Invocation => {
    const [owner, name] = ref.slug.split("/")
    return { args: ["api", "graphql", "--hostname", ref.host, "-f", `query=${headsQuery(owner ?? "", name ?? "", heads)}`], opts: callOpts({ cwd: read.cwd, lookup: read.lookup }) }
  },
  closedByHeads: (ref: RepoRef, heads: readonly string[], read: { cwd: string }): Invocation => {
    const [owner, name] = ref.slug.split("/")
    return { args: ["api", "graphql", "--hostname", ref.host, "-f", `query=${closedQuery(owner ?? "", name ?? "", heads)}`], opts: { cwd: read.cwd, timeoutMs: 30_000, cache: false } }
  },
  byNumbers: (ref: RepoRef, numbers: readonly number[], withHead: boolean, read: BatchRead & { draft?: true }): Invocation => {
    const [owner, name] = ref.slug.split("/")
    return {
      args: ["api", "graphql", "--hostname", ref.host, "-f", `query=${numbersQuery(owner ?? "", name ?? "", numbers, withHead, read.draft)}`],
      opts: callOpts({ cwd: read.cwd, refresh: read.draft ? undefined : true, lookup: read.lookup }),
    }
  },
  refsByNumbers: (ref: RepoRef, numbers: readonly number[], read: BatchRead): Invocation => {
    const [owner, name] = ref.slug.split("/")
    return {
      args: ["api", "graphql", "--hostname", ref.host, "-f", `query=${refsQuery(owner ?? "", name ?? "", numbers)}`],
      opts: callOpts({ cwd: read.cwd, refresh: true, lookup: read.lookup }),
    }
  },
  replyRows: (ref: RepoRef, n: number | string, kind: ReplyKind, read: { cwd: string }): Invocation => ({
    args: [
      "api",
      "--hostname",
      ref.host,
      "--paginate",
      `repos/${ref.slug}/${kind === "comments" ? "issues" : "pulls"}/${n}/comments?per_page=100`,
      "--jq",
      ".[] | [.user.login, .created_at, .html_url] | @tsv",
    ],
    opts: { cwd: read.cwd, cache: false },
  }),
  rest: (host: string, endpoint: string, read: CallRead, paginate: boolean): Invocation => ({
    args: ["api", "--hostname", host, endpoint, ...(paginate ? ["--paginate", "--slurp"] : [])],
    opts: callOpts(read),
  }),
  urlAsync: (): string[] => ["repo", "view", "--json", "url"],
  titlesAsync: (ref: RepoRef, keys: readonly TitleKey[]): string[] => {
    const [owner, name] = ref.slug.split("/")
    return ["api", "graphql", "--hostname", ref.host, "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `query=${titlesQuery(keys)}`]
  },
  list: (q: PrListQuery, read: CallRead = {}): Invocation => ({ args: listArgs(q), opts: callOpts(read) }),
  merge: (n: number | string, how: { method: string; matchHead: string }): Invocation => ({
    args: ["pr", "merge", String(n), `--${how.method}`, "--match-head-commit", how.matchHead],
    opts: { timeoutMs: NO_LIMIT_MS },
  }),
  editBase: (n: number | string, base: string): Invocation => ({ args: ["pr", "edit", String(n), "--base", base], opts: { timeoutMs: NO_LIMIT_MS } }),
  setDraft: (ref: RepoRef, n: number | string, draft: boolean, context: { cwd: string }): Invocation => ({
    args: ["pr", "ready", String(n), "--repo", `${ref.host}/${ref.slug}`, ...(draft ? ["--undo"] : [])],
    opts: { cwd: context.cwd, cache: false },
  }),
  createPr: (ref: RepoRef, pr: { head: string; base: string; title: string; body: string; labels?: readonly string[] }, read: { cwd: string }): Invocation => ({
    args: [
      "pr",
      "create",
      "--repo",
      `${ref.host}/${ref.slug}`,
      "--head",
      pr.head,
      "--base",
      pr.base,
      "--title",
      pr.title,
      "--body",
      pr.body,
      // gh 는 --label 의 값을 CSV 로 읽어 쉼표에서 나눈다. 쉼표나 따옴표가 든 이름은 감싸 하나로 읽게 한다
      ...(pr.labels ?? []).flatMap((label) => ["--label", /[",]/.test(label) ? `"${label.replaceAll('"', '""')}"` : label]),
    ],
    opts: { cwd: read.cwd, cache: false },
  }),
  closePr: (ref: RepoRef, n: number, read: { cwd: string }): Invocation => ({
    args: api(ref, "-X", "PATCH", `repos/${ref.slug}/pulls/${n}`, "-f", "state=closed"),
    opts: { cwd: read.cwd, cache: false },
  }),
  createBranch: (ref: RepoRef, branch: string, sha: string, read: { cwd: string }): Invocation => ({
    args: api(ref, "-X", "POST", `repos/${ref.slug}/git/refs`, "-f", `ref=refs/heads/${branch}`, "-f", `sha=${sha}`),
    opts: { cwd: read.cwd, cache: false },
  }),
  // 지운 브랜치는 되돌리기 어렵다. 잘못된 이름을 받아도 사람의 브랜치를 지우지 않게 이름을 먼저 본다
  deleteBatchBranch: (ref: RepoRef, branch: string, read: { cwd: string }): Invocation => {
    if (!new RegExp(`^${BATCH_BRANCH_PREFIX}[A-Za-z0-9][A-Za-z0-9-]*$`).test(branch)) throw new Error(`묶음의 임시 브랜치가 아니라 지우지 않는다: ${branch}`)
    return { args: api(ref, "-X", "DELETE", `repos/${ref.slug}/git/refs/heads/${branch}`), opts: { cwd: read.cwd, cache: false } }
  },
  editPr: (ref: RepoRef, n: number, text: { title?: string; body: string }, read: { cwd: string }): Invocation => ({
    args: ["pr", "edit", String(n), "--repo", `${ref.host}/${ref.slug}`, ...(text.title === undefined ? [] : ["--title", text.title]), "--body", text.body],
    opts: { cwd: read.cwd, cache: false },
  }),
  comment: (ref: RepoRef, n: number | string, body: string, read: { cwd: string }): Invocation => ({
    args: api(ref, "-X", "POST", `repos/${ref.slug}/issues/${n}/comments`, "-f", `body=${body}`),
    opts: { cwd: read.cwd, cache: false },
  }),
  updateBranch: (ref: { slug: string; host?: string }, n: number, expectedHead?: string): Invocation => {
    const args = ["api", ...(ref.host ? ["--hostname", ref.host] : []), "-X", "PUT", `repos/${ref.slug}/pulls/${n}/update-branch`]
    if (expectedHead) args.push("-f", `expected_head_sha=${expectedHead}`)
    return { args, opts: { timeoutMs: NO_LIMIT_MS } }
  },
  rollup: (n: string, head: string, opts: { cwd: string; refresh?: boolean; required?: readonly string[] }): Invocation => {
    const required = opts.required ?? []
    return {
      args: ["pr", "view", n, "--json", "statusCheckRollup,headRefOid", "--jq", "."],
      opts: { cwd: opts.cwd, cacheKey: JSON.stringify(["checks", n, head, required]), refresh: opts.refresh ?? false, ttlSeconds: (result) => rollupTtl(result.stdout, head, required) },
    }
  },
  headRuns: (ref: RepoRef, head: string, opts: { cwd: string; refresh?: boolean }): Invocation => ({
    args: api(ref, `repos/${ref.slug}/actions/runs?head_sha=${head}&per_page=100`),
    opts: { cwd: opts.cwd, cacheKey: JSON.stringify(["head-runs", ref.host, ref.slug, head]), ttlSeconds: () => 30, refresh: opts.refresh ?? false },
  }),
  run: (ref: RepoRef, id: number | string, read: Read): Invocation => ({ args: api(ref, `repos/${ref.slug}/actions/runs/${id}`), opts: readOpts(read) }),
  job: (ref: RepoRef, id: number | string, read: Read): Invocation => ({ args: api(ref, `repos/${ref.slug}/actions/jobs/${id}`), opts: readOpts(read) }),
  runJobs: (ref: RepoRef, run: number | string, read: Read): Invocation => ({ args: api(ref, `repos/${ref.slug}/actions/runs/${run}/jobs?per_page=100`), opts: readOpts(read) }),
  // page 가 없으면 옛 호출과 같은 첫 조회다. GitHub 는 그때 상태를 30개까지만 준다
  commitStatuses: (ref: RepoRef, sha: string, read: Read, page?: number): Invocation => ({
    args: api(ref, `repos/${ref.slug}/commits/${sha}/status${page === undefined ? "" : `?per_page=100&page=${page}`}`),
    opts: readOpts(read),
  }),
  checkRun: (ref: RepoRef, id: number | string, read: Read): Invocation => ({ args: api(ref, `repos/${ref.slug}/check-runs/${id}`), opts: readOpts(read) }),
  jobLog: (ref: RepoRef, job: number | string, read: { cwd: string }, escapes: boolean): Invocation => ({
    args: ["api", ...(escapes ? ["--allow-escape-sequences"] : []), "--hostname", ref.host, `repos/${ref.slug}/actions/jobs/${job}/logs`],
    opts: { cwd: read.cwd, cache: false },
  }),
  reviewRuns: (ref: RepoRef, q: { workflow: string; status: string; perPage: number; page: number }, read: { cwd: string }): Invocation => ({
    args: api(ref, `repos/${ref.slug}/actions/workflows/${encodeURIComponent(q.workflow)}/runs?status=${q.status}&per_page=${q.perPage}&page=${q.page}`),
    opts: { cwd: read.cwd, cache: false },
  }),
  rerunFailed: (ref: RepoRef, run: number | string, read: { cwd: string }): Invocation => ({
    args: api(ref, "-X", "POST", `repos/${ref.slug}/actions/runs/${run}/rerun-failed-jobs`),
    opts: { cwd: read.cwd, cache: false },
  }),
  cancelRun: (ref: RepoRef, run: number | string, read: { cwd: string }): Invocation => ({
    args: api(ref, "-X", "POST", `repos/${ref.slug}/actions/runs/${run}/cancel`),
    opts: { cwd: read.cwd, cache: false },
  }),
  rateLimit: (host: string, read: { cwd: string }): Invocation => ({ args: ["api", "--hostname", host, "rate_limit"], opts: { cwd: read.cwd, cache: false } }),
  rateLimitHeaders: (host: string, resource: "core" | "graphql", read: { cwd: string }): Invocation => ({
    args: ["api", "--hostname", host, "-i", ...(resource === "core" ? ["user"] : ["graphql", "-f", "query=query{viewer{login}}"])],
    opts: { cwd: read.cwd, cache: false },
  }),
}

// 체크 스냅샷을 얼마나 공유할지. HEAD 가 바뀌었거나 읽지 못하면 0, 끝나지 않은 체크가 있으면 60초, 다 끝났으면 300초다
function rollupTtl(stdout: string, head: string, required: readonly string[]): number {
  try {
    const pr = JSON.parse(stdout) as CheckSnapshot
    if (pr.headRefOid !== head) return 0
    const rows = currentChecks(pr.statusCheckRollup, head)
    const checks = judgeChecks(rows, { required, allowNoChecks: false })
    return checks.none || checks.pending > 0 || checks.missing.length > 0 ? 60 : 300
  } catch {
    return 0
  }
}

// 실패 판별 차례: 건너뜀 표시, 시간 초과, 종료 코드
export function failureOf(args: readonly string[], result: GhResult): GhFailure | null {
  const base = { code: result.code, stdout: result.stdout, stderr: result.stderr, command: `gh ${args.join(" ")}` }
  if (result.skipped) return { kind: "skipped", ...base }
  if (result.timedOut) return { kind: "timeout", ...base }
  if (result.code !== 0) return { kind: "exit", ...base }
  return null
}

function parseFailure(args: readonly string[], result: GhResult, error: unknown): { ok: false; failure: GhFailure } {
  return { ok: false, failure: { kind: "parse", code: result.code, stdout: result.stdout, stderr: result.stderr, command: `gh ${args.join(" ")}`, error } }
}

// 한 번 부르고 출력을 parse 로 읽는다. parse 가 던지면 해석 실패다
function read<T>({ args, opts }: Invocation, parse: (stdout: string) => T): Got<T> & { result: GhResult } {
  const result = ghCall(args, opts)
  const failure = failureOf(args, result)
  if (failure) return { ok: false, failure, result }
  try {
    return { ok: true, value: parse(result.stdout), result }
  } catch (error) {
    return { ...parseFailure(args, result, error), result }
  }
}

function got<T>(value: Got<T> & { result?: GhResult }): Got<T> {
  return value.ok ? { ok: true, value: value.value } : { ok: false, failure: value.failure }
}

const json = (stdout: string): unknown => JSON.parse(stdout)
const raw = (stdout: string): string => stdout

// 한 줄에 JSON 하나씩인 출력. 깨진 줄은 해석 실패다. 건너뛰면 잘린 목록을 빈 목록으로 읽어 같은 이슈를 하나 더 만든다
function jsonLines<T>(map: (row: Record<string, unknown>) => T): (stdout: string) => T[] {
  return (stdout) =>
    stdout
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => map(JSON.parse(line) as Record<string, unknown>))
}

// 커밋 상태 응답이 쪽 크기에서 잘렸는가
function statusesCut(value: unknown): boolean {
  const body = value as { statuses?: unknown; total_count?: unknown } | null
  return Array.isArray(body?.statuses) && typeof body.total_count === "number" && body.total_count > body.statuses.length
}

const lineEnd = (text: string): string => (text.endsWith("\n") ? text.slice(0, -1) : text)

// pr view --jq 의 옛 꼴 출력을 PR 사실로 읽는다. renderShape(port.ts)가 거꾸로 글을 만든다
export function parseShape(shape: string, stdout: string): PrFacts {
  if (shape === ".") return JSON.parse(stdout) as PrFacts
  const text = lineEnd(stdout)
  if (shape === VIEW_SHAPES.mergeCommit) return { mergeCommit: text ? { oid: text } : null }
  // --jq .mergeCommit.oid 는 머지 커밋이 없으면 빈 줄이나 null 을 낸다
  if (shape === ".mergeCommit.oid") return { mergeCommit: text && text !== "null" ? { oid: text } : null }
  if (shape === VIEW_SHAPES.summary) {
    const summary = JSON.parse(text) as { title?: unknown; author?: unknown; isDraft?: unknown }
    return { title: summary.title, author: summary.author === null || summary.author === undefined ? null : { login: summary.author }, isDraft: summary.isDraft }
  }
  const name = /^\.([A-Za-z]\w*)$/.exec(shape)?.[1]
  if (!name) throw new Error(`알 수 없는 PR 필드 꼴: ${shape}`)
  if (BOOLEAN_FIELDS.has(name) && (text === "true" || text === "false")) return { [name]: text === "true" }
  return { [name]: text }
}

export const ghPort: GitHub = {
  repos: {
    requiredChecks(ref, base, opts = {}) {
      const call = ghArgv.requiredChecks(ref, base)
      const done = read(call, (stdout) => ({ names: parseNames(opts.detail ? stdout.replace(/\n+$/, "") : stdout.trim()) }))
      if (!done.ok && done.failure.kind !== "parse" && rulesPlanLimited(done.result.stderr)) return { ok: true, value: { names: [], planLimited: true } }
      return got(done)
    },
    currentUser(host, readOpt) {
      return got(read(ghArgv.currentUser(host, readOpt), (stdout) => stdout.trim()))
    },
    permission(ref, login, readOpt) {
      return got(
        read(ghArgv.permission(ref, login, readOpt), (stdout) => {
          const data = JSON.parse(stdout) as { permission?: unknown } | null
          return typeof data?.permission === "string" ? data.permission : null
        }),
      )
    },
    permissionText(slug, login, readOpt) {
      return got(read(ghArgv.permissionText(slug, login, readOpt), raw))
    },
    info(ref, shape, readOpt) {
      return got(read(ghArgv.info(ref, shape, readOpt), json))
    },
    behindBy(ref, base, head) {
      return got(read(ghArgv.behindBy(ref, base, head), raw))
    },
    rest(host, endpoint, readOpt, paginate) {
      return got(read(ghArgv.rest(host, endpoint, readOpt, paginate), json))
    },
    createBranch(ref, branch, sha, readOpt) {
      return got(read(ghArgv.createBranch(ref, branch, sha, readOpt), raw))
    },
    deleteBatchBranch(ref, branch, readOpt) {
      return got(read(ghArgv.deleteBatchBranch(ref, branch, readOpt), raw))
    },
    async urlAsync(cwd) {
      const info = (await ghJsonAsync(cwd, ghArgv.urlAsync())) as { url?: unknown } | null
      return typeof info?.url === "string" ? info.url : null
    },
  },
  pulls: {
    protection(ref, query, cwd) {
      return got(read(ghArgv.protection(ref, query, cwd), json))
    },
    view(n, fields, opts = {}) {
      const shape = opts.shape ?? "."
      return got(read(ghArgv.view(n, fields, shape, opts.cwd), (stdout) => parseShape(shape, stdout)))
    },
    files(ref, n, shape, readOpt) {
      return got(
        read(ghArgv.files(ref, n, shape, readOpt), (stdout) =>
          shape === "lines"
            ? stdout
                .split("\n")
                .filter(Boolean)
                .map((line) => JSON.parse(line) as unknown)
            : (JSON.parse(stdout) as unknown),
        ),
      )
    },
    texts(ref, n, kind) {
      return got(
        read(ghArgv.texts(ref, n, kind), (stdout) => {
          const rows = commentRows(stdout)
          if (rows === null) throw new Error("댓글 줄이 JSON 이 아니다")
          return rows
        }),
      )
    },
    reviews(ref, n, head, readOpt) {
      let failure: GhFailure | undefined
      const pages = readReviewPages((request) => {
        const done = got(read(ghArgv.reviewPage(ref, n, request, readOpt), json))
        if (!done.ok) failure = done.failure
        const data = done.ok ? (done.value as { data?: { repository?: { pullRequest?: Record<string, unknown> } } } | null) : undefined
        return data?.data?.repository?.pullRequest ?? undefined
      }, head)
      return withCause(pages, failure)
    },
    async unresolvedThreads(ref, pr, command, read = {}) {
      // 이 명령은 gh() 를 지나지 않아 여기서 묻는다
      const held = heldQuery(ref.host, "graphql", "review threads", [ref.slug, pr.number])
      if (held) return { ok: false, failure: { kind: "exit", code: held.code, stdout: held.stdout, stderr: held.stderr, command: `bash -c ${command}` } }
      const [owner, repo] = ref.slug.split("/")
      const env = { PR: String(pr.number), BRANCH: pr.branch, OWNER: owner ?? "", REPO: repo ?? "", GH_HOST: ref.host, ORCH_GH_CACHE: "0" }
      const done = await runAsync(["bash", "-c", command], { cwd: read.cwd, env, timeoutMs: read.timeoutMs ?? NO_LIMIT_MS })
      throwOnGhRateLimit(done, ref.host, "graphql")
      // 옛 명령은 스레드 명령의 stderr 를 받지 않고 그대로 흘렸다
      if (done.stderr) process.stderr.write(done.stderr)
      const base = { code: done.code, stdout: done.stdout, stderr: done.stderr, command: `bash -c ${command}` }
      if (done.timedOut) return { ok: false, failure: { kind: "timeout", ...base } }
      if (done.code !== 0) return { ok: false, failure: { kind: "exit", ...base } }
      return { ok: true, value: done.stdout.trim() }
    },
    updateBranch(ref, n, expectedHead) {
      return got(read(ghArgv.updateBranch(ref, n, expectedHead), raw))
    },
    viewJson(n, fields, readOpt = {}) {
      const shape = readOpt.shape
      return got(read(ghArgv.viewJson(n, fields, readOpt), (stdout) => (shape === undefined ? (JSON.parse(stdout) as PrFacts) : parseShape(shape, stdout))))
    },
    list(query, readOpt) {
      return got(read(ghArgv.list(query, readOpt), json))
    },
    merge(n, how) {
      const done = read(ghArgv.merge(n, how), raw)
      return done.ok ? { ok: true, value: { stdout: done.result.stdout, stderr: done.result.stderr } } : { ok: false, failure: done.failure }
    },
    editBase(n, base) {
      return got(read(ghArgv.editBase(n, base), raw))
    },
    setDraft(ref, n, draft, context) {
      return got(read(ghArgv.setDraft(ref, n, draft, context), raw))
    },
    create(ref, pr, readOpt) {
      return got(read(ghArgv.createPr(ref, pr, readOpt), raw))
    },
    close(ref, n, readOpt) {
      return got(read(ghArgv.closePr(ref, n, readOpt), raw))
    },
    edit(ref, n, text, readOpt) {
      return got(read(ghArgv.editPr(ref, n, text, readOpt), raw))
    },
    comment(ref, n, body, readOpt) {
      return got(read(ghArgv.comment(ref, n, body, readOpt), raw))
    },
    byHeads(ref, heads, readOpt) {
      return got(read(ghArgv.byHeads(ref, heads, readOpt), (stdout) => parseHeads(JSON.parse(stdout), heads)))
    },
    closedByHeads(ref, heads, readOpt) {
      return got(read(ghArgv.closedByHeads(ref, heads, readOpt), json))
    },
    byNumbers(ref, numbers, withHead, readOpt) {
      return got(read(ghArgv.byNumbers(ref, numbers, withHead, readOpt), (stdout) => parseNumbers(JSON.parse(stdout), numbers)))
    },
    refsByNumbers(ref, numbers, readOpt) {
      return got(read(ghArgv.refsByNumbers(ref, numbers, readOpt), (stdout) => parseNumbers(JSON.parse(stdout), numbers)))
    },
    replyRows(ref, n, kind, readOpt) {
      return got(read(ghArgv.replyRows(ref, n, kind, readOpt), raw))
    },
    async titlesAsync(ref, keys, cwd) {
      const data = await ghJsonAsync(cwd, ghArgv.titlesAsync(ref, keys))
      return data === null ? null : parseTitles(data, keys)
    },
  },
  issues: {
    view(slug, n, readOpt, shape) {
      return got(read(ghArgv.issueView(slug, n, readOpt, shape), shape === "title" ? raw : json))
    },
    byCreator(slug, login, since, readOpt) {
      return got(
        read(
          ghArgv.issuesByCreator(slug, login, since, readOpt),
          jsonLines<IssueRow>((row) => ({ url: row.html_url, body: row.body })),
        ),
      )
    },
    create(slug, title, body, readOpt) {
      return got(read(ghArgv.issueCreate(slug, title, body, readOpt), raw))
    },
    editBody(slug, n, body, readOpt) {
      return got(read(ghArgv.issueEditBody(slug, n, body, readOpt), raw))
    },
    // 옛 호출부는 줄마다 JSON.parse 했다. 꼴이 틀린 줄은 해석 실패다
    comments(slug, n, readOpt) {
      return got(
        read(ghArgv.issueComments(slug, n, readOpt), (stdout) =>
          stdout
            .split("\n")
            .filter((line) => line.trim())
            .map((line) => JSON.parse(line) as IssueComment),
        ),
      )
    },
    comment(slug, n, body, readOpt) {
      return got(read(ghArgv.issueComment(slug, n, body, readOpt), raw))
    },
    editComment(slug, id, body, readOpt, jqId) {
      return got(read(ghArgv.issueEditComment(slug, id, body, readOpt, jqId), raw))
    },
    assign(slug, n, login, add, readOpt) {
      return got(read(ghArgv.issueAssign(slug, n, login, add, readOpt), raw))
    },
    close(url, reason, readOpt) {
      return got(read(ghArgv.issueClose(url, reason, readOpt), raw))
    },
    file(slug, path, branch, readOpt) {
      return got(read(ghArgv.repoFile(slug, path, branch, readOpt), (stdout) => JSON.parse(stdout) as RepoFile))
    },
  },
  checks: {
    rollup(n, head, opts) {
      return got(read(ghArgv.rollup(n, head, opts), (stdout) => JSON.parse(stdout) as CheckSnapshot))
    },
    headRuns(ref, head, opts) {
      return got(read(ghArgv.headRuns(ref, head, opts), json))
    },
    run(ref, id, readOpt) {
      return got(read(ghArgv.run(ref, id, readOpt), json))
    },
    job(ref, id, readOpt) {
      return got(read(ghArgv.job(ref, id, readOpt), json))
    },
    runJobs(ref, run, readOpt) {
      return got(read(ghArgv.runJobs(ref, run, readOpt), json))
    },
    // total_count 가 받은 상태보다 많으면 첫 쪽부터 100개씩 끝까지 다시 읽는다. 다 읽지 못하면 잘린 목록 대신 실패를 돌려준다
    commitStatuses(ref, sha, readOpt) {
      const first = got(read(ghArgv.commitStatuses(ref, sha, readOpt), json))
      if (!first.ok || !statusesCut(first.value)) return first
      const rows: unknown[] = []
      for (let page = 1; ; page++) {
        const next = got(
          read(ghArgv.commitStatuses(ref, sha, readOpt, page), (stdout) => {
            const body = JSON.parse(stdout) as { statuses?: unknown; total_count?: unknown } | null
            if (!Array.isArray(body?.statuses) || typeof body.total_count !== "number") throw new Error("커밋 상태 응답이 아니다")
            if (body.statuses.length === 0 && rows.length < body.total_count) throw new Error("커밋 상태 목록이 전체 수보다 짧다")
            return { statuses: body.statuses as unknown[], total: body.total_count }
          }),
        )
        if (!next.ok) return next
        rows.push(...next.value.statuses)
        if (rows.length >= next.value.total) return { ok: true, value: { ...(first.value as object), statuses: rows, total_count: next.value.total } }
      }
    },
    checkRun(ref, id, readOpt) {
      return got(read(ghArgv.checkRun(ref, id, readOpt), json))
    },
    // 옛 gh 는 --allow-escape-sequences 를 모른다. 그 오류면 그 옵션 없이 한 번 더 부른다
    jobLog(ref, job, readOpt) {
      const first = read(ghArgv.jobLog(ref, job, readOpt, true), raw)
      if (!first.ok && first.failure.code !== 0 && /^unknown flag: --allow-escape-sequences\s*$/im.test(first.failure.stderr)) {
        return got(read(ghArgv.jobLog(ref, job, readOpt, false), raw))
      }
      return got(first)
    },
    reviewRuns(ref, query, readOpt) {
      return got(read(ghArgv.reviewRuns(ref, query, readOpt), json))
    },
    rerunFailed(ref, run, readOpt) {
      return got(read(ghArgv.rerunFailed(ref, run, readOpt), raw))
    },
    cancelRun(ref, run, readOpt) {
      return got(read(ghArgv.cancelRun(ref, run, readOpt), raw))
    },
    rateLimitReset(host, readOpt) {
      return got(
        read(ghArgv.rateLimit(host, readOpt), (stdout) => {
          const data = JSON.parse(stdout) as { resources?: Record<string, { remaining?: number; reset?: number }> } | null
          return data?.resources ?? null
        }),
      )
    },
    rateLimitHeaders(host, resource, readOpt) {
      const { args, opts } = ghArgv.rateLimitHeaders(host, resource, readOpt)
      const result = ghCall(args, opts)
      // 몫을 남기려고 쉬는 중이면 쉬게 한 카운터의 값이다
      if (result.reserved) return got({ ok: true, value: reservedBudget(result.reserved), result })
      // 한도 초과 표시로 실행하지 않았으면 남은 것이 없다. 실행했으면 403 같은 실패 응답에도 헤더가 있다
      if (result.rateLimitedUntil !== undefined && !result.stdout) return got({ ok: true, value: { remaining: 0, limit: 5000, reset: result.rateLimitedUntil / 1000 }, result })
      return got({ ok: true, value: headerBudget(result.stdout), result })
    },
  },
}
