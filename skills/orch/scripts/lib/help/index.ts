// 명령 도움말의 원본을 찾는 자리. 옮긴 묶음은 여기서 글을 내고, 옮기지 않은 묶음은 스크립트의 지금 출력을 그대로 둔다.
// tests/structure/help-limits.spec.ts 가 길이 상한, 옵션 누락, 옮기지 않은 묶음 목록을 본다.
import { BOARD_HELP } from "./board.ts"
import { HANDOFF, SWEEP, WORKTREE } from "./cleanup.ts"
import * as config from "./config.ts"
import * as doctor from "./doctor.ts"
import type { HelpDoc } from "./format.ts"
import { KNOWLEDGE_HELP } from "./knowledge.ts"
import { LOOP_HELP } from "./loop.ts"
import * as queue from "./queue.ts"
import { FEEDBACK_HELP, FOLLOWUP_HELP, NIGHT_HELP, STUDY_HELP } from "./records.ts"
import { REQUEST_HELP } from "./request.ts"
import { SPEC_GUIDE, SPEC_HELP } from "./spec.ts"
import * as tools from "./tools.ts"
import { WORKER_GUIDE, WORKER_HELP } from "./worker.ts"

export { renderHelp } from "./format.ts"

export const HELP: Record<string, HelpDoc> = {
  ...BOARD_HELP,
  ...FEEDBACK_HELP,
  ...FOLLOWUP_HELP,
  ...KNOWLEDGE_HELP,
  ...LOOP_HELP,
  ...NIGHT_HELP,
  ...REQUEST_HELP,
  ...SPEC_HELP,
  ...STUDY_HELP,
  ...WORKER_HELP,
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
  doctor: doctor.DOCTOR,
  "doctor migrate-hooks": doctor.MIGRATE_HOOKS,
  "doctor gh-usage": doctor.GH_USAGE,
  "doctor install-cli": doctor.INSTALL_CLI,
  "doctor trust-hooks": doctor.TRUST_HOOKS,
  "question close": tools.QUESTION_CLOSE,
  init: tools.INIT,
  "routing report": tools.ROUTING_REPORT,
  "routing tasks": tools.ROUTING_TASKS,
  "routing recommend": tools.ROUTING_RECOMMEND,
  dashboard: tools.DASHBOARD,
  "relay ask": tools.RELAY_ASK,
  "relay close": tools.RELAY_CLOSE,
  "relay answer": tools.RELAY_ANSWER,
  "relay show": tools.RELAY_SHOW,
  "relay status": tools.RELAY_STATUS,
  "test-times record": tools.TEST_TIMES_RECORD,
  "test-times top": tools.TEST_TIMES_TOP,
  "test-times check": tools.TEST_TIMES_CHECK,
  "distribute status": tools.DISTRIBUTE_STATUS,
  "fragments sync": tools.FRAGMENTS_SYNC,
  paths: tools.PATHS,
  status: tools.STATUS,
  "session wrapup": tools.SESSION_WRAPUP,
  "ci log": tools.CI_LOG,
  "pr reply": tools.PR_REPLY,
  "worktree verify-add": tools.VERIFY_ADD,
  "worktree verify-remove": tools.VERIFY_REMOVE,
  "slot heavy": tools.SLOT_HEAVY,
  "slot mem": tools.SLOT_MEM,
  "slot docker": tools.SLOT_DOCKER,
}

// 아직 옮기지 않은 묶음. 줄이기만 한다. 새 묶음은 처음부터 HELP 에 글을 둔다
export const UNMIGRATED_GROUPS: string[] = []

// `orch <묶음> --help` 의 동작 목록 뒤에 붙는 글. 동작 하나에 넣을 수 없는 안내가 있는 묶음만 둔다
export const GROUP_GUIDE: Record<string, string> = { spec: SPEC_GUIDE, worker: WORKER_GUIDE }

export function helpDoc(group: string, verb: string | null): HelpDoc | undefined {
  return HELP[verb === null ? group : `${group} ${verb}`]
}
