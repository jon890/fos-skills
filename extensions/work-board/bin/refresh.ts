// 보드 창의 「끝난 업무 맞추기」(u)가 부르는 창 전용 명령이다. orch board refresh 의 수동 회차를 돌고 결과를 stdout 에 JSON 한 줄로 낸다.
// 사용법: refresh.ts --repo DIR
//
// 출력: {"own": b, "summary": RefreshSummary | null, "reason": string | null}
//     own      이 명령이 회차를 돌렸는가. 다른 창이나 한 시간 회차와 겹쳐 앞 회차의 결과를 받았으면 false 다
//     summary  회차가 남긴 요약(skills/orch/scripts/lib/board/refresh-summary.schema.ts)
//     reason   요약에 없는 실패의 이유. 회차를 시작하지 못했거나 결과를 알 수 없으면 summary 는 null 이고, 보드만 고치지 못했으면 summary 도 있다.
//              회차가 돌다가 실패한 이유는 summary.error 에 있다
// 종료 코드: 0 출력했다(회차의 실패도 0), 1 예기치 못한 오류, 2 사용법 오류

import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { main as refreshBoard } from "../../../skills/orch/scripts/board/board-refresh.ts"
import { readSummary } from "../../../skills/orch/scripts/lib/board-queries/board-refresh-summary.ts"
import { summaryOf } from "../../../skills/orch/scripts/lib/board-queries/board-refresh-view.ts"
import type { RefreshSummary } from "../../../skills/orch/scripts/lib/board/refresh-summary.schema.ts"
import { mainCheckout } from "../../../skills/orch/scripts/lib/git.ts"

export type RefreshAnswer = { own: boolean; summary: RefreshSummary | null; reason: string | null }
type Said = { out: string; err: string }
type Finished = { error?: string; unlisted?: string; skipped?: string; applied?: { failed?: unknown[] } }

const USAGE = "사용법: refresh.ts --repo DIR"
// board-refresh.ts 의 refresh 가 겹쳐서 건너뛸 때 내는 이유
const OVERLAPPED = "겹친 회차"

// 회차 명령은 사람이 읽는 글과 거절한 이유를 낸다. 창이 읽을 한 줄과 섞이지 않게 모은다
async function runRound(argv: string[]): Promise<Said> {
  const said: Said = { out: "", err: "" }
  const { stdout, stderr } = process
  const writes = [stdout.write, stderr.write] as const
  const collect = (to: keyof Said) =>
    ((chunk: unknown) => {
      said[to] += String(chunk)
      return true
    }) as typeof stdout.write
  stdout.write = collect("out")
  stderr.write = collect("err")
  try {
    await refreshBoard(argv)
  } finally {
    stdout.write = writes[0]
    stderr.write = writes[1]
  }
  return said
}

function finishedOf(out: string): Finished | null {
  for (const line of out.split("\n").toReversed()) {
    if (!line.startsWith("{")) continue
    try {
      return JSON.parse(line) as Finished
    } catch {
      // 결과가 아닌 줄이다
    }
  }
  return null
}

// 메인 확인(lib/coordinator/main-guard.ts)의 거절은 명령을 다루는 쪽이 읽는 글이라 창에서 볼 말로 바꾼다
function reasonOf(text: string): string {
  const said = text.replace(/^board refresh: /gm, "").trim()
  if (/^NOT-MAIN /m.test(said)) return "메인 세션의 창이 아니다. 메인 세션에서 누른다"
  const unknown = /^MAIN-(?:CALLER-)?UNKNOWN (.*)$/m.exec(said)
  return unknown ? `메인 세션인지 확인하지 못했다: ${unknown[1]}` : said
}

const refused = (reason: string): RefreshAnswer => ({ own: false, summary: null, reason })

// round 는 회차 명령을 돌려 낸 글을 준다. 테스트만 다른 것을 준다
export async function runRefresh(folder: string, round: (argv: string[]) => Promise<Said> = runRound): Promise<RefreshAnswer> {
  const repo = mainCheckout(folder)
  const before = readSummary(repo)?.round
  const started = Date.now()
  const { out, err } = await round(["--repo", folder, "--json"])
  const finished = finishedOf(out)
  const summary = summaryOf(readSummary(repo))
  const fresh = summary !== null && Date.parse(summary.at) >= started
  if (!finished) {
    const reason = reasonOf(err || out)
    // 오류를 던지고 끝난 회차는 결과를 내지 않지만 요약에는 이유를 남긴다. 요약의 이유에 이 오류가 들었으면 이 회차의 것이다
    if (fresh && summary.round !== before && summary.error?.includes(reason)) return { own: true, summary, reason: null }
    return refused(reason || "새로 고침이 결과 없이 끝났다")
  }
  // 요약을 쓰지 못한 회차와 요약 없이 물러난 회차가 있다. 그때 남아 있는 앞 요약을 이번 결과로 보이지 않는다
  if (finished.skipped === OVERLAPPED) return fresh ? { own: false, summary, reason: null } : refused("다른 새로 고침과 겹쳤는데 그 결과가 남지 않았다")
  if (finished.skipped) return refused(`${finished.skipped} 때문에 새로 고침을 시작하지 않았다`)
  const error = finished.error ?? finished.unlisted
  if (error !== undefined && (!summary?.error || summary.round === before || !summary.error.includes(error))) return refused(error || "이유를 알 수 없는 오류로 끝났다")
  if (!summary || summary.round === before) return refused("새로 고침은 끝났지만 결과 요약을 읽지 못했다")
  // 보드를 고치지 못한 것은 요약에 없다
  const failed = finished.applied?.failed?.length ?? 0
  return { own: true, summary, reason: failed ? `보드 항목 ${failed}개를 고치지 못했다` : null }
}

export async function main(argv: string[]): Promise<number> {
  let repo: string | undefined
  try {
    repo = parseArgs({ args: argv, options: { repo: { type: "string" } } }).values.repo
  } catch {
    // 아래에서 사용법을 낸다
  }
  if (!repo) {
    process.stderr.write(`${USAGE}\n`)
    return 2
  }
  process.stdout.write(`${JSON.stringify(await runRefresh(resolve(repo)))}\n`)
  return 0
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`)
    process.exitCode = 1
  }
}
