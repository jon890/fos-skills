// codex-run.ts가 쓰고 사람이 맥에서 읽는다.

export const STORED = {
  path: "~/.cache/orch/cloud/codex-result-reasons/<저장소 해시>/<작업 번호>.log",
  summary: "Codex 중단과 결정 요청의 사유에서 환경 값과 식별자를 가린 뒤 최대 512자로 줄여 맥에만 남긴다.",
  cleanup: "같은 작업의 새 사유가 이전 사유를 덮어쓴다.",
}
