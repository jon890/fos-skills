// 이어 띄우기(orch worker resume)로 계정이 바뀐 때의 기록(model-measurement 설계 「계정 기록」). 형식은 account-switches.schema.ts 가 정의한다.
import { appendFileSync, readFileSync } from "node:fs"
import { textOf } from "../fs.ts"
import { stateFile } from "../state-layout.ts"
import { parseAccountSwitches, type AccountSwitch } from "./account-switches.schema.ts"

const FILE = "account-switches.jsonl"

export function recordAccountSwitch(repo: string, row: AccountSwitch): void {
  stateFile(repo, FILE).write((path) => {
    let saved = Buffer.alloc(0)
    try {
      saved = readFileSync(path)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
    }
    // 앞 쓰기가 줄 중간에서 끊겼으면 줄을 바꿔, 깨진 줄에 붙어 함께 버려지지 않게 한다
    appendFileSync(path, `${saved.length && saved.at(-1) !== 10 ? "\n" : ""}${JSON.stringify(row)}\n`)
  })
}

export function accountSwitches(repo: string): AccountSwitch[] {
  return parseAccountSwitches(textOf(stateFile(repo, FILE)) ?? "")
}
