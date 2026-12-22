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
