// worker 터미널에 뜬 선택 창의 고정본. 여러 테스트가 같은 화면으로 「보내지 않는다」 를 확인한다.

// Codex 가 사용 한도에 걸렸을 때 뜬 창. 이 화면에 재촉 메시지가 입력돼 「Limit increase requested.」 가 됐다.
// 첫 줄은 관찰 기록에 뒤가 줄임표로 남아 그대로 둔다
export const CODEX_LIMIT_REQUEST = `Request a limit increase from your owner ...
  1. Yes (y)
› 2. No (default) (n)`

// 한도와 관계없는 Codex 명령 승인 창
export const CODEX_APPROVAL = `• 브랜치를 올린다.
  Would you like to run the following command?
  $ git push -u origin HEAD
› 1. Yes, proceed (y)
  2. No, and tell Codex what to do differently (esc)`

// 한도에 걸렸다가 회복해 새 답변을 낸 화면. 지나간 한도 줄이 화면에 남아 있다
export const CODEX_RECOVERED = `■ You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits
or try again at 3:00 PM.

› 계속해

• 테스트를 고쳤다. 모두 통과한다.

› Ask Codex to do anything
  ? for shortcuts`

export const CLAUDE_RECOVERED = `❯ 시작해
  ⎿  You've hit your weekly limit · resets 9am

✻ Churned for 3s

❯ 계속해

⏺ 테스트를 고쳤다. 모두 통과한다.

✻ Churned for 12s
───────────────
❯
───────────────
  ⏵⏵ auto mode on`

// 한도에 걸리지 않은 worker 가 답변에 한도 문구를 인용한 화면
export const CODEX_LIMIT_QUOTED = `• 화면에 "You've hit your usage limit" 가 뜨면 보내지 않게 고쳤다. 확인한 문구는 이렇다.
  You've hit your weekly limit · resets 9am
  Your workspace is out of credits

› Ask Codex to do anything
  ? for shortcuts`

export const CLAUDE_LIMIT_QUOTED = `⏺ Claude usage limit reached 문구를 찾았다. 확인한 문구는 이렇다.
  You've hit your weekly limit · resets 9am
  Request a limit increase from your owner

✻ Churned for 12s
───────────────
❯
───────────────
  ⏵⏵ auto mode on`
