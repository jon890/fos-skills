// 자동 진행 단계의 띄운 기록은 지우지 않고 한 줄씩 덧붙인다. 형식은 step-launches.schema.ts 가 정의한다.
import { appendFileSync } from "node:fs"
import { savedText } from "../fs.ts"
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
  file.write((path) => {
    const text = savedText(file)
    const separator = text && !text.endsWith("\n") ? "\n" : ""
    const line: StepLaunch = { at: new Date().toISOString(), ...row }
    appendFileSync(path, `${separator}${JSON.stringify(line)}\n`, "utf8")
  })
}
