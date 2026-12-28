// `orch board conditions` 는 이슈의 끝나는 조건으로 닫을 목록과 닫지 못하는 이유를 낸다. 이슈를 바꾸지 않는다.
//   인자 없음: 마지막 새로 고침이 저장한 목록. GitHub 를 부르지 않는다
//   --dry-run: 지금 읽어 보이고 저장하지 않는다. 설정을 켜기 전에 볼 수 있다
//   --pr-block <이슈>: worker 가 PR 본문에 붙일 글. 표준 출력에는 붙일 글만 낸다
// 설계: docs/features/board/board-refresh/design.md 의 「조건으로 닫기」
//
// 종료 코드: 0 성공, 1 읽지 못했거나 낼 조건이 없다, 2 사용법 오류
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { conditionBlock, issueConditions, issueRef } from "../core/issue-text.ts"
import { expandArgs } from "../lib/args.ts"
import { boardPath } from "../lib/board/board-file.ts"
import { conditionLines, emptyConditions, readConditions, type Conditions } from "../lib/board/issue-conditions.ts"
import { writeAccess } from "../lib/board/issue-evidence.ts"
import { closeByConditions } from "../lib/board/issues.ts"
import { refreshStore } from "../lib/board/refresh-state.ts"
import { mainCheckout } from "../lib/git.ts"
import { failureText, github } from "../lib/github/port.ts"
import { refreshBudget } from "../lib/github/refresh-budget.ts"
import { boardHelp } from "../lib/help/board.ts"
import { withRunDeadline } from "../lib/proc.ts"
import { origin } from "./board-refresh.ts"

const ROUND_MS = 30_000
const OPTIONS = {
  repo: { type: "string" },
  "dry-run": { type: "boolean" },
  json: { type: "boolean" },
  "pr-block": { type: "string" },
  help: { type: "boolean", short: "h" },
} as const

const seen = (at?: number) => (at ? new Date(at).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" }) : "없음")

function githubRepo(repo: string) {
  const at = origin(repo)
  if (at.host !== "github.com") throw new Error("github.com 의 저장소만 읽는다")
  return at
}

function prBlock(repo: string, value: string): number {
  const slug = githubRepo(repo).repo
  const issue = issueRef(value, slug)
  if (!issue || issue.repo.toLowerCase() !== slug.toLowerCase()) throw new Error(`이 저장소의 이슈 번호나 주소가 아니다: ${value}`)
  const got = github().issues.view(issue.repo, issue.number, { cwd: repo, cache: false })
  if (!got.ok) throw new Error(failureText(got.failure))
  const found = got.value as { body?: unknown; pull_request?: unknown } | null
  if (!found || found.pull_request) throw new Error(`#${issue.number} 는 이슈가 아니다`)
  const { boxes, repeated } = issueConditions(typeof found.body === "string" ? found.body : "")
  for (const text of repeated) console.error(`같은 글의 조건이 두 번 있어 뺐다: ${text}`)
  const left = boxes.filter((one) => !one.checked && !repeated.includes(one.text)).map((one) => one.text)
  if (!left.length) {
    console.error("체크 칸으로 적은 남은 조건이 없다. PR 본문에 표식을 넣지 않는다")
    return 1
  }
  console.log(conditionBlock(issue.url, left))
  return 0
}

// 저장한 PR 은 다시 쓰되 저장하지 않는다
async function readNow(repo: string, file: string, saved: Conditions): Promise<Conditions> {
  const at = githubRepo(repo)
  const budget = refreshBudget(repo, refreshStore(file, repo).dir, Date.now() + ROUND_MS, () => {}, undefined, undefined, true)
  try {
    await withRunDeadline(performance.now() + ROUND_MS, () => readConditions({ repo, slug: at.repo, budget, canWrite: writeAccess(at.repo, budget), saved, save: () => {} }))
  } catch (e) {
    saved.error = (e as Error).message
  }
  console.error(`GraphQL ${budget.stats.graphql}회 ${budget.stats.points}점, REST ${budget.stats.rest}회`)
  return saved
}

export async function main(argv: string[]): Promise<number> {
  let values
  try {
    values = parseArgs({ args: expandArgs(argv, OPTIONS), options: OPTIONS }).values
  } catch {
    console.error(boardHelp("conditions", []))
    return 2
  }
  if (values.help) {
    console.log(boardHelp("conditions", []))
    return 0
  }
  if (values["pr-block"] !== undefined && (values["dry-run"] || values.json)) {
    console.error(boardHelp("conditions", []))
    return 2
  }
  try {
    const cwd = resolve(values.repo ?? ".")
    const repo = mainCheckout(cwd)
    if (values["pr-block"] !== undefined) return prBlock(repo, values["pr-block"])
    const file = boardPath(cwd)
    if (!existsSync(file)) {
      console.log("보드가 없어 건너뛴다")
      return 0
    }
    const saved = refreshStore(file, repo).read().conditions
    if (!values["dry-run"] && !saved) {
      const rule = closeByConditions(repo)
      console.log(
        rule === "off"
          ? "설정 issues.close_by_conditions 가 꺼져 있다. 지금 읽어 보려면 --dry-run 을 준다"
          : rule === "on"
            ? "아직 만든 목록이 없다. 다음 새로 고침이 만든다"
            : "설정 issues.close_by_conditions 를 읽지 못했다",
      )
      return rule === "unread" ? 1 : 0
    }
    const found = values["dry-run"] ? await readNow(repo, file, saved ?? emptyConditions()) : saved!
    if (values.json) console.log(JSON.stringify({ at: found.at, error: found.error, rows: found.rows }))
    else console.log(conditionLines(found, seen(found.at)).join("\n"))
    return found.error ? 1 : 0
  } catch (e) {
    console.error("board conditions:", (e as Error).message)
    return 1
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
