// 머신 폴더의 session-reclaim.lock 의 형식. 쥐고 놓는 곳은 loop/steps/session-reclaim.ts 이고, 잠금 방법은 modules/file-lock.ts 의 withFileLock 이다.
// 잠그는 대상 파일은 없고 잠금 파일만 있다. 저장하는 값도 없다. 내용은 withFileLock 이 자기 잠금인지 알아보려고 쓰는 글이다.
// 대화 기록 삭제는 머신에 하나라, 이 잠금을 잡은 루프만 지운다. 기다리지 않고 한 번만 잡아 보고, 못 잡으면 그 틱은 건너뛰고 루프 로그에 한 줄만 남긴다.

export const STORED = {
  path: "~/.cache/orch/session-reclaim.lock",
  summary: "사라진 orch 워크트리의 대화 기록을 지우는 루프를 머신에 하나로 두는 잠금이다.",
  cleanup: "회수가 끝나면 지운다. 만든 지 30초가 지난 잠금은 쥔 루프가 살아 있는지 보지 않고 다음에 온 루프가 넘겨받는다.",
}
