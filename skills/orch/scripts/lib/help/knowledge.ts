// knowledge 묶음의 도움말과 `다음:` 규칙. 동작은 knowledge/knowledge-candidates.ts 머리 주석이 설명한다.
// `다음:` 은 명령이 화면에 내는 자리에서만 붙인다. lib/records 가 돌려주는 줄은 그대로다.
import type { HelpDoc } from "./format.ts"
import { renderHelp, usageLine } from "./format.ts"
import { nextAction, withNext } from "./next.ts"
import type { NextRule } from "./next.ts"

const REPO: [string, string] = ["--repo", "대상 저장소(기본 작업 폴더). 후보는 주 checkout 의 orch 루트에 쌓인다"]
const NOT_MAIN: [string, string] = ["--not-main", "이유. 메인이 아닌 Run 에서 우회해 바꾼다"]

// `orch knowledge --help` 의 동작 목록 뒤에 붙는 글. 어느 후보로 적을지와 넘기는 순서다. 적는 기준은 knowledge add 에 있다
export const KNOWLEDGE_GUIDE = `어디에 적나(알게 된 바로 그때 적는다. 둘에 걸리면 맞는 부분을 따로 적는다)
  업무를 하려면 알아야 하는 오래가는 사실: orch knowledge add. 예: 배포 서버의 DNS 설정은 운영 담당에게 요청해야 바뀐다
  저장소 밖에서도 통하는 일반 기술 개념: orch study add
  스킬과 도구의 사용법, 제약, 오류. 외부 시스템의 동작이라도 그 스킬만 읽으면 되는 사실: orch feedback add
  코드와 설정으로 알 수 있는 사실: 그 코드와 설정 문서
  오류 확인 절차, 장애 대응 기록, 응급 조치: 그 업무 글
넘기기
  orch night morning 이 묶음을 만들고, 같은 날 더 모은 후보는 bundle 로 묶는다. 사용자가 카드를 승인한 뒤에만 보낸다.
  --repo-doc 후보는 넘기지 않는다. 사용자가 고르면 이 저장소의 문서 PR 로 고치고 넘김으로 닫는다.
공개 층(knowledge.repo 가 fos-skills)
  --layer 공개 에는 공개 도구의 설정 화면 위치와 필요한 맥락만 적는다. 출처는 공식 링크나 \`공개 화면 <날짜>: <다시 해 보는 방법>\`. 설정 값, 계정 이름, 내부 화면, 사내 주소는 적지 않는다.
  관련 작업 전에 search 로 읽는다. 오래된 문서를 다시 확인했으면 같은 주제로 --fix 에 사실과 근거를 적는다.
  뺀 주제도 다시 적으면 새 후보다. 다시 보낼지는 사용자가 정한다.
`

export const ADD: HelpDoc = {
  command: "orch knowledge add",
  purpose: [
    "지식 후보를 적는다. 이 업무를 하려면 알아야 하는 핵심 사실만 적는다(서비스 구조, 담당과 절차, 결정). 두 조건을 모두 채워야 한다.",
    "1. 몇 달 뒤에도 맞는다. 날짜가 붙은 조사 결과, 실측 수치, 지금 상태는 아니다",
    "2. 소스코드, 설정, 저장소 문서, 그 서비스의 위키로 알 수 없다",
    "공개 도구의 사용법과 오류, 한 번의 장애 대응이나 일회성 조치는 적지 않는다. 비밀값, 이메일 주소, 사람 이름은 적지 않고 역할로 쓴다.",
    "일반 기술 개념은 orch study add, 스킬과 도구의 동작 문제는 orch feedback add 다.",
  ].join("\n"),
  args: "--criteria-checked --layer 층 --topic 주제 --fact 사실 [--source 출처] [--repo-doc 경로 | --fix 쪽 경로] [--repo DIR]",
  options: [
    ["--criteria-checked", "두 조건을 확인했다는 표시. 없으면 저장하지 않는다"],
    ["--layer", "제안하는 층. 설정 knowledge.layers 가 있으면 그 가운데 하나"],
    ["--topic", "같은 층과 주제의 열린 후보에는 사실 줄이 더해진다"],
    ["--fact", "한 줄 사실. 날짜, 조사에서, 실측 으로 시작하면 거절"],
    ["--source", "링크, 메일 제목, 날짜가 적힌 담당자 확인. 비면 보류로 남고 넘기지 않는다"],
    ["--repo-doc", "이 저장소 문서가 원본이면 그 경로(넘기지 않는다)"],
    ["--fix", "맥락 문서의 틀린 쪽 <층>/<파일>. --fact 에 맞는 사실"],
    REPO,
  ],
  exit: "0 저장, 1 저장 안 함, 2 사용법 오류",
}

export const LIST: HelpDoc = {
  command: "orch knowledge list",
  purpose: "후보를 `id 종류 층 상태 주제`(탭 구분)로 낸다.",
  args: "[--open] [--repo DIR]",
  options: [["--open", "보류, 후보, 보냄만"], REPO],
  exit: "0 성공, 2 사용법 오류",
}

export const SET: HelpDoc = {
  command: "orch knowledge set",
  purpose: "후보를 뺌이나 넘김으로 바꾼다. 사용자 결정이나 문서 PR 뒤에 코디네이터가 부른다. 뺌의 이유가 이미 뺀 후보와 같으면 스킬 개선 후보가 하나 생긴다.",
  args: "--id ID --status 뺌|넘김 --note 글 [--repo DIR]",
  options: [["--id", "list 의 첫 칸"], ["--status", "뺌, 넘김"], ["--note", "뺌은 이유, 넘김은 PR 주소"], REPO],
  exit: "0 바꿈, 1 거절, 2 사용법 오류",
}

export const BUNDLE: HelpDoc = {
  command: "orch knowledge bundle",
  purpose: "아침 처리의 묶음 단계만 돌린다. 회신을 읽고 오늘 보낼 후보의 본문을 만든다(날짜는 06시 경계). 메인 코디네이터만 부른다.",
  args: "[--rebuild] [--repo DIR]",
  options: [["--rebuild", "오늘 묶음을 지금 후보로 다시 만든다. 보내기를 시작했으면 거절"], REPO, NOT_MAIN],
  exit: "0 성공, 1 거절, 2 사용법 오류",
}

export const SEND: HelpDoc = {
  command: "orch knowledge send",
  purpose:
    "승인된 묶음 카드를 확인하고 빼지 않은 후보를 맥락 문서 저장소 메인에 요청 하나로 보낸다. 카드 승인은 board approval check 대신 이 명령이 확인하고, 승인 전에는 아무것도 보내지 않는다. 묶음마다 따로 승인받는다. 메인 코디네이터만 부른다.",
  args: "--card ID (--version V | --chat --version V) [--direct] [--run RUN] [--repo DIR] [--open-main 답 [--agent 이름] [--model 이름] [--after-unknown 시각]]",
  options: [
    ["--card", "KNOWLEDGE-BUNDLE 줄의 카드 id"],
    ["--version", "승인 신호의 버전. 채팅 승인이면 확인한 카드 버전"],
    ["--chat", "채팅 승인. 카드를 닫고 보낸다"],
    ["--direct", "보내지 않고 본문 파일만 만든다"],
    ["--run", "지금 Run(기본 코디네이터 Run)"],
    ["--open-main", "받는 메인이 없을 때 사용자 답. MAIN-OPEN-ASK 를 보고 준다"],
    ["--agent", "열 메인의 에이전트 claude|codex"],
    ["--model", "열 메인의 모델"],
    ["--after-unknown", "MAIN-OPEN-UNKNOWN 안내의 시각"],
    REPO,
    NOT_MAIN,
  ],
  exit: "0 보냄이나 안내, 1 거절이나 실패, 2 사용법 오류",
}

export const MOVED: HelpDoc = {
  command: "orch knowledge moved",
  purpose: "from-workers/knowledge/ 의 파일을 후보로 옮겼거나 옮길 것이 없다고 적는다. 파일은 고치지 않는다. 내용이 바뀌면 harvest 에 다시 나온다.",
  args: "--file 경로 (--id ID[,ID...] | --none 이유) [--repo DIR]",
  options: [["--file", "작업 폴더 기준 경로"], ["--id", "옮겨 적은 후보 id"], ["--none", "옮길 것이 없는 이유"], REPO],
  exit: "0 적음, 1 거절, 2 사용법 오류",
}

export const HARVEST: HelpDoc = {
  command: "orch knowledge harvest",
  purpose: "from-workers/knowledge/ 에서 아직 옮기지 않은 지식 파일을 낸다.",
  args: "[--repo DIR]",
  options: [REPO],
  exit: "0 성공, 1 옮김 기록을 읽지 못함",
}

export const SEARCH: HelpDoc = {
  command: "orch knowledge search",
  purpose: "관련 작업을 시작할 때 머지된 공개 지식 문서를 주제로 찾는다(설정 knowledge.public_remote). NONE 은 문서가 없다는 뜻이고 FAIL 은 조회 실패다.",
  args: "--topic 주제 [--repo DIR]",
  options: [["--topic", "찾을 주제"], REPO],
  exit: "0 결과나 없음, 1 조회 실패, 2 사용법 오류",
}

export const PUBLIC: HelpDoc = {
  command: "orch knowledge public",
  purpose:
    "받는 fos-skills 메인이 공개 원고를 확인한다. 확인해야 승인 카드가 생기고, 승인하면 루프가 PR 하나로 올린다. 공개 지식 요청(전송 ID knowledge-public-)은 루프가 받고 닫으니 accept, done 을 부르지 않는다. 진행은 `orch paths state/loop.log` 가 내는 파일의 KNOWLEDGE-PUBLIC 줄에 남는다. 구체적인 설정 값, 계정 이름, 내부 화면, 사내 주소가 없음을 직접 보고 남긴다.",
  args: "--bundle 묶음 (--version V --confirm 근거 [--by 역할] | --exclude ID --reason 이유 | --edit 경로 --file 본문) [--repo DIR]",
  options: [
    ["--bundle", "KNOWLEDGE-PUBLIC-REVIEW 줄의 묶음"],
    ["--version", "확인한 원고 버전"],
    ["--confirm", "공식 링크나 공개 화면을 열어 값이 없음을 확인한 근거"],
    ["--by", "확인한 역할"],
    ["--exclude", "뺌으로 닫을 후보 id"],
    ["--reason", "빼는 이유"],
    ["--edit", "본문을 바꿀 공개 문서 경로. 새 버전으로 다시 확인받는다"],
    ["--file", "바꿀 본문 파일"],
    REPO,
  ],
  exit: "0 적음, 1 거절, 2 사용법 오류",
}

export const KNOWLEDGE_HELP: Record<string, HelpDoc> = {
  "knowledge add": ADD,
  "knowledge list": LIST,
  "knowledge set": SET,
  "knowledge bundle": BUNDLE,
  "knowledge send": SEND,
  "knowledge moved": MOVED,
  "knowledge harvest": HARVEST,
  "knowledge search": SEARCH,
  "knowledge public": PUBLIC,
}

// 동작의 도움말. 동작을 모르면 동작마다 사용법 한 줄을 낸다
export function knowledgeHelp(verb: string | undefined): string {
  const doc = verb ? KNOWLEDGE_HELP[`knowledge ${verb}`] : undefined
  return doc ? renderHelp(doc) : Object.values(KNOWLEDGE_HELP).map(usageLine).join("\n")
}

const RETRY = "이유를 고친 뒤 같은 명령을 다시 부른다"

const RULES: NextRule[] = [
  // 넘길 곳이 없으면 승인받아도 보내지 못해 카드 안내보다 먼저 맞춘다
  [/^KNOWLEDGE-BUNDLE .*맥락 문서 저장소 설정이 없다/, "사용자에게 알린다. 설정하기 전에는 카드를 올리지 않고, 설정한 뒤 orch knowledge bundle --rebuild 로 다시 만든다"],
  [/^KNOWLEDGE-MISSING /, "그 칸을 채워 다시 적는다"],
  [/^KNOWLEDGE-UNCHECKED/, "두 조건(몇 달 뒤에도 맞고, 코드나 문서로 알 수 없다)을 확인한 뒤 --criteria-checked 를 붙인다"],
  [/^KNOWLEDGE-REFUSED /, "오래가는 사실이면 그 말을 빼고 고쳐 적는다. 한 번의 조사 결과면 적지 않는다"],
  [/^KNOWLEDGE-SECRET /, "그 값을 빼거나 역할로 바꿔 다시 실행한다"],
  [/^KNOWLEDGE-LAYER \S+ (\S+)/, (m) => `--layer 를 ${m[1]} 가운데 하나로 준다`],
  [/^KNOWLEDGE-DROPPED /, "다시 적지 않는다. 뺀 이유가 지금은 틀렸으면 사용자에게 알린다"],
  [/^KNOWLEDGE-FILE /, '읽고 후보를 적은 뒤 orch knowledge moved --file <경로> --id <후보 id>, 적을 것이 없으면 --none "<이유>"'],
  [/^KNOWLEDGE-MOVE-REFUSED /, "orch knowledge harvest 의 경로와 list 의 id 를 확인해 다시 부른다"],
  [
    /^KNOWLEDGE-BUNDLE (\S+) .*?(?: 카드 (\S+))?$/,
    (m) =>
      `본문을 content-preview 의 GitHub 미리보기로 HTML 로 만들고 orch board approval add ${m[2] ?? `knowledge-${m[1]}`} --kind post --preview <HTML> --title "지식 묶음 ${m[1]}" --then "빼지 않은 후보를 맥락 문서 저장소로 보낸다" 로 올린다. 같은 카드가 이미 있으면 --replace 를 붙인다. 채팅에는 개수만 알리고, 뺄 후보는 set --status 뺌 뒤 bundle --rebuild, 승인 뒤에는 orch knowledge send 로 보낸다`,
  ],
  [/^KNOWLEDGE-REPLY-UNKNOWN /, "상태는 그대로다. 다음 아침에 다시 읽는다"],
  [/^KNOWLEDGE-REPLY /, "사용자에게 한 줄로 보고한다"],
  [/^KNOWLEDGE-REPLY-MISMATCH R(\d+)/, (m) => `orch request get ${m[1]} 의 결과를 사용자에게 보이고 후보마다 확인받아 orch knowledge set 으로 적는다`],
  [/^KNOWLEDGE-APPROVED (\S+) (\d+)/, (m) => `승인받은 묶음을 orch knowledge send --card ${m[1]} --version ${m[2]} 로 먼저 보낸다. 그 뒤 새 후보를 다시 묶는다`],
  [/^KNOWLEDGE-REBUILD-REFUSED /, "새 후보가 있으면 --rebuild 없이 orch knowledge bundle 로 추가 묶음을 만든다"],
  [/^KNOWLEDGE-FAIL /, "이유를 고친 뒤 orch knowledge bundle 을 돌린다"],
  [/^KNOWLEDGE-SEND-FAIL (?!.*bundle --rebuild)/, `${RETRY}. 카드는 다시 누르지 않는다. 카드가 바뀌었으면 최신 미리보기로 다시 승인받는다`],
  [/^KNOWLEDGE-NO-MAIN /, "이어지는 안내를 따른다. MAIN-OPEN-ASK 면 사용자에게 묻고 승인받아 --open-main 으로 이어 보낸다. 안내가 없으면 그 저장소의 메인을 열거나 --direct 를 쓴다"],
  [/^KNOWLEDGE-(?:SELF|DIRECT) /, "본문 파일을 맥락 문서 저장소의 스킬로 처리하고 후보마다 orch knowledge set 으로 결과를 적는다"],
  [/^APPROVAL-REJECT 이미 사용한 승인이다/, "이미 보냈는지 orch knowledge list 로 확인한다. 보내지 못했으면 orch knowledge bundle 로 새 카드를 만들어 다시 승인받는다"],
  [/^APPROVAL-REJECT /, "보내지 않는다. 이 이유를 사용자에게 알려 묻는다"],
  [/^KNOWLEDGE-PUBLIC-REFUSED /, RETRY],
  [/^KNOWLEDGE-PUBLIC-HOLD \S+ 공개 검사:/, "그 후보를 orch knowledge public 의 --exclude 로 빼거나 --edit 로 고친다"],
  [/^KNOWLEDGE-PUBLIC-HOLD /, "이유를 해결한다. 설정 knowledge.public_sources 는 사용자에게 확인받은 뒤 둔다"],
  [/^KNOWLEDGE-PUBLIC-REVIEW /, "원고를 읽고 공식 링크나 공개 화면을 열어 구체적인 값이 없는지 확인한 뒤에만 남긴다. 뺄 후보와 고칠 본문은 orch knowledge public --help"],
  [/^KNOWLEDGE-PUBLIC-REVISE /, "메모대로 orch knowledge public 의 --edit 로 고치고, 새 버전을 다시 --confirm 한다"],
  [/^KNOWLEDGE-PUBLIC-(?:WAIT|REJECT-FAIL|REPLY-FAIL) /, "루프가 다음 회차에 다시 한다. 이어서 나오면 이유를 확인한다"],
  [/^KNOWLEDGE-PUBLIC-FAIL /, "문서가 없다는 뜻이 아니다. 설정 knowledge.public_remote 와 네트워크를 확인해 다시 찾는다"],
]

export function knowledgeNext(line: string): string {
  return withNext(line, nextAction(line, RULES))
}

// 저장은 했지만 같은 문장이 문서에 있을 때
export function documentMatchNext(line: string, id: string): string {
  return withNext(line, `그 문서에 이미 있으면 orch knowledge set --id ${id} --status 뺌 --note "<이유>" 로 뺀다`)
}
