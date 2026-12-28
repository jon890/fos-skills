// gh() 아래의 실행(gh 와 git)만 가짜로 답하는 임시 저장소. REST 와 GraphQL 호출을 나눠 센다. 프로세스를 띄우지 않는다
import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { withRun, type RunOptions, type RunResult } from "../../scripts/lib/proc.ts"

export const HEAD = "a".repeat(40)
export const MERGE = "c".repeat(40)
type Json = Record<string, any>
const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })
export const fail = (stderr: string, stdout = ""): RunResult => ({ code: 1, stdout, stderr, timedOut: false })
export const LIMITED = fail("GraphQL: API rate limit already exceeded for user ID 1.\n")

// REST 의 PR 응답 하나. 기본은 이 저장소 브랜치에서 연 PR 이다
export function restPull(number: number, over: Json = {}): Json {
  const { head, base, ...rest } = over
  return {
    number,
    state: "open",
    draft: false,
    merged: false,
    merged_at: null,
    closed_at: null,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-02T00:00:00Z",
    html_url: `https://github.com/o/r/pull/${number}`,
    title: `제목 ${number}`,
    body: `본문 ${number}`,
    user: { login: "octo", type: "User" },
    labels: [{ id: 1, node_id: "LA_1", name: "bug", description: null, color: "ff0000", default: true, url: "u" }],
    head: { sha: HEAD, ref: `feat/${number}`, repo: { full_name: "o/r" }, ...head },
    base: { sha: "b".repeat(40), ref: "main", repo: { full_name: "o/r" }, ...base },
    mergeable: true,
    mergeable_state: "clean",
    merge_commit_sha: "d".repeat(40),
    additions: 3,
    deletions: 1,
    changed_files: 1,
    commits: 1,
    review_comments: 0,
    ...rest,
  }
}

export type Kind = "graphql" | "rest" | "notModified" | "other"

export function ghRestWorld(t: { after(fn: () => void): void }, env: Record<string, string | undefined> = {}) {
  const root = tempDir("gh-rest-", t)
  const repo = join(root, "repo")
  mkdirSync(repo)
  const saved = { ...process.env }
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  })
  const values: Record<string, string | undefined> = {
    GH: "gh",
    GH_REPO: undefined,
    GH_HOST: undefined,
    GH_TOKEN: "one",
    GH_CONFIG_DIR: join(root, "gh-config"),
    ORCH_DIR: join(repo, ".orch"),
    ORCH_MACHINE_DIR: join(root, "machine"),
    ORCH_GH_CACHE: "1",
    ORCH_GH_CACHE_TTL_SECONDS: undefined,
    ...env,
  }
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  const world = {
    repo,
    origin: "https://github.com/o/r.git",
    remotes: "origin\n",
    resolved: "",
    calls: [] as string[][],
    // REST 경로마다 응답 본문. 함수면 부를 때마다 답을 만든다
    rest: new Map<string, unknown>(),
    restFailure: null as RunResult | null,
    // gh pr 과 GraphQL 의 답
    graphql: (_args: string[]): RunResult => fail("GraphQL: 답이 없다\n"),
    // `gh api rate_limit` 과, 실제 조회의 헤더가 답하는 값
    rateLimit: (): Json => ({ resources: {} }),
    probe: (_resource: string): RunResult => ok("HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 4000\r\nX-Ratelimit-Limit: 5000\r\nX-Ratelimit-Reset: 1\r\n\r\n{}"),
    // REST 경로마다 응답의 한도 헤더. 없으면 남은 수만 있는 머리말이다
    limitHead: null as ((path: string) => string) | null,
    // 참이면 If-None-Match 가 없어도 304 를 답한다
    alwaysNotModified: false,
    count(kind: Kind): number {
      return world.calls.filter((call) => call[0] === kind).length
    },
    run<T>(action: () => T): T {
      return withRun((argv: string[], opts?: RunOptions) => answer(argv, opts), action)
    },
  }
  const etagOf = (body: string) => `W/"${createHash("sha256").update(body).digest("hex")}"`
  const respond = (path: string, args: string[]): RunResult => {
    if (world.restFailure) return world.restFailure
    const limits = world.limitHead?.(path) ?? "X-Ratelimit-Remaining: 9\r\n"
    const given = world.rest.get(path)
    if (given === undefined) return fail("gh: Not Found (HTTP 404)\n", '{"message":"Not Found"}')
    const body = JSON.stringify(typeof given === "function" ? given() : given)
    const etag = etagOf(body)
    const same = world.alwaysNotModified || args.includes(`If-None-Match: ${etag}`)
    if (same) world.calls.at(-1)![0] = "notModified"
    if (!args.includes("-i")) return same ? fail("gh: HTTP 304\n") : ok(body)
    if (same) return fail("gh: HTTP 304\n", `HTTP/2.0 304 Not Modified\r\nEtag: ${etag}\r\n${world.limitHead ? limits : ""}\r\n`)
    return ok(`HTTP/2.0 200 OK\r\nEtag: ${etag}\r\nSet-Cookie: secret=1\r\n${limits}\r\n${body}`)
  }
  const answer = (argv: string[], _opts?: RunOptions): RunResult => {
    const args = argv.slice(1)
    if (argv[0] === "git") {
      const rest = args[0] === "-C" ? args.slice(2) : args
      if (rest.join(" ") === "remote get-url origin") return world.origin ? ok(`${world.origin}\n`) : fail("")
      if (rest.join(" ") === "remote") return ok(world.remotes)
      if (rest[0] === "config") return world.resolved ? ok(`${world.resolved}\n`) : fail("")
      return { ...fail("fatal: not a git repository\n"), code: 128 }
    }
    if (argv[0] !== "gh") throw new Error(`모르는 실행: ${argv.join(" ")}`)
    if (args.includes("rate_limit")) {
      world.calls.push(["other", ...args])
      return ok(JSON.stringify(world.rateLimit()))
    }
    if (args.includes("user") || args.some((arg) => arg.startsWith("query=query{viewer"))) {
      world.calls.push(["other", ...args])
      return world.probe(args.includes("user") ? "core" : "graphql")
    }
    const path = args[0] === "api" && args.find((arg) => arg.startsWith("repos/"))
    world.calls.push([path ? "rest" : "graphql", ...args])
    return path ? respond(path, args) : world.graphql(args)
  }
  return world
}
