// 머신 폴더 send-hook-cache.json 의 형식. 읽고 쓰는 곳은 worker 터미널에 직접 보내는 명령을 막는 훅 hooks/block-worker-terminal-send.ts 다. 읽기 함수도 그 훅에 있다.
// 터미널 handle 에서 worker 가 아니라고 정한 시각(epoch ms)으로 가는 JSON 객체다. 읽을 때 유한한 수가 아닌 값은 뺀다.
// 기한(환경 변수 ORCH_SEND_HOOK_CACHE_SEC, 기본 600초) 안에는 그 터미널의 남은 조회를 건너뛴다. 읽지 못하면 기억 없이 판정한다

export const STORED = {
  path: "~/.cache/orch/send-hook-cache.json",
  summary: "worker 터미널 send 훅이 worker 가 아니라고 정한 에이전트 터미널과 그 시각이다.",
  cleanup: "쓸 때마다 기한(`ORCH_SEND_HOOK_CACHE_SEC`, 기본 600초)이 지난 항목을 지운다.",
}
