// 머신 폴더 github/budget-headers.json 의 형식. 모양과 읽기 함수, 쓰는 곳은 budget.json 과 같다(gh-budget.schema.ts).
// `gh api rate_limit` 이 실제 사용량보다 많이 남았다고 답할 때가 있어 실제 조회(`api -i`)의 X-RateLimit-* 헤더를 따로 적는다. 둘 가운데 남은 수가 적은 쪽을 믿는다.
// 이 조회는 한도를 1 쓰므로 5분(HEADER_SHARE_MS) 동안 나눠 쓴다

export const STORED = {
  path: "~/.cache/orch/github/budget-headers.json",
  summary: "실제 조회의 응답 헤더로 읽은 남은 GitHub 한도를 이 머신의 orch 프로세스가 5분 동안 나눠 쓰게 한다.",
  cleanup: "새 기록을 적을 때 5분이 지난 항목을 뺀다. 지워도 된다.",
}
