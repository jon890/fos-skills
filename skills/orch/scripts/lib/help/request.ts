// request 묶음의 도움말과 출력 줄의 할 일. 메인 코디네이터끼리 일을 맡기고 답하는 명령이다.
// 출력 줄과 내부 동작은 request/orch-request.ts 머리 주석에, 연동 JSON 의 칸은 lib/coordinator/requests.ts 의 RequestResponse 에 둔다.
import { renderHelp, usageLine } from "./format.ts"
import type { HelpDoc } from "./format.ts"
import type { NextRule } from "./next.ts"

const REPO: [string, string] = ["--repo", "받은 저장소(기본 주 checkout)"]
const RUN: [string, string] = ["--run", "답하는 Run(기본 이 터미널의 Run)"]
const NOT_MAIN: [string, string] = ["--not-main", "이유. 메인이 아닌 Run 에서 우회해 쓴다"]
const SENDER_RUN: [string, string] = ["--run", "처음 보낼 때 준 Run. 그때 생략했으면 여기서도 생략한다"]
const JSON_OUT: [string, string] = ["--json", "JSON 한 줄로 낸다. 칸은 플러그인 폴더의 skills/orch/scripts/lib/coordinator/requests.ts 의 RequestResponse"]
const ANSWER_EXIT = "0 답했다, 1 조회나 전송 실패, 2 사용법 오류, 3 없는 요청이거나 지금 상태가 받지 않는 답"

export const SEND: HelpDoc = {
  command: "orch request send",
  purpose:
    "저장소의 메인에게 일을 맡긴다. 다른 저장소의 일에 직접 worker 를 띄우거나 그 일을 내 보드에 올리지 않는다. 답은 Orca 메시지로 온다. 30분(pipeline.request_ack_sec) 동안 답이 없으면 REQUEST-NO-ACK 가 한 번 오고, 다시 보낼지는 보낸 쪽이 정한다. 받는 저장소에 메인이 없으면 설정 pipeline.main_repos 로 그 저장소를 맡은 메인에게 간다.",
  args: "--to <저장소> --title <제목> (--body <글> | --body-file <파일>) [옵션]",
  options: [
    ["--to", "경로나 이름. 없는 경로도 마지막 폴더 이름으로 찾으니 출력의 repo= 를 확인한다"],
    ["--title", "제목"],
    ["--body, --body-file", "본문. 파일은 보낼 때 다시 읽으니 끝날 때까지 둔다. 사용자 확인을 생략하라는 문장은 사용자의 말을 `> ` 줄로 원문 인용해야 보낸다"],
    ["--notice", "답이 필요 없는 알림. 번호와 기록이 없다"],
    ["--open-main", "받는 메인이 없을 때 세션을 열어도 된다는 사용자 답"],
    ["--agent, --model", "열 세션의 claude 나 codex, 모델"],
    ["--after-unknown", "MAIN-OPEN-UNKNOWN 안내의 시각"],
    ["--delivery-id", "연동 전송 ID. 같은 ID 는 기존 번호를 돌려준다. --json, --repo 와 함께"],
    JSON_OUT,
    ["--repo", "보낸 저장소"],
    ["--run", "답을 받을 Run. 없으면 답 알림이 오지 않는다"],
  ],
  exit: "0 보냈다, 1 조회나 전송 실패, 2 사용법 오류나 받는 저장소를 못 정함, 3 메인이 없거나 자기 자신, 인용 없는 확인 생략",
}

export const RECEIVER: HelpDoc = {
  command: "orch request receiver",
  purpose: "요청을 받을 메인을 조회한다. 보내지 않고 기록도 만들지 않는다.",
  args: "--to <저장소> --repo <보낼 저장소> [--json]",
  options: [
    ["--to", "받는 저장소의 경로나 이름"],
    ["--repo", "보낼 저장소"],
    ["--json", "JSON 한 줄로 낸다. state 는 main, none, unknown 이다. main 은 받는 Run 인 run 과 대신 맡은 저장소인 via(없으면 null)를, unknown 은 reason 을 더한다"],
  ],
  exit: "0 조회했다(메인이 없거나 모를 때도), 1 저장소를 읽지 못함, 2 사용법 오류",
}

export const GET: HelpDoc = {
  command: "orch request get",
  purpose: "요청 하나를 JSON 으로 본다. 받은 쪽은 --repo 와 --id 로 본문까지 읽고, 보낸 쪽은 --to 를 더해 상태와 답을 읽는다.",
  args: "--repo <저장소> (--id <번호> | --to <받는 저장소> (--id <번호> | --delivery-id <ID>) [--run <Run>] [--after-version <버전>]) --json",
  options: [
    ["--repo", "받은 쪽이면 받은 저장소, --to 를 주면 보낸 저장소"],
    ["--to", "받는 저장소. 보낸 쪽 조회다"],
    ["--id", "요청 번호. 46 과 R46 은 같다"],
    ["--delivery-id", "연동 전송 ID"],
    ["--after-version", "마지막으로 읽은 response_version. 바뀐 것이 없으면 changed: false 만 온다"],
    SENDER_RUN,
    JSON_OUT,
  ],
  exit: "0 읽었다, 1 조회 실패나 받은 메인이 아님, 2 사용법 오류, 3 없는 요청이거나 버전이 맞지 않음",
}

export const ACCEPT: HelpDoc = {
  command: "orch request accept",
  purpose:
    "받은 요청을 맡는다고 답한다. 요청을 받으면 본문을 읽고 accept, hold, reject 가운데 하나를 바로 보낸다. 이 저장소의 사용자 결정과 다른 요청이면 사용자에게 먼저 묻는다. 맡은 일에서 생긴 사용자 결정은 받은 메인이 자기 화면과 보드로 묻고, 보낸 쪽에 넘기지 않는다. 확인을 생략하라는 요청은 `> ` 인용이 그 일을 가리키는지 확인하고, 화면을 바꾸면 앞뒤 사진을 사용자에게 보여 승인받고 올린다.",
  args: "<번호> [옵션]",
  options: [["--reason", "덧붙일 말"], RUN, REPO, NOT_MAIN],
  exit: ANSWER_EXIT,
}

export const HOLD: HelpDoc = {
  command: "orch request hold",
  purpose: "받은 요청을 보류한다고 답한다. 나중에 accept, reject, done, fail 로 다시 답할 수 있다.",
  args: "<번호> --reason <이유> [옵션]",
  options: [["--reason", "보류하는 이유"], RUN, REPO, NOT_MAIN],
  exit: ANSWER_EXIT,
}

export const REJECT: HelpDoc = {
  command: "orch request reject",
  purpose: "받은 요청을 맡지 않는다고 답한다. 이미 accept 한 요청은 거절하지 못하고 fail 로 닫는다.",
  args: "<번호> --reason <이유> [옵션]",
  options: [["--reason", "거절하는 이유"], RUN, REPO, NOT_MAIN],
  exit: ANSWER_EXIT,
}

const CLOSE: [string, string][] = [
  ["--knowledge", "이 일에서 적은 지식 후보 id. 쉼표로 나눈다"],
  ["--no-knowledge", "적을 지식 후보가 없는 이유. 그 요청의 worker 가 적은 후보가 있으면 두 옵션 없이도 닫힌다"],
]
const CLOSE_EXIT = "0 닫았다, 1 조회나 전송 실패, 2 사용법 오류나 없는 후보 id, 3 닫을 수 없는 상태나 결과, 4 지식 점검이 빠짐"

export const DONE: HelpDoc = {
  command: "orch request done",
  purpose:
    "받은 요청을 완료로 닫는다. worker 의 PR 로 끝나는 일은 머지 뒤 마무리가 닫으므로, PR 없는 일, 직접 처리한 일, 마무리가 실패한 일에만 부른다. 전송 ID 가 있는 요청은 --scope-version 과 --result-file 이 필요하다.",
  args: "<번호> [--reason <결과>] (--knowledge <후보 id> | --no-knowledge <이유>) [옵션]",
  options: [
    ["--reason", "결과 요약"],
    ...CLOSE,
    ["--scope-version", "확인한 범위 버전(get 의 scope_version)"],
    [
      "--result-file",
      "결과 JSON {merged_prs, deployment, summary}. PR 이 없으면 summary 를 쓰고, 마무리를 거치지 않은 PR 의 배포는 직접 확인해 summary 에 근거를 적는다. 마무리가 배포 성공을 남기지 못한 PR 은 머지 커밋이 든 성공한 실행의 주소(.../actions/runs/<번호>)를 summary 에 적는다",
    ],
    JSON_OUT,
    RUN,
    REPO,
    NOT_MAIN,
  ],
  exit: CLOSE_EXIT,
}

export const FAIL: HelpDoc = {
  command: "orch request fail",
  purpose: "받은 요청을 끝내지 못했다고 닫는다. 배포 성공을 확인하지 못한 요청도 결과와 이유를 남겨 이것으로 닫는다.",
  args: "<번호> --reason <이유> (--knowledge <후보 id> | --no-knowledge <이유>) [옵션]",
  options: [
    ["--reason", "끝내지 못한 이유"],
    ...CLOSE,
    ["--scope-version", "확인한 범위 버전"],
    ["--result-file", "결과 JSON. 형식은 done 과 같고, 확인하지 못한 배포는 unknown 이다"],
    JSON_OUT,
    RUN,
    REPO,
    NOT_MAIN,
  ],
  exit: CLOSE_EXIT,
}

export const LIST: HelpDoc = {
  command: "orch request list",
  purpose: "이 저장소가 받은 요청을 번호 순으로 본다. 전송 ID 가 knowledge-public- 으로 시작하는 공개 지식 요청은 상주 루프가 받고 닫으니 답하지 않는다(orch knowledge public --help).",
  args: "[--open] [옵션]",
  options: [["--open", "끝나지 않은 것만 본다"], REPO],
  exit: "0 냈다, 2 사용법 오류",
}

export const PROPOSE_SCOPE: HelpDoc = {
  command: "orch request propose-scope",
  purpose: "보낸 쪽이 사용자가 승인한 새 범위를 제안한다. 바뀐 부분만이 아니라 새 범위 전체를 보낸다.",
  args: "<번호> --to <받는 저장소> --repo <보낸 저장소> --proposal-id <ID> --scope-version <버전> --body-file <파일> [--run <Run>] --json",
  options: [
    ["--to", "받는 저장소"],
    ["--repo", "처음 보낸 저장소"],
    ["--proposal-id", "제안 ID. 같은 ID, 버전, 본문이면 같은 제안이 돌아온다"],
    ["--scope-version", "바꾸려는 지금 범위의 버전"],
    ["--body-file", "새 범위 전체를 적은 파일"],
    SENDER_RUN,
    JSON_OUT,
  ],
  exit: "0 제안했다, 1 조회 실패, 2 사용법 오류, 3 없거나 끝난 요청, 버전이나 제안 내용이 다름",
}

export const ANSWER_SCOPE: HelpDoc = {
  command: "orch request answer-scope",
  purpose:
    "받은 메인이 범위 변경 제안에 답한다. 수락하면 범위의 본문과 버전이 바뀌고 같은 버전의 다른 제안은 반려된다. 수락한 뒤 계획과 남은 단계에 반영하고 mark-scope-applied 를 부른다. 그 전에는 요청이 닫히지 않는다.",
  args: "<번호> --repo <받은 저장소> --proposal-id <ID> --decision <accept|reject> --reason <이유> [--run <Run>] --json",
  options: [REPO, ["--proposal-id", "답할 제안 ID(get 의 scope_proposals)"], ["--decision", "accept 나 reject"], ["--reason", "이유"], RUN, JSON_OUT],
  exit: "0 답했다, 1 조회 실패나 받은 메인이 아님, 2 사용법 오류, 3 없는 제안, 이미 답한 제안, 끝나는 중인 요청",
}

export const MARK_SCOPE: HelpDoc = {
  command: "orch request mark-scope-applied",
  purpose: "받은 메인이 수락한 범위를 계획과 남은 단계에 반영했다고 적는다. 반영한 뒤에만 부른다.",
  args: "<번호> --repo <받은 저장소> --scope-version <버전> [--json]",
  options: [REPO, ["--scope-version", "반영한 범위 버전"], JSON_OUT],
  exit: "0 적었다, 1 조회 실패나 받은 메인이 아님, 2 사용법 오류, 3 없거나 끝난 요청, 버전이 다름",
}

export const REQUEST_HELP: Record<string, HelpDoc> = {
  "request send": SEND,
  "request receiver": RECEIVER,
  "request get": GET,
  "request accept": ACCEPT,
  "request hold": HOLD,
  "request reject": REJECT,
  "request done": DONE,
  "request fail": FAIL,
  "request list": LIST,
  "request propose-scope": PROPOSE_SCOPE,
  "request answer-scope": ANSWER_SCOPE,
  "request mark-scope-applied": MARK_SCOPE,
}

// 동작의 도움말. 동작을 모르면 동작마다 사용법 한 줄을 낸다
export function requestHelp(verb: string | undefined): string {
  const doc = verb ? REQUEST_HELP[`request ${verb}`] : undefined
  return doc ? renderHelp(doc) : Object.values(REQUEST_HELP).map(usageLine).join("\n")
}

// 잘못 불렀을 때 stderr 에 낼 사용법
export function requestUsage(verb: string | undefined): string {
  const doc = verb ? REQUEST_HELP[`request ${verb}`] : undefined
  return doc ? usageLine(doc) : requestHelp(undefined)
}

export const CONSENT_FIX = "아직 보내지 않았다. 그 문장을 빼거나, 사용자가 한 말이 있으면 본문에 `> ` 로 시작하는 줄에 원문 그대로 붙여 다시 부른다. 말을 지어 붙이지 않는다"

const GET_STATE = "`orch request get --repo <받은 저장소> --id <번호> --json`"

// 받는 메인 세션을 여는 절차의 줄(lib/coordinator/open-main.ts). 요청과 지식 묶음이 함께 쓴다
export const OPEN_MAIN_NEXT: NextRule[] = [
  [
    /^MAIN-OPEN-ASK /,
    "아직 보내지 않았다. 받는 저장소, 제목, 종류(kind), 열 에이전트를 알리고 세션을 열어도 되는지 사용자에게 묻는다. 승인받으면 MAIN-OPEN-WITH 의 빈 --open-main 에 그 답을 넣어 백그라운드로 부른다. 다른 에이전트를 골랐으면 --agent 를, 모델을 골랐으면 --model 을 더한다. 사용자가 답할 수 없으면 열지 않고, 사람 없는 원격 인스턴스면 일을 넘긴 세션에 돌려보낸다",
  ],
  [/^MAIN-OPEN-WAIT /, "그 세션이 메인이 되면 이어서 보낸다. 최대 5분 기다린다"],
  [/^MAIN-OPEN-TIMEOUT /, "보내지 않았다. 탭이 살아 있으면 아래 명령으로 이어서 기다린다"],
  [/^MAIN-OPEN-UNKNOWN (?!앞서|연 세션)/, "탭이 열렸는지 모른다. 같은 명령을 --open-main 없이 다시 불러 안내를 따른다"],
  [/^MAIN-OPEN-FAIL (?!--agent)/, "보내지 않았다. 이유를 해결하고 다시 부른다"],
]

// 요청 명령의 판정 줄에 붙일 할 일. JSON 응답에는 붙이지 않는다
export const REQUEST_NEXT: NextRule[] = [
  [/^REQUEST-CONSENT-UNQUOTED /, CONSENT_FIX],
  [/^REQUEST-SELF /, "이 세션이 그 저장소의 메인이다. 요청하지 않고 직접 맡는다"],
  [/^REQUEST-MAIN-UNKNOWN /, "Orca 가 응답하면 다시 부른다"],
  [/^REQUEST-SEND-FAIL /, "가지 않았다. 이유를 해결하고 같은 명령을 다시 부른다"],
  [/^REQUEST-SEND-UNCONFIRMED R\d+ /, "다시 보내지 않는다. 받는 저장소의 루프가 다음 틱에 전달을 확인하고, 안 갔으면 보낸다"],
  [/^REQUEST-SEND-UNCONFIRMED /, "갔는지 모른다. 알림은 기록이 없어 루프가 다시 보내지 않으니, 다시 보낼지 정한다"],
  [/^BOARD-FAIL /, "요청이나 답은 이미 갔다. 다시 보내지 않고 보드를 쓰지 못한 이유를 고친다"],
  // 답
  [/^REQUEST-UNKNOWN /, "번호는 저장소마다 따로 매긴다. `orch request list --repo <받은 저장소>` 로 번호를 확인한다"],
  [/^REQUEST-CLOSED /, "이미 끝난 요청이다. 다시 답하지 않는다"],
  [/^REQUEST-REFUSED \S+ accepted reject/, "이미 맡은 요청이다. 끝내지 못하면 `orch request fail <번호> --repo <받은 저장소>` 로 닫는다"],
  [/^REQUEST-REFUSED /, `지금 상태에서 받지 않는 답이다. ${GET_STATE} 으로 상태를 본다`],
  [/^REQUEST-NOTIFY-SKIP .* request get --to /, "답은 기록했다. 사용자에게 위 조회 명령을 전한다"],
  [/^REQUEST-NOTIFY-PENDING /, "답은 기록했다. 다시 답하지 않는다. 루프가 알림을 다시 보낸다"],
  // 닫기
  [/^REQUEST-KNOWLEDGE-UNKNOWN /, "`orch knowledge list` 로 id 를 확인한다. 뺀 후보는 쓰지 못한다"],
  [/^REQUEST-FINISHING /, `마무리가 요청을 닫는 중이다. 끝난 뒤 ${GET_STATE} 으로 상태를 다시 본다`],
  [/^REQUEST-SCOPE-VERSION-MISMATCH /, `그 사이 새 범위를 수락했다. ${GET_STATE} 의 scope_version 과 scope_body 를 다시 확인한다`],
  [/^REQUEST-SCOPE-NOT-APPLIED /, "수락한 범위를 계획에 반영하고 `orch request mark-scope-applied <번호> --repo <받은 저장소>` 를 부른 뒤 다시 닫는다"],
  [/^REQUEST-WORK-REMAINING /, "이유가 가리키는 PR, worker, 단계, 후속 작업을 끝낸 뒤 다시 닫는다"],
  [/^REQUEST-RESULT-REQUIRED /, "--result-file 에 머지된 PR 이나 summary 를 적는다"],
  [
    /^REQUEST-RESULT-UNCONFIRMED /,
    "결과의 PR 이나 배포가 확인한 근거와 다르다. 머지된 이 저장소의 PR 만 merged_prs 에 적고 다른 저장소의 PR 은 summary 에 적는다. 배포가 필요한데 성공을 확인하지 못했으면 `orch request fail <번호> --repo <받은 저장소>` 로 결과와 이유를 남긴다",
  ],
]
