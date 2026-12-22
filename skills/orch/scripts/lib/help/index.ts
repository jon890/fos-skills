// 명령 도움말의 원본을 찾는 자리. 옮긴 묶음은 여기서 글을 내고, 옮기지 않은 묶음은 스크립트의 지금 출력을 그대로 둔다.
// tests/structure/help-limits.spec.ts 가 길이 상한, 옵션 누락, 옮기지 않은 묶음 목록을 본다.
import { BOARD_HELP } from "./board.ts"
import { HANDOFF, SWEEP, WORKTREE } from "./cleanup.ts"
import * as config from "./config.ts"
import type { HelpDoc } from "./format.ts"
import { KNOWLEDGE_HELP } from "./knowledge.ts"
import * as queue from "./queue.ts"
import { FEEDBACK_HELP, FOLLOWUP_HELP, NIGHT_HELP, STUDY_HELP } from "./records.ts"

export { renderHelp } from "./format.ts"

export const HELP: Record<string, HelpDoc> = {
  ...BOARD_HELP,
  ...FEEDBACK_HELP,
  ...FOLLOWUP_HELP,
  ...KNOWLEDGE_HELP,
  ...NIGHT_HELP,
  ...STUDY_HELP,
  "cleanup sweep": SWEEP,
  "cleanup worktree": WORKTREE,
  "cleanup handoff": HANDOFF,
  "config show": config.SHOW,
  "config get": config.GET,
  "config set": config.SET,
  "config unset": config.UNSET,
  "queue merge": queue.MERGE,
  "queue run": queue.RUN,
  "queue finish": queue.FINISH,
  "queue gate": queue.GATE,
  "queue review-request": queue.REVIEW_REQUEST,
  "queue stop": queue.STOP,
  "queue conflicts": queue.CONFLICTS,
  "queue overlap": queue.OVERLAP,
  "queue reserve": queue.RESERVE,
  "queue reserve prune": queue.RESERVE_PRUNE,
}

// 아직 옮기지 않은 묶음. 줄이기만 한다. 새 묶음은 처음부터 HELP 에 글을 둔다
export const UNMIGRATED_GROUPS = [
  "wait",
  "loop",
  "question",
  "worker",
  "init",
  "routing",
  "dashboard",
  "relay",
  "request",
  "test-times",
  "distribute",
  "spec",
  "fragments",
  "doctor",
  "paths",
  "status",
  "session",
  "ci",
  "pr",
  "worktree",
  "slot",
]

export function helpDoc(group: string, verb: string | null): HelpDoc | undefined {
  return HELP[verb === null ? group : `${group} ${verb}`]
}
