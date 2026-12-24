// 머신 폴더 worker-terminals/<해시>.claim 의 형식. 목록을 만드는 세션이 지은 UUID 한 줄이다. 파일 이름의 해시는 같은 폴더의 목록과 같다(worker-terminals.schema.ts).
// 쓰는 곳은 lib/board-queries/board-worker-terminal.ts 의 claim, release 다. 파일의 고친 시각에서 CLAIM_MS(60초)가 지났으면 만들던 세션이 죽은 것으로 본다

export const STORED = {
  path: "~/.cache/orch/worker-terminals/<해시>.claim",
  summary: "worker 터미널 목록을 지금 만들고 있는 세션의 표시다.",
  cleanup: "만든 세션이 자기가 적은 값일 때만 지운다. 60초가 지난 표시는 다음 세션이 지우고 가져간다.",
}
