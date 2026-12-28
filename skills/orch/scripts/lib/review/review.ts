// 리뷰 worker 의 흔적(브랜치, 지시서, 워크트리)을 PR 번호로 알아보는 한 벌이다.
//
// 리뷰 worker 는 남의 PR 을 읽기만 하고 PR 을 열지 않는다. 그래서 cleanup/steps/prs.ts 의 「PR 찾기」 로는 그 브랜치를 찾지 못한다.
// 10-31 에 `pr-N`, `review/pr-N` 브랜치와 `spec-review-pr-N*.md` 지시서가 26개 쌓였다. 여기서 이름과 지시서 줄로 PR 번호를 읽는다.
//
// 이름 규칙:
//     브랜치   `pr-<N>`(옛 리뷰 지시서가 `git fetch origin pull/N/head:pr-N` 으로 만든 것),
//              `review/pr-<N>` 과 그 뒤에 `-<꼬리>` 가 붙은 것(`review/pr-1123-3` 처럼 같은 PR 을 다시 리뷰한 것)
//     지시서   `spec-review-pr-<N>.md` 와 `spec-review-pr-<N>-<꼬리>.md`, 그리고 본문에 `리뷰 PR: #<N>` 줄이 있는 지시서
//     줄 머리의 `리뷰 PR: #N` 은 목록 기호와 굵은 글씨를 브랜치 줄(lib/spec/spec.ts 의 BRANCH_LINE)처럼 받는다. `#` 는 없어도 된다
//     코드 블록 안의 `리뷰 PR:` 과 `검증 대상:` 줄은 예시라 읽지 않는다
//
// 리뷰가 끝났는지(reviewKeepReason): PR 이 MERGED 나 CLOSED 이고, 모든 Run 의 살아 있는 dispatch 지시서(lib/spec/spec.ts 의 allLiveSpecPaths)
//     가운데 같은 번호의 리뷰 지시서가 없어야 끝난 것이다. PR 을 읽지 못하거나 지시서 목록을 읽지 못하면 끝나지 않은 것으로 본다.
//     cleanup-sweep 의 리뷰 흔적 정리와 remove-worktree 의 detached 브랜치 삭제가 같은 판정을 쓴다.
//
// originBranch: detached 워크트리를 만든 브랜치. 리뷰 worker 는 `review/pr-N` 브랜치로 만든 워크트리에서 PR head 를 detached 로 꺼낸다.
//     그 뒤로 git 은 그 브랜치를 워크트리의 것으로 보지 않아 remove-worktree --delete-branch 가 지우지 못했다(10-31 실측).
//     워크트리 HEAD 의 reflog 에서 가장 오래된 `checkout: moving from <브랜치> to ` 줄의 <브랜치> 를 읽는다.
//     그 이름의 로컬 브랜치가 지금 있을 때만 낸다. reflog 가 없거나 checkout 줄이 없으면 null 이다.
//
// 리뷰 dispatch(reviewPrOfDispatch): launch-worker 의 띄우기 기록(lib/launch/launched.ts)이 가리키는 지시서가 리뷰 지시서인 dispatch 다.
//     완료 검증(lib/spec/completion.ts)이 결과 status 를 근거로 세고, cleanup-sweep 이 detached 리뷰 워크트리를 알아보는 데 쓴다.
//     기록이 없거나 지시서를 읽지 못하면 지시서 이름만 본다. 정리가 띄우기 기록을 지운 뒤에는 영구 이력(lib/launch/launch-history.ts)의 spec 으로 본다.
//
// PR 전 검증(verifySpecOf, verifyTargetOfSpec): 머리에 `worker 역할: 검증` 줄이 있고 `리뷰 PR:` 줄이 없는 지시서다. 새 형식은 templates/spec-verify.md 를 쓴다.
//     `검증 대상: \`<브랜치>\` [<SHA>]` 줄이 있으면 launch-worker 가 그 브랜치의 커밋(SHA 를 적었으면 그 커밋)에 워크트리를 detached 로 둔다.
//     줄 꼴은 `리뷰 PR:` 줄과 같게 목록 기호와 굵은 글씨를 받는다. 브랜치를 감싸는 백틱은 없어도 된다.
//     cleanup-sweep 은 띄우기 기록의 지시서가 PR 전 검증 지시서인 detached 워크트리를 검증 워크트리로 본다(검증 대상 줄은 보지 않는다).
//     같은 지시서를 쓰는 살아 있는 dispatch 가 있으면 끝나지 않은 것이다(liveVerify)

import { readFileSync, realpathSync } from "node:fs"
import { basename } from "node:path"
import { github, jsonResult } from "../github/port.ts"
import { git } from "../git.ts"
import { launchesAt, readLaunch } from "../launch/launched.ts"
import { launchHistory } from "../launch/launch-history.ts"
import { allLiveSpecPaths, boardIdOf, workerRoleOf, LINE_BREAK } from "../spec/spec.ts"
import { outsideFences } from "../spec/common-rules.ts"
import { readSpecFrontmatter } from "../spec/spec-frontmatter.ts"
import { boardWorkerRows, hasWorkRows } from "../../core/board-workers.ts"
import { prNumbers } from "../../core/board.ts"
import { readLive } from "../folder-paths.ts"

const BRANCH = /^(?:pr-(\d+)|review\/pr-(\d+)(?:-[A-Za-z0-9._-]+)?)$/
const SPEC_NAME = /^spec-review-pr-(\d+)(?:-[^/]*)?\.md$/
const REVIEW_LINE = /^\s*(?:[-*]\s+)?(?:\*\*)?리뷰 PR(?:\*\*)?\s*:(?:\*\*)?\s*#?(\d+)\b/
const CHECKOUT = /^checkout: moving from (\S+) to /
const VERIFY_TARGET = /^\s*(?:[-*]\s+)?(?:\*\*)?검증 대상(?:\*\*)?\s*:(?:\*\*)?\s*(.*?)\s*$/
const TARGET_VALUE = /^`?([^\s`]+)`?(?:\s+([0-9a-f]{7,40}))?$/

function number(text: string | undefined): number | null {
  const n = Number(text)
  return Number.isInteger(n) && n > 0 ? n : null
}

// 리뷰 브랜치 이름이면 그 PR 번호, 아니면 null
export function reviewPrOfBranch(branch: string): number | null {
  const m = BRANCH.exec(branch)
  return m ? number(m[1] ?? m[2]) : null
}

// 지시서 파일 이름(경로 아님)이 리뷰 지시서 꼴이면 그 PR 번호, 아니면 null
export function reviewPrOfSpecName(name: string): number | null {
  const m = SPEC_NAME.exec(name)
  return m ? number(m[1]) : null
}

// 지시서 본문의 코드 블록 밖 첫 `리뷰 PR:` 줄의 번호. 없으면 null
export function reviewPrOfSpec(text: string): number | null {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "invalid") return null
  if (spec.format === "frontmatter") return ["review", "verify"].includes(spec.meta.kind) ? (spec.meta.pr ?? null) : null
  for (const line of outsideFences(text.split(LINE_BREAK))) {
    const m = REVIEW_LINE.exec(line)
    if (m) return number(m[1])
  }
  return null
}

// 지시서 하나의 리뷰 PR 번호. 본문 줄을 이름보다 먼저 본다
export function reviewPrOf(name: string, text: string | null): number | null {
  if (text !== null && readSpecFrontmatter(text).format !== "legacy") return reviewPrOfSpec(text)
  return (text === null ? null : reviewPrOfSpec(text)) ?? reviewPrOfSpecName(name)
}

// 머리 주석의 「PR 전 검증」. 지시서 본문이 PR 전 검증 지시서인가
export function verifySpecOf(text: string | null): boolean {
  return text !== null && workerRoleOf(text) === "verify" && reviewPrOfSpec(text) === null
}

// 머리 주석의 「PR 전 검증」 의 `검증 대상:` 줄. 줄이 없으면 null, 꼴이 틀리면 Error 다
export function verifyTargetOfSpec(text: string): { branch: string; head: string | null } | null {
  if (!verifySpecOf(text)) return null
  const spec = readSpecFrontmatter(text)
  if (spec.format === "frontmatter") {
    const value = TARGET_VALUE.exec(spec.meta.target ?? "")
    if (!value || value[1].startsWith("-")) throw new Error("프론트매터의 target 에 검증할 브랜치와 필요한 커밋 SHA 를 적는다")
    return { branch: value[1], head: value[2] ?? null }
  }
  for (const line of outsideFences(text.split(LINE_BREAK))) {
    if (/^##\s/.test(line)) break
    const m = VERIFY_TARGET.exec(line)
    if (!m) continue
    const value = TARGET_VALUE.exec(m[1])
    if (!value || value[1].startsWith("-")) throw new Error(`검증 대상 줄은 \`검증 대상: \`<브랜치>\` [<커밋 SHA>]\` 꼴이다: ${line.trim()}`)
    return { branch: value[1], head: value[2] ?? null }
  }
  return null
}

// 살아 있는 지시서 경로 가운데 spec 과 같은 파일이 있는가. 목록이 null 이면 null
export function liveVerify(live: Set<string> | null, spec: string): boolean | null {
  if (live === null) return null
  const real = (path: string) => {
    try {
      return realpathSync(path)
    } catch {
      return path
    }
  }
  const target = real(spec)
  return [...live].some((path) => real(path) === target)
}

// 워크트리의 띄우기 기록 가운데 PR 전 검증 지시서의 경로. 없으면 null
export function verifySpecAt(repo: string, worktree: string): string | null {
  for (const launch of launchesAt(repo, worktree)) {
    if (!launch.spec) continue
    let text: string | null
    try {
      text = readLive(launch.spec)
    } catch {
      text = null
    }
    if (verifySpecOf(text)) return launch.spec
  }
  return null
}

// 검증 워크트리를 만든 브랜치를 남길 이유. 지워도 되면 null 이다.
// make-worktree 는 upstream 없이 브랜치를 만든다. upstream 이 있으면 기준 브랜치나 남의 작업 브랜치일 수 있어 남긴다
export function verifyOriginKept(repo: string, origin: string): string | null {
  if (git(repo, ["config", "--get", `branch.${origin}.merge`]).stdout.trim()) return "upstream 이 있는 브랜치다"
  const left = git(repo, ["rev-list", `refs/heads/${origin}`, "--not", "--remotes"])
  if (left.code !== 0) return "원격에 없는 커밋 조회 실패"
  const count = left.stdout.split("\n").filter((line) => line).length
  return count ? `원격에 없는 커밋 ${count} 개` : null
}

// 워크트리를 만든 브랜치(머리 주석의 originBranch). 브랜치에 있는 워크트리면 그 브랜치를 낸다
export function originBranch(worktree: string): string | null {
  const current = git(worktree, ["branch", "--show-current"])
  if (current.code !== 0) return null
  if (current.stdout.trim()) return current.stdout.trim()
  const log = git(worktree, ["reflog", "show", "--format=%gs", "HEAD"])
  if (log.code !== 0) return null
  const lines = log.stdout.split("\n").filter((line) => line)
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = CHECKOUT.exec(lines[i])
    if (!m) continue
    if (git(worktree, ["show-ref", "--verify", "--quiet", `refs/heads/${m[1]}`]).code !== 0) return null
    return m[1]
  }
  return null
}

export type ReviewPr = { state: string; head: string }

const PR_STATES = new Set(["OPEN", "MERGED", "CLOSED"])

// `gh pr view <N> --json state,headRefOid`. 읽지 못하거나 state 를 모르면 null
export function reviewPrState(repo: string, n: number): ReviewPr | null {
  const view = jsonResult<{ state?: unknown; headRefOid?: unknown }>(github().pulls.viewJson(String(n), "state,headRefOid", { cwd: repo }))
  if (!view.ok || typeof view.data !== "object" || view.data === null) return null
  const state = String(view.data.state)
  if (!PR_STATES.has(state)) return null
  return { state, head: typeof view.data.headRefOid === "string" ? view.data.headRefOid : "" }
}

// 살아 있는 지시서 경로 가운데 리뷰 지시서의 PR 번호. 목록이 null 이면 null
export function liveReviewPrs(live: Set<string> | null): Set<number> | null {
  if (live === null) return null
  const found = new Set<number>()
  for (const path of live) {
    let text: string | null
    try {
      text = readFileSync(path, "utf8")
    } catch {
      text = null
    }
    const n = reviewPrOf(basename(path), text)
    if (n !== null) found.add(n)
  }
  return found
}

// 머리 주석의 「리뷰가 끝났는지」. 끝났으면 null, 아니면 남길 이유다. live 는 liveReviewPrs 의 결과다
export function reviewKeepReason(pr: ReviewPr | null, n: number, live: Set<number> | null): string | null {
  if (pr === null) return "PR 을 읽지 못했다"
  if (pr.state === "OPEN") return "PR 이 열려 있다"
  if (live === null) return "살아 있는 지시서 목록을 읽지 못했다"
  if (live.has(n)) return "리뷰 dispatch 가 살아 있다"
  return null
}

// 모든 Run 의 살아 있는 리뷰 PR 번호. 판정할 수 없으면 null
export function liveReviews(): Set<number> | null {
  return liveReviewPrs(allLiveSpecPaths())
}

// 머리 주석의 「리뷰 dispatch」. 리뷰 dispatch 면 그 PR 번호, 아니면 null
export function reviewPrOfDispatch(repo: string, dispatch: string, history?: ReadonlyMap<string, { spec?: string | null }>): number | null {
  const spec = (readLaunch(repo, dispatch) ?? (history ? history.get(dispatch) : launchHistory(repo).find((row) => row.dispatch === dispatch)))?.spec
  if (!spec) return null
  let text: string | null
  try {
    text = readFileSync(spec, "utf8")
  } catch {
    text = null
  }
  return reviewPrOf(basename(spec), text)
}

// 보드 항목 id 꼴. 재리뷰(`review-pr-477-r2`), 다시 띄운 리뷰(`review-pr-486-b`), 인수 검증(`verify-pr-486`) 항목도 대상 PR 이 있다
const ITEM_ID = /^(?:review|verify)-pr-(\d+)(?:-.+)?$/

export type ReviewOrigin = { review: boolean; at: string }

// 현재 붙은 리뷰가 항목의 생성 목적을 덮지 않도록 첫 이력을 읽는다. 구현 이력이 있으면 항상 구현 항목이다.
export function reviewOriginsByItem(repo: string, items: Record<string, unknown>[], excludeDispatch = ""): Map<string, ReviewOrigin> {
  const origins = new Map<string, ReviewOrigin>()
  for (const row of [...launchHistory(repo)].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    if (!row.spec || row.dispatch === excludeDispatch) continue
    try {
      const text = readLive(row.spec)
      const explicit = boardIdOf(text)?.id
      const ids = explicit
        ? [explicit]
        : items
            .filter((item) => item.id === basename(row.worktree) || item.worktree === basename(row.worktree) || boardWorkerRows(item).some((worker) => worker.dispatch === row.dispatch))
            .map((item) => String(item.id))
      const review = reviewPrOfSpec(text) !== null || workerRoleOf(text) === "verify"
      for (const id of ids) {
        const prior = origins.get(id)
        if (!prior) origins.set(id, { review, at: row.at })
        else if (!review) origins.set(id, { ...prior, review: false })
      }
    } catch {
      /* 읽지 못한 이력으로 생성 목적을 추측하지 않는다 */
    }
  }
  return origins
}

export function isReviewItem(item: Record<string, unknown>, origins: ReadonlyMap<string, ReviewOrigin>): boolean {
  if (hasWorkRows(item) === true || prNumbers(item.pr).size || prNumbers(item["merged-pr"]).size) return false
  const origin = origins.get(String(item.id))
  if (origin) {
    // 첫 리뷰를 띄우기 전부터 있던 구현 단계는 리뷰 생성 이력이 아니다.
    if (item.stages && typeof item.stepAt === "string" && Date.parse(item.stepAt) < Date.parse(origin.at)) return false
    return origin.review
  }
  // 영구 이력 도입 전 리뷰 항목은 기존 id 계약을 유지한다.
  return ITEM_ID.test(String(item.id))
}

// 보드 항목 id 가 리뷰·검증 항목이면 대상 PR 번호를 낸다. `byItem` 에 그 id 의 가장 최근 지시서 판정이 있으면 그것이 먼저다
// (`리뷰 PR:` 줄이 없는 지시서면 null, 곧 리뷰 항목이 아니다). 지시서를 읽지 못해 판정이 없으면 id 꼴로 읽는다
export function reviewPrOfItem(id: string, byItem: Map<string, number | null>): number | null {
  if (byItem.has(id)) return byItem.get(id) ?? null
  const m = ITEM_ID.exec(id)
  return m ? number(m[1]) : null
}

// 띄우기 이력의 지시서에서 보드 항목 id → 리뷰 PR 번호를 모은다. 항목 id 마다 가장 최근 띄우기 하나만 본다(id 를 다시 쓴 옛 이력은 보지 않는다).
// 그 지시서에 `리뷰 PR:` 줄이 없으면 null 이다. 지시서를 읽지 못한 이력과 `보드 항목 id:` 줄이 없는 지시서는 건너뛴다
export function reviewPrsByItem(repo: string, excludeDispatch = ""): Map<string, number | null> {
  const byItem = new Map<string, number | null>()
  const rows = [...launchHistory(repo)].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  for (const row of rows) {
    if (!row.spec || row.dispatch === excludeDispatch) continue
    try {
      const text = readLive(row.spec)
      const item = boardIdOf(text)?.id
      if (item) byItem.set(item, reviewPrOfSpec(text))
    } catch {
      /* 지시서가 지워졌으면 id 꼴로 읽는다 */
    }
  }
  return byItem
}

// worker_done 을 보낸 dispatch 가 맡은 보드 항목 id. 지시서에 `보드 항목 id:` 줄이 없으면 null 이다
export function boardItemOfDispatch(repo: string, dispatch: string, history?: ReadonlyMap<string, { spec?: string | null }>): string | null {
  const spec = (readLaunch(repo, dispatch) ?? (history ? history.get(dispatch) : launchHistory(repo).find((row) => row.dispatch === dispatch)))?.spec
  if (!spec) return null
  try {
    return boardIdOf(readFileSync(spec, "utf8"))?.id ?? null
  } catch {
    return null
  }
}
