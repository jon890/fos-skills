import { CLOUD_STATES, HANDLED, PR_GROUPS, prGroup, sortPullRequests } from "../pulls.ts"
import type { boardCards } from "./index.ts"

// 공통 대기 원인은 진행 항목에도 생긴다. 이력과 결정은 별도 자료만 있어도 열 수 있다.
// 결정 원문을 아직 모르면 null로 저장 카드를 사용한다. 조회에 성공한 빈 배열은 빈 구역이다.
export function cardSections<T extends { id: string }>(cards: ReturnType<typeof boardCards>, decisions: readonly T[] | null, history: number) {
  const { doing, wait, decide, done, visible, causes } = cards
  const originals = decisions && [...new Map(decisions.map((row) => [row.id, row])).values()]
  return {
    doing,
    wait: { count: wait.length + causes.length, causes: visible.wait ? causes : [], rows: visible.wait ? wait : [] },
    decide: { count: originals?.length ?? decide.length, rows: visible.decide && !originals ? decide : [], originals: visible.decide ? (originals ?? []) : [] },
    done: { count: done.length + history, rows: visible.done ? done : [], showHistory: visible.done && history > 0 },
  }
}

type Pull = { number: number; author?: string }
export type Status = { rank: number; color: string; label: string; fix?: string; stopped?: boolean }

// 읽어 온 목록의 소계다. 전체 조회 한도와 출처 오류는 호출자가 따로 표시한다.
export function pullSection<T extends Pull>(pulls: readonly T[], statusOf: (pr: T) => Status, selectedAuthor: string, expanded: boolean) {
  const author = pulls.some((pr) => pr.author === selectedAuthor) ? selectedAuthor : ""
  const statuses = new Map(pulls.map((pr) => [pr, statusOf(pr)]))
  const all: T[] = sortPullRequests(pulls, (pr: T) => statuses.get(pr)!)
  const filtered = all.filter((pr) => !author || pr.author === author)
  const groups = new Map<string, number>()
  const rest = new Map<string, number>()
  const compact: T[] = []
  for (const pr of filtered) {
    const group = prGroup(pr, statuses.get(pr)!)
    groups.set(group, (groups.get(group) ?? 0) + 1)
    if ((group === "merge" || group === "merging") && compact.length < 30) compact.push(pr)
    else rest.set(group, (rest.get(group) ?? 0) + 1)
  }
  return { author, filtered, all, statuses, groups, rest, total: filtered.length, hidden: filtered.length - compact.length, rows: expanded ? filtered : compact }
}

export function pullCounts(groups: Map<string, number>) {
  return Object.entries({ ...PR_GROUPS, other: "기타" }).flatMap(([key, label]) => (groups.has(key) ? [label + " " + groups.get(key)] : []))
}

export function cloudCounts(clouds: { sessions: { state: string }[]; waits: unknown[] }, handled: number) {
  const counts: [string, number][] = [
    ["도는 중", clouds.sessions.filter((row) => CLOUD_STATES[row.state]).length],
    ["대기", clouds.waits.length],
    [HANDLED, handled],
  ]
  return counts.flatMap(([label, count]) => (count > 0 ? [label + " " + count] : []))
}

export function progressTotals(progress: (string | undefined)[]) {
  let done = 0,
    total = 0,
    missing = 0
  for (const value of progress) {
    const match = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(value || "")
    if (!match) missing++
    else {
      done += Number(match[1])
      total += Number(match[2])
    }
  }
  return { done, total, missing }
}
