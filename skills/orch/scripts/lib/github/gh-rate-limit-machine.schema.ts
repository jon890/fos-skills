// 머신 폴더 github/rate-limit.json 의 형식. 읽고 쓰는 곳은 lib/github/gh-rate-limit.ts 의 readMarks, recordMark 이고, 부르는 곳은 gh-budget.ts 다.
// 모양과 읽기 함수는 저장소의 표시와 같다(gh-rate-limit.schema.ts 의 RateLimitMark, parseMarks). 이 파일에는 machineAccount 칸이 없다.
// account 는 인증 환경 변수와 gh 로그인 파일의 위치, 고친 시각의 해시 앞 16자(gh-rate-limit.ts 의 machineAccountKey)다. 토큰과 로그인 이름은 적지 않는다.
// 임시 파일을 쓴 뒤 이름을 바꾼다

export const STORED = {
  path: "~/.cache/orch/github/rate-limit.json",
  summary: "GitHub API 한도 초과를 적어, 풀릴 때까지 이 머신의 모든 저장소에서 같은 인증 주체, 호스트, 자원의 gh 호출을 건너뛰게 한다.",
  cleanup: "새 표시를 적을 때 지난 항목을 뺀다. 지워도 된다. 지우면 다음 한도 초과가 다시 적는다.",
}
