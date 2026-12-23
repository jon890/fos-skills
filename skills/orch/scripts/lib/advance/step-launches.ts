// 자동 진행 단계의 띄운 기록은 지우지 않고 한 줄씩 덧붙인다.
import { appendFileSync } from "node:fs"
import { savedText } from "../fs.ts"
import { stateFile } from "../state-layout.ts"

const launchesFile = (repo: string) => stateFile(repo, "step-launches.jsonl")

export function stepLaunches(repo: string, item: string, step: string): Array<{ dispatch: string; branch: string | null }> {
  const text = savedText(launchesFile(repo)) ?? ""
  return text.split("\n").flatMap((line) => {
    try {
      const row = JSON.parse(line)
      return row?.item === item && row.step === step && typeof row.dispatch === "string" && row.dispatch ? [{ dispatch: row.dispatch, branch: typeof row.branch === "string" ? row.branch : null }] : []
    } catch {
      return []
    }
  })
}

export function appendStepLaunch(repo: string, row: { item: string; number: number; step: string; dispatch: string; branch: string | null }): void {
  const file = launchesFile(repo)
  file.write((path) => {
    const text = savedText(file)
    const separator = text && !text.endsWith("\n") ? "\n" : ""
    appendFileSync(path, `${separator}${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`, "utf8")
  })
}
