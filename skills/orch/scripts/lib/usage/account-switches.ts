// 이어 띄우기(orch worker resume)로 계정이 바뀐 때의 기록(model-measurement 설계 「계정 기록」).
// 파일 <orch 루트>/state/account-switches.jsonl, 한 줄 {at, dispatch, from, worktree, account}. 지우지 않는다(스펙 DECISION7).
//     dispatch 는 새 dispatch, from 은 이어 받은 옛 dispatch 다. 이어 띄운 dispatch 는 띄우기 이력에 없어서
//     실측 기록은 같은 워크트리와 시각으로 이력의 dispatch 에 붙인다(lib/usage/routing-log.ts 의 accountsOf).
import { appendFileSync } from "node:fs"
import { textOf } from "../fs.ts"
import { stateFile } from "../state-layout.ts"

export type AccountSwitch = { at: string; dispatch: string; from: string | null; worktree: string; account: string }
const FILE = "account-switches.jsonl"

export function recordAccountSwitch(repo: string, row: AccountSwitch): void {
  stateFile(repo, FILE).write((path) => appendFileSync(path, `${JSON.stringify(row)}\n`))
}

export function accountSwitches(repo: string): AccountSwitch[] {
  return (textOf(stateFile(repo, FILE)) ?? "").split("\n").flatMap((line) => {
    try {
      const row = JSON.parse(line)
      return row && typeof row.at === "string" && Number.isFinite(Date.parse(row.at)) && typeof row.worktree === "string" && typeof row.account === "string" ? [row as AccountSwitch] : []
    } catch {
      return []
    }
  })
}
