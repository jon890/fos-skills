// 명령 도움말의 원본을 찾는 자리. 옮긴 묶음은 여기서 글을 내고, 옮기지 않은 묶음은 스크립트의 지금 출력을 그대로 둔다.
// tests/structure/help-limits.spec.ts 가 길이 상한, 옵션 누락, 옮기지 않은 묶음 목록을 본다.
import { APPROVAL_GUIDE, BOARD_GUIDE, BOARD_HELP } from "./board.ts"
import { CLEANUP_GUIDE, DISCARD, HANDOFF, KEEP, SWEEP, WORKTREE } from "./cleanup.ts"
import * as config from "./config.ts"
import * as doctor from "./doctor.ts"
import type { HelpDoc } from "./format.ts"
import { KNOWLEDGE_GUIDE, KNOWLEDGE_HELP } from "./knowledge.ts"
import { LOOP_GUIDE, LOOP_HELP } from "./loop.ts"
import * as queue from "./queue.ts"
import { FEEDBACK_GUIDE, FEEDBACK_HELP, FOLLOWUP_HELP, NIGHT_HELP, STUDY_GUIDE, STUDY_HELP } from "./records.ts"
import { REQUEST_HELP } from "./request.ts"
import { CONFIG_GUIDE, FRAGMENTS_GUIDE, INIT_GUIDE, PATHS_GUIDE } from "./setup.ts"
import * as routing from "./routing.ts"
import { SPEC_GUIDE, SPEC_HELP } from "./spec.ts"
import * as tools from "./tools.ts"
import { VERIFICATION_GUIDE, VERIFICATION_HELP } from "./verification.ts"
import { WORK_GUIDE, WORK_HELP } from "./work.ts"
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
  ...VERIFICATION_HELP,
  ...WORK_HELP,
  ...WORKER_HELP,
  "cleanup sweep": SWEEP,
  "cleanup worktree": WORKTREE,
  "cleanup keep": KEEP,
  "cleanup discard": DISCARD,
  "cleanup handoff": HANDOFF,
  "config show": config.SHOW,
  "config get": config.GET,
  "config set": config.SET,
  "config unset": config.UNSET,
  "queue merge": queue.MERGE,
  "queue run": queue.RUN,
  "queue finish": queue.FINISH,
  "queue gate": queue.GATE,
  "queue batch-check": queue.BATCH_CHECK,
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
  "routing models": routing.ROUTING_MODELS,
  "routing report": routing.ROUTING_REPORT,
  "routing tasks": routing.ROUTING_TASKS,
  "routing recommend": routing.ROUTING_RECOMMEND,
  dashboard: tools.DASHBOARD,
  "relay ask": tools.RELAY_ASK,
  "relay close": tools.RELAY_CLOSE,
  "relay answer": tools.RELAY_ANSWER,
  "relay show": tools.RELAY_SHOW,
  "relay status": tools.RELAY_STATUS,
  "test-times record": tools.TEST_TIMES_RECORD,
  "test-times top": tools.TEST_TIMES_TOP,
  "test-times check": tools.TEST_TIMES_CHECK,
  "test-times bench": tools.TEST_TIMES_BENCH,
  "distribute status": tools.DISTRIBUTE_STATUS,
  "fragments sync": tools.FRAGMENTS_SYNC,
  paths: tools.PATHS,
  status: tools.STATUS,
  "session wrapup": tools.SESSION_WRAPUP,
  "ci log": tools.CI_LOG,
  "pr reply": tools.PR_REPLY,
  "worktree verify-add": tools.VERIFY_ADD,
  "worktree verify-remove": tools.VERIFY_REMOVE,
  "worktree temp-add": tools.TEMP_ADD,
  "slot heavy": tools.SLOT_HEAVY,
  "slot mem": tools.SLOT_MEM,
  "slot docker": tools.SLOT_DOCKER,
}

// 아직 옮기지 않은 묶음. 줄이기만 한다. 새 묶음은 처음부터 HELP 에 글을 둔다
export const UNMIGRATED_GROUPS: string[] = []

// `orch <묶음> --help` 의 동작 목록 뒤에 붙는 글. 동작 하나에 넣을 수 없는 안내가 있는 묶음만 둔다
// 두 낱말 동작의 앞 낱말까지 적은 이름(`board approval`)과 동작 없는 명령(`init`)도 쓴다
export const GROUP_GUIDE: Record<string, string> = {
  board: BOARD_GUIDE,
  "board approval": APPROVAL_GUIDE,
  cleanup: CLEANUP_GUIDE,
  config: CONFIG_GUIDE,
  distribute: tools.DISTRIBUTE_GUIDE,
  doctor: doctor.DOCTOR_GUIDE,
  feedback: FEEDBACK_GUIDE,
  fragments: FRAGMENTS_GUIDE,
  init: INIT_GUIDE,
  knowledge: KNOWLEDGE_GUIDE,
  loop: LOOP_GUIDE,
  paths: PATHS_GUIDE,
  question: tools.QUESTION_GUIDE,
  queue: queue.QUEUE_GUIDE,
  relay: tools.RELAY_GUIDE,
  routing: routing.ROUTING_GUIDE,
  session: tools.SESSION_GUIDE,
  slot: tools.SLOT_GUIDE,
  spec: SPEC_GUIDE,
  study: STUDY_GUIDE,
  verification: VERIFICATION_GUIDE,
  work: WORK_GUIDE,
  worker: WORKER_GUIDE,
  worktree: tools.WORKTREE_GUIDE,
}

// `orch --help` 끝에 붙는 부르는 법과 용어
export const TERMS = `부르는 법
  저장소(--repo)와 Run(--run)은 주지 않으면 작업 폴더와 코디네이터 터미널에서 읽는다. 다른 저장소나 Run 이면 준다.
  기본 출력은 판정 줄과 결과다. 설명과 진행 줄은 --full 로 본다.
  orca orchestration 조회를 직접 부를 때는 --full 을 붙인다. 없으면 dispatchStatus, thread_id 같은 값이 빠진다.
  저장소 스크립트에서 orch 를 부르는 줄은 templates/repo-script.md 에 있다. 플러그인 경로를 적지 않는다.
용어
  코디네이터: 사용자와 대화하며 worker 를 띄우고, 답하고, 머지하는 세션
  worker: 코디네이터가 띄운 에이전트. 워크트리 하나에서 PR 하나를 맡는다. 띄운 실행 한 번이 dispatch 다
  Run: 코디네이터 하나와 그 worker 들을 묶는 Orca 의 실행 단위. 저장소마다 메인 코디네이터의 Run 하나가 쓰기 명령을 맡는다
  지시서: worker 에게 넘기는 작업 파일(--spec). 사용자가 확인한 요구사항 문서인 스펙과 다르다
  기능 루프: 새 기능을 spec 부터 docs-consolidate 까지 단계로 나눠 진행하는 흐름. 단계 하나를 worker 한 번이 맡는다
  상주 루프: 저장소마다 하나 떠서 질문 확인, CI 감시, 정리를 도는 프로세스(orch loop start)
  머지 큐: PR 을 차례로 검사하고 머지하는 orch queue merge. GitHub 의 merge queue 가 아니다
  보드: 진행 항목과 승인 대기를 보여 주는 .orch/board.json 과 그 창
`

export function helpDoc(group: string, verb: string | null): HelpDoc | undefined {
  return HELP[verb === null ? group : `${group} ${verb}`]
}
