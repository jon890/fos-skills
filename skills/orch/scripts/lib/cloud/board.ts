// 클라우드 작업의 보드 항목과 이슈를 연결한다. 맥의 worker 와 달리 worker 줄은 만들지 않고 항목의 브랜치만 적는다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「보낼 본문」, 「PR 찾기와 알림」.
// 보드와 이슈를 고치지 못해도 시작을 막지 않는다. 남은 이슈 key 는 루프가 다음 틱에 다시 연결한다.
import { existsSync, readFileSync } from "node:fs"
import { boardPath } from "../board/board-file.ts"
import { defaultMilestones, defaultSteps, needsReopen, newBoardItemId, readBoard, reopened, specTitle, taskRefOf } from "../board/board.ts"
import { writeBoard } from "../board/board-file.ts"
import { linkPreparedIssue, readIssues } from "../board/issues.ts"
import { itemById, reflectedPrs } from "../../core/board.ts"
import { specSteps } from "../../core/milestones.ts"
import { optionValue } from "../args.ts"
import { readSpecFrontmatter, type SpecFrontmatter } from "../spec/spec-frontmatter.ts"
import { cloudRecords, updateCloudRecord, type CloudRecord } from "./records.ts"

function write(repo: string, op: Parameters<typeof writeBoard>[1]): void {
  const done = writeBoard(boardPath(repo), op)
  if (done.code !== 0) throw new Error(done.stderr.trim() || `보드 명령 종료 코드 ${done.code}`)
}

export function boardItemOf(repo: string, id: string | null): Record<string, unknown> | undefined {
  if (id === null || !existsSync(boardPath(repo))) return undefined
  return itemById(readBoard(boardPath(repo)), id) as Record<string, unknown> | undefined
}

// 새 항목을 적은 지시서의 이름과 겹치는 다른 일의 보드 항목 id. 겹친 항목에 적으면 그 항목의 이슈, 맡음, 인계와 섞인다.
// 지시서와 브랜치가 같거나, 같은 브랜치의 지시서로 클라우드에서 돌았던 항목이면 같은 일이다. 뒤의 항목은 PR 을 찾으면서 브랜치가 실제 이름으로 바뀌었을 수 있다.
// 지금 시작하는 작업의 기록은 아직 터미널을 열지 않아(launchedAt 이 null) 근거로 쓰지 않는다
export function takenItem(repo: string, meta: SpecFrontmatter, name: string): string | null {
  if (!meta.board.new || !existsSync(boardPath(repo))) return null
  const id = newBoardItemId(repo, name, name)
  const item = readBoard(boardPath(repo)).find((row) => row.id === id)
  if (!item || item.branch === meta.branch || cloudRecords(repo).some((row) => row.launchedAt !== null && row.item === id && row.specBranch === meta.branch)) return null
  return String(id)
}

// 지시서의 보드 항목을 찾거나 만들고 브랜치를 적는다. 보드에 두지 않는 지시서이거나 보드가 없으면 null 이다.
// known 은 대기 항목이 띄울 때 찾아 둔 항목 id, name 은 띄우기의 --name 이다. 인계와 맡음 확인은 새 항목 지시서에서도 known 을 본다
export function cloudBoardItem(repo: string, input: { meta: SpecFrontmatter; text: string; branch: string; known: string | null; name: string }, log: (line: string) => void): string | null {
  const { meta, text, branch, known, name } = input
  if (meta.board.none || !existsSync(boardPath(repo))) return null
  // 시작 전 확인 뒤에 같은 이름의 다른 항목이 생겼을 수 있다
  const taken = takenItem(repo, meta, name)
  if (taken) throw new Error(`새 항목의 이름이 이미 있는 보드 항목 ${taken} 와 겹친다`)
  const items = readBoard(boardPath(repo))
  // 새 항목을 적은 지시서는 맥의 보드 등록과 같은 규칙(같은 이름의 워크트리, 띄우기의 이름)으로 찾는다. known 은 업무나 브랜치가 같은 다른 일이고, 흡수된 옛 id 도 다른 일이다
  const fresh = meta.board.new === true
  const asked = fresh ? (newBoardItemId(repo, name, name) ?? name) : (meta.board.id ?? known ?? name)
  // 기다리는 동안 다른 항목에 합쳐졌으면 흡수한 항목에 적는다
  const item = fresh ? items.find((row) => row.id === asked) : itemById(items, asked)
  const id = String(item?.id ?? asked)
  if (item && needsReopen(item, fresh || meta.board.id !== undefined, branch)) {
    const { fields, detail } = reopened(item, specSteps(text) ?? defaultSteps(repo))
    write(repo, [{ kind: "set", id, status: "doing", fields: { ...fields, branch }, detail }])
    return id
  }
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
  // 보드 동기화가 먼저 찾아 머지까지 반영한 PR 이나 되돌린 PR 을 다시 적으면 다음 PR 의 칸을 차지한다
  if (!row || row.status === "done" || row.pr || reflectedPrs(row).has(String(pr.number))) return true
  write(repo, [{ kind: "set", id: String(row.id), fields: { pr: String(pr.number), ...(!row.branch || row.branch === pr.before ? { branch: pr.branch } : {}) } }])
  return true
}

// 시작할 때 끝내지 못한 보드 일을 이어서 한다. 항목 만들기, 이슈 연결, PR 번호 적기 차례다. 끝난 것만 기록에 적고, 못 한 것은 다음 틱에 다시 한다
export async function settleCloudBoard(repo: string, row: CloudRecord, log: (line: string) => void): Promise<void> {
  let { item } = row
  if (row.itemPending) {
    const text = readFileSync(row.spec, "utf8")
    const spec = readSpecFrontmatter(text)
    if (spec.format !== "frontmatter") throw new Error(`지시서를 읽지 못해 보드 항목을 만들지 못했다: ${row.spec}`)
    item = cloudBoardItem(repo, { meta: spec.meta, text, branch: row.specBranch, known: row.row.item ?? null, name: optionValue(row.row.args, "--name") ?? row.id }, log)
    updateCloudRecord(repo, row.id, (entry) => {
      entry.item = item
      entry.itemPending = false
    })
  }
  if (row.issueKey !== null && (await linkCloudIssue(repo, item, row.issueKey, log))) updateCloudRecord(repo, row.id, (entry) => void (entry.issueKey = null))
  if (row.pr !== null && !row.prOnBoard && linkCloudPr(repo, item, { number: row.pr, branch: row.branch, before: row.specBranch })) {
    updateCloudRecord(repo, row.id, (entry) => void (entry.prOnBoard = true))
  }
}
