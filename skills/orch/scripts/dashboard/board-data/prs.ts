import { mergeVerdict, ownPrs, parsePullRequests, prNumbers, sortPullRequests } from "../../../../../modules/work-board/pulls.ts"
import { prRowsOf } from "../../../../../modules/work-board/pr-rows.ts"
import type { Item } from "../../../../../modules/work-board/store.ts"
import { git } from "../../lib/git.ts"
import { findRepo } from "../../lib/github/rest-pr.ts"
import { outside } from "../../lib/github/outside.ts"
import { splitHeaders } from "../../lib/github/gh-etag.ts"
import { RunDeadline } from "../../lib/proc.ts"
import { display, rows, type Target } from "./live.ts"
import { Denied } from "./plan.ts"

export function linked(item: Item, root: string): number[] {
  const numbers: number[] = [...prNumbers(item.pr), ...prNumbers(item["merged-pr"]), ...prRowsOf(item).flatMap((r) => r.prs.map((p) => p.number)), ...rows(item, []).flatMap((w) => prNumbers(w.pr))]
  const refs = Array.from(new Set(numbers.filter((n) => Number.isSafeInteger(n) && n > 0)), (number) => ({ number }))
  return ownPrs(item, refs, root).map((ref) => ref.number)
}

const fields =
  "number title url state author{login} headRefName headRefOid isDraft mergeStateStatus reviewDecision updatedAt commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){pageInfo{hasNextPage} nodes{__typename ... on CheckRun{name status conclusion detailsUrl startedAt completedAt} ... on StatusContext{context state targetUrl}}}}}}}"
type Pull = {
  number: number
  title: string
  url: string
  state: string
  commits: { nodes: { commit: { statusCheckRollup: null | { contexts: { nodes: unknown[]; pageInfo: { hasNextPage: boolean } } } } }[] }
}

function view(row: Pull, repo: string, show: (value: unknown) => string, expected?: number) {
  const { number, state, url, title } = row
  const link = "https://" + repo + "/pull/" + number
  if (
    !Number.isSafeInteger(number) ||
    number < 1 ||
    typeof url !== "string" ||
    url.toLowerCase() !== link.toLowerCase() ||
    (expected === undefined ? state !== "OPEN" : number !== expected) ||
    !["OPEN", "CLOSED", "MERGED"].includes(state)
  )
    throw new Denied()
  const rollup = row.commits.nodes[0]?.commit.statusCheckRollup
  if (typeof title !== "string" || rollup === undefined || (rollup !== null && !Array.isArray(rollup.contexts.nodes))) throw new Error()
  const cut = rollup?.contexts.pageInfo.hasNextPage ?? false
  const [pr] = parsePullRequests(JSON.stringify([{ ...row, statusCheckRollup: rollup?.contexts.nodes ?? [] }]))
  const ci = cut ? "일부 검사 누락" : pr.fail ? "실패" : pr.pending ? "검사 중" : pr.pass ? "통과" : "검사 없음"
  const verdict = mergeVerdict(pr)
  return {
    number,
    rank: state !== "OPEN" ? 5 : cut ? 1 : verdict.rank,
    parsed: pr,
    publicRow: {
      number,
      title: show(title),
      url: link,
      state,
      ci,
      review: show(pr.review) || "리뷰 없음",
      merge: state === "OPEN" ? (cut ? "확인 필요" : show(verdict.label)) : state === "MERGED" ? "머지 완료" : "닫힘",
    },
  }
}

export function pulls(target: Target, items: Item[]) {
  const { root } = target
  const remote = findRepo((...args) => git(root, args), { repoFromCwd: true, cwd: root })
  if (!remote || !/^([a-z\d-]+\.)+[a-z\d-]+$/i.test(remote.host) || !/^[\w-]+\/[\w.-]+$/.test(remote.slug)) throw new Denied()
  const repo = remote.host + "/" + remote.slug
  const show = display(target)
  const result = new Map<number, ReturnType<typeof view>>()
  const numbers = [...new Set(items.flatMap((item) => linked(item, root)))]
  const cursors = new Set<string>()
  let cursor: string | null = ""
  let partial = false
  do {
    // 번호는 정수로 확인한 뒤 별칭에 쓴다. 열린 목록과 한 번에 묶어 닫힌 PR마다 프로세스를 만들지 않는다.
    const batch = numbers.splice(0, 50)
    const refs = batch.map((n) => "p" + n + ":pullRequest(number:" + n + "){" + fields + "}").join(" ")
    const open = cursor === null ? "" : "pullRequests(first:50,states:OPEN,after:" + JSON.stringify(cursor || null) + "){pageInfo{hasNextPage endCursor} nodes{" + fields + "}}"
    const query = "query{repository(owner:" + JSON.stringify(remote.slug.split("/")[0]) + ",name:" + JSON.stringify(remote.slug.split("/")[1]) + "){url " + open + " " + refs + "}}"
    let reply
    try {
      reply = outside().refreshPage(query, root, 15000, remote.host)
    } catch (error) {
      if (!(error instanceof RunDeadline) || !result.size) throw error
      partial = true
      break
    }
    const { head, body: payload } = splitHeaders(reply.stdout)
    if (/^HTTP\/\S+ (401|403|404)\b/.test(head)) throw new Denied()
    if (reply.timedOut || /timeout|connection reset|HTTP 5\d\d/i.test(reply.stderr)) {
      if (!result.size) throw new Error()
      partial = true
      break
    }
    if (!payload) throw new Denied()
    const body = JSON.parse(payload)
    const data = body.data?.repository
    if (data?.url?.toLowerCase() !== "https://" + repo.toLowerCase()) throw new Denied()
    if (reply.code || body.errors?.length) {
      if (!body.errors?.every((e) => e.type === "NOT_FOUND" && /^p\d+$/.test(e.path?.[1]))) throw new Denied()
      partial = true
    }
    if (cursor !== null) {
      const { nodes, pageInfo } = data.pullRequests
      if (!Array.isArray(nodes) || typeof pageInfo.hasNextPage !== "boolean") throw new Error()
      for (const row of nodes) result.set(row.number, view(row, repo, show))
      cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null
      if (cursor !== null) {
        if (!cursor || typeof cursor !== "string" || cursors.has(cursor)) throw new Error()
        cursors.add(cursor)
      }
    }
    for (const n of batch) {
      const row = data["p" + n]
      if (!row) {
        partial = true
        continue
      }
      if (!result.has(n)) result.set(n, view(row, repo, show, n))
    }
  } while (cursor !== null || numbers.length)
  const data = sortPullRequests(result.values(), (row) => row).map((row) => row.publicRow)
  return { repo, data, open: [...result.values()].filter((row) => row.publicRow.state === "OPEN").map((row) => row.parsed), partial: partial || data.some((row) => row.ci === "일부 검사 누락") }
}
