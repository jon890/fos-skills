// 이어 띄우기(orch worker resume)로 계정이 바뀐 때의 기록(model-measurement 설계 「계정 기록」). 형식은 account-switches.schema.ts 가 정의한다.
import { appendFileSync } from "node:fs"
import { textOf } from "../fs.ts"
import { stateFile } from "../state-layout.ts"
import { parseAccountSwitches, type AccountSwitch } from "./account-switches.schema.ts"

const FILE = "account-switches.jsonl"

export function recordAccountSwitch(repo: string, row: AccountSwitch): void {
  stateFile(repo, FILE).write((path) => appendFileSync(path, `${JSON.stringify(row)}\n`))
}

export function accountSwitches(repo: string): AccountSwitch[] {
  return parseAccountSwitches(textOf(stateFile(repo, FILE)) ?? "")
}
