// 배포 뒤 할 일 목록의 값을 정한다. 파일 읽기와 쓰기, 보드 반영, 알림은 lib/advance/followups.ts 가 맡는다.
//
// 항목 하나는 기능 PR 하나의 「후속 검증: 대기 | <글>」 이다. 마무리(queue/finish-pr.ts)가 PR 정리를 끝낸 뒤 이 목록으로 옮기고,
// 상주 루프(loop/steps/followups.ts)가 배포를 확인하면 코디네이터에게 한 번 묶어 알리고, 코디네이터가 `orch followup done <PR>` 로 끝낸다.
import { DONE_KEEP_DAYS, type Followup, type FollowupDeploy } from "./followups.schema.ts"
import { stepChecksOf } from "./step-check.ts"

export type { Followup } from "./followups.schema.ts"

export type Upsert = { items: Followup[]; result: "added" | "updated" | "done" }

// 마무리가 옮긴 항목을 더한다. 같은 PR 이 이미 끝났으면 그대로 두고 done 이다.
// 끝나지 않은 같은 PR 은 글과 배포 결과만 새로 쓰고 알림 기록은 지킨다. 같은 PR 의 마무리를 다시 돌려도 알림이 되풀이되지 않는다
export type Entry = Omit<Followup, "added_at" | "notified_at" | "done_at" | "note" | "finish_args" | "pid_file"> & { finish_args?: string[]; pid_file?: string | null }

export function upsertFollowup(items: Followup[], entry: Entry, at: string): Upsert {
  const found = items.find((item) => item.pr === entry.pr)
  if (found?.done_at) return { items, result: "done" }
  if (found) {
    return {
      items: items.map((item) =>
        item.pr === entry.pr
          ? { ...item, ...entry, finish_args: entry.finish_args ?? item.finish_args, pid_file: entry.pid_file ?? item.pid_file, deploy: deployedValue(item.deploy) ? item.deploy : entry.deploy }
          : item,
      ),
      result: "updated",
    }
  }
  return { items: [...items, { ...entry, finish_args: entry.finish_args ?? [], pid_file: entry.pid_file ?? null, added_at: at, notified_at: null, done_at: null, note: null }], result: "added" }
}

// 배포를 확인한 값인가. 배포 설정이 없으면(none) 머지 즉시 확인한 것으로 본다
export function deployedValue(deploy: FollowupDeploy): boolean {
  return deploy === "success" || deploy === "none"
}

export function openFollowups(items: Followup[]): Followup[] {
  return items.filter((item) => !item.done_at)
}

// 배포를 확인했고 아직 알리지 않은 항목. checked(checkedFollowups 의 `<보드 항목>#<PR>`)에 든 할 일은 배포 뒤 확인이 붙은 미러 줄이라
// 확인이 끝낼 때까지 알리지 않는다(스펙 DECISION18). 같은 보드를 나눠 쓰는 다른 저장소의 같은 PR 번호와 섞이지 않게 보드 항목까지 맞춘다
export function dueFollowups(items: Followup[], checked: ReadonlySet<string> = new Set()): Followup[] {
  return openFollowups(items).filter((item) => deployedValue(item.deploy) && !item.notified_at && !(item.board_item && checked.has(followupKey(item.board_item, item.pr))))
}

export const followupKey = (boardItem: string, pr: number): string => `${boardItem}#${pr}`

// 보드 미러 줄(lib/advance/followups.ts 의 mirrorStep)의 PR. `N. [wait] 배포 뒤 확인 (PR 123) · …` 꼴이다
const FOLLOWUP_STEP = /^\s*\d+[.)]?\s+(?:\[[a-z]+(?::[^\]]*)?\]\s+)?배포 뒤 확인 \(PR (\d+)\) · /

export function followupStepPr(text: string): number | null {
  const match = FOLLOWUP_STEP.exec(text)
  return match ? Number(match[1]) : null
}

// board.json 의 줄 값(문자열 또는 { text, done })을 앞 표시를 뗀 글과 끝냄으로 읽는다
function boardLines(value: unknown): { text: string; done: boolean }[] {
  const lines = Array.isArray(value) ? value : typeof value === "string" ? value.split("\n") : []
  return lines.flatMap((line) => {
    if (line !== null && typeof line === "object" && typeof (line as { text?: unknown }).text === "string")
      return [{ text: String((line as { text: string }).text).replace(/^\s*(✓|\[[xX ]\]|▶|◇)\s*/, ""), done: (line as { done?: unknown }).done === true }]
    if (typeof line !== "string") return []
    const mark = /^\s*(✓|\[[xX ]\]|▶|◇)\s*/.exec(line)
    return [{ text: line.replace(/^\s*(✓|\[[xX ]\]|▶|◇)\s*/, ""), done: Boolean(mark && ["✓", "[x]", "[X]"].includes(mark[1])) }]
  })
}

// 배포 뒤 확인이 붙은 열린 미러 줄의 `<보드 항목>#<PR>`(followupKey). 보드 항목은 board.json 의 값 그대로 받는다.
// ignored 는 그 항목에서 제외한 PR 이다. 제외한 PR 을 기다리는 확인은 루프가 돌리지 않으므로 세지 않는다
export function checkedFollowups(items: Record<string, unknown>[], ignored: (item: Record<string, unknown>) => ReadonlySet<string> = () => new Set()): Set<string> {
  const prs = new Set<string>()
  for (const item of items) {
    if (item.status === "done") continue
    const defs = stepChecksOf(item)
    if (!defs.length) continue
    const skip = ignored(item)
    const checks = new Set(defs.filter((one) => !skip.has(one.pr)).map((one) => one.step))
    // core 는 보드 모듈을 읽지 않아 details 와 next 를 모두 본다. 번호와 미러 글이 함께 맞아야 하므로 다른 줄을 잘못 잡지 않는다
    for (const line of [item.details, item.next].flatMap(boardLines)) {
      const number = /^\s*(\d+)[.)]?\s/.exec(line.text)?.[1]
      const pr = followupStepPr(line.text)
      if (!line.done && number !== undefined && checks.has(Number(number)) && pr !== null) prs.add(followupKey(String(item.id), pr))
    }
  }
  return prs
}

// 배포를 아직 확인하지 못한 항목. 루프가 배포 설정이 있을 때 다시 확인한다
export function undeployedFollowups(items: Followup[]): Followup[] {
  return openFollowups(items).filter((item) => !deployedValue(item.deploy))
}

export function markDeployed(items: Followup[], prs: number[]): Followup[] {
  return items.map((item) => (prs.includes(item.pr) ? { ...item, deploy: "success" as const } : item))
}

export function markNotified(items: Followup[], prs: number[], at: string): Followup[] {
  return items.map((item) => (prs.includes(item.pr) && !item.notified_at ? { ...item, notified_at: at } : item))
}

export type Done = { items: Followup[]; result: "done" | "already" | "missing" }

export function markDone(items: Followup[], pr: number, at: string, note: string | null): Done {
  const found = items.find((item) => item.pr === pr)
  if (!found) return { items, result: "missing" }
  if (found.done_at) return { items, result: "already" }
  return { items: items.map((item) => (item.pr === pr ? { ...item, done_at: at, note } : item)), result: "done" }
}

// 끝난 지 DONE_KEEP_DAYS 가 지난 항목을 뺀다. now 는 밀리초다
export function pruneFollowups(items: Followup[], now: number): Followup[] {
  const limit = DONE_KEEP_DAYS * 24 * 60 * 60 * 1000
  return items.filter((item) => !item.done_at || !(now - Date.parse(item.done_at) > limit))
}

const flat = (text: string, max = 120): string => {
  const one = text.replace(/\s+/g, " ").trim()
  const chars = [...one]
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : one
}

// 루프가 코디네이터에게 한 번 보내는 묶은 알림. 항목마다 한 줄이다
export function noticeText(items: Followup[]): string {
  const lines = items.map((item) => `- #${item.pr} ${flat(item.title, 60)}${item.deploy === "none" ? "(머지됨, 배포는 확인하지 않음: 배포 설정 없음)" : ""}: ${flat(item.text)}`)
  const unchecked = items.filter((item) => item.deploy === "none").length
  const head =
    unchecked === 0
      ? `배포 뒤 할 일 ${items.length}건이 배포까지 끝났다.`
      : unchecked === items.length
        ? `배포 뒤 할 일 ${items.length}건이 머지됐다. 배포 설정이 없어 배포는 확인하지 않았다.`
        : `배포 뒤 할 일 ${items.length}건이 머지됐다. ${items.length - unchecked}건은 배포까지 끝났고 ${unchecked}건은 배포 설정이 없어 배포를 확인하지 않았다.`
  return [`${head} 확인한 뒤 PR 마다 orch followup done <PR> 로 끝내면 업무 완료와 보드 done 이 이어서 돈다.`, ...lines].join("\n")
}

// orch status 와 orch followup list 의 한 줄
export function followupLine(item: Followup): string {
  const state = item.done_at ? "끝남" : !deployedValue(item.deploy) ? `배포 확인 전(${item.deploy})` : item.notified_at ? "알림 보냄" : "배포 확인"
  return `FOLLOWUP #${item.pr} ${state} ${flat(item.text)}`
}

export const boardItemId = (pr: number): string => `followup-${pr}`
export const boardTitle = (item: Followup): string => flat(`배포 뒤 확인 #${item.pr} ${item.title}`, 80)
