// 사용법: orch pr reply --pr <N> <회신 map> [--resolve (--fix-commit <SHA> | --no-fix)] [--dry-run] [--repo <owner>/<repo>]
//
// worker 가 자기 PR 의 리뷰 스레드에 회신하고 해결하는 명령이다. pr-review 의 회신 엔진을 같은 프로세스에서 부른다.
// map 꼴, 회신을 리뷰 하나로 묶는 흐름, 실패 처리는 회신 엔진(skills/pr-review/scripts/review_reply.ts)가 소유한다.
//
// 따로 둔 까닭: worker 가 `gh api` 로 답글과 resolveReviewThread 를 부르면 auto mode 분류기가 거부해 코디네이터가 대신 달았다(PR #1118).
// 워크트리 권한 설정(worker/worktree-deny.ts)이 이 명령만 허용해, 허락 범위를 자기 PR 의 회신과 해결로 좁힌다.
// 그래서 사용자 확인이 필요한 reply-batch 옵션(--with-pending, --allow-refs)은 받지 않는다.
// 고친 스레드는 `--resolve --fix-commit <SHA>` 로, 범위 밖 지적처럼 고치지 않는 스레드는 근거를 회신 본문에 적고 `--resolve --no-fix` 로 닫는다.
// 두 경우는 map 을 나눠 따로 부른다.
// 그 확인이 필요하면 reply-batch 가 종료 코드 3 으로 아무것도 달지 않고 멈추고, worker 는 코디네이터에게 묻는다.
//
// GitHub API 한도(보조 한도 포함): 회신 엔진이 1 로 끝나고 첫 API 실패가 한도 거절이면 `API-WAIT <PR> ...` 줄을 내고 기다렸다가 같은 인자로 다시 부른다.
// 기다리는 시간은 60초에서 두 배씩 늘려 900초까지, 다시 부르기는 RATE_LIMIT_RETRIES 번까지다. 그래도 한도면 마지막 종료 코드 1 로 끝난다.
// reply-batch 는 같은 본문의 내 답글이 이미 있으면 건너뛰고, 이번에 만든 pending 리뷰는 실패할 때 지우므로 다시 불러도 답글이 겹치지 않는다.
// map 을 stdin(`-`)으로 받으면 처음 한 번 읽어 두고 다시 부를 때도 같은 내용을 넘긴다.
//
// 종료 코드: reply-batch 의 종료 코드를 그대로 낸다(0 성공, 1 GitHub 호출 실패, 2 사용법 오류, 3 확인이 필요해 멈췄다).
// 이 명령의 인자가 틀리면 2, pr-review 스크립트를 찾지 못하면 3 이다.

import { fingerprint } from "../lib/pr/guarded-port.ts"
import { guarded, protectedRuntime, type WriteRuntime } from "../lib/pr/guarded-write.ts"
import { HostError, resolveHost } from "../../../pr-review/scripts/gh_host.ts"
import { MapError, checkBodies, loadMap, replyAsReview, type Gh } from "../../../pr-review/scripts/review_reply.ts"
import { outside } from "../lib/github/outside.ts"
import { github } from "../lib/github/port.ts"
import { apiTarget } from "../lib/github/gh.ts"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { rateLimitOutput } from "../lib/github/gh-rate-limit.ts"
import { oneLine } from "../lib/output.ts"
import { REPLY_MAP_FORMAT, replyMapExamples } from "../../../pr-review/scripts/review-map-help.ts"
import { renderHelp } from "../lib/help/format.ts"
import { PR_REPLY } from "../lib/help/tools.ts"

export const USAGE = `사용법: orch pr reply --pr <N> <회신 map> [--resolve (--fix-commit <SHA> | --no-fix)] [--dry-run] [--repo <owner>/<repo>]
받는 꼴: ${REPLY_MAP_FORMAT}
${replyMapExamples("orch pr reply")}`
const SHA = /^[0-9a-fA-F]{40}$/
// 플러그인 번들에서 orch 와 pr-review 는 같은 skills 폴더 아래에 있다(lib/pr/merge-readiness.ts 의 threadsScript 와 같은 자리)
export const THREADS_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "pr-review", "scripts", "review_threads.ts")

export class Usage extends Error {}

// 이 명령의 인자를 reply-batch 인자로 바꾼다. 틀리면 Usage 를 던진다
export function replyBatchArgs(argv: string[]): string[] {
  if (argv.some((arg) => /^--(with-pending|allow-refs)(=|$)/.test(arg))) {
    throw new Usage("--with-pending 과 --allow-refs 는 사용자 확인이 필요해 받지 않는다. 종료 코드 3 으로 멈춘 내용을 코디네이터에게 묻는다")
  }
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        pr: { type: "string" },
        map: { type: "string" },
        resolve: { type: "boolean" },
        "fix-commit": { type: "string" },
        "no-fix": { type: "boolean" },
        "dry-run": { type: "boolean" },
        repo: { type: "string" },
      },
      allowPositionals: true,
      strict: true,
    })
  } catch (error) {
    throw new Usage(oneLine((error as Error).message))
  }
  const { values, positionals } = parsed
  if (!values.pr || !/^\d+$/.test(values.pr)) throw new Usage("--pr 에 회신할 PR 번호를 준다")
  const maps = [...(values.map === undefined ? [] : [values.map]), ...positionals]
  if (maps.length !== 1) throw new Usage("회신 map 파일을 하나 준다(위치 인자나 --map)")
  const fixCommit = values["fix-commit"]
  const noFix = values["no-fix"] === true
  if (noFix && fixCommit !== undefined) throw new Usage("--fix-commit 과 --no-fix 는 함께 주지 않는다. 고친 스레드와 고치지 않은 스레드는 map 을 나눠 따로 부른다")
  if (values.resolve && fixCommit === undefined && !noFix) {
    throw new Usage("--resolve 로 닫으려면 --fix-commit 에 push 한 수정 커밋의 40자리 SHA 를 준다. 고치지 않고 근거를 회신해 닫을 때는 --no-fix 를 준다")
  }
  if (fixCommit !== undefined && !values.resolve) throw new Usage("--fix-commit 은 --resolve 와 함께 준다")
  if (noFix && !values.resolve) throw new Usage("--no-fix 는 --resolve 와 함께 준다")
  if (fixCommit !== undefined && !SHA.test(fixCommit)) throw new Usage(`--fix-commit 은 40자리 커밋 SHA 다: ${fixCommit}`)
  if (values.repo !== undefined && !/^[^/\s]+\/[^/\s]+$/.test(values.repo)) throw new Usage(`--repo 는 <owner>/<repo> 꼴이다: ${values.repo}`)
  return [
    "reply-batch",
    "--pr",
    values.pr,
    ...(values.resolve && fixCommit ? ["--resolve", "--fix-commit", fixCommit] : []),
    ...(values.resolve && noFix ? ["--resolve", "--no-fix"] : []),
    ...(values["dry-run"] ? ["--dry-run"] : []),
    ...(values.repo ? ["--repo", values.repo] : []),
    maps[0],
  ]
}

export const RATE_LIMIT_RETRIES = 4
const RATE_LIMIT_MAX_SECONDS = 900

export type BatchRun = { status: number | null; stderr: string; error?: Error }
export type ReplyDeps = {
  // reply-batch 를 한 번 부른다. stdout 은 그대로 흘리고 stderr 는 모아 돌려준다
  runBatch: (args: string[], input: string | undefined) => BatchRun
  sleep: (seconds: number) => void
  readStdin: () => string
  writeErr: (text: string) => void
}

// k 번째(0부터) 다시 부르기 전에 기다릴 초
export function rateLimitWaitSeconds(k: number): number {
  return Math.min(60 * 2 ** k, RATE_LIMIT_MAX_SECONDS)
}

const realDeps: ReplyDeps = {
  runBatch: ([, ...args], input) => {
    let stderr = ""
    let rejected: string | undefined
    const status = protectedReply(
      args,
      input,
      (line) => {
        stderr += line + "\n"
      },
      (slug) => {
        const repo = replyRepo(slug)
        if (!repo) return null
        const review: Gh = (argv) => {
          const r = outside().reviewRequest(repo.host, argv)
          // 회신 엔진은 실패를 직접 출력한다. 첫 실패가 한도 거절일 때만 바깥 루프가 재시도한다.
          if (r.code !== 0 && rejected === undefined) rejected = r.timedOut ? "" : r.stderr || r.stdout
          return [r.code, r.stdout, r.stderr]
        }
        return { repo, review }
      },
    )
    return { status, stderr: rejected && rateLimitOutput(rejected) ? rejected : stderr }
  },
  sleep: (seconds) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000),
  readStdin: () => readFileSync(0, "utf8"),
  writeErr: (text) => process.stderr.write(text),
}

function replyRepo(slug?: string) {
  if (slug) {
    const [owner, name] = slug.split("/")
    return { host: resolveHost(owner, name), slug }
  }
  const got = github().repos.info(null, "url", { cwd: process.cwd(), cache: false })
  return got.ok ? apiTarget(String((got.value as { url?: string })?.url ?? "")) : null
}

// 입력 오류를 먼저 알리고, 스레드 조회와 쓰기에 같은 저장소를 사용한다.
function protectedReply(args: string[], input: string | undefined, report: WriteRuntime["report"], target: (slug?: string) => Pick<WriteRuntime, "repo" | "review"> | null): number {
  const value = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
  const number = Number(value("--pr"))
  try {
    const entries = loadMap(args.at(-1)!, () => input ?? "")
    const hits = checkBodies(entries)
    if (hits.length) {
      report(hits.join("\n") + "\n의도한 참조면 백틱으로 감싸고, 아니면 평문으로 바꾼다. 아무것도 달지 않았다")
      return 3
    }
    const slug = value("--repo")
    const selected = target(slug)
    if (!selected?.review || (slug && slug.toLowerCase() !== selected.repo.slug.toLowerCase())) {
      report("회신 대상 저장소를 확인하지 못했다")
      return 3
    }
    const { repo, review: api } = selected
    const call: Gh = (argv) => {
      const query = argv
        .find((a) => a.startsWith("query="))
        ?.slice(6)
        .trimStart()
      if (query?.startsWith("query") || argv[1]?.startsWith("repos/")) return api(argv)
      return guarded(
        { kind: "review", repo, number, detail: fingerprint(argv) },
        () => api(argv),
        ([code, out]) => {
          if (code !== 0) return "unknown"
          const response = JSON.parse(out)
          return response.data && !response.errors ? "completed" : "unknown"
        },
      )
    }
    return replyAsReview(call, entries, { host: repo.host, repo: repo.slug, pr: number, dryRun: args.includes("--dry-run"), noFix: args.includes("--no-fix"), fixCommit: value("--fix-commit") })
  } catch (error) {
    if (error instanceof MapError || error instanceof HostError) {
      report("orch pr reply: " + error.message)
      return 2
    }
    report(String(error))
    return 1
  }
}

export function main(argv: string[], script = THREADS_SCRIPT, deps: ReplyDeps = realDeps): number {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    console.log(renderHelp(PR_REPLY))
    return 0
  }
  let args: string[]
  try {
    args = replyBatchArgs(argv)
  } catch (error) {
    if (!(error instanceof Usage)) throw error
    console.error(`orch pr reply: ${error.message}`)
    console.error(USAGE)
    console.error("다음: orch pr reply --help 로 옵션을 확인한다")
    return 2
  }
  if (!existsSync(script)) {
    console.error(`orch pr reply: pr-review 스크립트가 없다: ${script}. fos-skills 플러그인에 pr-review 스킬이 함께 설치돼야 한다`)
    return 3
  }
  const pr = args[args.indexOf("--pr") + 1]
  const input = args.at(-1) === "-" ? deps.readStdin() : undefined
  const runtime = protectedRuntime()
  if (runtime)
    return protectedReply(
      args,
      input,
      (line) => runtime.report(line),
      () => runtime,
    )
  for (let retry = 0; ; retry++) {
    const done = deps.runBatch([script, ...args], input)
    if (done.stderr) deps.writeErr(done.stderr)
    if (done.error) {
      console.error(`orch pr reply: ${oneLine(done.error.message)}`)
      return 1
    }
    const status = done.status ?? 1
    if (status !== 1 || !rateLimitOutput(done.stderr)) return status
    if (retry >= RATE_LIMIT_RETRIES) {
      deps.writeErr(`orch pr reply: GitHub API 한도가 ${RATE_LIMIT_RETRIES}번 다시 시도한 뒤에도 풀리지 않았다. 한도가 풀린 뒤 같은 명령을 다시 돌린다\n`)
      return status
    }
    const seconds = rateLimitWaitSeconds(retry)
    deps.writeErr(`API-WAIT ${pr} GitHub API 한도 초과. ${seconds}초 뒤 다시 회신한다(이미 단 답글은 건너뛴다)\n`)
    deps.sleep(seconds)
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
