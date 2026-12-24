// store/workers/resume/<옛 dispatch>/go 의 형식. 쓰는 곳은 worker/resume-worker.ts, 읽는 곳은 worker/resume-exec.ts(lib/launch/resume.ts 의 goFor) 다.
//
// 내용은 같은 폴더의 request.json 에 적은 nonce 하나다. 읽을 때 앞뒤 공백은 뺀다.
// 다른 실행의 nonce 이거나 파일이 없거나 읽지 못하면 출발 신호가 아니다.

export const STORED = {
  path: "store/workers/resume/<옛 dispatch>/go",
  summary: "코디네이터가 옛 dispatch 정리를 마친 뒤 실행기에 보내는 출발 신호다.",
  cleanup: "다음 이어 띄우기가 요청을 쓰기 전에 지운다. 폴더째 지우는 때는 `request.json` 과 같다.",
}
