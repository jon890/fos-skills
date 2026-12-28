// codex-run.ts가 쓰고 사람이 맥에서 읽는다.

export const STORED = {
  path: "~/.cache/orch/cloud/codex-result-reasons/<저장소 해시>/<작업 번호>.log",
  summary: "Codex 중단과 결정 요청의 사유에서 환경 값과 식별자를 가린 뒤 최대 512자로 줄여 맥에만 남기고 알림과 cloud-list 는 120자까지 보인다.",
  cleanup: "새 사유를 저장할 때 저장소마다 가장 최근 사유 다섯 개를 남긴다.",
}
