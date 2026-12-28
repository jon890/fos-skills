// spec 묶음의 도움말과 `다음:` 규칙. 검사와 출력 줄의 자세한 설명은 spec/ 스크립트마다 머리 주석에 있다.
// 칸마다 고르는 기준은 templates/spec-work.md 의 안내 주석이 갖고, 칸의 형식은 lib/spec/spec-frontmatter.ts 가 검사한다.
import type { HelpDoc } from "./format.ts"
import { nextAction, withNext } from "./next.ts"
import type { NextRule } from "./next.ts"

const REPO: [string, string] = ["--repo", "대상 저장소(기본 작업 폴더의 저장소)"]

// `orch spec --help` 의 동작 목록 뒤에 붙는 글. 어느 동작 하나의 것이 아닌 작성법이다
export const SPEC_GUIDE = `기능 루프(새 사용자 동작, 도메인 판단의 의미, API 나 저장 구조를 바꾸거나 PR 여럿으로 나뉘는 일)
  버그 수정, 정리와 삭제, 허용 범위의 설정 값, 측정, 오타는 루프 없이 맡긴다.
  차례는 spec, technical-design, implementation 이다. 새 worker 가 단계마다 PR 하나를 맡는다. 확인받은 스펙이나 설계 다음부터 시작한다. 계획만 맡기면 templates/spec-plan.md 를 쓴다.
  앞 단계가 머지됐거나 결정에 답하면 다시 묻지 않고 다음 지시서를 써서 바로 띄운다. 새 사용자 결정이나 허락 밖의 real 쓰기와 배포만 묻는다.
  사용자가 결정에 모두 답하고 스펙을 확인했으면 spec 과 설계 PR 은 승인을 더 기다리거나 Draft 로 두지 않고 머지한다. 열린 결정이 있으면 먼저 묻는다.
  verify 가 미완료면 그 보고가 적은 단계로 돌려보내고, 고친 뒤 다시 검증한다. 스펙을 코드에 맞추지 않는다.
  기능이 끝나 공통화 후보가 모였거나 정리를 요청받으면 docs-consolidate 를 맡긴다.
지시서 쓰기
  templates/spec-work.md 를 \`orch paths --ensure specs\` 아래 spec-<워크트리 이름>.md 로 복사해 채운다. 남의 PR 리뷰는 orch spec review <PR>, 인수 검증은 templates/spec-verify.md 를 쓴다.
  명령으로 결과를 재고 방법을 스스로 고를 수 있으면 목표와 채점 절을 쓴다.
  클라우드에 맡기면 검증 여부도 적는다. 삭제, 저장 형식, 머지 판정, 권한, 비밀값은 merge.verification, 그 밖은 cloud: only 와 merge.no_verification.
  같은 파일이나 화면, 문서를 고치면 앞 PR 의 머지를 기다린다. lint 는 paths 의 겹침만 찾는다.
  git fetch origin 뒤 띄울 지시서를 orch spec lint 에 함께 넘긴다.
`

const LINT: HelpDoc = {
  command: "orch spec lint",
  purpose: `띄우기 전에 지시서의 형식, 담당 겹침, 없는 경로를 찾는다. 이번에 띄울 지시서를 모두 함께 넘겨야 서로 겹치는 것이 보인다. spec-common.md 는 넘기지 않는다. SPEC-ERROR 는 고쳐야 띄울 수 있고 SPEC-WARN 은 막지 않는다. 고칠 법은 줄 끝의 \`다음:\` 이 알린다. 의도한 발견(담당 겹침 등)은 orch worker launch --lint-ack 으로 넘긴다. 보드, 선택(worker 칸), 전환(처음 띄우는 옛 줄 형식), 원격, 프론트매터, 작업 경로(산출물을 쓸 자리를 정한 줄)는 넘기지 못한다.
  작업 지시서에서 측정할 개선 목표에 목표와 채점 절이 없거나 그 절에 빈 칸이 있으면 경고한다.`,
  args: "<지시서>... [--check-overlay] [옵션] | --plan <계획 폴더> <지시서>",
  options: [
    ["--check-overlay", "오버레이와 설정이 가리키는 파일이 기준 브랜치에 있는지도 본다. 지시서 없이도 된다"],
    ["--base", "--check-overlay 와 상대경로 스펙이 볼 브랜치"],
    ["--plan", "paths 밖 계획 파일을 도는 작업의 실제 변경과 대조한다. 겹치지 않으면 PLAN-PATHS-EXTRA 로 알린다"],
    ["--active", "이미 띄운 지시서. 겹침만 본다. 여러 번 준다"],
    ["--overlay", "오버레이 파일. 저장소가 더 막을 경로와 문구는 그 `## spec-lint` 절에 적는다"],
    REPO,
    ["--json", "발견 목록을 JSON 으로"],
  ],
  exit: "0 막을 발견 없음, 1 SPEC-ERROR 또는 PLAN-PATHS-MISSING(겹침이나 변경 조회 실패), 2 사용법이나 읽기 오류",
}

const REVIEW: HelpDoc = {
  command: "orch spec review",
  purpose: `남의 PR 을 읽고 리뷰만 쓰는 worker 의 지시서를 만든다. 먼저 필요한지 본다.
  queue.auto_review 에 review_checks 나 trusted_bots 가 있으면 지금 HEAD 의 그 리뷰 결과와 해결된 스레드로 충분하다.
  아니면 PR 본문의 독립 리뷰 절을 본다. 리뷰한 커밋이 준비됨의 head 이거나 그 뒤 push 가 재리뷰가 필요 없는 것(P3 이하 수정)뿐이면 충분하다.
  절이 없거나 돌리지 못한 이유만 있으면 이 세션에서 code-review 로 리뷰하고, 부족할 때만 부른다.
구현한 쪽과 다른 제공자에서 구현 모델과 같은 등급 이상인 모델을 고르고(orch routing models --grades) PR 번호, 브랜치, 보드 칸을 채운다. 등급 표의 리뷰 후보는 등급이 낮아도 되고, 그 밖의 낮은 모델은 띄우기가 거절한다. 일부러 낮출 때만 launch 에 --grade-ack. 구현 모델을 모른다는 경고가 나오면 직접 확인한다. 믿는 봇이나 리뷰 CI 를 설정한 저장소는 만들지 않고 기다릴 대상을 알린다. worker 가 끝나면 PR 에 등록된 리뷰의 등급별 건수 표를 직접 확인한다. 이 일에는 준비됨 보고가 없다.`,
  args: "<PR> [옵션]",
  options: [
    ["--review-worker", "봇이나 리뷰 CI 가 있어도 만든다"],
    ["--impl-agent", "claude, codex, grok. 이력에 구현한 worker 가 없거나 기록이 서로 다를 때만 준다"],
    ["--out", "만들 파일. 같은 PR 을 다시 리뷰하면 spec-review-pr-<N>-<꼬리>.md 로 준다. 브랜치도 그 꼬리를 쓴다"],
    ["--force", "있는 파일을 덮는다. 채운 배경이 사라진다"],
    ["--specs-dir", "지시서 폴더(기본 orch paths specs)"],
    REPO,
  ],
  exit: "0 만들었거나 봇이나 CI 를 기다린다, 1 만들지 못했거나 이미 있다, 2 사용법 오류",
}

const MIGRATE: HelpDoc = {
  command: "orch spec migrate",
  purpose:
    "프론트매터가 없는 옛 줄 형식 지시서를 새 형식으로 바꾼다. 기본은 미리보기다. 새로 띄울 지시서만 바꾸고, 이미 띄운 일의 재시도와 후속은 옛 형식으로 끝내도 된다. 허락은 자연어라 추정이다. 미리보기의 허락 원문과 대조해 그 일에 이미 허락된 동작만 --permissions 로 준다. 한 파일에 두 형식을 섞으면 오류다.",
  args: "<지시서> [--permissions <목록>] [--common <경로>] [--write]",
  options: [
    ["--permissions", "쉼표로 잇는다. push, pr-create, pr-ready, ci-rerun, review-comment, pr-comment. 허락이 없으면 빈 값"],
    ["--common", "공통 지시서의 절대경로. 지시서에 없을 때 준다"],
    ["--write", "파일을 바꾼다. 허락 줄이 있으면 --permissions 가 필요하다"],
  ],
  exit: "0 미리보기, 바꿈, 이미 새 형식. 1 옮길 수 없음(이유가 아래 줄에 나온다), 2 사용법이나 읽기 오류",
}

const COMMON_CHECK: HelpDoc = {
  command: "orch spec common-check",
  purpose:
    "저장소의 공통 지시서가 띄울 수 있는 상태인지 본다. 값(검증 명령 등)은 설정 worker.common 에, 고유 규칙은 지시서 폴더의 spec-common.md 에 목록 항목으로 적는다. 스킬의 공통 규칙(templates/spec-common.md) 하나를 다르게 하려면 항목 첫 줄 끝에 `<!-- orch-rule: <그 규칙 이름> -->` 을 붙인다. 그 규칙 대신 저장소 문장만 나온다. 규칙을 빼는 방법은 없다. 스킬 문서는 `skills/<스킬>/references/<파일>` 로 적는다. 고친 내용은 새로 띄우는 worker 부터 받는다.",
  args: "[--repo DIR]",
  options: [["--repo", "대상 저장소. 없으면 Orca 에 등록된 저장소를 모두 본다"]],
  exit: "0 모두 COMMON-OK, 1 옛 사본이나 범위 문장(COMMON-SCOPE), 빠진 값, 저장소 오류, 2 사용법이나 조회 오류, 볼 저장소가 없음",
}

const COMMON_MIGRATE: HelpDoc = {
  command: "orch spec common-migrate",
  purpose:
    "저장소에 복사해 둔 옛 공통 지시서를 고유 규칙만 남긴 파일로 정리한다. 기본은 미리보기다. 사본이 남으면 worker 를 새로 띄우지 못한다. MIGRATE-KEEP 은 남길 줄, MIGRATE-CHANGED 는 최신 규칙으로 바뀌어 지워질 줄이다. 지워질 줄을 지키려면 사본의 이름 표시에 keep 을 붙이고 다시 본다. 공통 규칙과 뜻이 같은 줄이 남으면 사본에서 지운다. MIGRATE-BLOCKED 는 값을 정하거나 설정과 사본의 값을 같게 맞춰 푼다. 적용한 뒤 common-check 를 다시 돌리고, 실패로 빠진 띄우기 대기는 다시 띄운다. 사본은 Git 에 없어 컴퓨터마다 따로 정리한다. 되돌리는 명령은 적용 출력에 나오며 적힌 차례대로 한다.",
  args: "[--repo DIR] [--file FILE] [--apply --confirm <지문>]",
  options: [REPO, ["--file", "지시서의 common 이 다른 곳을 가리킬 때 그 파일"], ["--apply", "정리한다. --confirm 과 함께"], ["--confirm", "미리보기의 MIGRATE-FINGERPRINT 값"]],
  exit: "0 미리보기, 적용, 바꿀 것 없음. 1 막는 이유가 있거나 지문이 다르다, 2 사용법이나 파일 오류",
}

const LINE: HelpDoc = {
  command: "orch spec line",
  purpose: "worker 에게 보낼 첫 지시 한 줄(지시서 경로와 허락 범위)을 낸다. orch worker launch 가 스스로 만들므로 확인할 때만 쓴다.",
  args: "<지시서> [--require-permission]",
  options: [["--require-permission", "옛 줄 형식에 `허락:` 줄이 없으면 1 로 끝난다"]],
  exit: "0 만들었다, 1 형식 오류나 허락 줄 없음, 2 사용법이나 읽기 오류",
}

export const SPEC_HELP = {
  "spec lint": LINT,
  "spec review": REVIEW,
  "spec migrate": MIGRATE,
  "spec common-check": COMMON_CHECK,
  "spec common-migrate": COMMON_MIGRATE,
  "spec line": LINE,
} satisfies Record<string, HelpDoc>

// ---- 출력 줄의 할 일 ---------------------------------------------------------------------------------------------

// 막을 발견의 종류마다 할 일. 글이 이미 고치는 법을 말하는 종류(단계, 전환, 원격, 허락, 인계, 첨부, 자료, 프론트매터)는 적지 않는다
const ERROR_NEXT: Record<string, string> = {
  겹침: '담당을 나누거나 앞 PR 이 머지된 뒤 띄운다. 의도한 겹침이면 `orch worker launch --lint-ack "<이유>"`',
  코디네이터: "그 경로를 담당에서 뺀다. 고쳐야 하면 코디네이터가 고친다",
  소유: "그 경로를 담당에서 빼고 소유한 지시서에 맡긴다",
  없음: "이름을 고친다. 새로 만들 함수면 그 줄을 `예외:` 로 시작한다",
  금지: "그 요구를 뺀다. 꼭 필요하면 그 줄을 `예외:` 로 시작한다",
  선택: "표의 후보로 고치거나, 후보 밖을 고른 이유(새 형식은 `worker.outside`)를 적는다",
  루프: "스펙이 있으면 사용자에게 확인받고, 없으면 새로 쓰는 단계부터 맡기고, 작은 고침이면 루프 없이 가는 이유를 적는다",
  "작업 경로": "그 줄에서 쓸 자리를 빼고 만들 파일의 목적이나 이름만 적는다. 이미 있는 파일을 읽으라는 경로는 적어도 된다. --lint-ack 으로 넘기지 못한다",
  오버레이: "오버레이면 파일을 고치고, 설정이면 `orch config set` 으로 경로를 고친다. 기준 브랜치가 main 이 아니면 --base 로 준다",
}
const WARN_NEXT: Record<string, string> = {
  "겹침 경고": "같은 파일이나 화면을 고치면 앞 PR 이 머지된 뒤 띄운다. 아니면 그대로 띄운다",
  공통: "저장소의 공통 지시서나 설정을 고친다. 옛 사본, 빠진 값, 틀린 규칙 이름은 띄우기가 막을 수 있다. 확인은 `orch spec common-check`",
  전환: "처음 띄우는 지시서면 `orch spec migrate <지시서>` 로 옮긴다. 이미 띄운 일의 후속이면 그대로 둔다",
}

// 붙일 항목을 정하지 못한 「보드」 발견. 고를 칸은 글에 있고 여기서는 고르는 기준을 말한다. 다른 「보드」 발견은 글이 고칠 값을 말한다
const BOARD_UNDECIDED = /붙일 보드 항목(?:을 찾지 못했다|이 둘 이상이다)/
const BOARD_NEXT = "이어지는 일이면 그 항목의 id, 새 일이면 새 항목, 한 번 하고 끝나는 일이면 항목 없음과 이유를 고른다. --lint-ack 으로 넘기지 못한다"

// 짧은 출력의 발견 한 줄. `orch spec lint` 와 띄우기가 함께 쓴다
export function lintLine(finding: { kind: string; blocking: boolean }, rendered: string): string {
  const action = finding.blocking && finding.kind === "보드" && BOARD_UNDECIDED.test(rendered) ? BOARD_NEXT : (finding.blocking ? ERROR_NEXT : WARN_NEXT)[finding.kind]
  return withNext(`${finding.blocking ? "SPEC-ERROR" : "SPEC-WARN"} ${rendered}`, action ?? null)
}

const RULES: NextRule[] = [
  [/^REVIEW-SPEC-FILL /, "그 자리를 채우고 `orch spec lint <지시서>` 뒤에 띄운다"],
  [/^REVIEW-SPEC-EXISTS /, "같은 PR 을 다시 리뷰하면 --out 에 `-<꼬리>` 를 붙인 이름을 준다. 덮으려면 --force(채운 배경이 사라진다)"],
  [/^REVIEW-SPEC-(?:BOT|CI)-WAIT /, "그 리뷰를 기다린다. 따로 리뷰 worker 를 맡기려면 --review-worker 를 붙인다"],
  [/^MIGRATE-PREVIEW /, "허락 원문과 추정한 허락을 대조하고 `--write --permissions <허락한 동작>` 으로 바꾼다"],
  [/^MIGRATE-WRITTEN /, "`orch spec lint` 로 검사한다"],
  [/^MIGRATE-FAIL /, "아래 이유를 고치고 다시 돌린다"],
]

// 파일 이름으로 끝나는 줄이 많아 마침표 없이 붙인다. 붙이면 경로로 읽힌다
export function specNext(line: string): string {
  const action = nextAction(line, RULES)
  return action === null ? line : `${line} 다음: ${action}`
}
