// 자동 진행 단계의 띄운 기록은 지우지 않고 한 줄씩 덧붙인다. 형식은 step-launches.schema.ts 가 정의한다.
import { appendFileSync } from "node:fs"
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

function appendLaunchRows(path: string, text: string, rows: Omit<StepLaunch, "at">[]): void {
  if (!rows.length) return
  const separator = text && !text.endsWith("\n") ? "\n" : ""
  const at = new Date().toISOString()
  appendFileSync(path, separator + rows.map((row) => JSON.stringify({ at, ...row }) + "\n").join(""), "utf8")
}

export function copyStepLaunches(repo: string, changes: { item: string; number: number; was: string; now: string; occupied: boolean }[]): void {
  if (!changes.length) return
  const file = launchesFile(repo)
  if (savedText(file) === null) return
  withStateLock(file, (path) => {
    const text = savedText(file) ?? ""
    const launches = text
      .split("\n")
      .map(parseStepLaunch)
      .filter((row) => row !== null)
    const rows: Omit<StepLaunch, "at">[] = []
    for (const { item, number, was, now, occupied } of changes) {
      const source = launches.filter((row) => row.item === item && row.step === was)
      const target = launches.filter((row) => row.item === item && row.step === now)
      const different = target.some((row) => !source.some((old) => row.dispatch === old.dispatch && row.branch === old.branch))
      if (different || (occupied && source.length)) throw new Error(`${item} ${number}번에 다른 단계의 띄운 기록이 섞일 수 있어 정리하지 않았다`)
      for (const { dispatch, branch } of source) {
        if (target.some((row) => row.dispatch === dispatch && row.branch === branch)) continue
        if (rows.some((row) => row.item === item && row.step === now && row.dispatch === dispatch && row.branch === branch)) continue
        rows.push({ item, number, step: now, dispatch, branch })
      }
    }
    appendLaunchRows(path, text, rows)
  })
}
