// store/records/remote-runs.jsonl 의 형식. 쓰는 곳은 slot/remote-run.ts 의 record 다. 사람이 읽는 기록이고 읽는 코드가 없어 읽기 함수를 두지 않는다.
// ORCH_DIR 를 보지 않는 기본 orch 루트에 쓴다.
export const STORED = {
  path: "store/records/remote-runs.jsonl",
  summary: "무거운 검사를 원격 호스트로 보낸 시도를 한 줄씩 덧붙인다.",
  cleanup: "지우지 않는다. 회사 코드가 어디로 갔는지 나중에 확인하는 근거다.",
}

export type RemoteRecord = {
  // 적은 시각(ISO 8601 UTC)
  at: string
  // 주 checkout 의 경로
  repo: string
  worktree: string
  // 저장소 설정에 적은 ssh 별칭
  host: string
  // 별칭이 가리키는 실제 호스트. `ssh -G` 의 hostname 이고 접속해서 확인하지 않는다. 읽지 못하면 별칭을 적는다
  hostname: string
  // 앞 500자만 남기고 전체 글자 수를 붙인다. 테스트 파일을 줄줄이 넘기는 검사는 한 줄이 20KB 였다
  command: string
  // passed 와 failed 는 검사 결과, unavailable 은 원격이 안 됨, mismatch 는 보내기 직전 설정이 바뀜, stopped 는 신호로 멈춤
  result: "passed" | "failed" | "unavailable" | "mismatch" | "stopped"
  // 검사의 종료 코드. passed 와 failed 에만 있다
  code?: number
  // 검사 결과를 얻지 못한 이유. 나머지 셋에만 있다
  reason?: string
}
