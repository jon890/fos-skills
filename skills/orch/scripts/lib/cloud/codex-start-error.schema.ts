// codex-run.ts 가 쓰고 사람이 로컬에서 읽는다. 코드는 이 파일을 판정에 쓰지 않는다.

export const STORED = {
  path: "~/.cache/orch/cloud/codex-start-errors/<저장소 해시>.log",
  summary: "Codex가 스레드 생성 신호 없이 끝났을 때의 짧은 stderr를 맥에만 보관한다.",
  cleanup: "저장소마다 마지막 오류 하나를 남기며 다음 시작 오류가 덮어쓴다.",
}
