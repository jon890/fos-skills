// PR 줄의 자동 상태 갱신. CI 감시 뒤에 돈다. 계약은 docs/features/board/board-feature-pr-rows/design.md 의 「상태와 문구」 가 소유한다.
//   - 보드의 PR 줄에 걸린 열린 PR 마다 머지 전 검사(lib/pr/merge-readiness.ts)의 가벼운 범위로 CI, 스레드, 리뷰 판정을 받는다.
//     체크는 이 틱이 이미 읽은 롤업과 CI 감시가 읽은 필수 체크 이름을 쓴다. CI 감시가 판정하지 못한 PR 은 조회 실패로 본다
//   - 결정 대기는 질문 확인이 읽은 미답변 결정 질문(state.pending)의 dispatch 로 본다. 질문을 읽지 못한 틱에는 고치지 않는다
//   - 달라진 줄만 보드 명령 `pr-row-sync` 로 쓴다(lib/board/pr-row-sync.ts)
import { existsSync } from "node:fs"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { hasPrRows } from "../../../../../modules/work-board/pr-rows.ts"
import { openState, type OpenFact } from "../../core/pr-row-facts.ts"
import { readBoard } from "../../lib/board/board.ts"
import { boardPath, writeBoard } from "../../lib/board/board-file.ts"
import { context as questionContext } from "../../lib/spec/completion.ts"
import { isUserDecision } from "../../lib/coordinator/decisions.ts"
import { currentChecks } from "../../lib/github/gh.ts"
import { github } from "../../lib/github/port.ts"
import { mainCheckout } from "../../lib/git.ts"
import { checkReadiness, defaultThreadsCmd, type PrTarget } from "../../lib/pr/merge-readiness.ts"
import { rowFacts } from "../../lib/board/pr-row-sync.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { ghTickOffline } from "../../lib/github/gh-tick.ts"
import { log, oneLine } from "./shared.ts"

const LOOP_DIR = dirname(dirname(fileURLToPath(import.meta.url)))

export async function syncPrRows(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { report, errors } = reporter(ctx)
  const failed: string[] = []
  const threads = new Map(state.threads)
  try {
    const file = boardPath(ctx.repo)
    if (!existsSync(file) || !state.prs.ok) return { errors }
    const root = mainCheckout(ctx.repo)
    const items = readBoard(file).filter((item) => item.status !== "done" && hasPrRows(item) && (!item["feature-repo"] || item["feature-repo"] === root))
    if (items.length === 0) return { errors }
    const mine = new Map(state.prs.mine.map((pr) => [pr.number, pr]))
    const judged = new Map<number, OpenFact | null>()
    const open = async (number: number): Promise<OpenFact | null | undefined> => {
      const pr = mine.get(number)
      if (!pr) return undefined
      if (judged.has(number)) return judged.get(number)!
      const names = state.ciNames?.get(number)
      let fact: OpenFact | null = null
      // 필수 체크 이름을 모르면 마지막 상태를 유지한다
      if (names !== undefined) {
        const target: PrTarget = { repo: ctx.repo, number, head: pr.head, base: pr.base, branch: pr.branch, host: pr.host, slug: pr.slug, draft: pr.draft }
        const readiness = await checkReadiness(
          target,
          { scope: "light", only: ["draft", "ci", "threads", "review"] },
          {
            known: { checks: { ok: true, value: currentChecks(pr.rollup, pr.head) } },
            required: names,
            allowNoChecks: ctx.allowNoChecks,
            threadsCmd: process.env.THREADS_CMD || defaultThreadsCmd(LOOP_DIR),
          },
        )
        const count = readiness.snapshot.facts.threads
        if (count?.ok && /^\d+$/.test(count.value)) threads.set(number, Number(count.value))
        fact = openState(readiness.reasons, number)
      }
      judged.set(number, fact)
      return fact
    }
    const states = new Map<number, boolean | null>()
    const closed = (number: number): boolean | null => {
      if (ghTickOffline()) return null
      if (!states.has(number)) {
        const done = github().pulls.viewJson(String(number), "state", { cwd: ctx.repo, shape: ".state" })
        const value = done.ok ? String(done.value.state ?? "").trim() : ""
        // 열려 있는데 내 PR 목록에 없으면(다른 사람의 PR) 상태를 판정하지 않는다
        states.set(number, value === "CLOSED" ? true : value === "MERGED" ? false : null)
      }
      return states.get(number)!
    }
    const asked = ctx.runs.flatMap(({ run: id }) => (id ? [id] : []))
    const decisions =
      asked.length > 0 && asked.every((id) => state.pending.has(id))
        ? new Set(
            asked.flatMap((id) =>
              state.pending
                .get(id)!
                .filter(isUserDecision)
                .flatMap((message) => {
                  const dispatch = questionContext(message)[1]
                  return dispatch ? [String(dispatch)] : []
                }),
            ),
          )
        : null
    for (const item of items) {
      try {
        const facts = await rowFacts(item, root, { open, closed, decisions })
        if (Object.keys(facts).length === 0) continue
        const done = writeBoard(file, [{ kind: "pr-row-sync", id: item.id, facts: JSON.stringify(facts) }])
        if (done.code !== 0) failed.push(`${item.id}: ${oneLine(done.stderr || `종료 코드 ${done.code}`)}`)
        else log(`BOARD-PR-ROW-SYNC ${item.id} ${Object.keys(facts).join(",")}`)
      } catch (e) {
        failed.push(`${item.id}: ${oneLine(e)}`)
      }
    }
    // 새 오류 칸을 매 틱 더하지 않고, 실패했거나 앞 틱의 실패를 풀 때만 쓴다
    if (failed.length || Object.keys(ctx.previous).some((key) => key === "pr-rows" || key.startsWith("pr-rows@"))) report("pr-rows", failed.length ? failed.join("; ") : null)
  } catch (e) {
    report("pr-rows", oneLine(e))
  }
  return { errors, threads }
}
