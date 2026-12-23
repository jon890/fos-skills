// 클라우드 작업의 보드 항목과 이슈를 연결한다. 맥의 worker 와 달리 worker 줄은 만들지 않고 항목의 브랜치만 적는다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「보낼 본문」, 「PR 찾기와 알림」.
// 보드와 이슈를 고치지 못해도 시작을 막지 않는다. 남은 이슈 key 는 루프가 다음 틱에 다시 연결한다.
import { existsSync } from "node:fs"
import { boardPath } from "../board/board-file.ts"
import { defaultMilestones, readBoard, specTitle, taskRefOf } from "../board/board.ts"
import { writeBoard } from "../board/board-file.ts"
import { linkPreparedIssue, readIssues } from "../board/issues.ts"
import type { SpecFrontmatter } from "../spec/spec-frontmatter.ts"

function write(repo: string, op: Parameters<typeof writeBoard>[1]): void {
  const done = writeBoard(boardPath(repo), op)
  if (done.code !== 0) throw new Error(done.stderr.trim() || `보드 명령 종료 코드 ${done.code}`)
}

export function boardItemOf(repo: string, id: string | null): Record<string, unknown> | undefined {
  if (id === null || !existsSync(boardPath(repo))) return undefined
  return readBoard(boardPath(repo)).find((row) => row.id === id) as Record<string, unknown> | undefined
}

// 지시서의 보드 항목을 찾거나 만들고 브랜치를 적는다. 보드에 두지 않는 지시서이거나 보드가 없으면 null 이다.
// known 은 대기 항목이 띄울 때 찾아 둔 항목 id, name 은 띄우기의 --name 이다
export function cloudBoardItem(repo: string, input: { meta: SpecFrontmatter; text: string; branch: string; known: string | null; name: string }, log: (line: string) => void): string | null {
  const { meta, text, branch, known, name } = input
  if (meta.board.none || !existsSync(boardPath(repo))) return null
  const items = readBoard(boardPath(repo))
  const id = meta.board.id ?? known ?? name
  const item = items.find((row) => row.id === id)
  if (item) {
    // 여러 PR 을 묶은 항목일 수 있어 이미 적힌 브랜치는 바꾸지 않는다
    if (item.branch || item.status === "done") return id
    try {
      write(repo, [{ kind: "set", id, fields: { branch } }])
    } catch (error) {
      log(`CLOUD-BOARD-FAIL ${id} 브랜치를 적지 못했다: ${(error as Error).message}`)
    }
    return id
  }
  const seed = defaultMilestones(repo)
  const title = specTitle(text, { items, explicit: meta.board.id, task: taskRefOf(repo, text).task, id })
  write(repo, [
    {
      kind: "set",
      id,
      status: "doing",
      createOnly: true,
      fields: { title, branch, ...(seed?.stages ? { stages: seed.stages } : {}) },
      ...(seed ? { detail: [...seed.details] } : {}),
    },
  ])
  return id
}

// 본문에 넣을 이슈 주소. 기다리는 동안 루프나 사람이 바꿀 수 있어 보드의 이슈를 먼저 쓰고, 없으면 이슈 기록, 띄울 때 저장한 주소 차례다
export function cloudIssue(repo: string, item: string | null, saved: { key: string | null; issue: string | null }): string | null {
  const own = boardItemOf(repo, item)?.issue
  if (typeof own === "string" && own) return own
  const known = readIssues(repo).items
  return (saved.key && known[saved.key]?.issue) || (item && known[item]?.issue) || saved.issue
}

// 준비한 이슈를 보드 항목에 연결한다. 더 할 일이 남았으면 false 다
export async function linkCloudIssue(repo: string, item: string | null, key: string | null, log: (line: string) => void): Promise<boolean> {
  if (!key || !item) return true
  for (const line of await linkPreparedIssue(repo, item, key)) log(line)
  if (boardItemOf(repo, item)?.issue) return true
  return !readIssues(repo).items[key]?.issue
}

// PR 번호와 실제 브랜치를 보드 항목에 적는다. 이미 다른 PR 을 묶은 항목은 바꾸지 않는다. 할 일이 없거나 적었으면 true 다
export function linkCloudPr(repo: string, item: string | null, pr: { number: number; branch: string; before: string }): boolean {
  const row = boardItemOf(repo, item)
  if (!row || row.status === "done" || row.pr) return true
  write(repo, [{ kind: "set", id: String(row.id), fields: { pr: String(pr.number), ...(!row.branch || row.branch === pr.before ? { branch: pr.branch } : {}) } }])
  return true
}
