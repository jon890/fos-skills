// 보드의 기능 항목에 GitHub 이슈를 만들거나 이미 있는 이슈를 붙인다. 동작과 출력 줄은 lib/board/issues.ts 머리 주석과
// docs/features/orch/issue-tracking/design.md 의 "명령과 출력" 이 소유한다.
//
// 사용법:
//     board-issue.ts <항목> [--attach <번호 또는 주소>] [--repo DIR]
//
//     <항목>           이슈가 없으면 만들고 맡는다. 보드에 기록이 없는 이슈가 있으면 만들지 않고 그 이슈를 붙인다(--attach 와 같다). 건너뜀 기록과 설정을 켤 때의 기존 항목 목록을 보지 않고 다시 판단한다.
//                      이미 이슈가 있고 Project 넣기가 실패했으면 다시 넣는다. 이미 연결돼 있으면 ISSUE-LINKED <항목> <주소> 를 낸다
//     --attach <값>    이미 있는 이슈를 붙인다. 번호만 쓰면 기능 폴더 저장소의 이슈다. issues.enabled 는 보지 않는다
//
// 종료 코드: 0 성공, 1 거절, 건너뜀, GitHub 나 보드 오류, 2 사용법 오류

import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { boardPath } from "../lib/board/board-file.ts"
import { readBoard } from "../lib/board/board.ts"
import { attachIssue, ensureIssue, featureRepoOf, issueCreationBlockedByStatus, issuesConfig, readIssues } from "../lib/board/issues.ts"
import { boardRepo, guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { boardHelp } from "../lib/help/board.ts"

const USAGE = "사용법: board-issue.ts <항목> [--attach <번호 또는 주소>] [--repo DIR]"

export async function main(argv: string[]): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { ...MAIN_GUARD_OPTIONS, repo: { type: "string" }, attach: { type: "string" }, help: { type: "boolean", short: "h" } } })
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n${USAGE}\n`)
    return 2
  }
  const { values, positionals } = parsed
  if (values.help) {
    process.stdout.write(`${boardHelp("issue", [])}\n`)
    return 0
  }
  const [id] = positionals
  if (!id || positionals.length > 1 || values.attach === "") {
    process.stderr.write(`${USAGE}\n`)
    return 2
  }
  const repo = resolve(values.repo ?? ".")
  const board = boardPath(repo)
  const guard = guardWrite(boardRepo(repo, board), "board issue", values["not-main"])
  if (guard.code !== 0) return guard.code
  try {
    const item = readBoard(board).find((row) => row.id === id) as Record<string, unknown> | undefined
    if (!item) {
      process.stdout.write(`ISSUE-SKIP ${id}: 보드에 항목이 없다\n`)
      return 1
    }
    const featureRepo = featureRepoOf(repo, item)
    const folder = typeof item.feature === "string" ? item.feature : undefined
    // 보드에 이미 이슈가 있으면(인계로 받은 항목 등) 새로 만들지 않고 그 이슈를 검증해 기록에 붙인다
    const recorded = readIssues(repo).items[id]
    // 기록이 없거나 다른 이슈이거나 연결되지 않은 기록이면 붙이기 검증(같은 저장소, 소유자, 열린 이슈, 맡음)을 거친다
    const existing = typeof item.issue === "string" && item.issue && (recorded?.issue !== item.issue || recorded.state !== "linked") ? item.issue : undefined
    if (values.attach !== undefined || existing) {
      const done = await attachIssue(repo, { item: id, featureRepo, ref: values.attach ?? existing!, folder })
      for (const line of done.lines) process.stdout.write(line + "\n")
      return done.ok ? 0 : 1
    }
    if (issueCreationBlockedByStatus(item.status)) {
      process.stdout.write(`ISSUE-SKIP ${id}: 항목 상태가 ${item.status} 이면 새 이슈를 만들지 않는다\n`)
      return 1
    }
    if (!folder && issuesConfig(featureRepo).scope !== "all") {
      process.stdout.write(`ISSUE-SKIP ${id}: 기능 항목이 아니다(기능 폴더 칸이 없다). orch board set ${id} --feature <폴더> 로 채운다. 이미 있는 이슈는 --attach 로 붙인다\n`)
      return 1
    }
    const done = await ensureIssue(repo, { item: id, featureRepo, folder, force: true })
    for (const line of done.lines) process.stdout.write(line + "\n")
    if (done.ok && done.lines.length === 0 && done.issue) process.stdout.write(`ISSUE-LINKED ${id} ${done.issue}\n`)
    return done.ok ? 0 : 1
  } catch (e) {
    process.stdout.write(`ISSUE-ERROR ${id}: ${(e as Error).message}\n`)
    return 1
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
