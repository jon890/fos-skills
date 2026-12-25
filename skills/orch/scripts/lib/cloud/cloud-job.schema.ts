// 머신 폴더 cloud/jobs/<작업 id>.json 의 형식. 쓰는 곳은 start.ts, 읽는 곳은 Orca 터미널에서 도는 worker/cloud-run.ts 다.
// 지시서의 본문이 인자에 들어 있어 소유자만 읽는 권한으로 쓴다. 터미널 명령에는 이 파일의 경로만 적는다. 읽는 쪽은 칸을 확인하지 않는다

export const STORED = {
  path: "~/.cache/orch/cloud/jobs/<작업 id>.json",
  summary: "클라우드 세션을 시작하는 스크립트에 넘기는 실행 폴더, 계정 폴더, claude 인자다.",
  cleanup: "시작 스크립트가 `<작업 id>.json.taken` 으로 이름을 바꿔 읽고 바로 지운다. Orca 가 터미널을 열지 못했다고 답하면 루프가 지운다.",
}

export type CloudJob = {
  // claude 를 실행할 폴더. 시작용 저장소 복사본이다
  cwd: string
  // 클라우드용 계정의 폴더. CLAUDE_CONFIG_DIR 로 넘긴다
  configDir: string
  // claude 에 그대로 넘기는 인자. 셸을 거치지 않는다
  args: string[]
}
