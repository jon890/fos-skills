// doctor 묶음의 도움말과 `다음:` 규칙. 줄의 뜻은 scripts/doctor/orch-doctor.ts 머리 주석이 설명한다.
import type { HelpDoc } from "./format.ts"
import { nextAction, withNext } from "./next.ts"
import type { NextRule } from "./next.ts"

export const DOCTOR: HelpDoc = {
  command: "orch doctor",
  purpose:
    "설치본, 실행 환경, 저장소 설정, 상주 루프를 점검해 판정 줄을 낸다. 스킬을 열 때마다 부른다. 줄의 `다음:` 이나 아래 들여 쓴 명령을 따른다. 동작: migrate-hooks, gh-usage, install-cli, trust-hooks.",
  args: "[--run Run] [--repo DIR] [--dry-run | --apply] [--skip-version] [--skip-questions] [--skill-dir DIR] [--remote URL] [--branch 이름] [--full]",
  options: [
    ["--run", "미답변 질문과 worker 도 본다. session-resume 이벤트를 낸다"],
    ["--repo", "핸들러와 설정을 볼 저장소(기본 작업 폴더의 주 checkout)"],
    ["--apply", "옛 SSH 소켓 경로를 갱신한다. --dry-run 과 함께 쓰지 않는다"],
    ["--dry-run", "Codex hook 신뢰를 기록하지 않고 보인다. 처리한 개선 후보도 옮기지 않는다"],
    ["--skip-version", "설치본 비교를 건너뛴다"],
    ["--skip-questions", "질문 조회를 건너뛴다"],
    ["--skill-dir", "볼 스킬 폴더"],
    ["--remote", "원본 저장소(기본 마켓플레이스 clone 의 origin)"],
    ["--branch", "원본 브랜치(기본 main)"],
    ["--full", "`안내:` 줄도 낸다"],
  ],
  exit: "0 통과(경고 줄과 `자동갱신` 이 붙은 STALE 은 있을 수 있다), 1 STALE, MISSING, UNANSWERED, INVALID-CONFIG, 2 사용법 오류",
}

// `orch doctor --help` 뒤에 붙는 글. 세션을 열 때의 순서다
export const DOCTOR_GUIDE = `세션을 열 때의 순서
  1. 압축 뒤면 훅이 넣은 목록부터 본다. 항목마다 지금 상태를 확인해 이어 가거나 사용자에게 묻는다.
  2. orch doctor 의 줄마다 할 일을 한다. NIGHT-LOG 가 있으면 다른 일보다 먼저 한다. 할 일이 없는 줄은 넘긴다.
  3. orch status 에서 꺼진 상주 루프만 orch loop start 로 다시 시작한다.
  4. orch worker adopt 의 목록을 검토하고 이어받을 것에만 --apply 를 준다.
  5. worker 를 띄우기 전에 저장소의 .orch/overlay.md 를 읽는다. 스킬의 규칙과 다르면 오버레이를 따른다.
  저장소에서 처음 쓰거나 설정을 다시 볼 때는 orch init 부터 한다.
`

export const MIGRATE_HOOKS: HelpDoc = {
  command: "orch doctor migrate-hooks",
  purpose:
    "5.2.0 에서 지운 설정 키를 <orch 루트>/hooks/ 의 핸들러로 옮긴다. 기본은 만들 파일과 지울 키만 보인다. 있는 핸들러는 덮지 않는다. 옮긴 뒤 옛 명령이 그대로 들었는지, 커밋하면 안 되는 값이 없는지 본다.",
  args: "[--repo DIR] [--run Run] [--apply]",
  options: [
    ["--repo", "대상 저장소(기본 작업 폴더)"],
    ["--run", "그 Run 의 문맥"],
    ["--apply", "핸들러를 쓰고 config.json 에서 그 키를 지운다"],
  ],
  exit: "0 옮겼거나 옮길 것이 없다, 1 일부를 옮기지 못했다, 2 사용법이나 설정 오류, 3 머지 큐나 마무리가 돌아 막았다",
}

export const GH_USAGE: HelpDoc = {
  command: "orch doctor gh-usage",
  purpose: `gh 호출 수와 캐시 적중, GitHub 한도 카운터의 지금 상태, 이 컴퓨터의 최근 1시간 표를 낸다.
GH-USAGE 는 이 저장소의 기록이다. not-modified 는 304 라 REST 한도를 쓰지 않은 호출이고 calls 에 넣지 않는다.
GH-COUNTER 는 PR 목록, 실행 목록, GraphQL 을 하나씩 물은 응답 헤더다. REST(core)는 카운터가 둘일 수 있다. blocked 의 rate-limit 은 모든 조회가, reserve 는 자동 조회만 쉬는 것이다. reserve 는 머신 설정 limits.github_rest_reserve, github_graphql_reserve 다. 이 설정은 루프와 orch 명령을 모두 새 버전으로 바꾼 뒤 적는다. 이전 버전이 limits 절을 읽지 못하므로 두 버전이 함께 도는 동안에는 켜지 않는다.
outside-orch 는 계정 사용 수에서 이 컴퓨터의 orch 호출(orch)을 뺀 값이다. GraphQL 은 점수라 어림값이다.
GH-CALLS 는 호스트마다 저장소 | 부른 곳 | 명령이다. refused 는 거절, held 는 보내지 않은 것이다.
RATE-LIMITED <시각> 이면 그때까지 기다린다. gh run watch 는 --interval 120 이상을 준다. 방금 바뀐 값은 ORCH_GH_CACHE=0 으로 읽는다.`,
  args: "[--repo DIR]",
  options: [["--repo", "대상 저장소(기본 작업 폴더)"]],
  exit: "0 냈다, 2 사용법 오류",
}

export const INSTALL_CLI: HelpDoc = {
  command: "orch doctor install-cli",
  purpose: "실행기를 ~/.local/bin/orch 로, docker 래퍼를 같은 폴더의 docker 로 복사한다. Claude 세션 밖의 셸과 worker 가 orch 를 부르게 한다. 표지가 없는 다른 파일은 덮지 않는다.",
  args: "[--target FILE]",
  options: [["--target", "복사할 곳(기본 ~/.local/bin/orch)"]],
  exit: "0 깔았거나 이미 같다, 1 CLI-CONFLICT 나 쓰기 실패, 2 사용법 오류",
}

export const TRUST_HOOKS: HelpDoc = {
  command: "orch doctor trust-hooks",
  purpose: "Codex 홈의 신뢰를 기다리는 hook 가운데 설치된 플러그인과 그 홈 hooks.json 의 것을 신뢰로 기록한다. orch doctor 도 늘 이 일을 하므로 따로 부를 일은 드물다.",
  args: "[--dry-run] [--cwd 폴더]",
  options: [
    ["--dry-run", "기록하지 않고 대상만 보인다"],
    ["--cwd", "저장소 안 .codex/hooks.json 을 볼 폴더(기본 지금 폴더)"],
  ],
  exit: "0 늘(HOOK-KEPT, HOOK-TRUST-FAIL 은 경고), 2 사용법 오류",
}

// doctor 판정 줄의 할 일. 줄이나 다음 들여 쓴 줄이 이미 할 일을 말하는 것은 넣지 않는다
export const DOCTOR_NEXT: NextRule[] = [
  [/^SKIP-VERSION /, "할 일이 없다. 그대로 진행한다"],
  [/^STALE .* 자동갱신$/, "사용자에게 알리지 않는다. 상주 루프가 자동으로 갱신한다"],
  [/^STALE /, "아래 갱신 명령을 사용자에게 보인다"],
  [/^MISSING /, "플러그인을 갱신한다. 갱신 뒤에도 없으면 사용자에게 알린다. 그 단계는 건너뛰지 않는다"],
  [/^PLUGIN-PATH-MISSING /, "아래 줄을 사용자에게 보인다. 그 플러그인의 스킬과 명령이 빠져 있다"],
  [/^CODEX-OUTDATED /, "아래 갱신 명령을 사용자에게 보인다. 갱신은 사용자가 한다"],
  [/^UNKNOWN-HOOK /, "파일 이름이 이벤트 이름인지 보고 고치거나 지운다. 진행은 막지 않는다"],
  [/^UNATTENDED /, "`orch relay --help` 를 먼저 읽고 시작한다"],
  [/^CLI-NOT-ON-PATH /, "아래 셸 설정을 사용자에게 알린다"],
  [/^CLI-DEPS-MISSING /, "설정 검사만 건너뛰었다. `claude plugin update fos-skills@fos-skills` 나 플러그인 폴더의 `npm ci --ignore-scripts` 로 고친다"],
  [/^OLD-BOARD /, "finish.board 가 다른 저장소나 홈의 보드를 가리키면 앞의 안내 대신 `orch config unset finish.board` 로 지운다. 이 저장소의 보드를 읽게 된다"],
  // 이유가 이미 할 일을 말하면 붙이지 않는다
  [/^INVALID-CONFIG (?!.*(?:지운다|옮긴다|고친다|바꾼다|적는다|준다))/, "그 파일의 해당 경로를 고친다(저장소 설정은 `orch config set` 이나 `orch config unset`)"],
  [/^INTEGRATION-MODULE-NOT-FOUND /, "queue.integration_tests 의 modules 나 paths 를 고친다"],
  [/^DRAFT-CI-RETIRED /, "그 설정 키나 핸들러를 지운다"],
  [/^(?:OLD-CALL|DIRECT-PATH) /, "그 저장소 worker 에게 새 꼴로 고치게 한다. 진행은 막지 않는다"],
  [/^FRAGMENT-INVALID /, "그 파일의 조각 표지를 고친다"],
  [/^SSH-SOCKET-STALE /, "ssh-agent 에 연결된 셸에서 `orch doctor --apply` 나 `orch loop start` 를 부른다"],
  [/^SSH-SOCKET-UPDATE-FAIL /, "출력한 Git 설정 오류를 고친 뒤 `orch doctor --apply` 를 다시 부른다"],
  [/^DISTRIBUTE-(?:CONFIG|INSTANCE-SKIPPED) /, "머신 설정의 distribute 절을 고친다"],
  [/^LOOP-STALE /, "아래 명령을 따른다. `request send` 면 다른 Run 의 루프라 직접 멈추지 않는다"],
  [/^WAIT-STALE (\d+)/, (m) => `그 대기의 코디네이터 세션에서 \`kill ${m[1]}\` 로 끝낸다`],
  [/^ORCA-SHAPE /, "orch 를 갱신한다. 최신에도 나오면 사용자에게 알린다"],
  [/^ORCA-FLAG-REJECTED /, "그 옵션을 쓰는 조회와 훅은 조용히 실패한다. orch 를 갱신한다. 최신에도 마지막 시각이 늘면 사용자에게 알린다"],
  [/^UNANSWERED (\S+)/, (m) => `\`orch worker send --dispatch <dispatch> --reply-to ${m[1]} --body <답>\` 로 답한다. 답할 곳이 없으면 \`orch question close ${m[1]} --reason <이유>\` 로 닫는다`],
  [/^NON-MAIN-RUN (\S+)/, (m) => `메인이 아닌데 등록된 Run 이다. Run ${m[1]} 이 띄워 남은 worker 가 있는지 본다`],
  [/^FOREIGN-WORKER (\S+) run=(\S+)/, (m) => `다른 Run 이나 저장소에서 띄운 worker 다. worktree 와 spec 을 확인하고, 지시와 머지, 정리는 원래 Run ${m[2]} 에 맡긴다`],
  [/^SKIP-(?:WORKERS|QUESTIONS|MAIN|MAIN-WORKERS) /, "Orca 가 켜져 있는지 확인하고 다시 부른다"],
  [/^HOOK-(?:KEPT|TRUST-FAIL) /, '사용자에게 전해 `CODEX_HOME="<그 홈>" codex` 를 열어 hook 을 검토하게 한다. 대신 신뢰하지 않는다'],
  [/^FEEDBACK-OPEN-DELEGATED /, "담당이 판정한다. orch request 로 들어온 반영 요청만 PR 로 처리하고 알린다"],
  [/^FEEDBACK-OPEN /, "오늘 안에 `orch feedback --help` 의 순서로 판정한다"],
  [/^FEEDBACK-HELD /, "보류는 없앤 상태다. `orch feedback add --help` 의 기준을 모두 채우면 후보, 아니면 기각(이유) 으로 `orch feedback set` 한다"],
  [/^FEEDBACK-TRASH-FAIL /, "그 후보 파일을 직접 옮긴다"],
  [/^NIGHT-LOG /, "다른 일보다 먼저 아래 명령을 부르고, 그 출력의 `다음:` 대로 보고하고 묻는다"],
  [/^NIGHT-BROKEN /, "경로와 이유를 사용자에게 알린다"],
  [/^STUDY-OPEN /, "개수와 폴더를 사용자에게 한 줄로 알린다. 고르라고 재촉하거나 남길지 묻지 않는다. 사용자가 고르면 `orch study --help`"],
]

// 판정 줄에 `다음:` 을 붙인다. 바로 아래 줄이 `고칠` 안내면 그대로 둔다
export function doctorNext(lines: string[]): string[] {
  return lines.map((line, i) => (/^\s/.test(line) || /^ {2}고칠/.test(lines[i + 1] ?? "") ? line : withNext(line, nextAction(line, DOCTOR_NEXT))))
}
