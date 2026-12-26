#!/usr/bin/env node
// PR 의 리뷰 스레드를 조회하고, 스레드에 회신하고, resolve 한다.
//
// 사용법:
//   node review_threads.ts list     <owner> <repo> <PR번호>   미해결 스레드만
//   node review_threads.ts list-all <owner> <repo> <PR번호>   resolve 된 것까지
//   node review_threads.ts list --count <owner> <repo> <PR번호>   미해결 스레드 수만 정수로 낸다
//   node review_threads.ts reply-batch [--pr N] [--resolve (--fix-commit SHA | --no-fix)] [--dry-run] [--with-pending] [--allow-refs] <map|->   답글을 리뷰 하나로 묶어 단다
//   node review_threads.ts reply    [--pr N] [--resolve (--fix-commit SHA | --no-fix)] [--dry-run] <THREAD_ID> <본문파일>   한 건짜리 reply-batch
//   node review_threads.ts show     <THREAD_ID>   스레드의 전체 본문과 댓글. `list` 의 head 는 120자에서 잘린다
//   node review_threads.ts carried  <owner> <repo> <PR번호> [--marker 문구]   회신에 문구가 든 스레드
//   node review_threads.ts rounds   <owner> <repo> <PR번호> [--reviewer 로그인] [--limit N]   재리뷰 횟수와 계속할지 물을지
//   node review_threads.ts resolve  <THREAD_ID> [<THREAD_ID> ...]
//   node review_threads.ts resolve  -              표준 입력에서 공백이나 줄로 나뉜 THREAD_ID 를 읽는다
//
//   --repo <owner>/<repo>    show, reply, reply-batch, resolve 에서 호스트를 정한다. 어느 자리에 와도 된다
//
// reply-batch 의 map 은 JSON 객체 `{"THREAD_ID": "본문"}` 이거나, 줄마다 `THREAD_ID<탭>본문파일` 인 TSV 다.
// TSV 의 빈 줄과 # 줄은 건너뛰고 상대 경로는 map 파일이 있는 폴더 기준이다. `-` 는 표준 입력에서 읽는다.
// 답글은 내 pending 리뷰 하나에 붙여 한 번에 낸다. 흐름과 실패 처리는 `review_reply.ts` 가 소유한다.
//
// 종료 코드:
//   0  성공
//   1  GitHub 호출 실패. `--count` 는 스레드를 끝 페이지까지 읽지 못해도, 닫기는 닫혔다는 응답이 없어도 1 이다
//   2  사용법 오류. map 이 틀리거나 스레드가 없거나 다른 PR 의 것이면 아무것도 달지 않고 2 다.
//      인자나 map 이 틀려 멈추면 stderr 첫 줄에 스크립트 이름과, 읽을 수 있으면 플러그인 버전을 낸다.
//      이어서 그 명령이 받는 꼴과 바로 고쳐 부를 수 있는 예시를 낸다. map 꼴이 틀리면 JSON 과 TSV 예시를 둘 다 낸다.
//      스레드를 읽은 뒤의 입력 오류는 이유를 먼저 내고, 같은 버전 줄과 예시를 뒤에 붙인다.
//   3  reply, reply-batch 가 사용자 확인이 필요해 아무것도 달지 않고 멈췄다.
//      본문에 재트리거 토큰이나 auto-link 가 있거나(확인 뒤 --allow-refs),
//      내 pending 리뷰에 이번 답글이 아닌 초안 댓글이 있다(확인 뒤 --with-pending)
//
// `rounds` 는 한 리뷰어가 서로 다른 커밋에 남긴 리뷰를 라운드 하나로 센다. 첫 리뷰를 뺀 수가 재리뷰 횟수다.
// 재리뷰가 --limit(기본 4. 첫 리뷰 포함 5회)을 넘었는데 마지막 라운드에 미해결 P0, P1, P2 가 있으면 `"ask":true` 를 낸다.
// PR #833 에서 재리뷰마다 타당한 새 지적이 나와 여섯 번을 돌았다. 지적이 타당하면 worker 가 스스로 멈출 근거가 없어 횟수로 묻게 한다.
// 등급은 스레드 첫 댓글의 첫 줄에서 `P0`, `P1`, `P2` 낱말(봇 배지와 사람 표기 모두)을 찾아 정한다.
//
// 머지 전 확인은 `list --count` 로 한다. 출력에서 `"resolved":false` 를 grep 해 세지 않는다.
// 한 줄 JSON 은 여백이 없어 `"resolved": false` 패턴이 늘 0 으로 나온다 (실측).
// `--count` 의 0 은 미해결 스레드가 없다는 뜻이다. 조회가 잘렸으면 0 으로 내지 않고 실패한다.
//
// 봇의 발견사항은 인라인 댓글이 아니라 리뷰 스레드로 달리는 경우가 많다.
// REST 의 `pulls/<N>/comments` 로는 스레드 ID 를 얻을 수 없어 조회와 회신 모두 GraphQL 로 한다 (실측).
// `path` 와 `line` 을 함께 내므로 REST 댓글과 대조해 어느 지적인지 가릴 수 있다.
// push 뒤 outdated 가 된 스레드는 GitHub 가 `line` 을 비우므로 그때는 `originalLine` 을 `line` 에 담아 낸다.
//
// 회신 본문은 파일로 받는다. 셸에서 본문을 직접 넘기면
// 백틱과 달러가 명령 치환으로 사라진다 (실측).
//
// 스레드마다 따로 답글을 달면 GitHub 가 답글마다 리뷰를 만들어 두레이 연동 알림이 답글 수만큼 간다.
// 그래서 `reply` 도 `reply-batch` 와 같은 길로 리뷰 하나에 붙여 낸다.
//
// 여러 ID 를 셸 변수 하나에 담아 `resolve $IDS` 로 넘기지 않는다.
// bash 는 낱말로 나누지만 zsh 는 나누지 않아 ID 전체가 인자 하나로 가고 GraphQL 이 실패한다 (실측).
// `resolve -` 로 표준 입력에서 읽거나, 인자 하나에 공백이 섞여 와도 이 스크립트가 나눈다.
//
// resolve 하지 않으면 "A conversation must be resolved" 보호 규칙이 머지를 막는다.
// 아직 반영하지 않은 스레드는 resolve 하지 않는다. resolve 는 "처리했다"는 표시다.
//
// 호스트는 `gh_host.ts` 가 정한다.
// `list` 와 `list-all` 은 받은 `<owner> <repo>` 를 그대로 넘기므로 현재 디렉터리를 보지 않는다.
// `show`, `reply`, `reply-batch`, `resolve` 는 THREAD_ID 만 받아 저장소를 알 수 없으므로 `--repo` 로 준다.
// 주지 않으면 현재 디렉터리의 origin 을 보므로, 대상 저장소 안에서 돌려야 한다.
//
// 출력은 옛 Python 명령과 글자 단위로 같다. 객체는 키를 정렬한 여백 없는 JSON 이다(`gh --jq` 가 그렇게 낸다).

import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { HostError, resolveHost } from "./gh_host.ts"
import { capture, host, isMain, write } from "./io.ts"
import { REPLY_MAP_FORMAT, replyMapExamples } from "./review-map-help.ts"
import { checkBodies, COMMIT_SHA, loadMap, MapError, parseMap, replyAsReview, type Entry } from "./review_reply.ts"
import { normalizeNewlines, PY_SPACE, pyDecode, pyHead, pyInt, pyStr, pyStrip } from "./kit/py.ts"

const HEAD_LEN = 120
const PAGE_SIZE = 100
const COMMENT_PAGE_SIZE = 50

const LIST_QUERY = `
    query($owner:String!, $repo:String!, $num:Int!, $after:String) {
      repository(owner:$owner, name:$repo) {
        pullRequest(number:$num) {
          reviewThreads(first:${PAGE_SIZE}, after:$after) {
            totalCount
            pageInfo { hasNextPage endCursor }
            nodes { id isResolved isOutdated path line originalLine
                    comments(first:${COMMENT_PAGE_SIZE}){ totalCount nodes{ author{login __typename} viewerDidAuthor body } } }
          }
        }
      }
    }`

const CARRIED_QUERY = `
    query($owner:String!, $repo:String!, $num:Int!, $after:String) {
      repository(owner:$owner, name:$repo) {
        pullRequest(number:$num) {
          reviewThreads(first:${PAGE_SIZE}, after:$after) {
            totalCount
            pageInfo { hasNextPage endCursor }
            nodes { id isResolved path line originalLine
                    comments(first:${COMMENT_PAGE_SIZE}){ totalCount nodes{ author{login __typename} viewerDidAuthor body url } } }
          }
        }
      }
    }`

const DEFAULT_MARKER = "다음 PR"

// 이 횟수까지의 재리뷰는 묻지 않는다. 첫 리뷰를 포함하면 5회다(사용자 결정 2026-12-18).
export const DEFAULT_ROUND_LIMIT = 4

const ROUNDS_QUERY = `
    query($owner:String!, $repo:String!, $num:Int!) {
      repository(owner:$owner, name:$repo) {
        pullRequest(number:$num) {
          author { login }
          reviews(last:${PAGE_SIZE}) {
            totalCount
            nodes { id author{login} commit{oid} submittedAt }
          }
          reviewThreads(first:${PAGE_SIZE}) {
            totalCount
            nodes { id isResolved
                    comments(first:1){ nodes{ body pullRequestReview{id} } } }
          }
        }
      }
    }`

const SHOW_PAGE_SIZE = 100

const SHOW_QUERY = `
    query($id:ID!) {
      node(id:$id) {
        ... on PullRequestReviewThread {
          id isResolved isOutdated path line originalLine
          comments(first:${SHOW_PAGE_SIZE}){ totalCount nodes{ author{login} body url } }
        }
      }
    }`

const RESOLVE_MUTATION = `
        mutation($threadId:ID!) {
          resolveReviewThread(input:{threadId:$threadId}) {
            thread { id isResolved }
          }
        }`

const USAGE = `사용법:
    review_threads.ts list     <owner> <repo> <PR번호>   미해결 스레드만
    review_threads.ts list-all <owner> <repo> <PR번호>   resolve 된 것까지
    review_threads.ts list --count <owner> <repo> <PR번호>   미해결 스레드 수만 정수로 낸다
    review_threads.ts reply-batch [--pr N] [--resolve (--fix-commit SHA | --no-fix)] [--dry-run] [--with-pending] [--allow-refs] <map|->   답글을 리뷰 하나로 묶어 단다
    review_threads.ts reply    [--pr N] [--resolve (--fix-commit SHA | --no-fix)] [--dry-run] <THREAD_ID> <본문파일>
    review_threads.ts show     <THREAD_ID>   스레드의 전체 본문과 댓글
    review_threads.ts carried  <owner> <repo> <PR번호> [--marker 문구]   회신에 문구가 든 스레드
    review_threads.ts rounds   <owner> <repo> <PR번호> [--reviewer 로그인] [--limit N]   재리뷰 횟수와 계속할지 물을지
    review_threads.ts resolve  <THREAD_ID> [<THREAD_ID> ...]
    review_threads.ts resolve  -              표준 입력에서 공백이나 줄로 나뉜 THREAD_ID 를 읽는다

    --repo <owner>/<repo>    show, reply, reply-batch, resolve 에서 호스트를 정한다. 어느 자리에 와도 된다
    map 은 JSON 객체 {"THREAD_ID": "본문"} 이거나 줄마다 \`THREAD_ID<탭>본문파일\` 인 TSV 다

종료 코드: 0 성공, 1 GitHub 호출 실패, 2 사용법 오류, 3 사용자 확인이 필요해 멈췄다(reply, reply-batch)
`

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

// gh 를 돌려 [종료 코드, stdout, stderr] 를 낸다
function gh(args: string[], env: Record<string, string> = {}): [number, string, string] {
  const done = capture(["gh", ...args], { ...process.env, ...env })
  return [done.code, done.stdout, done.stderr]
}

const KNOWN_FLAGS = new Set(["--count", "--resolve", "--no-fix", "--dry-run", "--with-pending", "--allow-refs", "--repo", "--marker", "--pr", "--fix-commit", "--reviewer", "--limit"])
const VALUE_FLAGS = new Set(["--repo", "--marker", "--pr", "--fix-commit", "--reviewer", "--limit"])

const CALL_EXAMPLES: Record<string, string> = {
  "reply-batch": `받는 꼴: ${REPLY_MAP_FORMAT}
--pr, --resolve 와 함께 --fix-commit SHA 나 --no-fix, --dry-run, --with-pending, --allow-refs, --repo 를 받는다.
${replyMapExamples("node review_threads.ts reply-batch")}`,
  reply: `받는 꼴: reply 는 THREAD_ID 와 본문파일을 받는다. --pr, --resolve 와 함께 --fix-commit SHA 나 --no-fix, --dry-run, --repo 를 받는다.
예시: node review_threads.ts reply --repo owner/repo --pr 1 THREAD_ID body.md`,
  resolve: `받는 꼴: resolve 는 THREAD_ID 를 받는다. - 는 표준 입력에서 ID 를 읽는다.
예시: node review_threads.ts resolve --repo owner/repo THREAD_ID`,
  show: `받는 꼴: show 는 THREAD_ID 하나를 받는다.
예시: node review_threads.ts show --repo owner/repo THREAD_ID`,
  list: `받는 꼴: list 는 owner, repo, PR번호 를 받는다. --count 는 미해결 수만 낸다.
예시: node review_threads.ts list owner repo 1`,
  "list-all": `받는 꼴: list-all 은 owner, repo, PR번호 를 받는다.
예시: node review_threads.ts list-all owner repo 1`,
  carried: `받는 꼴: carried 는 owner, repo, PR번호 를 받는다. --marker 로 문구를 바꾼다.
예시: node review_threads.ts carried owner repo 1`,
  rounds: `받는 꼴: rounds 는 owner, repo, PR번호 를 받는다. --reviewer 로 리뷰어를, --limit 로 묻지 않는 재리뷰 횟수를 정한다.
예시: node review_threads.ts rounds owner repo 1 --limit 3`,
}

// `--repo=o/r` 처럼 값이 붙은 꼴은 이름만 본다. `-` 는 표준 입력이라 옵션이 아니다.
function flagName(arg: string): string | undefined {
  if (arg === "-" || !arg.startsWith("-")) return undefined
  return arg.startsWith("--") ? arg.split("=")[0] : arg
}

function unknownFlag(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const name = flagName(arg)
    if (!name) continue
    // `--marker '- 다음 PR'` 처럼 값이 하이픈으로 시작해도 그 값은 옵션이 아니다.
    if (VALUE_FLAGS.has(name) && !arg.includes("=")) {
      i += 1
      continue
    }
    // 값을 받지 않는 옵션에 값을 붙인 꼴(`--dry-run=true`)도 거절한다. 흘려보내면 옵션이 꺼진 채 실제로 닫는다
    if (!KNOWN_FLAGS.has(name) || (arg.includes("=") && !VALUE_FLAGS.has(name))) return arg
  }
  return undefined
}

function commandOf(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "-") continue
    const name = flagName(arg)
    if (name) {
      if (VALUE_FLAGS.has(name) && !arg.includes("=")) i += 1
      continue
    }
    return arg
  }
  return undefined
}

// 설치본과 작업 트리는 스크립트에서 플러그인 루트까지 세 단계다.
// new URL 의 상대 경로는 내보내는 스킬이 폴더 밖을 가리키는 것으로 검사에 걸린다.
function scriptVersionLine(): string {
  try {
    const manifest = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".claude-plugin", "plugin.json")
    const version = JSON.parse(readFileSync(manifest, "utf8")).version
    if (typeof version === "string" && version) return `review_threads.ts ${version}`
  } catch {
    // 매니페스트가 없으면 이름만 낸다. 호출 예시는 그대로 붙인다.
  }
  return "review_threads.ts"
}

function examplesFor(cmd: string | undefined): string {
  const known = cmd ? CALL_EXAMPLES[cmd] : undefined
  if (known) return known
  return ["reply-batch", "reply", "resolve", "show"].map((name) => CALL_EXAMPLES[name]).join("\n")
}

function failUsage(message: string, cmd?: string): number {
  write(2, `${scriptVersionLine()}\n${message.trimEnd()}\n${examplesFor(cmd)}\n`)
  return 2
}

function usage(cmd?: string): number {
  return failUsage(USAGE, cmd)
}

function rstrip(text: string): string {
  return text.replace(new RegExp(`${PY_SPACE}+$`), "")
}

// gh --jq 와 같은 형식으로 낸다.
//
// 문자열은 따옴표 없이, 객체는 키를 정렬한 여백 없는 JSON 이다.
// 키를 정렬하는 이유는 `gh --jq` 가 그렇게 내기 때문이다 (실측).
// 옮기기 전 출력과 글자 단위로 같게 두려고 맞춘다.
function emit(value: string | Record<string, unknown>): void {
  if (typeof value === "string") {
    write(1, `${value}\n`)
    return
  }
  const sorted = Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, value[key] === undefined ? null : value[key]]),
  )
  write(1, `${JSON.stringify(sorted)}\n`)
}

// push 뒤 outdated 가 된 스레드는 `line` 이 비므로 `originalLine` 으로 대신한다
function threadLine(node: Json): unknown {
  return node.line ?? node.originalLine ?? null
}

// references/reply.md 의 회신 양식이 시작하는 글이다
const OWN_REPLY = /^(✅ \*\*반영 완료\*\*|🙅 \*\*반영하지 않음\*\*)/

// 스레드의 댓글을 모두 봇이 썼는가. 사람이 답글로 지시했을 수 있으므로 모르거나 다 읽지 못하면 false 다.
// 이 스킬이 내 계정으로 단 회신은 세지 않는다. 내가 직접 쓴 다른 답글은 지시일 수 있어 사람의 것으로 센다
function onlyBots(comments: Json): boolean {
  if (comments.totalCount !== comments.nodes.length) return false
  const others = comments.nodes.filter((c: Json) => !(c.viewerDidAuthor && OWN_REPLY.test(c.body || "")))
  return others.length > 0 && others.every((c: Json) => c.author?.__typename === "Bot")
}

function failure(err: string, out: string): void {
  write(2, `${pyStrip(err) || pyStrip(out)}\n`)
}

// 스레드를 끝 페이지까지 모은다. 조회가 실패하면 이유를 stderr 에 쓰고 null 이다.
// 다음 페이지의 커서가 없거나 되풀이되면 거기서 멈춘다. 이때와 total 보다 적게 읽었을 때 cut 이 참이고, 부르는 쪽이 잘린 것을 알린다.
// 되풀이된 페이지를 두 번 세면 읽은 수가 total 을 넘을 수 있어 스레드마다 한 번만 남긴다
function fetchThreads(host: string, query: string, owner: string, repo: string, num: string): { total: number; nodes: Json[]; cut: boolean } | null {
  const nodes: Json[] = []
  const seen = new Set<string>()
  let after: string | undefined
  while (true) {
    const page = after === undefined ? [] : ["-f", `after=${after}`]
    const [code, out, err] = gh(["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `repo=${repo}`, "-F", `num=${num}`, ...page], { GH_HOST: host })
    if (code !== 0) {
      failure(err, out)
      return null
    }
    const threads = JSON.parse(out).data.repository.pullRequest.reviewThreads
    nodes.push(...threads.nodes)
    const more = threads.pageInfo?.hasNextPage === true
    const next = more ? threads.pageInfo.endCursor : undefined
    if (!next || seen.has(next)) {
      // 읽은 수가 total 과 같으면 부르는 쪽의 "1건 중 1건만" 으로는 이유를 알 수 없다
      if (more) write(2, "다음 페이지가 있는데 커서가 없거나 되풀이돼 끝까지 읽지 못했다\n")
      const unique = [...new Map(nodes.map((n) => [n.id, n])).values()]
      return { total: threads.totalCount, nodes: unique, cut: more || threads.totalCount > unique.length }
    }
    seen.add(next)
    after = next
  }
}

function cmdList(host: string, owner: string, repo: string, num: string, onlyUnresolved: boolean, countOnly = false): number {
  const threads = fetchThreads(host, LIST_QUERY, owner, repo, num)
  if (!threads) return 1
  const { total, cut } = threads
  const read = threads.nodes.length
  if (countOnly) {
    if (cut) {
      // 잘린 조회의 수는 머지 판단에 쓸 수 없다. 0 으로 보일 수도 있어 실패로 낸다
      write(2, `스레드 ${total}건 중 ${read}건만 조회해 수를 세지 못했다\n`)
      return 1
    }
    const nodes = threads.nodes.filter((n: Json) => !(onlyUnresolved && n.isResolved))
    write(1, `${nodes.length}\n`)
    return 0
  }
  if (cut) emit(`경고: 스레드 ${total}건 중 ${read}건만 조회했다`)

  for (const node of threads.nodes) {
    if (onlyUnresolved && node.isResolved) continue
    const first = node.comments.nodes[0] ?? {}
    emit({
      id: node.id,
      resolved: node.isResolved,
      outdated: node.isOutdated,
      path: node.path,
      line: threadLine(node),
      author: first.author?.login ?? null,
      bot: onlyBots(node.comments),
      head: pyHead(first.body || "", HEAD_LEN),
    })
  }
  return 0
}

// 스레드 하나의 전체 본문과 댓글을 낸다. `list` 의 head 는 HEAD_LEN 자에서 잘린다.
//
// 첫 줄은 `list` 와 같은 키의 JSON 이고 head 만 없다. 그 뒤에 댓글마다 머리줄과 본문 전체를 낸다.
// 본문은 줄바꿈이 살아 있어야 읽히므로 JSON 에 넣지 않는다.
function cmdShow(host: string, threadId: string): number {
  const [code, out, err] = gh(["api", "graphql", "-f", `query=${SHOW_QUERY}`, "-f", `id=${threadId}`], { GH_HOST: host })
  if (code !== 0) {
    failure(err, out)
    return 1
  }
  const node = (JSON.parse(out).data ?? {}).node
  if (!node || !("comments" in node)) {
    write(2, `리뷰 스레드가 아니거나 찾을 수 없다: ${threadId}\n`)
    return 1
  }
  const comments = node.comments
  emit({
    id: node.id,
    resolved: node.isResolved,
    outdated: node.isOutdated,
    path: node.path,
    line: threadLine(node),
    comments: comments.totalCount,
  })
  comments.nodes.forEach((comment: Json, index: number) => {
    const author = comment.author?.login ?? null
    write(1, `${rstrip(`\n--- ${index + 1}. ${pyStr(author)} ${comment.url || ""}`)}\n`)
    write(1, `${comment.body || ""}\n`)
  })
  if (comments.totalCount > SHOW_PAGE_SIZE) write(2, `\n경고: 댓글 ${comments.totalCount}건 중 ${SHOW_PAGE_SIZE}건만 조회했다\n`)
  return 0
}

// 이전 PR 의 스레드 중 첫 댓글 뒤의 회신에 marker 가 든 것을 낸다. resolve 된 것도 낸다
function cmdCarried(host: string, owner: string, repo: string, num: string, marker: string): number {
  const threads = fetchThreads(host, CARRIED_QUERY, owner, repo, num)
  if (!threads) return 1
  if (threads.cut) emit(`경고: 스레드 ${threads.total}건 중 ${threads.nodes.length}건만 조회했다`)
  for (const node of threads.nodes) {
    const comments: Json[] = node.comments.nodes
    const hits = comments.slice(1).filter((c) => (c.body || "").includes(marker))
    if (hits.length === 0) continue
    const first = comments[0]
    emit({
      pr: pyInt(num),
      id: node.id,
      resolved: node.isResolved,
      path: node.path,
      line: threadLine(node),
      author: first.author?.login ?? null,
      bot: onlyBots(node.comments),
      head: pyHead(first.body || "", HEAD_LEN),
      reply_url: hits.at(-1).url ?? null,
    })
  }
  return 0
}

export type RoundReview = { id: string; author: string | null; commit: string | null; submittedAt: string | null }
export type RoundThread = { resolved: boolean; reviewId: string | null; body: string }
export type RoundDecision = {
  reviewer: string | null
  rounds: number
  rereviews: number
  limit: number
  new_p12: number
  ask: boolean
}

// 첫 줄에 P0, P1, P2 낱말이 있으면 높은 등급이다. `P10` 과 `MP2` 는 아니다
export function isHighSeverity(body: string): boolean {
  const firstLine = body.split("\n").find((line) => line.trim()) ?? ""
  return /(?<![A-Za-z0-9])P[0-2](?![0-9])/.test(firstLine)
}

// 같은 봇의 이름을 REST 는 `name[bot]`, GraphQL 은 `name` 으로 낸다. `collect_review.ts` 가 낸 이름을 그대로 줘도 맞게 한다
const loginKey = (login: string) => login.toLowerCase().replace(/\[bot\]$/, "")

// 리뷰어를 주지 않으면 PR 작성자가 아닌 마지막 리뷰의 작성자를 쓴다.
// 같은 커밋에 남긴 리뷰 여러 개는 라운드 하나다. 재리뷰는 새 커밋에서 다시 받은 리뷰이기 때문이다.
export function decideRounds(reviews: RoundReview[], threads: RoundThread[], opts: { reviewer?: string; prAuthor?: string | null; limit?: number } = {}): RoundDecision {
  const limit = opts.limit ?? DEFAULT_ROUND_LIMIT
  const ordered = [...reviews].sort((a, b) => (a.submittedAt ?? "").localeCompare(b.submittedAt ?? ""))
  const reviewer = opts.reviewer ?? ordered.filter((r) => r.author && r.author !== opts.prAuthor).at(-1)?.author ?? null
  const mine = ordered.filter((r) => r.author !== null && reviewer !== null && loginKey(r.author) === loginKey(reviewer))
  const commits: string[] = []
  for (const review of mine) {
    const key = review.commit ?? review.id
    if (!commits.includes(key)) commits.push(key)
  }
  const rounds = commits.length
  const rereviews = Math.max(rounds - 1, 0)
  const last = mine.at(-1)
  const lastKey = last ? (last.commit ?? last.id) : undefined
  const lastIds = new Set(mine.filter((r) => (r.commit ?? r.id) === lastKey).map((r) => r.id))
  const newP12 = threads.filter((t) => !t.resolved && t.reviewId !== null && lastIds.has(t.reviewId) && isHighSeverity(t.body)).length
  return { reviewer, rounds, rereviews, limit, new_p12: newP12, ask: rereviews > limit && newP12 > 0 }
}

function cmdRounds(host: string, owner: string, repo: string, num: string, reviewer: string | undefined, limit: number): number {
  const [code, out, err] = gh(["api", "graphql", "-f", `query=${ROUNDS_QUERY}`, "-f", `owner=${owner}`, "-f", `repo=${repo}`, "-F", `num=${num}`], { GH_HOST: host })
  if (code !== 0) {
    failure(err, out)
    return 1
  }
  const pull = JSON.parse(out).data.repository.pullRequest
  if (pull.reviews.totalCount > PAGE_SIZE) {
    // 앞 라운드가 빠지면 재리뷰 횟수가 줄어 물어야 할 때 묻지 않는다
    write(2, `리뷰 ${pull.reviews.totalCount}건 중 ${PAGE_SIZE}건만 조회해 재리뷰 횟수를 세지 못했다\n`)
    return 1
  }
  if (pull.reviewThreads.totalCount > PAGE_SIZE) {
    // 잘린 스레드로 0 을 내면 물어야 할 때 묻지 않는다
    write(2, `스레드 ${pull.reviewThreads.totalCount}건 중 ${PAGE_SIZE}건만 조회해 새 지적을 세지 못했다\n`)
    return 1
  }
  const reviews: RoundReview[] = pull.reviews.nodes.map((r: Json) => ({
    id: r.id,
    author: r.author?.login ?? null,
    commit: r.commit?.oid ?? null,
    submittedAt: r.submittedAt ?? null,
  }))
  const threads: RoundThread[] = pull.reviewThreads.nodes.map((t: Json) => {
    const first = t.comments.nodes[0] ?? {}
    return { resolved: t.isResolved, reviewId: first.pullRequestReview?.id ?? null, body: first.body || "" }
  })
  emit(decideRounds(reviews, threads, { reviewer, prAuthor: pull.author?.login ?? null, limit }))
  return 0
}

// 표준 입력은 한 번만 읽는다. 두 번째 `-` 는 빈 입력이다. main 이 부를 때마다 비운다
let stdinText: string | null = null

function readStdin(): string {
  if (stdinText !== null) return ""
  let bytes: Uint8Array
  try {
    bytes = host.stdin()
  } catch {
    // 표준 입력이 닫혔거나 비어 있다
    bytes = new Uint8Array()
  }
  stdinText = normalizeNewlines(pyDecode(bytes))
  return stdinText
}

// resolve 인자를 THREAD_ID 목록으로 편다.
//
// `-` 는 표준 입력의 내용으로 바꾼다. 인자 안의 공백과 줄바꿈으로도 나눈다.
// zsh 는 따옴표 없는 변수를 낱말로 나누지 않아 `resolve $IDS` 가 인자 하나로 오기 때문이다.
// THREAD_ID 에는 공백이 없으므로 나눠도 잃는 것이 없다.
export function splitThreadIds(args: string[], stdin: () => string = readStdin): string[] {
  const ids: string[] = []
  for (const arg of args) {
    const text = arg === "-" ? stdin() : arg
    ids.push(...text.split(new RegExp(`${PY_SPACE}+`)).filter(Boolean))
  }
  return ids
}

function cmdResolve(host: string, threadIds: string[]): number {
  let failed = 0
  for (const tid of threadIds) {
    const [code, out, err] = gh(["api", "graphql", "-f", `query=${RESOLVE_MUTATION}`, "-f", `threadId=${tid}`, "--jq", '.data.resolveReviewThread.thread | "\\(.id) resolved=\\(.isResolved)"'], {
      GH_HOST: host,
    })
    if (code !== 0) {
      failure(err, out)
      failed = 1
      continue
    }
    write(1, `${pyStrip(out)}\n`)
    if (!pyStrip(out).endsWith(" resolved=true")) {
      write(2, `[${tid}] resolve 실패: GitHub 가 닫혔다고 답하지 않았다\n`)
      failed = 1
    }
  }
  return failed
}

const strayMessage = (arg: string) => `ID 나 파일 자리에 하이픈으로 시작하는 인자가 있다: ${arg}. 옵션이면 값을 띄어 쓴다`

class BadRepo extends Error {}

// args 에서 `--repo <owner>/<repo>` 를 떼어내고 나머지를 그대로 돌려준다.
//
// 값이 빠졌거나, `/` 가 없거나, 소유자나 이름이 비면 `BadRepo` 를 낸다.
// 조용히 버리면 현재 디렉터리로 되돌아가 엉뚱한 호스트를 쓰고, 답글을 달 스레드가 그 저장소의 것인지도 보지 않는다.
export function takeRepo(args: string[]): { rest: string[]; owner?: string; repo?: string } {
  const rest: string[] = []
  let owner: string | undefined
  let repo: string | undefined
  let index = 0
  while (index < args.length) {
    const item = args[index]
    let value: string | undefined
    if (item === "--repo") {
      value = args[index + 1] ?? ""
      index += 2
    } else if (item.startsWith("--repo=")) {
      value = item.slice("--repo=".length)
      index += 1
    } else {
      rest.push(item)
      index += 1
    }
    if (value !== undefined) {
      const at = value.indexOf("/")
      if (at < 1 || at === value.length - 1) throw new BadRepo(`--repo 는 <owner>/<repo> 꼴이어야 한다: ${value}`)
      owner = value.slice(0, at)
      repo = value.slice(at + 1)
    }
  }
  return { rest, owner, repo }
}

export function main(argv: string[]): number {
  stdinText = null
  const unknown = unknownFlag(argv)
  if (unknown) return failUsage(`모르는 옵션: ${unknown}`, commandOf(argv))
  const countOnly = argv.includes("--count")
  const resolveAfter = argv.includes("--resolve")
  const noFix = argv.includes("--no-fix")
  const dryRun = argv.includes("--dry-run")
  const withPending = argv.includes("--with-pending")
  const allowRefs = argv.includes("--allow-refs")
  const flags = new Set(["--count", "--resolve", "--no-fix", "--dry-run", "--with-pending", "--allow-refs"])
  let args = argv.filter((a) => !flags.has(a))
  let givenOwner: string | undefined
  let givenRepo: string | undefined
  try {
    const taken = takeRepo(args)
    args = taken.rest
    givenOwner = taken.owner
    givenRepo = taken.repo
  } catch (error) {
    if (!(error instanceof BadRepo)) throw error
    return failUsage(error.message, commandOf(argv))
  }
  let marker = DEFAULT_MARKER
  const at = args.indexOf("--marker")
  if (at >= 0) {
    if (at + 1 >= args.length) return usage(commandOf(args))
    marker = args[at + 1]
    args.splice(at, 2)
  }
  let reviewer: string | undefined
  const reviewerAt = args.indexOf("--reviewer")
  if (reviewerAt >= 0) {
    if (!args[reviewerAt + 1]) return usage(commandOf(args))
    reviewer = args[reviewerAt + 1]
    args.splice(reviewerAt, 2)
  }
  let limit = DEFAULT_ROUND_LIMIT
  const limitAt = args.indexOf("--limit")
  if (limitAt >= 0) {
    const value = args[limitAt + 1]
    if (!value || !/^[0-9]+$/.test(value)) return failUsage(`--limit 는 0 이상의 정수여야 한다: ${value ?? ""}`, commandOf(args))
    limit = Number(value)
    args.splice(limitAt, 2)
  }
  let pr: number | undefined
  const prAt = args.findIndex((a) => a === "--pr" || a.startsWith("--pr="))
  if (prAt >= 0) {
    const value = args[prAt] === "--pr" ? args[prAt + 1] : args[prAt].slice("--pr=".length)
    if (!value || !/^[0-9]+$/.test(value)) return failUsage(`--pr 는 PR 번호여야 한다: ${value ?? ""}`, commandOf(args))
    pr = Number(value)
    args.splice(prAt, args[prAt] === "--pr" ? 2 : 1)
  }
  if (args.length < 1) return usage()
  const [cmd, ...rest] = args
  let fixCommit: string | undefined
  const commitAt = rest.indexOf("--fix-commit")
  if (commitAt >= 0) {
    fixCommit = rest[commitAt + 1]?.toLowerCase()
    if (!resolveAfter || !fixCommit || !COMMIT_SHA.test(fixCommit)) {
      return failUsage("--fix-commit 에는 --resolve 와 함께 40자리 수정 커밋 SHA 를 준다", cmd)
    }
    rest.splice(commitAt, 2)
  }
  // 답글 옵션을 다른 명령에서 조용히 버리면 `resolve --dry-run` 이 실제로 resolve 한다
  const replyOnly = resolveAfter || noFix || dryRun || withPending || allowRefs || pr !== undefined
  if (replyOnly && cmd !== "reply" && cmd !== "reply-batch") {
    return failUsage(`--pr, --resolve, --no-fix, --dry-run, --with-pending, --allow-refs 는 reply 와 reply-batch 에만 쓴다: ${cmd}`, cmd)
  }
  if (countOnly && cmd !== "list" && cmd !== "list-all") return failUsage(`--count 는 list 와 list-all 에만 쓴다: ${cmd}`, cmd)
  // 값이 빠진 `resolve --marker T1 T2` 는 T1 을 값으로 삼키고 T2 만 닫는다
  if (at >= 0 && cmd !== "carried") return failUsage(`--marker 는 carried 에만 쓴다: ${cmd}`, cmd)
  // `--fix-commit=SHA` 처럼 위에서 떼지 못한 옵션을 스레드 ID 로 넘기면 확인 없이 나머지 스레드를 닫는다
  const stray = rest.find(flagName)
  if (stray) return failUsage(strayMessage(stray), cmd)
  if (noFix && !resolveAfter) return failUsage("--no-fix 는 --resolve 와 함께 준다", cmd)
  if (noFix && fixCommit) return failUsage("--fix-commit 과 --no-fix 는 함께 주지 않는다. 고친 스레드와 고치지 않은 스레드는 map 을 나눠 따로 단다", cmd)
  if (resolveAfter && !fixCommit && !noFix) {
    return failUsage("--resolve 로 닫으려면 --fix-commit 에 push 한 수정 커밋 SHA 를 주거나, 고치지 않고 근거를 회신해 닫을 때는 --no-fix 를 준다", cmd)
  }

  // map 이 틀리면 호스트를 찾기 전에 멈춘다. 아무것도 달지 않는다
  let entries: Entry[] = []
  if (cmd === "reply" || cmd === "reply-batch") {
    if (rest.length !== (cmd === "reply" ? 2 : 1)) return usage(cmd)
    try {
      entries = cmd === "reply" ? parseMap(`${rest[0]}\t${rest[1]}`, process.cwd()) : loadMap(rest[0], readStdin)
    } catch (error) {
      if (!(error instanceof MapError)) throw error
      return failUsage(error.message, cmd)
    }
    const hits = allowRefs ? [] : checkBodies(entries)
    if (hits.length) {
      write(2, `${hits.join("\n")}\n\n의도한 참조면 백틱으로 감싸고, 아니면 평문으로 바꾼다. 의도한 것을 사용자가 확인했으면 --allow-refs 로 다시 돌린다. 아무것도 달지 않았다\n`)
      return 3
    }
  }

  if ((reviewerAt >= 0 || limitAt >= 0) && cmd !== "rounds") return failUsage(`--reviewer, --limit 는 rounds 에만 쓴다: ${cmd}`, cmd)

  if ((cmd === "list" || cmd === "list-all" || cmd === "carried" || cmd === "rounds") && rest.length === 3) {
    givenOwner = rest[0]
    givenRepo = rest[1]
  }

  let host: string
  try {
    host = resolveHost(givenOwner, givenRepo)
  } catch (error) {
    if (!(error instanceof HostError)) throw error
    return failUsage(error.message, cmd)
  }

  if (cmd === "list" || cmd === "list-all") {
    if (rest.length !== 3) return usage(cmd)
    return cmdList(host, rest[0], rest[1], rest[2], cmd === "list", countOnly)
  }
  if (cmd === "show") return rest.length === 1 ? cmdShow(host, rest[0]) : usage(cmd)
  if (cmd === "reply" || cmd === "reply-batch") {
    const repo = givenOwner && givenRepo ? `${givenOwner}/${givenRepo}` : undefined
    const code = replyAsReview(([api, endpoint, ...callArgs]) => gh([api, endpoint, "--hostname", host, ...callArgs], { GH_HOST: host }), entries, {
      pr,
      host,
      repo,
      fixCommit,
      noFix,
      dryRun,
      withPending,
    })
    // 이유는 review_reply 가 이미 냈다. 버전과 예시는 그 뒤에 붙인다.
    if (code === 2) write(2, `${scriptVersionLine()}\n${examplesFor(cmd)}\n`)
    return code
  }
  if (cmd === "carried") return rest.length === 3 ? cmdCarried(host, rest[0], rest[1], rest[2], marker) : usage(cmd)
  if (cmd === "rounds") return rest.length === 3 ? cmdRounds(host, rest[0], rest[1], rest[2], reviewer, limit) : usage(cmd)
  if (cmd === "resolve") {
    const ids = splitThreadIds(rest)
    // 인자 하나에 섞여 오거나 표준 입력에서 읽은 ID 도 본다
    const option = ids.find((id) => id.startsWith("-"))
    if (option) return failUsage(strayMessage(option), cmd)
    return ids.length ? cmdResolve(host, ids) : usage(cmd)
  }
  return usage(cmd)
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
