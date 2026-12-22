import { FINISH } from "./config-keys.ts"

// finish-pr.ts 가 받는 옵션 목록이다. parseArgs 의 options 꼴이다.
// finish-pr.ts 와 merge-with-finish.ts 가 함께 import 한다. merge-with-finish 는 --finish-arg 로 넘길 인자를 이 목록으로
// 펼쳐(lib/args.ts 의 expandArgs) 미리 검사한다. 바꾸면 두 명령의 옵션 판정이 함께 바뀐다.
// FINISH_KEYS 는 config.json 의 finish 절에서 아는 키다. finish-pr.ts 와, finish.run 과 finish.specs_dir 를 읽는 orch-loop.ts 가 쓴다.
// 다른 finish 키를 둔 저장소에서 orch-loop 가 사용법 오류로 멈추지 않게 같은 목록을 쓴다.

export const FINISH_OPTIONS = {
  repo: { type: "string" },
  config: { type: "string" },
  "gh-host": { type: "string" },
  run: { type: "string" },
  "base-branch": { type: "string" },
  "sweep-arg": { type: "string", multiple: true },
  "specs-dir": { type: "string" },
  "deploy-workflow": { type: "string" },
  "deploy-branch": { type: "string" },
  "task-pattern": { type: "string" },
  "spec-task-pattern": { type: "string" },
  complete: { type: "boolean" },
  intermediate: { type: "boolean" },
  board: { type: "string" },
  "board-id": { type: "string" },
  "merge-timeout": { type: "string" },
  "deploy-timeout": { type: "string" },
  "poll-interval": { type: "string" },
  "worker-done-timeout": { type: "string" },
  "pid-file": { type: "string" },
  help: { type: "boolean", short: "h" },
} as const

// 설정 절의 키. 키 정의 표(config-keys.ts 의 FINISH)에서 만든다. 옵션 이름의 하이픈을 밑줄로 바꾸고 config 와 help 를 뺀 것에
// 옛 키 board_bin 을 더한 것과 같아야 하고, config-zone-finish-readers.spec.ts 가 두 벌을 대조한다
export const FINISH_KEYS: readonly string[] = Object.keys(FINISH)
