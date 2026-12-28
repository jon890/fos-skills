// study, feedback, night, followup 묶음의 도움말과 `다음:` 규칙. 동작은 각 스크립트의 머리 주석이 설명한다.
// `다음:` 은 명령이 화면에 내는 자리에서만 붙인다. lib 가 돌려주는 줄은 그대로다.
import type { HelpDoc } from "./format.ts"
import { renderHelp, usageLine } from "./format.ts"
import { nextAction, withNext } from "./next.ts"
import type { NextRule } from "./next.ts"

const REPO: [string, string] = ["--repo", "대상 저장소(기본 작업 폴더). 후보는 주 checkout 의 orch 루트에 쌓인다"]
const AT: [string, string] = ["--repo", "대상 저장소(기본 작업 폴더)"]
const NOT_MAIN: [string, string] = ["--not-main", "이유. 메인이 아닌 Run 에서 우회해 바꾼다"]
const EXIT = "0 성공, 1 거절, 2 사용법 오류"

// `orch study --help` 의 동작 목록 뒤에 붙는 글. 후보를 알리고 글 쓰기로 넘기는 순서다. 적는 기준은 study add 에 있다
export const STUDY_GUIDE = `알리기
  doctor 가 STUDY-OPEN 을 내면 개수와 폴더를 한 줄로 알린다. 고르라고 재촉하거나 남길지 뺄지 묻지 않는다. 사용자가 빼라고 한 후보만 뺌으로 바꾼다.
사용자가 고르면 글 쓰기로 넘기기
  1. 오버레이의 "공부 후보" 칸에서 글이 놓일 저장소와 글 쓰기 스킬을 본다. 없으면 어느 스킬로 어디에 쓸지 묻고 답을 오버레이에 적는다. 그 저장소에 같은 주제의 글이 있으면 경로를 알리고 새로 쓸지 고칠지 묻는다.
  2. \`orch study set --slug <slug> --status 리뷰함 --note "사용자가 고름"\`
  3. 그 스킬에 후보 파일의 경로와 근거를 넘긴다. 글의 범위와 공개 여부는 그 스킬이 정한다.
  4. 글을 실제로 쓴 뒤 --status '글 씀' --note <글 경로>.
후보 파일(study/<slug>.md)의 머리는 명령으로만 고치고, 본문에는 근거를 직접 더한다. 본문에도 회사, 서비스, 내부 식별자를 적지 않는다.
`

export const STUDY_HELP: Record<string, HelpDoc> = {
  "study list": {
    command: "orch study list",
    purpose: "공부 후보를 `slug 적은날 상태 주제`(탭 구분)로 낸다.",
    args: "[--open] [--today | --date YYYY-MM-DD] [--repo DIR]",
    options: [["--open", "후보와 리뷰함만"], ["--today", "오늘 적은 것만"], ["--date", "그날 적은 것만"], REPO],
    exit: EXIT,
  },
  "study add": {
    command: "orch study add",
    purpose: [
      "공부 후보를 적는다. 판단을 바꾼 일반 기술 개념이 아래 넷을 모두 채울 때만 적고, 사용자에게 적을지 묻지 않는다.",
      "1. 이 저장소, 회사, 도구 설정을 몰라도 뜻이 통한다",
      "2. 트레이드오프가 이번 선택을 정했다(사실 조회, 도구 사용법, 설정 실수, 내부 절차는 아니다)",
      "3. 공식 문서나 널리 알려진 글로 더 볼 거리가 있다",
      "4. 한두 문장 정의로 끝나지 않는다",
      "적는 예: 분산 잠금과 유일 키 가운데 무엇으로 중복 실행을 막을지. 적지 않는 예: git rebase --onto 의 인자 순서. 작업 하나에 0건이 기본이다.",
      "어느 칸에도 회사 이름, 서비스 이름, 내부 식별자, 대상자 정보를 적지 않는다. 공개 글의 재료다. 팀에서만 맞는 사실은 orch knowledge add 다.",
    ].join("\n"),
    args: "--slug SLUG --topic 주제 --question 질문 --origin 생긴곳 [--ref 참고] [--memo 메모] [--repo DIR]",
    options: [
      ["--slug", "영문 소문자, 숫자, 하이픈. 주제를 줄인 이름"],
      ["--topic", "일반 개념의 이름"],
      ["--question", "내린 판단을 일반 질문으로 바꾼 것"],
      ["--origin", "어떤 일에서 나왔는지 한 줄. 내부 맥락은 뺀다"],
      ["--ref", "근거 문서나 글의 이름"],
      ["--memo", "본문. 네 기준과 실제 선택을 어떻게 바꿨는지 한 줄"],
      REPO,
    ],
    exit: "0 적음, 1 같은 후보가 있다(뺀 것 포함), 2 사용법 오류",
  },
  "study set": {
    command: "orch study set",
    purpose: "상태를 바꾼다. 리뷰함은 사용자가 공부하겠다고 골랐을 때, 뺌은 사용자가 빼라고 했을 때, 글 씀은 글을 실제로 썼을 때다. 후보에서 리뷰함이나 뺌, 리뷰함에서 글 씀이나 뺌으로만 바뀐다.",
    args: "--slug SLUG --status 리뷰함|뺌|'글 씀' --note 메모 [--repo DIR]",
    options: [["--slug", "list 의 첫 칸"], ["--status", "리뷰함, 뺌, 글 씀"], ["--note", "이유나 글 경로"], REPO],
    exit: EXIT,
  },
  "study migrate": {
    command: "orch study migrate",
    purpose:
      "옛 표 파일 study/candidates.md 를 후보 파일로 한 번 옮긴다. 모든 줄에 --slug 를 주어야 하고 하나라도 못 옮기면 아무것도 만들지 않는다. 표 앞의 저장소 규칙 글은 옮기지 않아 오버레이에 옮겨 적는다.",
    args: "--slug N=SLUG [--slug N=SLUG ...] [--trash DIR] [--repo DIR]",
    options: [["--slug", "<표의 번호>=<slug>"], ["--trash", "옛 파일을 옮길 폴더(기본 ~/.Trash/orch-study-<오늘>)"], REPO],
    exit: EXIT,
  },
}

// `orch feedback --help` 의 동작 목록 뒤에 붙는 글. 코디네이터가 후보를 다시 보는 순서다. 적는 기준은 feedback add 에 있다
export const FEEDBACK_GUIDE = `다시 보는 때
  doctor 가 FEEDBACK-OPEN, FEEDBACK-HELD 를 낸 날과 여러 worker 의 머지가 끝난 뒤다. 설정 feedback.reviewer 에 담당을 두면 코디네이터는 판정하지 않고, orch request 로 들어온 반영 요청만 PR 로 처리하고 알린다.
판정
  1. list --open 으로 본다. fos-skills 에서는 collect 로 모든 저장소의 후보를 모은다. 대상이 \`확인 필요\` 면 core 몫이다.
  2. core 스킬에 필요한지 먼저 본다. 저장소 몫이면 set --status 후보 --target "이 저장소" --repo <그 저장소> 로 돌려보낸다.
  3. 근거(파일과 줄, 로그, 재발 기록)를 지금 설치본과 대조한다. add 의 기준을 모두 채우면 고치고, 하나라도 못 채우거나 이미 고쳐졌으면 기각한다. 옛 보류도 같다.
반영
  4. 도구의 결함은 사용자에게 묻지 않고 고쳐 결과만 알린다. 일하는 방식, 비용, 사용자에게 보이는 절차가 달라지는 것만 한 번에 묻는다.
  5. 고칠 것을 지시서로 써 worker 에게 맡긴다. 같은 스킬은 PR 하나로 묶는다. PR 이 열리면 채택 #PR 로 바꾼다.
  6. core 몫은 머지돼 플러그인 버전이 오른 뒤 notify 를 부른다. 저장소 몫은 기각하거나 PR 이 머지되면 cleanup sweep 이나 doctor 가 휴지통으로 옮긴다. PR 이 머지 없이 닫혔고 다시 볼 것이면 후보로 돌린다.
`

export const FEEDBACK_HELP: Record<string, HelpDoc> = {
  "feedback list": {
    command: "orch feedback list",
    purpose: "개선 후보를 `slug 상태 제목`(탭 구분)으로 낸다.",
    args: "[--open] [--repo DIR]",
    options: [["--open", "후보와 옛 보류만"], REPO],
    exit: EXIT,
  },
  "feedback add": {
    command: "orch feedback add",
    purpose:
      "스킬 개선 후보를 적는다. 원인을 확인했고, 두 번 이상 났거나 작업이나 자료를 잃었고, 이미 막는 검사가 없을 때만 적는다. 아니면 완료 보고에 한 줄로만 남긴다. 후보 파일은 add 와 set 으로만 고친다. 설명을 바꾸려면 앞 후보를 기각하고 새 이름으로 적는다.",
    args: '--slug 이름 --title 제목 --target "core 스킬 | 이 저장소" --skill 스킬 --file 스킬파일 --situation 상황 --problem 문제 --want 바라는기능 --evidence 근거 --cause 원인 (--times 횟수 | --lost 잃은것) --unguarded 확인 [--repo DIR]',
    options: [
      ["--slug", "영문 소문자, 숫자, 하이픈"],
      ["--title", "무엇이 안 됐는지 쉬운 말로"],
      ["--target", "다른 저장소에서도 생기면 core 스킬, 아니면 이 저장소"],
      ["--skill, --file", "스킬 이름과 파일"],
      ["--situation", "하던 일"],
      ["--problem", "무엇이 잘못됐는지"],
      ["--want", "막는 스크립트나 구조"],
      ["--evidence", "세션, 로그, 파일과 줄"],
      ["--cause", "확인한 원인. 추정은 안 된다"],
      ["--times, --lost", "발생 횟수(2 이상), 잃은 작업이나 자료. 하나는 준다"],
      ["--unguarded", "찾아본 검사와 못 막는 이유"],
      REPO,
    ],
    exit: "0 적음, 1 같은 이름이 있다, 2 사용법 오류",
  },
  "feedback set": {
    command: "orch feedback set",
    purpose: "상태를 바꾼다. 채택은 고치는 PR 이 열린 뒤, 기각은 add 의 기준에 못 미치거나 이미 고쳐졌을 때다. 중복은 `기각(중복: [저장소/]이름)` 이다.",
    args: '--slug 이름 --status "후보 | 채택 #PR | 기각(이유)" [--target "core 스킬 | 이 저장소"] [--repo DIR]',
    options: [["--slug", "list 의 첫 칸"], ["--status", "새 상태"], ["--target", "몫을 바꿀 때"], REPO],
    exit: EXIT,
  },
  "feedback migrate": {
    command: "orch feedback migrate",
    purpose: "옛 메모를 후보 파일로 옮긴다. 기본은 미리보기다. 옛 제목이 문제를 드러내는지 보고 --apply 한다.",
    args: "[--apply] [--trash DIR] [--repo DIR]",
    options: [["--apply", "옮기고 원본을 휴지통으로"], ["--trash", "휴지통(기본 ~/.Trash/orch-feedback)"], REPO],
    exit: "0 성공, 1 남긴 원본이 있다, 2 사용법 오류",
  },
  "feedback collect": {
    command: "orch feedback collect",
    purpose:
      "Orca 에 등록한 저장소의 후보를 모아 본다. 파일은 바꾸지 않는다. 후보 줄의 마지막 두 칸은 slug 와 파일 절대경로다. `조회 실패` 의 이유가 origin/main 이면 fos-skills 저장소에서 git fetch origin 뒤 다시 부른다.",
    args: "[--trash DIR]",
    options: [["--trash", "휴지통(기본 ~/.Trash/orch-feedback)"]],
    exit: EXIT,
  },
  "feedback notify": {
    command: "orch feedback notify",
    purpose: "반영(머지 뒤 버전이 오른 것)과 기각 결과를 원래 저장소에 알리고 후보 파일을 휴지통으로 옮긴다. fos-skills 에서 판정, 머지한 뒤 부른다.",
    args: "[--trash DIR]",
    options: [["--trash", "휴지통(기본 ~/.Trash/orch-feedback)"]],
    exit: EXIT,
  },
}

export const NIGHT_HELP: Record<string, HelpDoc> = {
  "night add": {
    command: "orch night add",
    purpose:
      "밤사이 기록에 한 줄을 남긴다. 시각과 상관없이 사용자 대신 정했거나(decided), 루프 알림이나 worker 막힘을 처리했거나(handled), 답을 받을 수 없어 묻기를 미룬(ask) 그 자리에서 적는다. 파일은 직접 고치지 않는다. 사람 없는 원격 인스턴스는 거절하며 `orch relay ask` 로 묻는다.",
    args: '--section decided|handled|ask --text <한 줄> [--item <항목>] [--recommend "<권장안>"] [--keep] [--repo DIR]',
    options: [
      ["--section", "decided, handled, ask"],
      ["--text", "한 줄. decided 는 무엇을 왜, ask 는 질문과 배경"],
      ["--item", "ask 만. 덧붙일 보드 항목. 아침에 새 항목 대신 그 항목의 [ask] 줄이 된다"],
      ["--recommend", "ask 만. 권장안 한 줄"],
      ["--keep", "ask 만. 권장안이 지금대로 두기라는 표시. 거절하고 decided 로 적게 한다"],
      AT,
      ["--run", "받지만 쓰지 않는다"],
    ],
    exit: "0 적음, 1 거절, 2 사용법 오류",
  },
  "night check": {
    command: "orch night check",
    purpose: "모든 밤사이 기록의 꼴을 검사한다.",
    args: "[--repo DIR]",
    options: [AT, ["--run", "받지만 쓰지 않는다"]],
    exit: "0 성공, 1 깨진 기록이 있다, 2 사용법 오류",
  },
  "night morning": {
    command: "orch night morning",
    purpose:
      "지난 밤사이 기록을 보고서와 결정 필요 항목으로 바꾸고 지식 묶음을 준비한다. 처리하지 않은 기록 안내나 NIGHT-LOG 알림이 오면 다른 일보다 먼저 돌린다. 끊기면 다시 돌려 이어 간다. 메인 코디네이터만 부른다.",
    args: "[--repo DIR] [--run RUN]",
    options: [AT, ["--run", "지금 Run(기본 코디네이터 Run)"], NOT_MAIN],
    exit: "0 성공, 1 거절, 2 사용법 오류",
  },
  "night brief": {
    command: "orch night brief",
    purpose: `핵심을 밤사이 보고서에 넣어 같은 경로에 다시 그린다. 부를 때마다 통째로 바꾸고 빈 칸의 절은 그리지 않는다.
고르는 기준: 사용자가 모르면 손해인 것, 정해야 하는 것, 바꾸고 싶어 할 수 있는 결정. worker 의 허락 요청 같은 진행 과정은 전체 기록에만 둔다.`,
    args: "--file <JSON> [--report 경로] [--repo DIR]",
    options: [
      [
        "--file",
        `핵심 JSON. 예:
  {"lead": "결론 한두 문장",
   "tiles": [{"value": "3건", "label": "설명", "tone": "ok|warn|plain"}],
   "asks": [{"state": "decide|done|none", "text": "물은 것", "result": "결과나 권장안"}],
   "next": [{"when": "오늘 10시", "what": "일어날 일"}],
   "changes": [{"title": "달라진 것", "before": "전에는", "after": "이제는"}],
   "topics": [{"name": "주제", "prs": [12, 13], "what": "한 줄 설명"}],
   "decided": [{"what": "대신 정한 것", "why": "이유"}]}
  asks 는 물은 것을 모두 적는다. decide 의 수가 "지금 정할 것" 카드가 된다
  tiles 는 두 개까지, 덜 주면 "대신 정한 것" 의 수로 채운다. prs 는 NIGHT-REPORT 본문의 「머지한 PR」 번호만. 빠진 PR 은 "그 밖" 으로 묶인다`,
      ],
      ["--report", "다시 그릴 보고서(기본 마지막 NIGHT-REPORT)"],
      AT,
      ["--run", "받지만 쓰지 않는다"],
    ],
    exit: "0 다시 그림, 1 거절이나 실패(보고서는 그대로), 2 사용법 오류",
  },
}

export const FOLLOWUP_HELP: Record<string, HelpDoc> = {
  "followup list": {
    command: "orch followup list",
    purpose: "끝나지 않은 배포 뒤 할 일을 낸다.",
    args: "[--all] [--repo DIR]",
    options: [["--all", "끝난 항목도"], AT],
    exit: "0 성공, 1 깨진 기록이 있다, 2 사용법이나 설정 오류",
  },
  "followup done": {
    command: "orch followup done",
    purpose: "배포 환경에서 확인을 마친 뒤 부른다. 항목을 끝내고 그 PR 의 마무리(지시서 정리, 업무 완료, 보드)를 백그라운드로 다시 띄운다.",
    args: "<PR> [--note 글] [--no-finish] [--run RUN] [--repo DIR]",
    options: [["--note", "확인한 내용"], ["--no-finish", "마무리를 다시 띄우지 않는다"], ["--run", "마무리에 넘길 Run(기본 처음 값)"], AT, NOT_MAIN],
    exit: "0 성공, 1 없는 항목, 깨진 기록이나 띄우기 실패, 2 사용법이나 설정 오류",
  },
}

// 동작의 도움말. 동작을 모르면 동작마다 사용법 한 줄을 낸다
export function recordHelp(docs: Record<string, HelpDoc>, group: string, verb: string | undefined): string {
  const doc = verb ? docs[`${group} ${verb}`] : undefined
  return doc ? renderHelp(doc) : Object.values(docs).map(usageLine).join("\n")
}

const STUDY_RULES: NextRule[] = [
  [/^(?:같은 후보가|파일이) 이미 있다/, "그 파일의 본문에 새 근거를 더한다. 상태가 뺌이면 다시 적지 않는다"],
  [/^옮기지 않았다/, "겹친 번호의 --slug 를 바꿔 다시 실행한다"],
]

const FEEDBACK_RULES: NextRule[] = [
  [/^파일이 이미 있다/, "orch feedback list 로 보고 같은 문제면 다시 적지 않는다. 다른 문제면 다른 --slug 를 준다"],
  [/^REFUSED /, "원본의 꼴을 고친 뒤 같은 명령을 다시 실행한다"],
  [/^DRY-RUN [1-9]/, "위 미리보기를 확인하고 --apply 를 붙인다"],
  [/^READ-FAIL /, "그 저장소의 후보 파일 형식이나 폴더 권한을 고친 뒤 다시 부른다"],
]

const askLater = (id: string, step: number) => `오늘 결정 목록에서 함께 묻고, 답을 받아 미룬 일을 이어 갈 때 orch board step ${id} ${step} done`

// 있던 항목에 넣은 질문 줄은 1번이 아니라 그 줄의 번호를 안내한다
export const nightAskNext = (line: string, id: string, step: number) => withNext(line, askLater(id, step))

// 안내한 명령을 그대로 붙여 넣을 수 있게 작은따옴표로 감싼다
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

// `orch night add --section ask --keep` 의 거절. 질문만 옮기면 기록에서 무엇을 정했는지 알 수 없어 지금대로 둔다는 말과 권장안을 붙인다
export const nightKeepRefused = (question: string, recommend: string | null, repo: string | undefined) => {
  const decided = `${question} (지금대로 둔다${recommend ? `: ${recommend}` : ""})`
  return withNext("NIGHT-REFUSED 권장안이 지금대로 두기인 것은 묻지 않는다", `orch night add --section decided --text ${quote(decided)}${repo === undefined ? "" : ` --repo ${quote(repo)}`}`)
}

// `orch night add --item` 의 거절
export const nightItemRefused = (reason: string) => withNext(`NIGHT-REFUSED ${reason}`, "orch board list 로 항목 id 를 확인해 다시 부른다. 새 질문이면 --item 을 빼고 적는다")

// 적은 질문의 NIGHT-ADDED 줄에 붙이는 안내. open 은 함께 낸 NIGHT-OPEN 줄 수, total 은 보드의 열린 결정 필요 항목 수다
export function nightAskAddedNext(line: string, { recommended, open, total }: { recommended: boolean; open: number; total: number }): string {
  const hints = [
    recommended ? "" : '같은 명령에 --recommend "<권장안>" 을 붙여 다시 부른다. 앞의 줄에 권장안을 더한다',
    open ? `아래 NIGHT-OPEN 항목에 덧붙일 질문이면 같은 --text 에 --item <항목 id> 를 붙여 다시 부른다. 앞의 줄을 그 항목으로 옮긴다` : "",
    total > open ? `나머지 ${total - open}개는 orch board list --status decide 로 본다` : "",
  ].filter(Boolean)
  return withNext(line, hints.length ? hints.join(". ") : null)
}

const NIGHT_RULES: NextRule[] = [
  [/^NIGHT-BROKEN /, "그 파일을 고칠지 사용자에게 묻고, 고쳤으면 같은 명령을 다시 돌린다"],
  [/^NIGHT-REPORT .+\.md$/, "HTML 을 만들지 못했다. 이유와 요약만 채팅에 알린다"],
  [
    /^NIGHT-REPORT /,
    "아래 기록과 지금 상태를 보고 핵심을 JSON 으로 적어 orch night brief --file <JSON> 을 부른다. 보고서가 둘 이상이면 --report 로 이 경로를 준다. 꼴과 고르는 기준은 orch night brief --help. 그 뒤에 보고서를 열고 채팅에는 결론 한두 줄만 남긴다. 본문을 붙이지 않는다",
  ],
  [/^NIGHT-BRIEF /, "보고서를 열고 채팅에는 결론 한두 줄만 남긴다. 아래에 머지한 PR 번호가 나오면 topics 를 더해 한 번 더 부른 뒤 연다"],
  [/^NIGHT-BRIEF-REFUSED /, "JSON 이나 경로를 고쳐 같은 명령을 다시 부른다"],
  [/^NIGHT-BRIEF-FAIL /, "있던 보고서를 그대로 열고 이유를 함께 알린다"],
  [/^NIGHT-REPORTED /, "이미 보고했다. 다시 보고하지 않는다"],
  [/^NIGHT-ASK (\S+)/, (m) => askLater(m[1], 1)],
  [/^NIGHT-ASKED (night-ask-\S+)/, (m) => `옛 승인 카드다. 미답 질문을 결정 목록에 함께 모으고, 채팅에서 답받으면 orch board approval cancel ${m[1]} --reason chat`],
]

const FOLLOWUP_RULES: NextRule[] = [
  [/^FOLLOWUP #(\d+) (?:알림 보냄|배포 확인(?! 전\()) /, (m) => `배포 환경에서 확인한 뒤 orch followup done ${m[1]}`],
  [/^FOLLOWUP-MISSING /, "orch followup list --all 로 PR 번호를 확인한다"],
  [
    /^FOLLOWUP-BROKEN 깨진 /,
    '적힌 파일에서 되살릴 항목을 옆의 followups.json 의 items 에 합치고(파일이 없으면 {"items": []} 로 만든다), 적힌 파일을 다른 폴더로 옮긴 뒤 같은 명령을 다시 부른다. 그동안 PR 마무리도 멈춘다',
  ],
  [/^FOLLOWUP-BROKEN /, "적힌 파일을 JSON 으로 읽히게 고친 뒤 같은 명령을 다시 부른다. 되살릴 항목이 없을 때만 다른 폴더로 옮긴다. 그동안 PR 마무리도 멈춘다"],
  [/^FOLLOWUP-BOARD-FAIL /, "그 보드 항목의 상태를 orch board 로 직접 고친다"],
  [/^FINISH-START-FAIL (\d+)/, (m) => `이유를 고친 뒤 orch followup done ${m[1]} 를 다시 부른다`],
]

const apply = (rules: NextRule[]) => (line: string) => withNext(line, nextAction(line, rules))
export const studyNext = apply(STUDY_RULES)
export const feedbackNext = apply(FEEDBACK_RULES)
export const nightNext = apply(NIGHT_RULES)
export const followupNext = apply(FOLLOWUP_RULES)
