// 자동 진행 단계의 띄운 기록. 형식은 step-launches.schema.ts 가 정의한다.
import { appendFileSync } from "node:fs"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { savedText, withStateLock } from "../fs.ts"
import { stateFile } from "../state-layout.ts"
import { parseStepLaunch, type StepLaunch } from "./step-launches.schema.ts"

const launchesFile = (repo: string) => stateFile(repo, "step-launches.jsonl")

export function stepLaunches(repo: string, item: string, step: string): Array<Pick<StepLaunch, "dispatch" | "branch">> {
  const text = savedText(launchesFile(repo)) ?? ""
  return text.split("\n").flatMap((line) => {
    const row = parseStepLaunch(line)
    return row?.item === item && row.step === step ? [{ dispatch: row.dispatch, branch: row.branch }] : []
  })
}

export function appendStepLaunch(repo: string, row: Omit<StepLaunch, "at">): void {
  const file = launchesFile(repo)
  withStateLock(file, (path) => {
    appendLaunchRows(path, savedText(file) ?? "", [row])
  })
}

function launchLines(text: string, rows: Omit<StepLaunch, "at">[]): string {
  if (!rows.length) return ""
  const separator = text && !text.endsWith("\n") ? "\n" : ""
  const at = new Date().toISOString()
  return separator + rows.map((row) => JSON.stringify({ at, ...row }) + "\n").join("")
}

function appendLaunchRows(path: string, text: string, rows: Omit<StepLaunch, "at">[]): void {
  if (rows.length) appendFileSync(path, launchLines(text, rows), "utf8")
}

export function copyStepLaunches(repo: string, changes: { item: string; number: number; was: string; now: string; occupied: boolean }[]): (() => void) | undefined {
  if (!changes.length) return
  const file = launchesFile(repo)
  if (savedText(file) === null) return
  return withStateLock(file, (path, lock) => {
    const text = savedText(file) ?? ""
    const lines = text.split("\n").map((line) => ({ line, launch: parseStepLaunch(line) }))
    const launches = lines.flatMap(({ launch }) => (launch ? [launch] : []))
    const reused = new Map<string, Set<string>>()
    const rows: Omit<StepLaunch, "at">[] = []
    for (const { item, number, was, now, occupied } of changes) {
      const source = launches.filter((row) => row.item === item && row.step === was)
      // 그 이름을 쓰던 줄도 함께 이동하면 그 기록은 원래 글에서 한 번만 읽는다.
      // 비워진 이름에는 새로 그 번호를 받는 줄의 기록만 남긴다.
      const moving = changes.some((row) => row.item === item && row.was === now)
      if (moving) {
        const keys = reused.get(item) ?? new Set<string>()
        keys.add(now)
        reused.set(item, keys)
      }
      const target = moving ? [] : launches.filter((row) => row.item === item && row.step === now)
      const different = target.some((row) => !source.some((old) => row.dispatch === old.dispatch && row.branch === old.branch))
      if (different || (!moving && occupied && source.length)) throw new Error(`${item} ${number}번에 다른 단계의 띄운 기록이 섞일 수 있어 정리하지 않았다`)
      for (const { dispatch, branch } of source) {
        if (target.some((row) => row.dispatch === dispatch && row.branch === branch)) continue
        if (rows.some((row) => row.item === item && row.step === now && row.dispatch === dispatch && row.branch === branch)) continue
        rows.push({ item, number, step: now, dispatch, branch })
      }
    }
    if (!reused.size) {
      appendLaunchRows(path, text, rows)
      return
    }
    const kept = lines
      .filter(({ launch }) => !launch || !reused.get(launch.item)?.has(launch.step))
      .map(({ line }) => line)
      .join("\n")
    const next = kept + launchLines(kept, rows)
    if (next === text) return
    if (!writeFileAtomic(path, next, { beforeRename: () => lock.held() })) throw new Error("띄운 기록의 잠금을 잃었다")
    return () =>
      withStateLock(file, (currentPath, currentLock) => {
        const current = savedText(file) ?? ""
        if (!current.startsWith(next)) throw new Error("다른 작업이 띄운 기록을 바꿔 보드 교체 전 기록으로 돌리지 못했다")
        const added = current.slice(next.length)
        const restored = text + (added && text && !text.endsWith("\n") ? "\n" : "") + added
        if (!writeFileAtomic(currentPath, restored, { beforeRename: () => currentLock.held() })) throw new Error("띄운 기록의 잠금을 잃어 보드 교체 전 기록으로 돌리지 못했다")
      })
  })
}
