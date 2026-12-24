// store/workers/resume/<옛 dispatch>/launch.sh 의 형식. 쓰는 곳은 worker/resume-exec.ts(lib/launch/resume.ts 의 writeLaunch) 이고, 새 터미널의 셸이 source 한다.
//
// 내용은 `exec '<에이전트>' '<인자>' ...` 한 줄이다. 낱말마다 작은따옴표로 감싼다. 셸이 이 줄을 exec 해 에이전트가 터미널의 직접 프로세스가 된다.
// 실행기가 go 를 본 뒤에만 쓴다. 실행기가 실패하면 이 파일이 없어 셸이 에이전트를 띄우지 않는다.

export const STORED = {
  path: "store/workers/resume/<옛 dispatch>/launch.sh",
  summary: "이어 열 에이전트의 실행 줄이며 새 터미널의 셸이 읽어 그 에이전트가 된다.",
  cleanup: "폴더째 지우는 때는 `request.json` 과 같다.",
}
