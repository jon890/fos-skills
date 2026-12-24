// store/records/account-switches.jsonl 의 형식. 읽고 쓰는 곳은 lib/usage/account-switches.ts 다.
export const STORED = {
  path: "store/records/account-switches.jsonl",
  summary: "이어 띄우기(`orch worker resume`)로 계정이 바뀐 때를 한 줄씩 덧붙인다.",
  cleanup: "지우지 않는다(model-measurement 스펙 DECISION7).",
}

// 이어 띄운 dispatch 는 띄우기 이력에 없다. 그래서 실측 기록은 같은 워크트리와 시각으로 이력의 dispatch 를 찾아
// 그 dispatch 의 accounts 에 옮긴다(lib/usage/routing-log.ts 의 accountsOf)
export type AccountSwitch = {
  // 바뀐 시각(ISO 8601 UTC)
  at: string
  // 이어 띄워 새로 생긴 dispatch
  dispatch: string
  // 이어 받은 옛 dispatch. 모르면 null
  from: string | null
  worktree: string
  // 바뀐 뒤의 계정
  account: string
}

// 깨진 줄과, at 이 시각이 아니거나 worktree, account 가 문자열이 아닌 줄은 알리지 않고 건너뛴다. dispatch 와 from 은 확인하지 않는다
export function parseAccountSwitches(text: string): AccountSwitch[] {
  return text.split("\n").flatMap((line) => {
    try {
      const row = JSON.parse(line)
      return row && typeof row.at === "string" && Number.isFinite(Date.parse(row.at)) && typeof row.worktree === "string" && typeof row.account === "string" ? [row as AccountSwitch] : []
    } catch {
      return []
    }
  })
}
