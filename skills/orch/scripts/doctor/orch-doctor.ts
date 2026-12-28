// 스킬을 열 때 설치본이 낡지 않았는지, 문서가 부르는 스크립트가 모두 있는지, 저장소의 핸들러와 설정을 본다.
//
// 플러그인 스킬은 체크아웃이 아니라 설치 캐시의 복사본이 실행된다. 캐시가 옛 커밋이면
// 문서가 부르는 스크립트(`spec-line.ts` 같은 것)가 없어 그 단계를 건너뛰게 된다.
// 갱신 명령을 보여 주는 것까지만 하고 갱신은 하지 않는다. 다른 세션이 같은 캐시를 쓰고 있을 수 있다.
// 상주 루프가 갱신할 설치본이면 명령도 보이지 않는다(아래 「설치본 판정」).
//
// Node 버전은 여기서 보지 않는다. 타입 제거를 지원하지 않는 낮은 node 는 이 파일을 읽지 못하고 ERR_UNKNOWN_FILE_EXTENSION 으로 죽는다.
// 그래서 SKILL.md 가 부르는 `orch doctor` 의 실행기(플러그인 루트 bin/orch, CommonJS)가 먼저 버전을 보고 낮으면 NODE-TOO-OLD 를 낸다.
//
// 사용법:
//     orch-doctor.ts [--skill-dir DIR] [--remote URL] [--branch main] [--skip-version] [--run ID] [--skip-questions] [--repo DIR] [--dry-run | --apply]
//
//     --skill-dir       볼 스킬 디렉터리. 기본은 이 스크립트의 상위 디렉터리($SKILL_DIR)
//     --remote          원본 저장소. 주지 않으면 설치 경로의 마켓플레이스 clone 의 origin 을 쓴다
//     --branch          원본의 기준 브랜치. 기본 main
//     --skip-version    설치본 비교를 건너뛴다. 저장소 문서 테스트는 checkScripts 를 직접 부른다
//     --run             미답변 질문과 worker 판정을 볼 Run. 주면 session-resume 이벤트도 낸다
//     --skip-questions  질문 상태 조회를 건너뛴다
//     --repo            핸들러와 설정을 볼 저장소. 기본은 작업 디렉터리의 주 checkout
//
// 설치본 판정:
//     설치 경로는 `<plugins>/cache/<마켓플레이스>/<플러그인>/<sha 또는 버전>/<스킬>` 이다.
//     폴더 이름이 sha 면 설치한 커밋이고, 버전이면 installed_plugins.json 에서 같은 installPath 의 gitCommitSha 를 읽는다.
//     원본 브랜치의 커밋을 `git ls-remote` 로 읽어 앞자리가 같으면 최신이다.
//     다르면 설치본 스킬 디렉터리의 tree hash 를 마켓플레이스 clone 의 `<원본 커밋>:<스킬>` 과 비교한다.
//     같으면 최신으로 본다. 다른 스킬만 바뀐 커밋에 갱신하라고 하지 않기 위해서다.
//     마켓플레이스 clone 은 커밋 하나뿐인 shallow clone 이라 커밋끼리 diff 하지 못한다. 그래서 tree 를 비교한다.
//     clone 에 원본 커밋이 없거나(마켓플레이스를 아직 갱신하지 않았다) 그 경로가 없으면 판정할 수 없어 낡은 것으로 본다.
//     설치 경로가 이 꼴이 아니거나 버전 폴더의 설치 기록을 찾지 못하면 비교하지 않는다.
//     (`--plugin-dir` 로 체크아웃을 실은 경우도 비교하지 않는다.)
//     원본을 읽지 못하면(오프라인) 비교하지 않고 SKIP-VERSION 을 낸다. 스킬을 여는 일을 막지 않는다.
//     낡은 설치본을 상주 루프가 갱신할 예정이면(loop/plugin-auto-update.ts 의 「갱신 예정」) STALE 줄 끝에 `자동갱신` 을 붙이고,
//     갱신 명령 줄을 내지 않으며 종료 코드를 바꾸지 않는다. 사람이 할 일이 없는 것을 실패로 내면 코디네이터가 사용자에게 알린다.
//     자동 갱신 대상이 아닌 플러그인, 갱신을 켠 상주 루프가 없는 때, 갱신이 실패한 때는 갱신 명령을 내고 종료 코드 1 이다.
//
// 스크립트 판정:
//     SKILL.md 와 그 아래 .md 에서 `$SKILL_DIR/scripts/<이름>` 과 상대 링크 `](scripts/<이름>)`, `](../scripts/<이름>)` 를 읽는다.
//     확장자는 가리지 않는다. `.py` 와 `.ts` 가 함께 쓰인다. `scripts/<폴더>/<이름>` 처럼 하위 폴더가 들면 그 파일까지 본다.
//     형제 번들 변수 `$PLAN_SKILL_DIR/scripts/<이름>` 은 같은 플러그인의 `skills/plan/scripts/<이름>` 으로 본다
//     (변수 이름의 `_SKILL_DIR` 앞을 소문자로 바꾸고 `_` 를 `-` 로 바꾼 디렉터리).
//     백틱 안의 `scripts/verify.sh` 처럼 앞에 아무것도 없는 경로는 저장소 쪽 예시일 수 있어 보지 않는다.
//     진입점으로 부르는 `$SKILL_DIR/bin/orch.ts <이름>` 은 `bin/orch.ts` 와 명령 표가 푼 `scripts/<묶음>/<이름>.ts` 를 모두 본다.
//     새 꼴 `orch <묶음> <동작>` 은 백틱 안이나 코드 블록 안에서 `orch ` 뒤에 ASCII 소문자 낱말이 오는 것만 명령으로 본다(산문의 「orch 루트」 는 보지 않는다).
//     그 낱말이 명령 표(lib/commands.ts)의 묶음이 아니거나 동작을 풀지 못하거나 그 스크립트가 orch 의 scripts 에 없으면 MISSING 이다.
//     줄이나 바로 윗줄에 `orch-compat` 가 있으면 보지 않는다(옛 꼴의 호환을 설명하는 자리).
//
// 저장소 판정(--repo):
//     <orch 루트>/hooks/ 바로 아래의 .ts 가운데 이벤트 이름이 아닌 파일은 UNKNOWN-HOOK 이다(lib/coordinator/events.ts 의 unknownHandlers).
//     <orch 루트>/config.json 의 문제는 모두 INVALID-CONFIG <경로> <이유> 와 종료 코드 1 이다. 문제는 설정 검사표(core/config-schema.ts)의 problems 가 모은다.
//     JSON 이 깨졌거나 링크가 가리키는 파일이 없으면 경로가 config.json 이다. 종류는 모르는 절·키·이름, 틀린 값, 짝 규칙 위반, 5.2.0 에서 지운 옛 칸이다.
//     queue.auto_review 의 옛 문구 판정 키(pass, block, require, feature_head, fixed_after_block, fallback)는 INVALID-CONFIG 가 아니라 키마다
//     LEGACY-REVIEW-KEY 경고다. 읽지 않으므로 지우라고 알린다. 종료 코드를 바꾸지 않는다.
//     queue.auto_review 가 리뷰를 정하지 않는데 .github/workflows 에 리뷰 워크플로가 있으면 REVIEW-CI-UNSET 경고다.
//     워크플로와 체크 이름은 orch init 이 쓰는 readWorkflow 와 같다. 그 모듈은 실행 중에 불러온다. 고칠 명령으로 orch init 이나 review_checks 를 두는 config set 을 보인다.
//     종료 코드를 바꾸지 않는다.
//     NO-CI-REPO 는 git 이 추적하는 .github/workflows 의 워크플로가 하나도 없고 queue.allow_no_checks 가 꺼져 있고 queue.required 도 비었을 때 낸다.
//     머지 큐가 PR 에 CI 체크가 하나도 없다고 멈추기 전에, worker 가 CI 통과를 확인할 수 없는 저장소임을 알린다. 고칠 명령은 queue.allow_no_checks 를 켜는 config set 이다.
//     같은 줄에 지시서의 완료 기준과 worker 의 검증을 로컬 검증으로 쓰라는 안내를 붙인다. GitHub 규칙이나 외부 CI 의 체크는 조회하지 않으므로(오프라인에서도 돈다)
//     외부 CI 를 쓰는 저장소는 queue.required 에 체크 이름을 두면 이 경고가 사라진다. 추적하는 파일이 없는 저장소(git 저장소가 아니거나 첫 커밋 전)는 판정하지 않는다.
//     설정이 깨져 읽지 못하면 내지 않는다(INVALID-CONFIG 가 알린다). 종료 코드를 바꾸지 않는다.
//     draft 로 CI 를 미루던 설정 키, 이벤트 핸들러, 오버레이와 공통 지시서 사본(specs/spec-common.md)의 `orch queue ready` 안내는 DRAFT-CI-RETIRED 로 알린다. 종료 코드를 바꾸지 않는다.
//     HOLD-CHECK-RETIRED 는 옛 queue.hold_check 와 삭제 명령을 알린다. 종료 코드를 바꾸지 않는다.
//     같은 두 파일에서 틀이 은퇴시킨 다른 문구는 RETIRED-TEXT <파일>:<줄> <종류> 로 알린다. 종류는 옛 orch() 셸 함수 정의(orch-function),
//     같은 줄에 `orch paths tmp` 없이 PR 본문을 같은 문장의 $TMPDIR 이나 /tmp/ 에 두라는 줄(tmpdir-pr-body),
//     준비됨을 status 로 보내라는 줄(ready-via-status)이다. `orch worker report` 로 준비됨을 보내라는 줄과 `보내지 않` 은 보지 않는다.
//     같은 두 파일에 worker 반환 자리로 옛 handoff/ 를 적은 줄은 HANDOFF-RETIRED <파일>:<줄> 이다(옛 폴더는 아무도 읽지 않는다).
//     세 판정 모두 다음 줄에 고칠 것이 오고 종료 코드를 바꾸지 않는다.
//     저장소가 적은 문장은 spec-lint 가 은퇴 문구로 알리지 않아 worker 가 그대로 따르기 때문이다.
//     검사표는 zod 에 기대므로 불러오지 못하면(의존 설치 실패) CLI-DEPS-MISSING <이유> 한 줄을 내고 설정 검사만 건너뛴다. 종료 코드는 바꾸지 않는다.
//     ORCH_CONFIG_SCHEMA 는 테스트 전용이다. 검사표 모듈 대신 그 경로의 파일을 불러와 불러오기 실패를 흉내 낸다.
//     UNKNOWN-HOOK 은 종료 코드를 바꾸지 않는다. 오타 난 핸들러는 불리지 않아 조용히 빠지므로 알려야 한다.
//     ADR-RESERVE-MISSING 은 plan 오버레이 표에서 `ADR 색인 생성 | 한다` 이거나, 저장소의 docs/adr
//     (모듈 폴더 아래 docs/adr 포함) 바로 아래에 번호로 시작하는 .md 가 있는데 config.json 의 adr.dirs 가 없을 때 낸다.
//     고칠 명령의 JSON 은 오버레이 `ADR 폴더` 칸(백틱 경로, `*` 는 한 층)과 발견한 docs/adr 폴더를 모두 담는다.
//     점 폴더, node_modules, worktrees, dist, target, build, coverage, 심볼릭 링크 폴더는 찾지 않는다.
//     폴더가 하나도 없으면 예전처럼 docs 키의 docs/adr 만 권한다. 키는 경로에서 끝의 adr 와 docs 를 뺀 마지막 층이고, docs/adr 은 docs 다.
//     그 키가 이미 있으면 -2 부터 비는 번호를 붙여, 다른 폴더가 먼저 받은 키를 덮어쓰지 않는다.
//     설정이 깨져 읽지 못하면 내지 않는다(INVALID-CONFIG 가 알린다).
//     색인 생성이나 번호 붙은 ADR 은 병렬 PR 의 번호 충돌 가능성을 드러내며, 경고라 종료 코드를 바꾸지 않는다.
//     OLD-BOARD <옛 경로> 는 finish.board 가 옛 위치의 보드를 적었거나, 설정 없이 옛 위치에만 보드가 남았을 때 낸다. 새 자리에 보드가 없으면 옮기라고,
//     새 자리에만 있으면 설정 값만 고치라고, 두 자리에 다 있으면 덮어쓰지 말고 비교하라고, 어디에도 없으면 설정을 지우라고 안내한다. 경고라 종료 코드를 바꾸지 않는다.
//     MISSING-BOARD <절>.board <경로> 는 finish.board 나 cleanup.board 가 적은 보드 파일이 없을 때 낸다. 마무리와 정리가 빈 보드로 판정하므로
//     알린다(옛 .omc/board.json 을 그대로 둔 설정이 있었다, 2026-12-03). 경고라 종료 코드를 바꾸지 않는다.
//     BOARD-FEATURE-MISSING <항목> <경로> 는 done 이 아닌 항목의 feature 폴더가 없을 때 낸다. 기능 id 는 경로의 마지막 폴더 이름이다.
//     같은 id 폴더가 docs/features 아래 다른 곳에 있으면 orch board set --feature 명령을 안내한다. 하나면 그 경로를, 여럿이면 후보 목록을 낸다.
//     feature-repo 가 있으면 그 checkout 만 보고, 그 checkout 이 없으면 후보를 내지 않는다.
//     finish.board 가 비어 있지 않은 문자열이면 그 파일만 본다. 없거나 빈 문자열이면 git 저장소의 기본 보드만 본다. 문자열이 아니면 건너뛴다.
//     보드가 없거나 JSON 이 깨졌으면 내지 않는다. 경고라 종료 코드를 바꾸지 않는다.
//     BOARD-OLD-FORMAT <경로> 는 그 보드가 옛 형식(items 객체, status goal)일 때 내고, 다음 줄에 고칠 것을 낸다. 이때 feature 검사는 하지 않는다.
//     보드 명령과 창이 그 파일을 읽지 않으므로 알린다. 경고라 종료 코드를 바꾸지 않는다.
//     REMOTE-ALIAS-MISSING <별칭> 은 remote.host 의 별칭이 ssh 설정에 없을 때(`ssh -G` 의 hostname 이 별칭 그대로) 낸다.
//     REMOTE-READY <별칭>(<hostname>) 은 remote 절이 있으면 원격 인스턴스 준비 목록(접속, node, 의존성, 비밀값, 대상 명령, JDK, 브라우저, Gradle 저장소면 Gradle 캐시)을 들여 쓴 줄로 낸다.
//     둘 다 접속하지 않고, 경고라 종료 코드를 바꾸지 않는다(remoteLines, 스펙 docs/features/orch/machine-load/spec.md REQ14, REQ17).
//
// 비공개 낱말 목록 판정(늘 본다):
//     비공개 낱말 목록(lib/private-words.ts 의 privateWordsPath)에 낱말이 없고 --repo 가 GitHub 공개 저장소면 PRIVATE-WORDS-MISSING 을 낸다.
//     목록이 없으면 worker 커밋 검사와 머지 전 검사가 비공개 낱말을 보지 않는다(스펙 docs/features/merge/private-leak-guard/spec.md 의 REQ2).
//     공개 여부는 머지 전 검사와 같은 조회와 기억(lib/github/gh.ts 의 ghRepoVisibility)을 쓴다. 목록이 있으면 조회하지 않는다.
//     읽지 못했거나 비공개면 내지 않는다. 알림일 뿐이라 검사처럼 공개로 보지 않는다. 경고라 종료 코드를 바꾸지 않는다.
//
// 멈춘 큐 판정(늘 본다):
//     --repo 의 도는 머지 큐(명령줄에 `merge_queue.` 가 든 프로세스)의 차례 기록마다 lib/queue/queue-turn.ts 머리 주석의 「멈춘 큐 판정」 을 한다.
//     상주 루프의 QUEUE-STUCK 알림과 같은 판정이다. MERGED 조회는 `gh pr view <PR> --json state` 이고, 읽지 못하면 머지되지 않은 것으로 본다.
//     멈췄으면 QUEUE-STUCK 줄, 다음 줄에 멈추는 명령(`orch queue stop`), 그 뒤 `  안내:` 줄로 큐 프로세스와 자손의 ps 줄을 낸다.
//     ps 를 읽지 못하면 판정하지 않는다. 경고라 종료 코드를 바꾸지 않는다.
//
// 개선 후보 판정(늘 본다):
//     --repo 의 <orch 루트>/feedback/(lib/paths.ts 의 feedback) 바로 아래 저장소 몫 후보를 센다.
//     fos-skills 에서는 Orca 등록 저장소의 core 몫 후보와 옛 메모도 센다.
//     반영됨·기각 알림과 머지된 저장소 몫 채택은 출력한 뒤 휴지통으로 옮긴다. 출력하기 전에 끊기면 남아 다음 doctor 가 알린다.
//     그사이 내용이 바뀐 후보와 --dry-run 이면 옮기지 않는다. 옮기지 못하면 맨 끝에 FEEDBACK-TRASH-FAIL 줄을 낸다.
//     하나 이상이면 FEEDBACK-OPEN 줄을 낸다. feedback.reviewer 가 있으면 옛 보류까지 세어 FEEDBACK-OPEN-DELEGATED 로 알린다.
//     feedback.reviewer 가 없으면 이 폴더에 남은 옛 보류를 대상과 상관없이 세어 FEEDBACK-HELD 줄을 낸다. 파일은 바꾸지 않는다.
//     담당을 둔 다른 저장소의 core 몫 옛 보류는 그 저장소가 알리지 않으므로 fos-skills 의 개수에 넣는다.
//     다시 보는 때와 판정은 `orch feedback --help` 가 소유한다.
//     폴더가 없거나 읽지 못하면 내지 않는다. 경고라 종료 코드를 바꾸지 않는다.
//
// 공부 후보 판정(늘 본다):
//     --repo 의 <orch 루트>/study/ 의 후보 파일 가운데 상태가 `후보` 나 `리뷰함` 인 것을 센다. 파일 형식은 lib/records/study.schema.ts 가 정의한다.
//     하나 이상이면 STUDY-OPEN 줄을 낸다. 알리는 말과 고른 뒤의 순서는 `orch study --help` 가 소유한다.
//     폴더가 없으면 내지 않는다. 머리를 읽지 못한 파일과 옛 표 파일(candidates.md)은 세지 않고 stderr 에 알린다.
//     옛 표 파일은 `orch study migrate` 로 옮기라고 알린다. 경고라 종료 코드를 바꾸지 않는다.
//
// 설치 기록 판정(늘 본다):
//     `CLAUDE_CONFIG_DIR`(없으면 `~/.claude`)의 `plugins/installed_plugins.json` 에 적힌 모든 플러그인의 installPath 가 실제로 있는지 본다.
//     Orca 가 세션을 새 설정 폴더로 열면 기록의 installPath 가 옛 설정 폴더를 가리킨 채 남을 수 있다. 그 경로에 복사본이 없으면
//     Claude Code 는 그 플러그인을 싣지 않는다(디버그 로그의 `Plugin "<이름>" not cached at <경로>`). 스킬과 슬래시 명령이 통째로 빠지는데
//     위의 설치본 판정은 실린 스킬의 버전만 보므로 알아채지 못한다. 없는 것만 낸다. fos-skills 도 같은 규칙이다.
//     installPath 에서 `/plugins/` 뒤를 현재 설정 폴더와 ~/.claude 의 plugins 아래에서 차례로 찾아, 있으면 그 경로를 함께 낸다.
//     기록 파일이 없거나 읽지 못하면 판정하지 않는다. 파일은 고치지 않는다. 경고라 종료 코드를 바꾸지 않는다.
//
// orch 명령 판정(늘 본다):
//     Claude 세션의 Bash 는 플러그인 bin/ 이 PATH 에 있어 사람 셸(Codex 포함)의 PATH 를 볼 수 없다. 그래서 ~/.local/bin/orch 사본을 본다.
//     스킬 번들의 플러그인 루트에 실행기 bin/orch 가 없으면(이 기능 이전 배치) 판정하지 않는다.
//     사본이 없거나 표지(fos-skills orch launcher)가 없으면 CLI-MISSING, 내용이 지금 실행기와 다르거나 실행 권한이 없으면 CLI-STALE 이고 다음 줄에 고칠 명령이 온다.
//     사용자 셸을 로그인 셸로 PATH 없이 열어 얻은 PATH(`orch worker launch` 가 보는 것과 같다. lib/launch/worker-path.ts)에서 첫 orch 가 실행기가 아니거나 node 가 없으면
//     CLI-NOT-ON-PATH 와 셸 설정 안내다. ~/.zshrc 에만 둔 PATH 는 읽지 않는다. 경고라 종료 코드를 바꾸지 않는다.
//
// 옛 꼴과 직접 경로 판정(늘 본다):
//     --repo 의 <orch 루트>/overlay.md, config.json, specs/spec-common.md, bin/*, hooks/* 와 저장소의 .claude/skills/** 를 줄마다 본다.
//     진입점 옛 꼴(`orch.ts` 나 `orch.mts`, `"$ORCH"` 뒤의 옛 이름, `--path <옛 이름>`, orch-doctor.py)은 OLD-CALL,
//     orch 스크립트 파일 경로 호출(`orch/scripts/<이름>.ts`, `$SKILL_DIR/scripts/<이름>.ts`, `$ORCH_SCRIPTS/<이름>.ts`, `join(ORCH_SCRIPTS, '<이름>.ts')`,
//     그 사이에 묶음 폴더가 든 지금 배치 `scripts/<묶음>/<이름>.ts`, `join(ORCH_SCRIPTS, '<묶음>', '<이름>.ts')`)은
//     DIRECT-PATH 다. <이름> 은 명령 표의 스크립트로 한정한다. 한 줄에 둘이 걸리면 OLD-CALL 하나다. 다음 줄에 새 꼴이 온다.
//     줄이나 바로 윗줄에 `orch-compat` 가 있으면 내지 않는다. 고치는 일은 코디네이터가 그 저장소 worker 에게 맡긴다. 경고라 종료 코드를 바꾸지 않는다.
//     같은 파일 가운데 Markdown 과 JSON 이 아닌 파일(저장소 스크립트)이 대기 출력의 `LAST_DELIVERY` 를 읽는 줄은 WAIT-READER 다.
//     짧은 출력의 orch wait 은 JSON 대신 메시지마다 판정 줄을 내므로, JSON 을 읽던 스크립트는 그 줄을 쓰거나 RAW 파일을 읽어야 한다. 다음 줄에 고칠 것이 온다.
//
// 대기 번들 판정(늘 본다):
//     아래 루프 번들 판정과 같은 규칙을 ps 의 wait-important.ts 행(그것이 띄운 orchestration check 행은 뺀다)에 쓴다. 판정이면 WAIT-STALE 이다.
//
// 루프 번들 판정(늘 본다):
//     `ps -axo pid=,command=`(PS 환경 변수로 바꾼다)에서 `orch-loop.ts` 와 `--foreground` 가 든 행(상주 루프의 부모)을 읽는다.
//     --tick 자식과 --start 는 뺀다. 스크립트 경로는 첫 낱말(node) 뒤 처음 `/` 로 시작하는 곳부터 `orch-loop.ts` 까지다(경로에 빈칸이 있을 수 있다).
//     아래 줄은 옛 번들의 경로 꼴을 그대로 적는다(orch-compat).
//     그 경로가 설치 캐시 꼴(`<plugins>/cache/<마켓플레이스>/<플러그인>/<sha 나 버전>/orch/scripts/orch-loop.ts`, 묶음 폴더가 든 `…/scripts/loop/orch-loop.ts` 도 같다.
//     스킬 폴더는 경로의 마지막 `/scripts/` 앞이다)이면
//     지금 세션 프로필(`CLAUDE_CONFIG_DIR`, 없으면 `~/.claude`)의 installed_plugins.json 에서 `<플러그인>@<마켓플레이스>` 의 user 범위 installPath 를 읽는다.
//     그 installPath 가 루프의 번들 폴더와 같지 않고 마지막 폴더 이름도 다르면 LOOP-STALE 이다. 이미 고친 결함이 옛 번들의 루프에서 계속 난다.
//     project 범위 행은 보지 않는다. 다른 프로필이 남긴 옛 행(3.6.0)과 같다고 옛 번들의 루프를 통과시킨 일이 있었다(2026-11-04).
//     user 범위 행이 없으면 판정하지 않는다. 판정 규칙은 이 기능 전과 같다(진입점의 번들 고르기 lib/install-record.ts 와 따로 둔다).
//     캐시 꼴이 아니면(저장소 체크아웃에서 띄운 개발 중인 루프) 보지 않는다. installed_plugins.json 을 읽지 못하면 판정하지 않는다.
//     다시 띄우는 명령은 그 루프의 Run 코디네이터 세션에서 돌리라는 안내와 함께 낸다. 루프는 띄운 터미널의 Run 명의를 물려받는다
//     (loop/lifecycle.ts 머리 주석의 「명의」). Run 은 그 저장소 loop.json 의 bound_run, 없으면 run 이다. 경고라 종료 코드를 바꾸지 않는다.
//     stop 과 start 두 줄은 지금 세션의 Run(lib/coordinator/main-guard.ts 의 callerRun)이 그 루프의 Run(등록된 Run, 없으면 위 Run)과 모두 같을 때만 낸다.
//     다르거나 세션이 Run 에 묶이지 않았으면 그 Run 의 코디네이터에게 알리는 명령 한 줄(lib/coordinator/run-guidance.ts 의 ownerNotice)을 낸다.
//     다른 세션이 두 줄을 복사해 남의 루프를 멈추고 등록까지 지운 일이 있었다(2026-11-27). loop stop 도 같은 대조로 거부한다(orch-loop.ts 머리 주석의 --stop).
//
// Orca 형식 판정(늘 본다):
//     `orca orchestration worker-list --limit 1 --full --json` 의 첫 행에 lib/worker/workers.ts 의 ROW_KEYS 가 모두 있는지 본다.
//     빠진 키가 있으면 ORCA-SHAPE 줄과 안내 줄을 낸다. Orca 가 자동 갱신으로 출력 형식을 바꾸면 스크립트는 오류 없이 빈 값으로 판정한다.
//     orca 를 10초 안에 읽지 못했거나 행이 없으면 판정하지 않는다(다른 판정이 조회 실패를 알린다). 경고라 종료 코드를 바꾸지 않는다.
//
// Orca 거절 판정(늘 본다):
//     orch 의 호출을 Orca 가 모르는 옵션이나 명령이라며 거절한 기록이 있으면 ORCA-FLAG-REJECTED 한 줄을 낸다. 고쳐진 기록은 알리지 않고 지우고, 오래된 기록은 한 번 알린 뒤 지운다. 지우기는 출력이 다 나간 뒤에 한다.
//     --dry-run 이면 지우지 않는다. 기록하는 호출과 지우는 조건은 lib/orca-rejected-flags.ts 와 orca-flags.ts 머리 주석이 소유한다. 경고라 종료 코드를 바꾸지 않는다.
//
// Codex CLI 판정(늘 본다):
//     `codex` 명령이 있는 머신에서 설치 버전이 GitHub 최신 릴리스보다 낮으면 CODEX-OUTDATED 와 다음 줄에 갱신 명령을 낸다.
//     codex 가 없거나 버전·최신을 읽지 못하면 아무 줄도 내지 않는다. 판정과 출처는 codex-version.ts 머리 주석이 소유한다. 경고라 종료 코드를 바꾸지 않는다.
//
// Codex 기본 인자 판정(늘 본다):
//     `codex` 명령이 있는 머신에서 Orca 가 Codex 에 붙이는 기본 인자에 --dangerously-bypass-hook-trust 가 없으면 CODEX-HOOK-TRUST-ARG-MISSING 과
//     다음 줄에 Orca 설정 화면에서 더하라는 고칠 줄을 낸다. 프로필을 고르는 법과 읽는 파일은 codex-orca-args.ts 머리 주석이 소유한다.
//     Orca 가 없거나 파일을 읽지 못하면 내지 않는다. 파일은 고치지 않는다. 경고라 종료 코드를 바꾸지 않는다.
//
// Codex hook 신뢰 유지(늘 본다):
//     `codex` 명령이 있는 머신에서 Codex 홈마다 신뢰를 기다리는 hook 을 보고, 설치된 플러그인과 그 홈 hooks.json 의 hook 은 신뢰로 기록한다
//     (trust-hooks.ts 의 hookTrustLines, 작업 폴더는 --repo 의 주 checkout). 플러그인 갱신 뒤 doctor 를 돌리면 신뢰가 맞춰진다.
//     --dry-run 이면 기록하지 않고 HOOK-WOULD-TRUST 로만 낸다. 대상과 출력 줄은 lib/accounts/codex-hook-trust.ts 머리 주석이 소유한다.
//     모두 신뢰돼 있으면 아무 줄도 내지 않는다. 경고라 종료 코드를 바꾸지 않는다.
//
// worker 판정(--run 을 줄 때):
//     그 Run 의 worker-list 행 가운데 살아 있는 dispatch 이고 터미널의 ownershipState 가 user_owned 인 것을 lib/worker/worker-state.ts 로 판정한다.
//     새 세션에서 띄운 worker 를 Orca 가 user_takeover 로 적어, 일하는 worker 가 사용자에게 넘어간 것처럼 보인다.
//     그 터미널 화면을 읽어 에이전트가 작업 중이면 working, 아니면 taken_over 다. 판정마다 WORKER-STATE 줄을 낸다.
//     worker-list 를 30초 안에 읽지 못하면 SKIP-WORKERS 다. 경고라 종료 코드를 바꾸지 않는다.
//     실패한 dispatch 나 작업 중이 아닌 user_owned 터미널이 있으면 `orch worker adopt` 를 안내한다.
//
// 남긴 끊긴 worker 판정(늘 본다):
//     마지막 dispatch 가 끊긴 워크트리(정리 도구가 남기는 것. cleanup/steps/worktrees.ts 파일 맨 위 설명의 「남기는 워크트리」)가 쌓이지 않게 알린다.
//     브랜치 없는 리뷰와 검증 워크트리도 본다. PR 이 MERGED 인 process_exited 는 정리가 지우므로 뺀다(heldDispatch 의 merged).
//     PR 이 열려 있으면 직접 정리 명령도 거절된다. 그때는 정리 명령 대신 resume 명령을 고칠 명령으로 낸다. PR 을 읽지 못하면 PR 이 없을 때와 같다.
//     --run 의 worker-list 행(없으면 호출 터미널의 Run, 그것도 없으면 모든 Run)을 경로마다 모아 lib/worker/worker-state.ts 의 heldDispatch 로 본다.
//     --repo 의 git 워크트리 가운데 그 결과가 있고 끊긴 지 하루(HELD_NOTICE_MS)가 넘은 것마다 KEPT-LOST 줄과 직접 정리 명령 한 줄을 낸다.
//     끊긴 시각은 heldSince, 없으면 worker-show 의 dispatch.completedAt 이다. 둘 다 없으면 내지 않는다.
//     자동으로 지우지 않는다(사용자 결정 2026-11-20. 쉬던 worker 는 다음 날 오전까지 기다리기도 한다). 경고라 종료 코드를 바꾸지 않는다.
//     --run 을 주면 그 Run 의 행만 본다. worker-list 를 읽지 못하면 내지 않는다(--run 이 있으면 worker 판정의 SKIP-WORKERS 가 알린다)
//     남김 표시(orch cleanup keep)한 워크트리는 내지 않는다
// 주인 없이 남은 것 판정:
//     루프가 적은 orphans.json(lib/cleanup/orphan-record.ts)에서 남은 작업이 24시간 넘게 있는 것과 지울 예정인 것을 ORPHAN-KEPT 로 낸다.
//     임시 워크트리(브랜치 없는 워크트리)는 사용 중이거나 확인하지 못해 남긴 것도 낸다. TEMP-WORKTREE-KEPT 로 알리는 것과 같은 목록이다(lib/cleanup/orphan-notice.ts 의 tempKept).
//     정리에서 Docker 목록을 읽지 못했으면 그때 시도한 접속 주소와 할 일을 DOCKER-UNREAD 로 낸다.
//     남김 표시한 경로와 KEPT-LOST 로 낸 경로는 뺀다. 경고라 종료 코드를 바꾸지 않는다.
//     폴더가 사라진 워크트리는 `branch:` 로 적힌 것만 낸다(다른 저장소의 루프가 prune 하지 않고 적은 것). 등록이 남아 discard 가 거절하므로 그 등록을 지우는 명령을 앞에 붙인다.
//     경로로 적힌 것은 다음 판정이 고쳐 적으므로 뺀다
//
// session-resume 이벤트(--run 을 줄 때, lib/coordinator/events.ts 머리 주석의 「이벤트별 필드」):
//     loop_alive  --repo 의 주 checkout 에서 상주 루프가 살아 있는지(lib/coordinator/loop.ts 의 loopStatus).
//                 죽었으면 `LOOP-DEAD <repo> <이유>` 줄과, 다음 줄에 다시 띄울 `orch loop start` 명령을 낸다. 종료 코드는 바꾸지 않는다.
//                 살아 있는 루프에 이 Run 이 등록되지 않았으면 그 루프는 이 Run 을 맡지 않는다.
//                 false 로 보고 `LOOP-DEAD <repo> run <Run> 미등록` 줄과 같은 --start 명령을 낸다(wait-important 의 미등록 판정과 같다).
//                 pid 가 살아 있는 루프 프로세스인데 alive_at 만 오래됐으면(loopStatus 의 recheck) lib/coordinator/loop.ts 의 recheckMs 를
//                 기다린 뒤 한 번 더 판정한다. 잠들었다 깬 macOS 에서 루프의 타이머가 아직 alive_at 을 쓰지 못했을 수 있다
//     waiters     이 Run 의 살아 있는 대기(wait-important)와 질문 감시(watch-questions) pid. 찾는 규칙은 lib/coordinator/waiters.ts 가 소유한다.
//                 PS 환경 변수로 ps 실행 파일을 바꾼다
//     unanswered  질문 조회가 낸 미답변 질문 id 전부. 조회하지 못했거나 --skip-questions 면 빈 목록
//     repo 는 --repo, base 는 그 저장소의 origin/HEAD 브랜치(없으면 빈 문자열), run 은 --run 이다.
//     핸들러의 실패는 `HOOK-FAIL` 줄만 남기고 종료 코드를 바꾸지 않는다.
//
// 출력 (한 줄에 하나):
//     SSH-AGENT-MISSING/NO-KEY/UNAVAILABLE        실행된 셸의 일반 ssh 용 에이전트 경고. git 의 sshCommand 와 따로 보고 종료 코드는 바꾸지 않는다
//     SSH-SOCKET-STALE <워크트리> <옛 경로>        orch 가 기록한 워크트리 소켓을 찾지 못했다. --apply 는 현재 SSH_AUTH_SOCK 이 소켓일 때 갱신한다
//     SSH-SOCKET-UPDATED <워크트리> <새 경로>, SSH-SOCKET-UPDATE-FAIL <워크트리> <이유>   --apply 또는 loop start 의 갱신 결과
//     OK-VERSION <sha>                           설치본이 원본과 같거나 그 스킬이 바뀌지 않았다
//     STALE <설치 sha> <원본 sha>                설치본이 낡았다. 다음 줄에 갱신 명령이 온다
//     STALE <설치 sha> <원본 sha> 자동갱신        설치본이 낡았지만 상주 루프가 갱신한다. 갱신 명령이 오지 않고 종료 코드를 바꾸지 않는다
//     SKIP-VERSION <이유>                        비교하지 않았다
//     MISSING <문서>:<줄> <경로>                 문서가 부르는 스크립트가 없다
//     OK-SCRIPTS <개수>                          문서가 부르는 스크립트가 모두 있다
//     UNKNOWN-HOOK <파일>                        이벤트 이름이 아닌 핸들러 파일. 읽지 못한 핸들러 폴더나 파일이면 다음 줄에 이유가 온다
//     INVALID-CONFIG <경로> <이유>                설정 파일의 문제 하나. 깨진 JSON(경로 config.json), 모르는 절·키, 틀린 값, 짝 규칙 위반, 삭제한 옛 설정 칸(이유에 고칠 명령이 든다). 머신 설정(~/.config/orch/config.json)의 문제도 같은 꼴이다. 경로 자리에 그 파일 경로를 쓴다(예: 닫힘 CPU 기준이 열림 이상)
//     INTEGRATION-MODULE-NOT-FOUND <설정 경로> <모듈>  해당 규칙의 paths 에 맞는 추적 파일이 없는 모듈이다. 종료 코드에는 영향이 없다
//     CLI-DEPS-MISSING <이유>                    설정 검사표가 쓰는 의존(zod)을 불러오지 못했다. 설정 검사만 건너뛴다. 플러그인을 다시 설치하거나 플러그인 폴더에서 npm ci 를 돈다. 종료 코드에는 영향이 없다
//     LEGACY-REVIEW-KEY queue.auto_review.<키> ...  읽지 않는 옛 리뷰 문구 판정 키다. 지우는 명령을 붙인다. 종료 코드에는 영향이 없다
//     REVIEW-CI-UNSET <워크플로 파일>             리뷰 워크플로가 있는데 queue.auto_review 가 비어 있다. 고칠 명령을 붙인다. 종료 코드에는 영향이 없다
//     DRAFT-CI-RETIRED <자리>                    읽지 않는 옛 draft CI 설정이다. 파일 줄이면 다음 줄에 고칠 것이 온다. 종료 코드에는 영향이 없다
//     RETIRED-TEXT <파일>:<줄> <종류>             오버레이나 공통 지시서 사본에 틀이 은퇴시킨 문구가 남았다(위 「저장소 판정」). 다음 줄에 고칠 것이 온다
//     HANDOFF-RETIRED <파일>:<줄>                 오버레이나 공통 지시서 사본이 worker 반환 자리로 옛 handoff/ 를 적었다. 다음 줄에 고칠 것이 온다
//     끝난 dispatch 의 질문은 lib/coordinator/questions.ts 와 같은 PR 종료 근거로 제외한다.
//     UNANSWERED <id> <설명>                     10분 이상 답이 없는 질문이 있다
//     SKIP-QUESTIONS <이유>                      질문 상태를 조회하지 못했다. orca 가 조회마다 30초(ORCH_QUESTIONS_TIMEOUT_SEC) 안에 답하지 않은 경우도 여기다
//     PLUGIN-PATH-MISSING <플러그인> <scope> <경로>   설치 기록의 installPath 가 없다. 이어서 대체 경로가 있으면 그 경로,
//                                                고치는 방법과 `/reload-plugins` 안내가 온다
//     LOOP-DEAD <repo> <이유>                    --run 을 줬는데 상주 루프가 죽었다. 다음 줄에 다시 띄울 명령이 온다
//     LOOP-STALE <repo> <pid> <번들 sha 나 버전>  지금 세션의 설치본이 아닌 번들로 도는 상주 루프. 다음 줄에 안내와 다시 띄울 명령(다른 Run 의 루프면 알리는 명령)이 온다
//     WORKER-STATE <dispatch> <상태> <근거>       --run 의 살아 있는 dispatch 가운데 user_owned 로 표시된 것의 판정(위 「worker 판정」)
//     SKIP-WORKERS <이유>                         worker 판정을 하지 못했다
//     KEPT-LOST <경로> <dispatch> <끊긴 시각>      끊긴 worker 로 남긴 워크트리가 하루 넘게 있다(위 「남긴 끊긴 worker 판정」). 다음 줄에 직접 정리 명령이 온다
//     ORPHAN-KEPT <경로|branch:이름> <처음 본 시각> 주인 없이 남은 워크트리나 브랜치다(위 「주인 없이 남은 것 판정」). `ORPHAN-KEPT 확인 불가: <이유>` 는 판정을 막는 파일이다
//     DISTRIBUTE-CONFIG <이유>                   분배를 켠 저장소인데 분배 설정이나 경계 설정이 틀려 넘기지 못한다. 종료 코드에는 영향이 없다
//     NIGHT-LOG <날짜,...> [지식묶음]           처리하지 않은 밤사이 기록이나 아침 지식 묶음 할 일(lib/records/knowledge-due.ts)이 있다. 다음 줄에 orch night morning 이 온다. 사람 없는 원격 인스턴스는 내지 않는다. 종료 코드에는 영향이 없다
//     NIGHT-BROKEN <경로> <이유>                 꼴이 깨졌거나 읽지 못한 처리할 밤사이 기록. 고친 뒤 orch night morning 을 돌린다. 종료 코드에는 영향이 없다
//     UNATTENDED                                 머신 설정 machine.unattended 가 참이다. 이 세션의 코디네이터는 `orch relay --help` 의 안내를 따른다. 종료 코드에는 영향이 없다
//     UNATTENDED-NO-WORDS <경로>                 사람 없는 인스턴스인데 비공개 낱말 목록이 없다. 되돌림(--return)의 push 와 인계 요약, 이슈 만들기를 하지 않는다. 종료 코드에는 영향이 없다
//     PEER-DEVICE-UNKNOWN <장치 이름>            이 저장소에 환경으로 알아보는 상대(머신 정책 match: "environment")가 있는데, --run 의 받은편지함에 머신 정책의 어느 상대
//                                               devices 에도 없는 장치가 보낸 orch 메시지가 있다. 터미널 주소로 대조하는 상대가 그 주소에서 보낸 메시지는 세지 않는다. 상대의 장치 이름이면 머신 정책의 그 상대 devices 에 적는다. 종료 코드에는 영향이 없다
//     DISTRIBUTE-INSTANCE-SKIPPED <id> <이유>    분배 후보에서 뺀 인스턴스. 머신 설정에 없거나, 머신 정책이 이 저장소에 허용하지 않았거나, 저장소 경계 설정에 등록하지 않았다. 종료 코드에는 영향이 없다
//     PRIVATE-WORDS-MISSING <목록 경로>           공개 저장소인데 비공개 낱말 목록이 없거나 비었다. 다음 줄에 목록 형식이 온다
//     FEEDBACK-OPEN <개수> <폴더>                 이 저장소 몫 또는 fos-skills 의 core 몫 개선 후보가 있다
//     FEEDBACK-HELD <개수> <폴더>                 이 저장소에 옛 보류가 남았다. 후보나 기각으로 정한다
//     FEEDBACK-OPEN-DELEGATED <개수> reviewer=<담당>  위임된 스킬 개선 후보가 있다
//     FEEDBACK-NOTICE <제목>: <결과>             받은 반영·기각 결과. 출력 뒤 휴지통으로 옮긴다
//     QUEUE-STUCK pid <pid> #<PR> <단계> <분>분째 그대로다  머지 큐가 멈춘 것 같다(위 「멈춘 큐 판정」). 다음 줄에 멈추는 명령이 온다
//     BOARD-FEATURE-MISSING <항목> <경로>         feature 폴더가 없다(위 「저장소 판정」). 후보가 있으면 같은 줄에 경로를 바꾸는 명령이 온다. 여럿이면 후보 목록도 온다
//     STUDY-OPEN <개수> <폴더>                    글을 쓰지도 빼지도 않은 공부 후보가 있다(위 「공부 후보 판정」)
//     ORCA-SHAPE worker-list <키,키>              worker-list 행에 orch 가 읽는 키가 없다(위 「Orca 형식 판정」). 다음 줄에 안내가 온다
//     ORCA-FLAG-REJECTED <명령> <옵션> <처음> 부터, 마지막 <시각>, Orca <버전>  설치된 Orca 가 그 옵션을 받지 않는다(위 「Orca 거절 판정」). 원인이 다를 수 있으면 옵션 뒤 괄호에 그 까닭이 온다. 여럿이면 `; ` 로 잇는다
//     CLI-MISSING <경로>, CLI-STALE <경로>        ~/.local/bin/orch 가 없거나 낡았다(위 「orch 명령 판정」). 다음 줄에 고칠 명령이 온다
//     CLI-NOT-ON-PATH <폴더>                      그 폴더가 셸 PATH 에 없다. 다음 줄에 셸 설정 안내가 온다
//     OLD-CALL <파일>:<줄> <옛 이름>              저장소 파일이 진입점 옛 꼴로 부른다(위 「옛 꼴과 직접 경로 판정」). 다음 줄에 새 꼴이 온다
//     DIRECT-PATH <파일>:<줄> <스크립트>          저장소 파일이 orch 스크립트를 파일 경로로 부른다. 다음 줄에 새 꼴이 온다
//     WAIT-READER <파일>:<줄>                    저장소 스크립트가 대기 출력(LAST_DELIVERY)을 읽는다(위 「옛 꼴과 직접 경로 판정」). 다음 줄에 고칠 것이 온다
//     WAIT-STALE <pid> <번들 sha 나 버전>          지금 세션의 설치본이 아닌 번들로 도는 대기. 다음 줄에 다시 거는 안내가 온다
//     CODEX-OUTDATED <설치> <최신>                설치된 Codex CLI 가 최신보다 낮다(위 「Codex CLI 판정」). 다음 줄에 갱신 명령이 온다
//     CODEX-HOOK-TRUST-ARG-MISSING <프로필 파일>  Orca 의 Codex 기본 인자에 hook 신뢰 건너뛰기가 없다(위 「Codex 기본 인자 판정」). 다음 줄에 고칠 것이 온다
//     HOOK-TRUSTED, HOOK-WOULD-TRUST, HOOK-KEPT, HOOK-TRUST-FAIL  Codex hook 신뢰 유지 결과(위 「Codex hook 신뢰 유지」)
//     질문이 많은 Run 의 조회 범위 안내는 stderr 로 낸다(lib/coordinator/questions.ts 머리 주석).
//
// 짧은 출력(진입점의 orch doctor, lib/output.ts): 판정 줄과 그 뒤 들여 쓴 고칠 줄(고칠 명령, 새 꼴, 명령)만 낸다. `  안내:` 줄은 --full 이다.
//
// 종료 코드:
//     0  STALE(`자동갱신` 은 있을 수 있다), MISSING, UNANSWERED, INVALID-CONFIG 가 없다(SKIP, UNKNOWN-HOOK, PLUGIN-PATH-MISSING, LOOP-DEAD, LOOP-STALE, WAIT-STALE, WORKER-STATE, KEPT-LOST, ORPHAN-KEPT, LEGACY-REVIEW-KEY, REVIEW-CI-UNSET, DRAFT-CI-RETIRED, RETIRED-TEXT, HANDOFF-RETIRED, PRIVATE-WORDS-MISSING, DISTRIBUTE-CONFIG, DISTRIBUTE-INSTANCE-SKIPPED, FEEDBACK-OPEN, FEEDBACK-OPEN-DELEGATED, FEEDBACK-HELD, QUEUE-STUCK, BOARD-FEATURE-MISSING, STUDY-OPEN, NIGHT-LOG, NIGHT-BROKEN, ORCA-SHAPE, ORCA-FLAG-REJECTED, CODEX-OUTDATED, CODEX-HOOK-TRUST-ARG-MISSING, HOOK-*(HOOK-FAIL 포함), CLI-*(CLI-DEPS-MISSING 포함), OLD-CALL, DIRECT-PATH, WAIT-READER 줄은 있을 수 있다)
//     1  `자동갱신` 이 아닌 STALE, MISSING, UNANSWERED 나 INVALID-CONFIG 가 있다
//     2  사용법 오류
//
// 옵션은 고유 접두로 줄여 쓸 수 있다(lib/args.ts).

import { shellSshAgentLines, worktreeSshAgentLines } from "../lib/launch/ssh-agent.ts"
import { callerRun, mainDoctorLines } from "../lib/coordinator/main-guard.ts"
import { boardPathIn, boardRoot, defaultBoardPath, legacyBoardIn } from "../../../../modules/work-board/path.ts"
import { boardFormatProblem } from "../../../../modules/work-board/format.ts"
import { legacyBoardRoot, resolveBoardSetting } from "../lib/board/board-file.ts"
import { accessSync, constants, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync } from "node:fs"
import { bundleRoot, installLayout, staleBundle, staleLoopBundles } from "../lib/coordinator/loop-bundle.ts"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { isFeedbackReviewer, RETIRED_DRAFT_CI_EVENTS } from "../core/config.ts"
import { isObject } from "../core/json.ts"
import { readyCommand } from "../core/verification.ts"
import { machineProblems } from "../core/machine-config.ts"
import { machineConfigPath, unattended } from "../lib/machine/machine-config.ts"
import { bundleDue } from "../lib/records/knowledge-due.ts"
import { dueRecords, nightDir } from "../lib/records/night-log.ts"
import { autoMergeConfig, LEGACY_REVIEW_KEYS } from "../core/auto-merge.ts"
import { remoteSettings } from "../core/remote.ts"
import { depsPlan, gradleDirs, sshHostname } from "../slot/remote-run.ts"
import { integrationNeeds, integrationRules } from "../core/integration-evidence.ts"
import { COMMANDS, groupHelp, helpRequest, isGroup, LAUNCHER_MARK, legacyNames, orchWord, resolveLegacy, resolveNew, scriptIn, SCRIPTS_DIR } from "../lib/commands.ts"
import { readKeys } from "../core/config-zone.ts"
import { ConfigError, loadConfig, readConfigFile } from "../lib/config.ts"
import { distributePlan } from "../lib/distribution/distribute.ts"
import type { Config } from "../lib/config.ts"
import { fire, unknownHandlers } from "../lib/coordinator/events.ts"
import { isFile, real, realPath } from "../lib/fs.ts"
import { peekFollowups } from "../lib/advance/followups.ts"
import { brokenOwnerRecords } from "../lib/cleanup/owner-records.ts"
import { tempKept } from "../lib/cleanup/orphan-notice.ts"
import { GRACE_MS, loadEntries } from "../lib/cleanup/orphan-record.ts"
import type { Entry } from "../lib/cleanup/orphans.schema.ts"
import { merged } from "../cleanup/steps/prs.ts"
import { lockedWorktrees, worktrees } from "../cleanup/steps/shared.ts"
import { defaultBase, git as repoGit, mainCheckout } from "../lib/git.ts"
import { orchContext } from "../lib/bundle.ts"
import { fragmentDoctorLines } from "../lib/setup/shared-fragments.ts"
import { isRegistered, loopStatus, readLoop, recheckMs, registeredRuns } from "../lib/coordinator/loop.ts"
import { trackedFile, pathOf } from "../lib/paths.ts"
import { acceptedPr, isCore, isHeld, isOpen as feedbackOpen, scan as scanFeedback, type Candidate as FeedbackCandidate } from "../lib/records/feedback.ts"
import { feedbackFolders, feedbackRepos, prResult, sentMarker } from "../lib/records/feedback-loop.ts"
import { moveToTrash } from "../lib/spec/spec.ts"
import { isOpen, scan as scanStudy } from "../lib/records/study.ts"
import { run, withRun } from "../lib/proc.ts"
import type { Runner } from "../lib/proc.ts"
import { shQuote } from "../lib/py.ts"
import { ownerNotice } from "../lib/coordinator/run-guidance.ts"
import { checkWorkerOrch } from "../lib/launch/worker-path.ts"
import { ageSeconds, closedReason, snapshot, unverifiedNotice } from "../lib/coordinator/questions.ts"
import { waiterPids as findWaiters } from "../lib/coordinator/waiters.ts"
import { missingRowKeys, workerRows } from "../lib/worker/workers.ts"
import { orcaJson } from "../lib/orca.ts"
import { willSelfUpdate } from "../loop/plugin-auto-update.ts"
import { senderOf } from "../core/message-fields.ts"
import { remoteSender } from "../lib/distribution/handoff-records.ts"
import { environmentPeers, loadMachinePolicy, loadRepoConfig, machinePolicyPath, repoConfigPath, repoIdentity } from "../lib/distribution/multi-mac-policy.ts"
import { adoptHint } from "../lib/worker/sessions.ts"
import { heldDispatch, heldSince, isLive, judge, readScreens, screenHandles } from "../lib/worker/worker-state.ts"
import type { Held } from "../lib/worker/worker-state.ts"
import { emit } from "../lib/output.ts"
import { checkInstallPaths } from "../lib/install-record.ts"
import { codexOutdatedLines } from "./codex-version.ts"
import { codexArgsLines } from "./codex-orca-args.ts"
import { checkOrcaFlags } from "./orca-flags.ts"
import { hookTrustLines } from "./trust-hooks.ts"
import type { Visibility } from "../lib/private-words.ts"
import { privateWordsPath, readListedWords, repoVisibility } from "../lib/private-words.ts"
import { ghRepoVisibility } from "../lib/github/gh.ts"
import { github, jsonResult } from "../lib/github/port.ts"
import { processes } from "../lib/queue/queue-process.ts"
import type { Proc } from "../lib/queue/queue-process.ts"
import { queueTree, readTurns, stuckLine, stuckTurn } from "../lib/queue/queue-turn.ts"
import { lineKinds } from "../../../../modules/kit/code-fence.ts"
import { renderHelp } from "../lib/help/format.ts"
import { DOCTOR, doctorNext } from "../lib/help/doctor.ts"
import { withNext } from "../lib/help/next.ts"

const USAGE = "사용법: orch-doctor.ts [--skill-dir DIR] [--remote URL] [--branch main] [--skip-version] [--run ID] [--skip-questions] [--repo DIR] [--dry-run | --apply]"
const SHA = /^[0-9a-f]{7,40}$/
const REF = /(?:\$(?:(?<sibling>[A-Z][A-Z0-9_]*)_)?SKILL_DIR\/|\]\((?<up>(?:\.\.\/)*))scripts\/(?<name>[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)/g
// 진입점(bin/orch.ts)이 부르는 스크립트. `"$SKILL_DIR/bin/orch.ts" wait-important --run ...` 의 이름을 명령 표가 scripts/<묶음>/ 의 .ts 로 푼다
const BIN_REF = /\$SKILL_DIR\/bin\/(?<name>[A-Za-z0-9_.-]+)/g
const VIA_ENTRY = /\$SKILL_DIR\/bin\/orch\.ts"?\s+(?<name>[A-Za-z0-9_][A-Za-z0-9_-]*)/g
const GIT_TIMEOUT_MS = 20_000
const OVERDUE_SEC = 600
const WORKERS_TIMEOUT_MS = 30_000
const SHAPE_TIMEOUT_MS = 10_000
// 끊긴 worker 로 남긴 워크트리를 알리기까지 기다리는 시간. 쉬던 worker 가 다음 날 오전까지 기다리기도 한다(스펙 DECISION3)
export const HELD_NOTICE_MS = 24 * 60 * 60 * 1000

type Checked = { lines: string[]; code: number }

function git(args: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}): { code: number; out: string } {
  // ls-remote 가 ssh 나 인증을 표준 입력으로 물으면 스킬을 열 때 멈춘다. 입력을 막고 시간을 제한한다
  const env = {
    ...opts.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || "ssh -o BatchMode=yes",
  }
  const done = run(["git", ...args], { cwd: opts.cwd, env, input: "", timeoutMs: GIT_TIMEOUT_MS })
  return { code: done.code, out: done.stdout.trim() }
}

// 고칠 명령에 붙일 `--repo`. 진입점은 작업 폴더의 저장소를 채우므로, 다른 저장소를 볼 때 없으면 작업 폴더의 저장소를 고친다
function repoOption(repo: string): string {
  return repo === mainCheckout(process.cwd()) ? "" : ` --repo ${shQuote(repo)}`
}

// 디렉터리 내용의 git tree hash. 임시 저장소에 쓰므로 원본과 clone 을 건드리지 않는다.
function treeHash(directory: string, excludes: string): string | null {
  const tmp = mkdtempSync(join(tmpdir(), "orch-doctor-"))
  try {
    const env = { GIT_DIR: join(tmp, "git"), GIT_INDEX_FILE: join(tmp, "index"), GIT_WORK_TREE: directory }
    git(["init", "-q"], { env })
    const config = isFile(excludes) ? ["-c", `core.excludesFile=${excludes}`] : []
    if (git([...config, "add", "-A", "."], { env, cwd: directory }).code !== 0) return null
    const written = git(["write-tree"], { env })
    return written.code === 0 ? written.out : null
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

function marketplaceClone(plugins: string, marketplace: string): string | null {
  let location: unknown
  try {
    const known = JSON.parse(readFileSync(join(plugins, "known_marketplaces.json"), "utf8")) as Record<string, { installLocation?: unknown }>
    location = known[marketplace].installLocation
  } catch {
    return null
  }
  if (typeof location !== "string") return null
  try {
    statSync(join(location, ".git"))
    return location
  } catch {
    return null
  }
}

// 상주 루프가 공통 지침 조각의 갱신 PR 을 여는 저장소인가. 설정을 거부하면 루프도 돌지 못해 거짓이다
function fragmentPrs(repo: string): boolean {
  try {
    return readKeys(loadConfig(repo), "pipeline", ["fragment_prs"]).fragment_prs
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    return false
  }
}

// 머리 주석의 「설치본 판정」. 낡은 설치본을 상주 루프가 갱신할 예정이면 참이다
function loopWillUpdate(skillDir: string, repo: string): boolean {
  // 루프(loop/lifecycle.ts 의 checkPluginUpdates)와 같은 읽기다. 설정을 거부하면 루프도 갱신하지 못한다
  let auto = false
  try {
    auto = readKeys(loadConfig(repo), "plugin", ["auto_update"]).auto_update
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
  }
  let loopHere = false
  if (auto) {
    // alive_at 이 오래돼도 루프 프로세스가 살아 있으면(recheck) 잠에서 깬 것이라 다음 틱에 갱신한다
    const loop = loopStatus(repo, Date.now())
    loopHere = loop.alive || loop.recheck === true
  }
  return willSelfUpdate(bundleRoot(skillDir), loopHere)
}

function checkVersion(skillDir: string, remote: string | undefined, branch: string, configDir: string, selfUpdates: () => boolean): Checked {
  const layout = installLayout(skillDir, true)
  if (!layout) return { lines: [`SKIP-VERSION 설치 캐시가 아니다: ${skillDir}`], code: 0 }
  const [plugins, marketplace, plugin, folder] = layout
  let installed = folder
  if (!SHA.test(folder)) {
    let entries: unknown
    try {
      entries = (JSON.parse(readFileSync(join(configDir, "plugins", "installed_plugins.json"), "utf8")) as { plugins?: Record<string, unknown> }).plugins?.[`${plugin}@${marketplace}`]
    } catch {
      return { lines: [`SKIP-VERSION 버전 설치 기록을 읽지 못했다: ${plugin}@${marketplace}`], code: 0 }
    }
    if (!Array.isArray(entries)) {
      return { lines: [`SKIP-VERSION 설치 기록에서 ${plugin}@${marketplace} 항목을 찾지 못했다`], code: 0 }
    }
    const bundle = real(bundleRoot(skillDir))
    const matching = (entries as { installPath?: unknown; gitCommitSha?: unknown }[]).filter((entry) => typeof entry?.installPath === "string" && real(entry.installPath) === bundle)
    if (matching.length === 0) {
      return { lines: [`SKIP-VERSION 설치 기록에서 현재 설치 경로를 찾지 못했다: ${bundle}`], code: 0 }
    }
    const sha = matching.find((entry) => typeof entry.gitCommitSha === "string" && SHA.test(entry.gitCommitSha))?.gitCommitSha
    if (typeof sha !== "string") {
      return { lines: [`SKIP-VERSION 현재 설치 경로의 gitCommitSha 가 없거나 SHA 형식이 아니다: ${bundle}`], code: 0 }
    }
    // SHA 폴더 이름과 같은 출력 형식을 유지한다.
    installed = sha.slice(0, 12)
  }
  const clone = marketplaceClone(plugins, marketplace)
  let found: { code: number; out: string }
  if (remote) found = git(["ls-remote", remote, `refs/heads/${branch}`])
  else if (clone) found = git(["-C", clone, "ls-remote", "origin", `refs/heads/${branch}`])
  else return { lines: [`SKIP-VERSION 마켓플레이스 clone 을 찾지 못했다: ${marketplace}`], code: 0 }
  const latest = found.code === 0 && found.out ? found.out.split(/\s+/)[0] : ""
  if (!latest) return { lines: [`SKIP-VERSION 원본 ${branch} 의 커밋을 읽지 못했다(오프라인이면 그대로 진행한다)`], code: 0 }
  if (latest.startsWith(installed) || installed.startsWith(latest)) return { lines: [`OK-VERSION ${installed}`], code: 0 }
  if (clone) {
    const name = basename(skillDir)
    const candidates = new Set([relative(bundleRoot(skillDir), skillDir), `skills/${name}`, `export-only-skills/${name}`, name])
    const current = treeHash(skillDir, join(clone, ".gitignore"))
    for (const path of candidates) {
      const upstream = git(["-C", clone, "rev-parse", "--verify", "-q", `${latest}:${path}`])
      if (upstream.code === 0 && upstream.out === current) return { lines: [`OK-VERSION ${installed}`], code: 0 }
    }
  }
  const stale = `STALE ${installed} ${latest.slice(0, 12)}`
  if (selfUpdates()) return { lines: [`${stale} 자동갱신`], code: 0 }
  return {
    lines: [stale, `  claude plugin marketplace update ${marketplace}`, `  claude plugin update ${plugin}@${marketplace}`],
    code: 1,
  }
}

// skillDir 아래의 .md. tests 폴더 안은 뺀다. 링크된 폴더는 따라가지 않는다. 경로 마디 차례로 정렬한다.
function markdownFiles(skillDir: string): string[] {
  const found: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith(".md") && isFile(full)) found.push(full)
    }
  }
  walk(skillDir)
  const parts = (file: string) => relative(skillDir, file).split(sep)
  return found
    .filter((file) => !parts(file).slice(0, -1).includes("tests"))
    .sort((a, b) => {
      const [x, y] = [parts(a), parts(b)]
      for (let i = 0; i < Math.min(x.length, y.length); i++) {
        if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1
      }
      return x.length - y.length
    })
}

function exists(target: string): boolean {
  try {
    statSync(target)
    return true
  } catch {
    return false
  }
}

// hasCommand 는 `orch <묶음> <동작>` 의 스크립트가 있는지 보는 함수다. 기본은 작업 트리이고, pre-commit 의 조각 검사는 인덱스로 본다
export function checkScripts(skillDir: string, hasCommand: (path: string) => boolean = exists): Checked {
  const lines: string[] = []
  const seen = new Set<string>()
  for (const doc of markdownFiles(skillDir)) {
    const rows = readFileSync(doc, "utf8").split(/\r\n|\r|\n/)
    lines.push(...newFormMissing(doc, rows, skillDir, seen, hasCommand))
    rows.forEach((text, index) => {
      const entry = [
        ...[...text.matchAll(BIN_REF)].map((m) => ["bin", `bin/${m.groups?.name}`] as const),
        // 옛 꼴 이름은 명령 표가 묶음 폴더 아래 파일로 푼다. 표에 없는 이름은 scripts 바로 아래 같은 이름이다
        ...[...text.matchAll(VIA_ENTRY)].map(
          (m) => ["scripts", relative(skillDir, scriptIn(join(skillDir, "scripts"), m.groups?.name ?? "") ?? join(skillDir, "scripts", `${m.groups?.name}.ts`))] as const,
        ),
      ]
      for (const [, shown] of entry) {
        const target = join(skillDir, shown)
        seen.add(target)
        if (!exists(target)) lines.push(`MISSING ${relative(skillDir, doc)}:${index + 1} ${shown}`)
      }
      for (const m of text.matchAll(REF)) {
        const { sibling, up, name } = m.groups as { sibling?: string; up?: string; name: string }
        let target: string
        if (sibling) target = join(dirname(skillDir), sibling === "PLANNING" ? "plan" : sibling.toLowerCase().replaceAll("_", "-"), "scripts", name)
        else if (up === undefined) target = join(skillDir, "scripts", name)
        else target = realPath(resolve(dirname(doc), up, "scripts", name))
        seen.add(target)
        if (!exists(target)) {
          const shown = sibling ? relative(dirname(skillDir), target) : `scripts/${name}`
          lines.push(`MISSING ${relative(skillDir, doc)}:${index + 1} ${shown}`)
        }
      }
    })
  }
  if (lines.length === 0) lines.push(`OK-SCRIPTS ${seen.size}`)
  return { lines, code: lines.some((line) => line.startsWith("MISSING")) ? 1 : 0 }
}

// 설정 검사표(core/config-schema.ts)를 불러온다. zod 를 쓰므로 의존 설치가 실패한 머신에서는 못 불러온다.
// 그때도 나머지 doctor 검사는 돌아야 하므로 정적으로 import 하지 않고 이유를 돌려준다.
// ORCH_CONFIG_SCHEMA 는 테스트 전용이다. 검사표 모듈 대신 그 경로의 파일을 불러와 불러오기 실패를 흉내 낸다.
type Schema = typeof import("../core/config-schema.ts")

async function loadSchema(): Promise<{ schema: Schema | null; problem: string | null }> {
  const target = process.env.ORCH_CONFIG_SCHEMA ? pathToFileURL(resolve(process.env.ORCH_CONFIG_SCHEMA)).href : new URL("../core/config-schema.ts", import.meta.url).href
  try {
    return { schema: (await import(target)) as Schema, problem: null }
  } catch (e) {
    const why = String((e as Error)?.message ?? e).split("\n")[0]
    return { schema: null, problem: `의존을 읽지 못했다(${why}). 플러그인을 다시 설치하거나 플러그인 폴더에서 npm ci 를 돈다` }
  }
}

// 이름은 있는데 파일로 읽히지 않는 설정(없는 곳을 가리키는 링크, 폴더). 읽는 쪽은 파일이 없는 것으로 보고 기본값으로 돈다
function unreadableConfig(file: string): string | null {
  if (isFile(file)) return null
  try {
    return lstatSync(file).isSymbolicLink() ? "링크가 가리키는 파일이 없어 설정을 쓰지 않는다. 링크를 고친다" : "파일이 아니라 설정을 쓰지 않는다. 설정 파일로 바꾼다"
  } catch {
    return null
  }
}

// readConfigFile 에 unreadableConfig 를 더한 읽기
function readRepoConfig(repo: string): ReturnType<typeof readConfigFile> {
  const read = readConfigFile(repo)
  const problem = read.exists ? null : unreadableConfig(read.file)
  return problem ? { file: read.file, exists: true, error: problem } : read
}

async function checkRepo(repo: string, schema: Schema | null, read: ReturnType<typeof readConfigFile>): Promise<string[]> {
  const lines = unknownHandlers(repo).map((file) => (RETIRED_DRAFT_CI_EVENTS.includes(basename(file, ".ts")) ? `DRAFT-CI-RETIRED ${file}` : `UNKNOWN-HOOK ${file}`))
  if (schema) {
    // 깨진 JSON, 모르는 절과 키, 틀린 값, 짝 규칙 위반, 옛 칸이 모두 INVALID-CONFIG 다(종료 코드 1). 검사표를 못 불러왔으면 건너뛴다
    if (read.error !== undefined) lines.push(`INVALID-CONFIG config.json ${read.error}`)
    else if (read.exists) {
      const migrate = `${orchWord()} doctor migrate-hooks --repo ${shQuote(repo)} --apply`
      const problems = schema.problems(read.value)
      for (const problem of problems) {
        const reason =
          problem.kind === "removed"
            ? problem.reason.replace("orch doctor migrate-hooks --apply", migrate)
            : problem.reason.replace(/orch config unset [\w.]+/, (command) => `${command}${repoOption(repo)}`)
        lines.push(`INVALID-CONFIG ${problem.path} ${reason.replace(/\s*\n\s*/g, " ")}`)
      }
      if (problems.length === 0) lines.push(...missingIntegrationModules(repo, read.value as Config))
    }
  }
  const config = (isObject(read.value) ? read.value : {}) as Config
  if (!read.error) {
    const setting = config.finish?.board
    if (setting === undefined || typeof setting === "string") {
      // 옛 위치의 보드는 읽지 않는다. finish.board 가 옛 경로를 적었거나, 설정 없이 기본 루트에 옛 파일만 남았으면 옮길 자리를 알린다
      const configured = setting ? resolveBoardSetting(repo, setting) : null
      const board = configured ? (legacyBoardRoot(configured) ? configured : null) : legacyBoardIn(boardRoot(repo))
      if (board) {
        lines.push(`OLD-BOARD ${board}: ${oldBoardAction(repo, board)}`)
      }
    }
    lines.push(...missingBoardFiles(repo, config))
    lines.push(...missingFeatureLines(repo, config))
  }
  if (!read.error) lines.push(...missingAdrReservation(repo, config))
  lines.push(...legacyReviewKeys(repo, config))
  if (!read.error) lines.push(...(await reviewCiUnset(repo, config)))
  if (!read.error) lines.push(...(await noCiRepo(repo, config)))
  lines.push(...remoteLines(repo, config))
  if (Object.hasOwn(config.queue ?? {}, "hold_check")) lines.push(`HOLD-CHECK-RETIRED queue.hold_check 고칠 명령: ${orchWord()} config unset queue.hold_check${repoOption(repo)}`)
  if (Object.hasOwn(config.queue ?? {}, "skipped_is_missing")) lines.push("DRAFT-CI-RETIRED queue.skipped_is_missing")
  if (Object.hasOwn(config.pipeline ?? {}, "ready_slots")) lines.push("DRAFT-CI-RETIRED pipeline.ready_slots")
  const timeouts = config.hooks?.timeouts
  if (isObject(timeouts)) {
    for (const event of RETIRED_DRAFT_CI_EVENTS) {
      if (Object.hasOwn(timeouts, event)) lines.push(`DRAFT-CI-RETIRED hooks.timeouts.${event}`)
    }
  }
  return lines
}

// 머리 주석의 OLD-BOARD 줄이 시키는 일. 옛 파일과 새 파일 가운데 무엇이 있는지에 따라 다르다.
// 새 파일이 있는데 옮기라고 하면 옛 파일로 새 보드를 덮어쓸 수 있다
function oldBoardAction(repo: string, old: string): string {
  const fresh = boardPathIn(legacyBoardRoot(old) ?? mainCheckout(repo))
  // 명령은 백틱으로 감싼다. 뒤에 붙는 마침표까지 복사하면 명령이 실패한다
  const setting = `\`${orchWord()} config set finish.board ${shQuote(fresh)}${repoOption(repo)}\``
  if (!existsSync(old)) {
    if (existsSync(fresh)) return `보드는 이미 ${fresh} 에 있다. 옛 경로를 적은 finish.board 값만 고친다: ${setting}`
    return `옛 자리와 새 자리 어디에도 보드 파일이 없어 옮길 것이 없다. 옛 경로를 적은 finish.board 를 지운다: \`${orchWord()} config unset finish.board${repoOption(repo)}\``
  }
  if (existsSync(fresh)) {
    return `지금 쓰는 보드는 옛 파일 ${old} 인데 ${fresh} 에도 보드가 있다. 보드를 쓰는 세션을 멈추고, 덮어쓰지 말고 두 파일을 비교해 ${fresh} 에 합친다. 한쪽에만 있는 항목을 더하고, 같은 항목도 내용이 다르면 비교해 맞는 쪽을 남긴다. 그다음 finish.board 값을 고친다: ${setting}`
  }
  return `보드를 쓰는 세션을 멈춘 뒤 ${fresh} 로 직접 옮기고, finish.board 가 옛 경로를 적었으면 그 값을 새 경로로 바꾼다`
}

// 머리 주석의 REMOTE-ALIAS-MISSING 과 REMOTE-READY(스펙 docs/features/orch/machine-load/spec.md REQ14, REQ17).
// remote 절이 없거나 틀렸으면 내지 않는다(틀린 값은 INVALID-CONFIG 가 알린다). 별칭은 `ssh -G` 로만 풀고 접속하지 않는다
export function remoteLines(repo: string, config: Config, hostnameOf: (alias: string) => string | null = sshHostname, wrappersOf: (repo: string) => string[] = gradleWrappers): string[] {
  let remote: ReturnType<typeof remoteSettings>
  try {
    remote = isObject(config.remote) ? remoteSettings(config.remote) : null
  } catch {
    return []
  }
  if (!remote) return []
  const alias = remote.host
  const hostname = hostnameOf(alias)
  const lines: string[] = []
  if (hostname === null || hostname.toLowerCase() === alias.toLowerCase()) {
    lines.push(`REMOTE-ALIAS-MISSING ${alias}: ssh 설정(~/.ssh/config)에 이 별칭이 없다. Host ${alias} 를 더하거나 remote.host 를 고친다. 그 전까지 원격 검사는 접속에 실패해 맥에서 돈다`)
  }
  const lock = existsSync(join(repo, "package-lock.json"))
  lines.push(
    `REMOTE-READY ${alias}(${hostname ?? alias}) 원격 인스턴스 준비 목록. 인스턴스를 맡은 저장소의 메인 세션에 요청한다`,
    `  접속: 이 맥에서 ssh -o BatchMode=yes ${alias} true 가 비밀번호 없이 된다. 원격에 sh, tar, mktemp, find 가 있다`,
    `  node: ${remote.node ? `${remote.node} 로 시작하는 버전이 PATH 에 있다` : "remote.node 가 없어 버전을 보지 않는다. PATH 에 node 가 있다"}`,
    ...(remote.deps.length
      ? remoteDepsLines(repo, remote.deps)
      : [
          `  의존성: ${lock ? "package-lock.json 으로 원격에서 npm ci --ignore-scripts 가 된다. 캐시는 원격 ~/.cache/orch-remote/deps/ 에 남는다" : "저장소 루트에 package-lock.json 이 없어 설치하지 않는다. 하위 폴더의 의존성은 remote.deps 에 적는다"}`,
        ]),
    `  비밀값: ${remote.secrets.length ? `${remote.secrets.join(", ")} 가 원격 환경에 있다(값은 보내지 않는다)` : "remote.secrets 가 없어 필요 없다"}`,
    `  대상 명령: ${remote.commands.map((pattern) => pattern.source).join(", ")} (when ${remote.when}, 자리 ${remote.slots})`,
    // 아래 셋은 docs/features/orch/instance-distribution/spec.md REQ10 이 더했다
    `  JDK: ${remote.jdk ? `주 버전 ${remote.jdk} 의 java 가 JAVA_HOME 이나 PATH 에 있다` : "remote.jdk 가 없어 JDK 버전을 보지 않는다"}`,
    `  브라우저: ${remote.browsers.length ? `${remote.browsers.join(", ")} 가 의존성의 Playwright 리비전대로 ~/.cache/ms-playwright 에 있고 시스템 라이브러리가 있다(npx playwright install --with-deps ${remote.browsers.join(" ")})` : "remote.browsers 가 없어 브라우저를 보지 않는다"}`,
  )
  if (gradleDirs(wrappersOf(repo)).length > 0) {
    lines.push("  Gradle: 원격 ~/.cache/orch-remote/gradle/ 에 빌드 설정별 캐시가 남는다(14일 안 쓰면 지운다). 사설 저장소를 쓰면 원격 계정의 ~/.gradle/gradle.properties 에 자격 증명이 있다")
  }
  return lines
}

// 저장소의 gradlew 경로. 원격 검사가 보내는 파일(remote-run.ts 의 packList)과 같은 범위에서 찾는다. git 이 답하지 않으면 루트만 본다
function gradleWrappers(repo: string): string[] {
  if (existsSync(join(repo, "gradlew"))) return ["gradlew"]
  const found = repoGit(repo, ["ls-files", "-co", "--exclude-standard", "-z", "--", "*/gradlew"])
  return found.code === 0 ? found.stdout.split("\0").filter((name) => name && existsSync(join(repo, name))) : []
}

// 준비 목록의 의존성 줄. 설정의 remote.deps 폴더마다 하나다. 설치할 수 없는 폴더는 이유를 낸다
function remoteDepsLines(repo: string, dirs: string[]): string[] {
  return depsPlan(repo, dirs, (path) => existsSync(join(repo, path))).map((one) => {
    if ("error" in one) return `  의존성(${one.dir}): 준비할 수 없어 맥에서 돈다. ${one.error}`
    const tool = one.manager === "npm" ? "npm 이" : one.version ? `pnpm ${one.version} 이(packageManager 와 같은 버전)` : "pnpm 이"
    return `  의존성(${one.dir}): ${tool} 원격 PATH 에 있다. 검사가 설치하지 않는다. 내려받기 캐시는 원격 ~/.cache/orch-remote/packages/ 에 남는다(14일 안 쓰면 다음 remote.deps 검사가 지운다)`
  })
}

// 머리 주석의 MISSING-BOARD. 설정이 적은 보드 파일이 없으면 마무리와 정리가 빈 보드로 판정한다
// 머리 주석의 BOARD-FEATURE-MISSING. 후보가 있으면 feature 경로를 바꾸는 명령을 안내한다.
function missingFeatureLines(repo: string, config: Config): string[] {
  const file = featureBoardFile(repo, config)
  if (!file) return []
  let items: Record<string, unknown>[]
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { items?: unknown }
    const problem = boardFormatProblem(parsed)
    if (problem) return [`BOARD-OLD-FORMAT ${file}`, `  ${problem}`]
    const rows: unknown[] = Array.isArray(parsed.items) ? parsed.items : []
    items = rows.filter((row): row is Record<string, unknown> => isObject(row))
  } catch {
    return []
  }
  const lines: string[] = []
  for (const item of items) {
    if (item.status === "done") continue
    const feature = typeof item.feature === "string" ? item.feature.trim() : ""
    const id = typeof item.id === "string" ? item.id.trim() : ""
    if (!feature || !id || /[\r\n\s]/.test(feature) || /[\r\n\s]/.test(id)) continue
    const checkout = featureCheckout(repo, item)
    if (featureDirExists(checkout, feature)) continue
    const line = `BOARD-FEATURE-MISSING ${id} ${feature}`
    const name = featureId(feature)
    const candidates = checkout && name && name !== "." && name !== ".." ? featureCandidates(checkout, name, feature) : []
    const command = `${orchWord()} board set ${shQuote(id)} --repo ${shQuote(repo)} --feature`
    if (candidates.length === 1) {
      lines.push(withNext(line, `${command} ${shQuote(candidates[0])}`))
    } else if (candidates.length > 1) {
      lines.push(withNext(line, `후보 가운데 하나를 골라 ${command} <폴더> 를 부른다`))
      for (const candidate of candidates) lines.push(`  후보: ${candidate}`)
    } else if (checkout) {
      lines.push(withNext(line, `폴더를 옮겼으면 ${command} <새 폴더>, 없앴으면 ${command} '' 를 부른다`))
    } else {
      lines.push(withNext(line, "feature-repo 의 체크아웃이 이 컴퓨터에 없다. 그 경로를 확인하고 연결은 지우지 않는다"))
    }
  }
  return lines
}

// finish.board 가 비어 있지 않은 문자열이면 그 파일만 본다. 없거나 빈 문자열이면 git 저장소의 기본 보드만 본다.
// 문자열이 아니면 건너뛴다. git 밖이면 홈 보드를 읽지 않는다.
function featureBoardFile(repo: string, config: Config): string | null {
  const setting = config.finish?.board
  if (setting !== undefined && typeof setting !== "string") return null
  if (typeof setting === "string" && setting) {
    const board = resolveBoardSetting(repo, setting)
    return isFile(board) ? board : null
  }
  const top = run(["git", "-C", repo, "rev-parse", "--show-toplevel"], { timeoutMs: GIT_TIMEOUT_MS })
  if (top.code !== 0 || !top.stdout.trim()) return null
  const board = defaultBoardPath(repo)
  return isFile(board) ? board : null
}

function featureCheckout(repo: string, item: Record<string, unknown>): string | null {
  const named = item["feature-repo"]
  if (typeof named === "string" && named.trim()) {
    try {
      return statSync(named).isDirectory() ? named : null
    } catch {
      return null
    }
  }
  return mainCheckout(repo)
}

function featureId(feature: string): string {
  const parts = feature.replace(/\\/g, "/").replace(/\/+$/, "").split("/")
  return parts[parts.length - 1] ?? ""
}

function featureDirExists(checkout: string | null, feature: string): boolean {
  const target = isAbsolute(feature) ? feature : checkout ? join(checkout, feature) : ""
  if (!target) return false
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

// docs/features 아래 마지막 폴더 이름이 id 인 디렉터리. 기록된 경로와 같으면 뺀다.
function featureCandidates(checkout: string, id: string, recorded: string): string[] {
  const root = join(checkout, "docs", "features")
  let realCheckout: string
  try {
    realCheckout = realpathSync(checkout)
    if (!statSync(root).isDirectory()) return []
  } catch {
    return []
  }
  const recordedRel = isAbsolute(recorded) ? "" : recorded.replace(/\\/g, "/").replace(/\/+$/, "").replace(/^\.\//, "")
  const found: string[] = []
  const seen = new Set<string>()
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop() as string
    let realDir: string
    try {
      realDir = realpathSync(dir)
    } catch {
      continue
    }
    const within = relative(realCheckout, realDir)
    if (within === ".." || within.startsWith(".." + sep) || isAbsolute(within) || seen.has(realDir)) continue
    seen.add(realDir)
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      const child = join(dir, name)
      try {
        if (!statSync(child).isDirectory()) continue
        const within = relative(realCheckout, realpathSync(child))
        if (!within || within === ".." || within.startsWith(".." + sep) || isAbsolute(within)) continue
      } catch {
        continue
      }
      if (name === id) found.push(child)
      stack.push(child)
    }
  }
  return found
    .map((dir) => relative(checkout, dir).split(sep).join("/"))
    .filter((rel) => rel !== "" && rel !== recordedRel && !rel.startsWith(".."))
    .sort()
}

function missingBoardFiles(repo: string, config: Config): string[] {
  const lines: string[] = []
  for (const section of ["finish", "cleanup"] as const) {
    const value = config[section]?.board
    if (typeof value !== "string" || !value) continue
    const board = resolveBoardSetting(repo, value)
    if (!isFile(board)) lines.push(`MISSING-BOARD ${section}.board ${board}: 그 파일이 없다. 보드 파일 경로로 고치거나 키를 지운다(기본 ${defaultBoardPath(repo)})`)
  }
  return lines
}

// 머리 주석의 LEGACY-REVIEW-KEY. queue.auto_review 의 옛 문구 판정 키는 읽지 않는다. 종료 코드에는 영향이 없다
function legacyReviewKeys(repo: string, config: Config): string[] {
  const review = isObject(config.queue) ? (config.queue as Record<string, unknown>).auto_review : undefined
  if (!isObject(review)) return []
  return Object.keys(review)
    .filter((key) => LEGACY_REVIEW_KEYS.includes(key))
    .sort()
    .map(
      (key) =>
        `LEGACY-REVIEW-KEY queue.auto_review.${key} 는 읽지 않는다. 리뷰 댓글 문구로 판정하지 않는다(trusted_bots 나 review_checks 를 쓴다). 고칠 명령: ${orchWord()} config unset queue.auto_review.${key}${repoOption(repo)}`,
    )
}

// 머리 주석의 REVIEW-CI-UNSET. 리뷰를 정하지 않은 설정에 리뷰 워크플로가 있으면 한 줄로 알린다. 종료 코드에는 영향이 없다.
// 감지와 체크 이름은 orch init 의 readWorkflow 와 같다. 명령은 그 모듈을 실행 중에만 읽는다.
// 설정이 깨져 autoMergeConfig 가 거부하면 경고를 내지 않는다(INVALID-CONFIG 가 알린다).
async function reviewCiUnset(repo: string, config: Config): Promise<string[]> {
  try {
    if (autoMergeConfig(config).review !== null) return []
  } catch {
    return []
  }
  let evidence: typeof import("../lib/setup/init-evidence.ts")
  try {
    evidence = await import("../lib/setup/init-evidence.ts")
  } catch {
    // 근거 모듈을 못 읽으면 이 경고만 건너뛴다. 나머지 doctor 검사는 그대로 돈다
    return []
  }
  const { readWorkflow, trackedFiles } = evidence
  const flows = trackedFiles(repo)
    .filter((file) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file))
    .flatMap((file) => {
      let text = ""
      try {
        text = readFileSync(join(repo, file), "utf8")
      } catch {
        // init 과 같이 읽지 못한 파일은 빈 글로 본다
      }
      const { flow } = readWorkflow(file, text)
      return flow.review ? [flow] : []
    })
  if (flows.length === 0) return []
  const checks = [...new Set(flows.flatMap((flow) => flow.jobs))]
  const set = checks.length > 0 ? `${orchWord()} config set queue.auto_review --json ${shQuote(JSON.stringify({ review_checks: checks }))}${repoOption(repo)}` : null
  const init = `${orchWord()} init${repoOption(repo)}`
  const fix = set ? `${init} 또는 ${set}` : init
  return [`REVIEW-CI-UNSET ${flows.map((flow) => flow.file).join(", ")} 리뷰 워크플로가 있는데 queue.auto_review 가 비어 있어 리뷰 봇이 없는 저장소로 본다. 먼저 채운다. 고칠 명령: ${fix}`]
}

// 머리 주석의 NO-CI-REPO. 워크플로가 없고 queue.allow_no_checks 가 꺼진 저장소를 머지 큐가 멈추기 전에 알린다. 종료 코드에는 영향이 없다.
// 추적 파일 목록과 워크플로 경로 규칙은 orch init 의 근거 모듈과 같다. 그 모듈을 못 읽으면 이 경고만 건너뛴다.
// queue.required 를 둔 저장소는 외부 CI 의 체크 이름을 알고 있으므로 CI 가 없다고 보지 않는다.
async function noCiRepo(repo: string, config: Config): Promise<string[]> {
  const queue = isObject(config.queue) ? (config.queue as Record<string, unknown>) : {}
  if (queue.allow_no_checks === true) return []
  const required = queue.required
  if (typeof required === "string" ? required !== "" : Array.isArray(required) && required.length > 0) return []
  let evidence: typeof import("../lib/setup/init-evidence.ts")
  try {
    evidence = await import("../lib/setup/init-evidence.ts")
  } catch {
    return []
  }
  const files = evidence.trackedFiles(repo)
  if (files.length === 0 || files.some((file) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file))) return []
  const set = `${orchWord()} config set queue.allow_no_checks true --json${repoOption(repo)}`
  return [
    `NO-CI-REPO .github/workflows 에 워크플로가 없고 queue.allow_no_checks 가 꺼져 있다. 머지 큐가 "PR 에 CI 체크가 하나도 없다" 로 멈추고 worker 는 CI 통과를 확인할 수 없다. 원격 CI 가 없는 저장소면 고칠 명령: ${set}. 지시서의 완료 기준과 worker 검증은 로컬 검증으로 쓴다. 외부 CI 를 쓰면 queue.required 에 체크 이름을 둔다`,
  ]
}

function missingIntegrationModules(repo: string, config: Config): string[] {
  const rules = integrationRules(config)
  if (!rules.some((rule) => rule.modules)) return []
  const tracked = run(["git", "ls-files", "-z"], { cwd: repo, timeoutMs: GIT_TIMEOUT_MS })
  if (tracked.code !== 0) return []
  const files = tracked.stdout.split("\0")
  const lines: string[] = []
  for (const [i, rule] of rules.entries()) {
    if (!rule.modules) continue
    const matched = new Set(integrationNeeds(files, [rule]).map((need) => need.module))
    for (const module of rule.modules) {
      if (!matched.has(module)) lines.push(`INTEGRATION-MODULE-NOT-FOUND queue.integration_tests[${i}].modules ${module}`)
    }
  }
  return lines
}

// 머신 설정 파일의 문제를 INVALID-CONFIG <파일 경로> <이유> 로 낸다. 파일이 없으면 아무것도 내지 않는다. 읽는 쪽은 틀린 설정을 쓰지 않고 기본값으로 돌아간다
export function machineConfigLines(file = machineConfigPath()): string[] {
  const unreadable = unreadableConfig(file)
  if (unreadable) return [`INVALID-CONFIG ${file} ${unreadable}`]
  if (!existsSync(file)) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"))
  } catch (e) {
    return [`INVALID-CONFIG ${file} ${(e as Error).message.replace(/\s*\n\s*/g, " ")}`]
  }
  return machineProblems(parsed).map((problem) => `INVALID-CONFIG ${file} ${problem.replace(/\s*\n\s*/g, " ")}`)
}

// 분배를 켠 저장소(설정 distribute.enabled)의 분배 설정 문제와 후보에서 빠진 인스턴스를 낸다. 끈 저장소는 아무것도 내지 않는다.
// 상주 루프도 같은 판정(lib/distribution/distribute.ts 의 distributePlan)으로 그 인스턴스를 빼고 한 번 알린다
export function distributeLines(repo: string): string[] {
  let plan: ReturnType<typeof distributePlan>
  try {
    plan = distributePlan(repo)
  } catch (e) {
    return [`DISTRIBUTE-CONFIG ${(e as Error).message.replace(/\s*\n\s*/g, " ")}`]
  }
  if (plan.state === "off") return []
  if (plan.state === "problem") return [`DISTRIBUTE-CONFIG ${plan.text}`]
  return plan.dropped.map((row) => `DISTRIBUTE-INSTANCE-SKIPPED ${row.id} ${row.why.replace(/\s*\n\s*/g, " ")}`)
}

// 머리 주석의 UNATTENDED, UNATTENDED-NO-WORDS
export function unattendedLines(): string[] {
  if (!unattended()) return []
  const lines = ["UNATTENDED 이 머신은 사람이 없는 인스턴스다. 사용자 결정 질문은 orch relay ask 로 기능을 넘긴 인스턴스에 전한다"]
  if (readListedWords().length === 0)
    lines.push(`UNATTENDED-NO-WORDS ${privateWordsPath()}`, "  비공개 낱말 목록이 없어 되돌림의 push 와 인계 요약, 이슈 만들기를 하지 않는다. 넘긴 맥의 목록과 같은 내용으로 둔다")
  return lines
}

// 머리 주석의 PEER-DEVICE-UNKNOWN. 환경으로 알아보는 상대가 없는 저장소는 받은편지함을 읽지 않는다
export function peerDeviceLines(repo: string, runId: string | null): string[] {
  if (!runId) return []
  const policy = loadMachinePolicy()
  const byEnvironment = policy.ok ? environmentPeers(policy, repoIdentity(repo)) : new Map<string, string[]>()
  if (!policy.ok || byEnvironment.size === 0) return []
  // 터미널 주소로 대조하는 상대는 devices 를 적지 않는다. 그 주소에서 온 메시지는 --sync 가 처리하므로 세지 않는다
  const config = loadRepoConfig(repoConfigPath(repo))
  const addressed = new Set(config.ok ? config.value.peers.filter((peer) => !byEnvironment.has(peer.id)).map((peer) => peer.coordinator) : [])
  const inbox = orcaJson<{ messages?: Array<Record<string, unknown>> }>(["orchestration", "inbox", "--terminal", `run:${runId}`, "--limit", "500"])
  if (!inbox.ok) return []
  const known = new Set(policy.value.peers.flatMap((peer) => peer.devices ?? []))
  const unknown = new Set<string>()
  for (const row of inbox.data.messages ?? []) {
    if (!String(row.subject ?? "").startsWith("[orch ")) continue
    const sender = remoteSender(senderOf(row))
    if (sender && !known.has(sender.device) && !addressed.has(sender.terminal)) unknown.add(sender.device)
  }
  return [...unknown].flatMap((device) => [
    `PEER-DEVICE-UNKNOWN ${device}`,
    `  이 장치가 보낸 인계 메시지는 처리하지 않는다. 상대 인스턴스의 장치 이름이면 머신 정책(${machinePolicyPath()})의 그 상대 devices 에 적는다`,
  ])
}

// 머리 주석의 「비공개 낱말 목록 판정」. lookup 은 테스트가 공개 여부를 바꾸는 자리다
export function privateWordsLines(repo: string, lookup: (cwd: string) => Visibility = ghRepoVisibility): string[] {
  if (readListedWords().length > 0) return []
  if (repoVisibility(repo, lookup) !== "public") return []
  return [
    `PRIVATE-WORDS-MISSING ${privateWordsPath()}`,
    "  공개 저장소라 worker 커밋과 머지 전 검사가 비공개 낱말을 검사해야 하는데 목록이 없다. 한 줄에 낱말 하나씩 적으면 검사한다(# 줄과 빈 줄은 건너뛴다)",
  ]
}

const ADR_WALK_SKIP = new Set(["node_modules", "worktrees", "dist", "target", "build", "coverage"])
const ADR_NUMBERED = /^\d+[-_].+\.md$/i
const ADR_DEPTH = 12

function adrTokens(cell: string): string[] {
  const coded = [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1].trim()).filter((token) => token !== "")
  return coded.length > 0 ? coded : [cell.trim()].filter((token) => token !== "")
}

function safeAdrPath(token: string): string | null {
  const trimmed = token.trim().replace(/^\.\//, "").replace(/\/+$/, "")
  if (!trimmed || trimmed.startsWith("/")) return null
  const parts = trimmed.split("/")
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null
  return parts.join("/")
}

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

function isRealDir(dir: string): boolean {
  try {
    return lstatSync(dir).isDirectory()
  } catch {
    return false
  }
}

function expandAdrGlob(repo: string, glob: string): string[] {
  const parts = glob.split("/")
  let current = [""]
  for (const part of parts) {
    const next: string[] = []
    for (const base of current) {
      if (!part.includes("*")) {
        next.push(base ? `${base}/${part}` : part)
        continue
      }
      const re = new RegExp(`^${part.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`)
      let entries
      try {
        entries = readdirSync(join(repo, base), { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".") || ADR_WALK_SKIP.has(entry.name) || !entry.isDirectory()) continue
        if (re.test(entry.name)) next.push(base ? `${base}/${entry.name}` : entry.name)
      }
    }
    current = next
  }
  return current.filter((rel) => rel !== "" && isRealDir(join(repo, rel)))
}

function declaredAdrDirs(repo: string, text: string): string[] {
  const found = /^\|\s*ADR 폴더\s*\|\s*(.*?)\s*\|/m.exec(text)
  if (!found) return []
  const dirs: string[] = []
  for (const token of adrTokens(found[1])) {
    const path = safeAdrPath(token)
    if (!path) continue
    if (path.includes("*")) dirs.push(...expandAdrGlob(repo, path))
    else dirs.push(path)
  }
  return dirs
}

function adrDirsOnDisk(repo: string): string[] {
  const found: string[] = []
  const walk = (dir: string, rel: string, depth: number) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || ADR_WALK_SKIP.has(entry.name) || !entry.isDirectory()) continue
      const child = rel ? `${rel}/${entry.name}` : entry.name
      if (child === "docs/adr" || child.endsWith("/docs/adr")) found.push(child)
      if (depth + 1 < ADR_DEPTH) walk(join(dir, entry.name), child, depth + 1)
    }
  }
  walk(repo, "", 0)
  return found
}

function adrDirHasNumbered(repo: string, rel: string): boolean {
  try {
    return readdirSync(join(repo, rel)).some((name) => ADR_NUMBERED.test(name) && isFile(join(repo, rel, name)))
  } catch {
    return false
  }
}

function adrDirKey(rel: string): string {
  const parts = rel.split("/")
  if (parts.at(-1) === "adr") parts.pop()
  if (parts.at(-1) === "docs") parts.pop()
  return parts.at(-1) || "docs"
}

function adrDirsJson(dirs: string[]): string {
  const unique = [...new Set(dirs)].sort((a, b) => (a === "docs/adr" ? -1 : b === "docs/adr" ? 1 : a < b ? -1 : a > b ? 1 : 0))
  if (unique.length === 0) return '{"docs":"docs/adr"}'
  const taken = new Set<string>()
  const out: Record<string, string> = {}
  for (const rel of unique) {
    const base = adrDirKey(rel)
    let key = base
    let n = 2
    while (taken.has(key)) {
      key = `${base}-${n}`
      n += 1
    }
    taken.add(key)
    out[key] = rel
  }
  return JSON.stringify(out)
}

function missingAdrReservation(repo: string, config: Config): string[] {
  if (config.adr?.dirs !== undefined) return []
  let overlay = ""
  try {
    overlay = readFileSync(join(repo, ".claude", "plan-overlay.md"), "utf8")
  } catch {
    /* 오버레이가 없으면 ADR 폴더만 본다 */
  }
  const indexEnabled = /^\|\s*ADR 색인 생성\s*\|\s*한다\s*\|/m.test(overlay)
  const onDisk = adrDirsOnDisk(repo)
  if (!indexEnabled && !onDisk.some((rel) => adrDirHasNumbered(repo, rel))) return []
  const json = adrDirsJson([...declaredAdrDirs(repo, overlay), ...onDisk])
  return ["ADR-RESERVE-MISSING ADR 색인 생성 또는 번호 붙은 docs/adr 파일이 있는데 adr.dirs 설정이 없다", `  고칠 명령: ${orchWord()} config set adr.dirs ${shQuote(json)} --json${repoOption(repo)}`]
}

function feedbackReviewer(config: unknown): string | null {
  const reviewer = isObject(config) && isObject(config.feedback) ? config.feedback.reviewer : undefined
  return isFeedbackReviewer(reviewer) ? String(reviewer) : null
}

// lines 는 낼 줄이고 trash 는 처리한 후보를 휴지통으로 옮긴 뒤 옮기지 못한 줄을 낸다. trash 는 lines 를 출력한 뒤에 부른다
function checkFeedback(repo: string, config: unknown): { lines: string[]; trash: () => string[] } {
  const dir = pathOf("feedback", repo)
  const found = scanFeedback(dir)
  if (found.legacy.length) process.stderr.write(`orch-doctor: 옛 개선 후보 메모 ${found.legacy.length}개는 feedback migrate 로 미리 본다: ${dir}\n`)
  const coreRepo = basename(repo) === "fos-skills"
  const reviewer = feedbackReviewer(config)
  const delegated = reviewer !== null
  // 담당을 둔 저장소는 FEEDBACK-HELD 를 내지 않는다. 그 저장소의 옛 보류는 전처럼 여기서 센다
  const counted = (candidate: FeedbackCandidate, withHeld = delegated) => feedbackOpen(candidate) && (withHeld || !isHeld(candidate))
  let count = found.candidates.filter((candidate) => counted(candidate) && (coreRepo || !isCore(candidate))).length + (coreRepo ? found.legacy.length : 0)
  if (coreRepo) {
    try {
      for (const { dir: otherDir, repo: other, unread } of feedbackFolders(feedbackRepos())) {
        // 읽지 못한 저장소는 visitOther 가 REPO-SKIP 으로 알렸다
        if (unread !== undefined || realPath(otherDir) === realPath(dir)) continue
        const remote = scanFeedback(otherDir)
        const withHeld = delegated || feedbackReviewer(readConfigFile(other.path).value) !== null
        count += remote.candidates.filter((candidate) => counted(candidate, withHeld) && isCore(candidate)).length + remote.legacy.length
      }
    } catch (error) {
      process.stderr.write(`orch-doctor: 전체 저장소의 개선 후보를 세지 못했다: ${(error as Error).message}\n`)
    }
  }
  const lines: string[] = []
  if (count > 0) lines.push(delegated ? `FEEDBACK-OPEN-DELEGATED ${count} reviewer=${reviewer}` : `FEEDBACK-OPEN ${count} ${dir}`)
  const held = delegated ? 0 : found.candidates.filter(isHeld).length
  if (held > 0) lines.push(`FEEDBACK-HELD ${held} ${dir}`)
  const trashDir = join(process.env.ORCH_FEEDBACK_TRASH || join(homedir(), ".Trash", "orch-feedback"), basename(repo))
  const finished: { candidate: FeedbackCandidate; sent: boolean }[] = []
  for (const candidate of found.candidates) {
    const status = candidate.values.상태
    const sent = existsSync(sentMarker(candidate.file))
    const accepted = !isCore(candidate) ? acceptedPr(candidate) : null
    const merged = accepted ? prResult(repo, accepted).state === "merged" : false
    if (!status.startsWith("반영됨 ") && !status.startsWith("기각(") && !merged) continue
    if (isCore(candidate) && status.startsWith("기각(중복:")) continue
    const detail = merged ? `저장소 PR #${accepted} 머지됨` : status
    if (!sent) lines.push(`FEEDBACK-NOTICE ${candidate.title}: ${detail}`)
    finished.push({ candidate, sent })
  }
  const trash = () =>
    finished.flatMap(({ candidate, sent }) => {
      try {
        // 알리는 사이에 다른 doctor 가 옮겼거나 판정이 바뀐 후보는 두고, 남은 것은 다음 doctor 가 다시 본다
        if (!existsSync(candidate.file) || readFileSync(candidate.file, "utf8") !== candidate.text) return []
        moveToTrash(candidate.file, trashDir)
        if (sent) unlinkSync(sentMarker(candidate.file))
        return []
      } catch (error) {
        return [`FEEDBACK-TRASH-FAIL ${candidate.file} ${(error as Error).message}`]
      }
    })
  return { lines, trash }
}

// 머리 주석의 「멈춘 큐 판정」
export function checkQueueStuck(
  repo: string,
  nowMs = Date.now(),
  list: Proc[] | null = processes(),
  isMerged = (pr: number) => {
    const read = jsonResult<{ state?: unknown }>(github().pulls.viewJson(String(pr), "state", { cwd: repo }))
    return read.ok && read.data?.state === "MERGED"
  },
): string[] {
  if (!list) return []
  const turns = readTurns(repo, (pid) => list.some((p) => p.pid === pid && p.command.includes("merge_queue.")))
  return turns.flatMap((turn) => {
    const stuck = stuckTurn(turn, nowMs, isMerged)
    if (!stuck) return []
    return [`QUEUE-STUCK ${stuckLine(stuck)}`, `  ${orchWord()} queue stop --repo ${shQuote(repo)} --pid ${turn.pid}`, ...queueTree(turn.pid).map((row) => `  안내: ${row}`)]
  })
}

// 처리하지 않은 밤사이 기록(lib/records/night-log.ts)과 지식 묶음 할 일(lib/records/knowledge-due.ts). 훅이 없는 에이전트도 시작 점검에서 아침 처리를 하게 한다(설계 DECISION6)
export function nightLogLines(repo: string, now = new Date(), option = ""): string[] {
  if (unattended()) return []
  const due = existsSync(nightDir(repo)) ? dueRecords(repo, now) : { ok: [], broken: [] }
  const knowledge = bundleDue(repo, now)
  const what = [...(due.ok.length ? [due.ok.map((r) => r.date).join(",")] : []), ...(knowledge ? ["지식묶음"] : [])].join(" ")
  return [...(what ? [`NIGHT-LOG ${what}`, `  ${orchWord()} night morning${option}`] : []), ...due.broken.map((b) => `NIGHT-BROKEN ${b.path} ${b.reason}`)]
}

function checkStudy(repo: string): string[] {
  const dir = pathOf("study", repo)
  const found = scanStudy(dir)
  if (found.legacy) process.stderr.write(`orch-doctor: 옛 공부 후보 표 파일이 남아 있다. ${orchWord()} study migrate${repoOption(repo)} 로 옮긴다: ${found.legacy}\n`)
  for (const file of found.broken) process.stderr.write(`orch-doctor: 공부 후보 파일의 머리를 읽지 못했다: ${file}\n`)
  const count = found.candidates.filter(isOpen).length
  return count > 0 ? [`STUDY-OPEN ${count} ${dir}`] : []
}

function checkQuestions(runId: string | null, repo: string): Checked & { pending: string[] } {
  let found
  try {
    found = snapshot(runId)
  } catch (e) {
    const reason = String((e as Error)?.message ?? e).replace(/\r?\n|\r/g, " ")
    return { lines: [`SKIP-QUESTIONS ${reason}`], code: 0, pending: [] }
  }
  // 조회를 마친 뒤의 시각으로 잰다. 조회가 오래 걸려도 그만큼 질문이 덜 늦은 것으로 보이지 않게 한다
  const now = Date.now() / 1000
  const lookup = {}
  found.pending = found.pending.filter((m) => !closedReason(m, found.run, repo, lookup))
  const overdue = found.pending.filter((m) => ageSeconds(m, now) >= OVERDUE_SEC)
  return {
    lines: [
      ...overdue.map((m) => `UNANSWERED ${String(m.id)} 10분 이상 답이 없다 (Run ${found.run})`),
      ...found.unverified.filter((m) => !closedReason(m, found.run, repo, lookup)).map((m) => `QUESTION-UNVERIFIED ${unverifiedNotice(m)}`),
    ],
    code: overdue.length > 0 ? 1 : 0,
    pending: found.pending.map((m) => String(m.id)),
  }
}

// 이 Run 의 살아 있는 대기와 질문 감시 pid(lib/coordinator/waiters.ts). ps 를 읽지 못하면 stderr 에 알리고 빈 목록이다.
function waiterPids(runId: string): number[] {
  const found = findWaiters(runId)
  if (found.ok) return found.pids
  process.stderr.write(`orch-doctor: ${found.error}\n`)
  return []
}

function staleLoops(configDir: string): string[] {
  const lines: string[] = []
  let caller: ReturnType<typeof callerRun> | undefined
  for (const { pid, repo, sha } of staleLoopBundles(configDir)) {
    const state = repo === "<repo>" ? null : readLoop(repo)
    const named = typeof state?.bound_run === "string" && state.bound_run ? state.bound_run : state?.run
    const runId = typeof named === "string" && named ? named : "<Run>"
    lines.push(`LOOP-STALE ${repo} ${pid} ${sha}`)
    const registered = repo === "<repo>" ? [] : registeredRuns(repo).map((e) => e.run)
    const owners = registered.length > 0 ? registered : runId === "<Run>" ? [] : [runId]
    caller ??= owners.length > 0 ? callerRun() : undefined
    const mine = caller?.kind === "caller" ? caller.run : null
    const own = owners.length === 0 || (mine !== null && owners.every((r) => r === mine))
    if (!own) {
      lines.push(
        `  안내: 이 루프는 설치되지 않은 번들(${sha})로 돈다. 이 루프는 Run ${owners.join(", ")} 의 것이라 이 세션에서 멈추거나 띄우지 않는다. ` +
          "아래 명령으로 그 Run 의 코디네이터에게 다시 띄워 달라고 알린다",
        `  ${ownerNotice(repo, owners[0], "상주 루프를 새 번들로 다시 띄워 주세요", `doctor 가 루프(pid ${pid})를 LOOP-STALE ${sha} 로 봤다. orch loop stop 뒤 orch loop start 로 다시 띄운다`, mine !== null)}`,
      )
      continue
    }
    lines.push(
      `  안내: 이 루프는 설치되지 않은 번들(${sha})로 돈다. 아래 두 명령은 그 루프의 Run(${runId}) 코디네이터 세션에서 돌린다. ` +
        "다른 세션에서 띄우면 새 루프가 그 세션의 Run 명의를 물려받아 원래 Run 의 질문을 읽지 못한다",
      `  ${orchWord()} loop stop --repo ${shQuote(repo)} --all`,
      `  ${orchWord()} loop start --repo ${shQuote(repo)} --run ${shQuote(runId)}`,
    )
  }
  return lines
}

// 머리 주석의 「Orca 형식 판정」. 읽지 못했거나 행이 없으면 빈 목록이다
function checkOrcaShape(): string[] {
  const got = orcaJson<{ workers?: unknown }>(["orchestration", "worker-list", "--limit", "1"], { timeoutMs: SHAPE_TIMEOUT_MS })
  if (!got.ok || !Array.isArray(got.data?.workers)) return []
  const row = got.data.workers[0]
  if (typeof row !== "object" || row === null || Array.isArray(row)) return []
  const missing = missingRowKeys(row as Record<string, unknown>)
  if (missing.length === 0) return []
  return [
    `ORCA-SHAPE worker-list ${missing.join(",")}`,
    "  안내: Orca 출력 형식이 바뀌어 orch 가 읽는 키가 없다. worker 판정, 정리, 질문 감시가 빈 값으로 엇나갈 수 있다. orch 를 갱신하고, 최신에도 나오면 사용자에게 알린다",
  ]
}

// 머리 주석의 「worker 판정」. 살아 있는 dispatch 가운데 터미널이 user_owned 로 표시된 것만 판정해 낸다
function checkWorkers(runId: string, repo: string): string[] {
  const got = workerRows(runId, { timeoutMs: WORKERS_TIMEOUT_MS })
  if (!got.ok) return [`SKIP-WORKERS ${got.error}`]
  const lines: string[] = []
  let disconnected = false
  for (const row of got.rows) {
    if (row.dispatchStatus === "failed" || ["failed", "stopped", "abandoned"].includes(String(row.workerState))) disconnected = true
    const resource = row.resource as Record<string, unknown> | undefined
    if (!isLive(row) || resource?.ownershipState !== "user_owned") continue
    const verdict = judge({ rows: [row], screens: readScreens(screenHandles([row])) })
    lines.push(`WORKER-STATE ${String(row.dispatchId ?? "?")} ${verdict.state} ${verdict.reason}`)
    if (verdict.state !== "working") disconnected = true
  }
  if (disconnected) lines.push(adoptHint(repo))
  return lines
}

// 머리 주석의 「남긴 끊긴 worker 판정」. now 는 테스트가 바꾼다
export function checkHeldWorktrees(runId: string | null, repo: string, now = Date.now()): string[] {
  const marks = lockedWorktrees(repo)
  const shown = new Set<string>()
  const lost = heldLost(runId, repo, now, (path) => marks?.has(path) === true, shown)
  return [...lost, ...orphanLines(repo, now, (path) => marks?.has(path) === true || shown.has(path))]
}

function lostAt(held: Held): number | null {
  const since = heldSince(held.row)
  if (since !== null) return since
  const shown = orcaJson<{ dispatch?: { completedAt?: unknown } }>(["orchestration", "worker-show", "--dispatch", held.dispatch], { timeoutMs: WORKERS_TIMEOUT_MS })
  // heldSince 와 같은 규칙으로 읽는다. 시간대가 없는 값을 Date.parse 로 바로 읽으면 지역 시각이 된다
  return shown.ok ? heldSince({ resource: { releaseCompletedAt: shown.data?.dispatch?.completedAt } }) : null
}

// [경로, 브랜치] 목록. 브랜치가 없으면 빈 문자열이다. 읽지 못하면 판정하지 않는다
function linkedWorktrees(repo: string): [string, string][] {
  try {
    return worktrees(repo)
  } catch {
    return []
  }
}

// 정리와 같은 규칙으로 찾은 그 브랜치의 PR. 없거나 읽지 못하면 null 이다. 조회가 던져도 나머지 진단은 낸다
function branchPr(repo: string, branch: string): ReturnType<typeof merged>["pr"] {
  try {
    return merged(repo, branch, defaultBase(repo) ?? "main").pr
  } catch {
    return null
  }
}

// 읽지 못한 주인 기록이 있으면 살아 있는 worker 의 것일 수 있어 버리는 명령 대신 낸다
const UNREAD_OWNER = "읽지 못한 worker 기록이 있어 버리는 명령을 적지 않는다"

function heldLost(runId: string | null, repo: string, now: number, marked: (path: string) => boolean, listed: Set<string>): string[] {
  const got = workerRows(runId, { timeoutMs: WORKERS_TIMEOUT_MS })
  if (!got.ok) return []
  const lines: string[] = []
  const unread = brokenOwnerRecords(repo).length > 0
  for (const [path, branch] of linkedWorktrees(repo)) {
    const target = realPath(path)
    if (target === realPath(repo) || marked(target)) continue
    const rows = got.rows.filter((row) => {
      const id = String(isObject(row.resource) ? (row.resource.worktreeId ?? "") : "")
      const at = id.indexOf("::")
      return at >= 0 && realPath(id.slice(at + 2)) === target
    })
    let held = heldDispatch(rows)
    if (!held) continue
    let since = lostAt(held)
    if (since === null || now - since <= HELD_NOTICE_MS) continue
    // PR 은 알릴 워크트리만 조회한다
    const pr = branch ? branchPr(repo, branch) : null
    if (pr?.state === "MERGED") {
      held = heldDispatch(rows, { merged: true })
      if (!held) continue
      since = lostAt(held)
      if (since === null || now - since <= HELD_NOTICE_MS) continue
    }
    const run = typeof held.row.runId === "string" && held.row.runId ? held.row.runId : runId
    listed.add(target)
    const sweep = `${orchWord()} cleanup sweep --repo ${shQuote(repo)}${run ? ` --run ${shQuote(run)}` : ""} --remove-kept ${shQuote(path)} --apply`
    const resume = `${orchWord()} worker resume --dispatch ${shQuote(held.dispatch)}${repoOption(repo)}`
    lines.push(
      `KEPT-LOST ${path} ${held.dispatch} ${new Date(since).toISOString().replace(/\.\d{3}Z$/, "Z")}`,
      ...(unread
        ? [`  고칠 명령: ${resume}`, `  안내: ${UNREAD_OWNER}. 그 파일은 ORPHAN-KEPT 줄에 있다`]
        : pr?.state === "OPEN"
          ? [`  고칠 명령: ${resume}`, `  안내: PR #${pr.number} 이 열려 있어 정리 명령은 이 워크트리를 지우지 않는다. 다시 띄우지 않을 것이면 PR 을 머지하거나 닫은 뒤 정리한다: ${sweep}`]
          : [`  고칠 명령: ${sweep}`, `  안내: 다시 띄우려면 ${resume}. 다시 띄우지 않을 것이면 위 명령으로 지운다`]),
    )
  }
  return lines
}

// 지울 예정이거나 남긴 이유
function plannedOr(entry: Entry): string {
  if (entry.verdict !== "delete") return entry.reasons.join(", ")
  return entry.blocked ? `지워도 되는 상태인데 지우지 못했다(${entry.blocked}). 다음 차례에 다시 지운다` : "지워도 되는 상태라 지울 예정이다"
}

// 임시 워크트리 하나의 줄. 유예가 끝나지 않은 것은 부르는 쪽이 뺀다
function tempLines(repo: string, path: string, entry: Entry, unread: boolean): string[] {
  const made = entry.temp!.reason ? `임시 워크트리(${entry.temp!.reason})` : "임시 워크트리"
  const state = plannedOr(entry)
  return [
    `ORPHAN-KEPT ${path} ${entry.temp!.unowned_since}`,
    ...(unread ? [] : [`  고칠 명령: ${orchWord()} cleanup discard ${shQuote(path)} --repo ${shQuote(repo)}`]),
    `  안내: ${made}. ${state}. ${unread ? UNREAD_OWNER : "위 명령은 사라질 것만 보인다"}. 남기려면 ${orchWord()} cleanup keep ${shQuote(path)} --reason <이유> --until <조건>${repoOption(repo)}`,
  ]
}

// 머리 주석의 「주인 없이 남은 것 판정」. skip 은 남김 표시했거나 KEPT-LOST 로 이미 낸 경로다
function orphanLines(repo: string, now: number, skip: (path: string) => boolean): string[] {
  const lines: string[] = []
  try {
    peekFollowups(repo)
  } catch (e) {
    lines.push(`ORPHAN-KEPT 확인 불가: ${(e as Error).message}`, "  안내: 그 파일을 확인해 내용을 되살리거나 치운 뒤 다시 본다. 그동안 주인 없는 것은 지우지 않는다")
  }
  const broken = brokenOwnerRecords(repo)
  if (broken.length)
    lines.push(
      `ORPHAN-KEPT 확인 불가: 읽지 못한 worker 기록 ${broken.join(", ")}`,
      "  안내: 내용을 되살리거나, 그 worker 가 끝났으면 파일을 치운다. 그동안 워크트리와 주인 없는 브랜치를 스스로 지우지 않는다",
    )
  let entries: ReturnType<typeof loadEntries>
  try {
    entries = loadEntries(repo)
  } catch (e) {
    return [...lines, `ORPHAN-KEPT 확인 불가: ${(e as Error).message.split("\n")[0]}`]
  }
  const dockerIssues = new Set<string>()
  for (const [key, entry] of Object.entries(entries)) {
    if (entry.path && !skip(entry.path) && existsSync(entry.path) && Array.isArray(entry.reasons)) {
      for (const reason of entry.reasons) {
        const unread = /^(?:compose 파일이 있는데 )?Docker (?:컨테이너 목록을|컨테이너 정보를) 읽지 못했다/.test(reason)
        if (unread) dockerIssues.add(reason)
      }
    }
    if (entry.temp) {
      if (entry.path && !skip(entry.path) && existsSync(entry.path) && (tempKept(entry, now) || entry.would_delete_at)) lines.push(...tempLines(repo, entry.path, entry, broken.length > 0))
      continue
    }
    const vanished = entry.path != null && !existsSync(entry.path)
    if (entry.path && (skip(entry.path) || (vanished && !key.startsWith("branch:")))) continue
    const waited = entry.verdict === "notify" && entry.first_seen !== undefined && now - Date.parse(entry.first_seen) > GRACE_MS
    // 임시 워크트리에서 브랜치를 꺼냈는데 생성 기록이 깨졌으면 기다려도 풀리지 않는다. 알림 대상이 아니라 여기서만 보인다
    if (!waited && !entry.would_delete_at && !entry.stuck?.length) continue
    const path = vanished ? null : entry.path
    const name = path ?? entry.branch ?? key.replace(/^branch:/, "")
    const unregister = vanished ? `git -C ${shQuote(repo)} worktree remove ${shQuote(entry.path!)} && ` : ""
    const moved = vanished ? `. 워크트리 폴더 ${entry.path} 가 없다. 저장소를 옮겼으면 위 명령 대신 git worktree repair 로 되살린다` : ""
    lines.push(
      `ORPHAN-KEPT ${path ?? key} ${entry.first_seen ?? "처음 본 때 모름"}`,
      ...(broken.length ? [] : [`  고칠 명령: ${unregister}${orchWord()} cleanup discard ${shQuote(name)} --repo ${shQuote(repo)}`]),
      `  안내: ${plannedOr(entry)}. ${broken.length ? UNREAD_OWNER : `위 명령은 사라질 것만 보인다${moved}`}${path ? `. 남기려면 ${orchWord()} cleanup keep ${shQuote(path)} --reason <이유> --until <조건>${repoOption(repo)}` : ""}`,
    )
  }
  return [...lines, ...[...dockerIssues].map((reason) => `DOCKER-UNREAD ${reason}`)]
}

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

// 머리 주석의 「orch 명령 판정」. Claude 세션의 Bash 는 플러그인 bin/ 이 PATH 에 있어 사람 셸의 PATH 를 볼 수 없다.
// 그래서 ~/.local/bin/orch 사본이 있는지, 지금 실행기와 같은지, 플러그인 bin/ 을 뺀 PATH 에 그 폴더가 있는지를 본다
function checkCli(skillDir: string): string[] {
  const launcher = join(bundleRoot(skillDir), "bin", "orch")
  if (!isFile(launcher)) return []
  const file = join(homedir(), ".local", "bin", "orch")
  const fix = `  고칠 명령: ${orchWord()} doctor install-cli`
  let body = ""
  try {
    body = readFileSync(file, "utf8")
  } catch {
    // 없거나 읽지 못하면 깔리지 않은 것이다
  }
  if (!body.slice(0, 400).includes(LAUNCHER_MARK)) return [`CLI-MISSING ${file}`, fix]
  const lines: string[] = []
  if (body !== readFileSync(launcher, "utf8") || !executable(file)) lines.push(`CLI-STALE ${file}`, fix)
  // launch 가 worker 를 띄우기 전에 보는 것과 같은 판정이다(lib/launch/worker-path.ts). 프로세스의 PATH 는 플러그인 bin/ 이 들어 있어 보지 않는다
  const worker = checkWorkerOrch()
  if (!worker.ok) lines.push(`CLI-NOT-ON-PATH ${dirname(file)}`, ...worker.fix.map((line) => `  ${line}`))
  return lines
}

// 머리 주석의 「대기 번들 판정」. 루프 번들 판정과 같은 규칙을 wait-important 프로세스에 쓴다
function staleWaiters(configDir: string): string[] {
  const done = run([process.env.PS || "ps", "-axo", "pid=,command="], { env: { LC_ALL: "C" } })
  if (done.code !== 0) return []
  const lines: string[] = []
  for (const row of done.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(row)
    if (!m || /\borchestration\s+check\b/.test(m[3])) continue
    const found = /(?:^|\s)(\/.*?wait-important\.ts)(?=\s|$)/.exec(m[3])
    if (!found) continue
    const stale = staleBundle(found[1], configDir)
    if (!stale) continue
    lines.push(`WAIT-STALE ${m[1]} ${stale.sha}`, `  안내: 이 대기는 설치되지 않은 번들(${stale.sha})로 돈다. 그 대기의 코디네이터 세션에서 끝내고(kill ${m[1]}) Orca 메시지로 이어받는다`)
  }
  return lines
}

// 머리 주석의 「옛 꼴과 직접 경로 판정」이 보는 파일. 저장소 루트 기준 상대경로와 절대경로다. __pycache__ 폴더와 *.pyc 는 건너뛴다
function callFiles(repo: string): string[] {
  const root = mainCheckout(repo)
  const files: string[] = []
  const walk = (dir: string, depth: number) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      // __pycache__ 와 *.pyc 는 파이썬이 만든 옛 바이트코드라 소스에 없는 호출이 남아 있다. 보지 않는다
      if (entry.name === "__pycache__" || entry.name.endsWith(".pyc")) continue
      if (entry.isDirectory() && depth > 0 && entry.name !== "node_modules") walk(full, depth - 1)
      else if (entry.isFile()) files.push(full)
    }
  }
  for (const name of ["overlay.md", "config.json", join("specs", "spec-common.md")]) {
    const file = trackedFile(root, name)
    if (isFile(file)) files.push(file)
  }
  walk(pathOf("bin", root), 0)
  walk(pathOf("hooks", root), 0)
  walk(join(root, ".claude", "skills"), 6)
  return files
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// 옛 이름과 스크립트 파일 이름. 긴 이름부터 맞춘다(merge_queue 와 merge-with-finish, orch-doctor 와 orch)
const LEGACY = [...legacyNames(), "orch-doctor"].filter((n, i, a) => a.indexOf(n) === i).sort((a, b) => b.length - a.length)
const SCRIPTS = [...new Set(COMMANDS.map((c) => basename(c.script, ".ts")))].sort((a, b) => b.length - a.length)
// 스크립트 폴더 아래의 묶음 폴더. 지금 배치(`scripts/<묶음>/<파일>.ts`)의 직접 경로도 직접 경로 호출이다
const FOLDERS = [...new Set(COMMANDS.map((c) => dirname(c.script)))].map(escapeRe).join("|")
const OLD_CALL = new RegExp(`(?:orch\\.m?ts['"]?|"\\$ORCH"|\\$ORCH|\\$\\{ORCH\\})\\s+(?:--path\\s+)?(${LEGACY.map(escapeRe).join("|")})(?:\\.ts)?(?![\\w-])|(orch-doctor)\\.py`)
const DIRECT_PATH = new RegExp(
  `(?:orch/scripts/|\\$SKILL_DIR/scripts/|\\$\\{?ORCH_SCRIPTS\\}?/)(?:(?:${FOLDERS})/)?(${SCRIPTS.map(escapeRe).join("|")})\\.ts|` +
    `join\\(\\s*ORCH_SCRIPTS\\s*,\\s*(?:['"](?:${FOLDERS})['"]\\s*,\\s*)?['"](?:(?:${FOLDERS})/)?(${SCRIPTS.map(escapeRe).join("|")})\\.ts['"]`,
)

function hintFor(name: string, rest: string): string {
  // 경로를 감싼 따옴표와 괄호의 닫는 글자가 남으면 동작 낱말을 읽지 못한다
  const tokens = rest
    .replace(/^["')]+/, "")
    .split(/\s+/)
    .filter(Boolean)
  const legacy = resolveLegacy(name, tokens) ?? resolveLegacy(name, [])
  const row = legacy?.command ?? COMMANDS.find((c) => basename(c.script) === `${name}.ts`)
  return row ? `  새 꼴: ${legacy?.hint ?? ["orch", row.group, ...(row.verb ? [row.verb] : [])].join(" ")}` : ""
}

const WAIT_READER_FIX = "  고칠 것: orch wait 은 없어졌다. 기다리는 명령을 빼고 orch loop start 뒤 턴을 끝낸다. 메시지가 오면 Orca 가 깨운다"

// 틀에서 은퇴한 문구. 오버레이와 저장소 공통 지시서 사본(specs/spec-common.md)에 남으면 worker 가 그대로 따른다.
// 정리하지 않은 사본과 저장소 고유 규칙의 문장은 spec-lint 가 은퇴 문구로 알리지 않으므로 doctor 가 본다
const DRAFT_CI_TEXT = /\borch\s+queue\s+ready(?![\w-])/
const DRAFT_CI_FIX = `  고칠 것: 이 줄을 지운다. 보류가 없으면 Ready 로 연다. 준비됨은 ${readyCommand()} 로 알린다`
// worker 반환 자리가 옛 handoff/ 인 줄(docs/features/orch/orch-folder-roles/spec.md 의 REQ5). 옛 폴더는 아무도 읽지 않아
// 그 줄대로 쓴 파일은 다음 정리가 옮길 때까지 코디네이터에게 닿지 않는다. 지시서 검사도 이 줄이 든 공통 지시서로 띄우기를 막는다
const HANDOFF_RETIRED_TEXT = /(?<![\w-])handoff\//
const HANDOFF_RETIRED_FIX = "  고칠 것: worker 가 돌려주는 파일 자리는 from-workers/ 다. 공통 지시서는 orch spec common-migrate 로 정리하고, 오버레이의 옛 줄은 from-workers/ 로 고친다"
const RETIRED_TEXTS: { kind: string; test: (text: string) => boolean; fix: string }[] = [
  {
    // 옛 틀의 `command -v orch >/dev/null || orch() { ... }` 함수 정의. 셸 함수 정의 꼴(`orch() {`)만 본다
    kind: "orch-function",
    test: (text) => /(?:^|[\s;|&`])orch\s*\(\)\s*\{/.test(text),
    fix: "  고칠 것: 이 줄을 지운다. orch 는 PATH 의 실행기로 부른다(orch doctor 의 CLI-* 줄을 본다)",
  },
  {
    // 공유 임시 폴더 바로 아래의 PR 본문. PR 본문 뒤 같은 문장의 80자 안에 임시 폴더가 오거나, 임시 폴더 경로에 pr-body 가 든 줄만 본다.
    // 같은 줄에 `orch paths tmp` 가 있으면 새 규칙을 설명하는 줄로 본다
    kind: "tmpdir-pr-body",
    test: (text) =>
      (/(?:PR\s*본문|pr-body)(?:(?!\.\s).){0,80}?(?:\$\{?TMPDIR\b|(?<![\w/.-])\/tmp\/)/i.test(text) || /(?:\$\{?TMPDIR\}?|(?<![\w/.-])\/tmp)\/[^\s`'"]*pr-body/i.test(text)) &&
      !/orch\s+paths\s+tmp/.test(text),
    fix: "  고칠 것: PR 본문은 `orch paths tmp` 로 만든 고유 임시 폴더에 쓴다. 틀의 handoff-path 와 「끝내기」 3 을 옮긴다",
  },
  {
    // 준비됨을 status 로 보내라는 옛 문장. 준비됨이 orch worker report 와 가까우면 지금 규칙이다.
    // `보내지 않` 은 금지를 설명하는 줄이라 보지 않는다. status 가 준비됨보다 앞에만 있는 줄도 보지 않는다.
    kind: "ready-via-status",
    test: (text) => {
      if (!text.includes("준비됨") || /보내지\s*않/.test(text)) return false
      const ready = text.indexOf("준비됨")
      const report = text.indexOf("orch worker report")
      if (report >= 0 && Math.abs(ready - report) <= 80) return false
      return /준비됨[^.\n]{0,60}status\s*(?:메시지|로)/.test(text) || /「준비됨」\s*status\s*로/.test(text) || /「준비됨\s*status」/.test(text)
    },
    fix: `  고칠 것: 준비됨은 status 로 보내지 않는다. ${readyCommand()} 로 보낸다`,
  },
]

function checkCalls(repo: string): string[] {
  const root = mainCheckout(repo)
  const overlay = pathOf("overlay", root)
  const common = trackedFile(root, join("specs", "spec-common.md"))
  const lines: string[] = []
  for (const file of callFiles(root)) {
    const script = !/\.(?:md|json)$/i.test(file)
    let rows: string[]
    try {
      rows = readFileSync(file, "utf8").split(/\r\n|\r|\n/)
    } catch {
      continue
    }
    rows.forEach((text, i) => {
      const where = `${relative(root, file)}:${i + 1}`
      if (file === overlay || file === common) {
        if (DRAFT_CI_TEXT.test(text)) lines.push(`DRAFT-CI-RETIRED ${where}`, DRAFT_CI_FIX)
        if (HANDOFF_RETIRED_TEXT.test(text)) lines.push(`HANDOFF-RETIRED ${where}`, HANDOFF_RETIRED_FIX)
        for (const retired of RETIRED_TEXTS) {
          if (retired.test(text)) lines.push(`RETIRED-TEXT ${where} ${retired.kind}`, retired.fix)
        }
      }
      if (text.includes("orch-compat") || (i > 0 && rows[i - 1].includes("orch-compat"))) return
      const old = OLD_CALL.exec(text)
      if (old) {
        const name = old[1] ?? old[2]
        lines.push(`OLD-CALL ${where} ${name}`)
        const hint = hintFor(name, text.slice(old.index + old[0].length))
        if (hint) lines.push(hint)
        return
      }
      const direct = DIRECT_PATH.exec(text)
      if (direct) {
        const name = direct[1] ?? direct[2]
        lines.push(`DIRECT-PATH ${where} ${name}.ts`)
        const hint = hintFor(name, text.slice(direct.index + direct[0].length))
        if (hint) lines.push(hint)
        return
      }
      if (script && text.includes("LAST_DELIVERY")) lines.push(`WAIT-READER ${where}`, WAIT_READER_FIX)
    })
  }
  return lines
}

// 문서의 새 꼴 호출. 백틱 안이나 코드 블록 안에서 `orch ` 뒤에 ASCII 소문자 낱말이 오는 것만 명령으로 본다
const NEW_FORM = /(?:^|[\s(;|&{"'`$])orch\s+([a-z][a-z0-9-]*(?:\s+[^\s`;|&)]+)*)/g

function codeParts(rows: string[]): { index: number; text: string }[] {
  const parts: { index: number; text: string }[] = []
  const kinds = lineKinds(rows)
  rows.forEach((row, index) => {
    if (kinds[index] === "code") parts.push({ index, text: row })
    else if (kinds[index] === "text") for (const m of row.matchAll(/`([^`]+)`/g)) parts.push({ index, text: m[1] })
  })
  return parts
}

function newFormMissing(doc: string, rows: string[], skillDir: string, seen: Set<string>, hasCommand: (path: string) => boolean): string[] {
  const lines: string[] = []
  for (const { index, text } of codeParts(rows)) {
    if (rows[index].includes("orch-compat") || (index > 0 && rows[index - 1].includes("orch-compat"))) continue
    for (const m of text.matchAll(NEW_FORM)) {
      const tokens = m[1].split(/\s+/)
      const shown = `orch ${tokens.slice(0, 2).join(" ")}`
      if (!isGroup(tokens[0])) {
        lines.push(`MISSING ${relative(skillDir, doc)}:${index + 1} ${shown}`)
        continue
      }
      if (groupHelp(tokens)) continue
      // 진입점처럼 동작 바로 뒤의 --help 는 필수 위치 인자가 없어도 있는 명령이다
      const resolved = helpRequest(tokens) ?? resolveNew(tokens)
      if ("error" in resolved) {
        lines.push(`MISSING ${relative(skillDir, doc)}:${index + 1} ${shown}`)
        continue
      }
      const target = join(SCRIPTS_DIR, resolved.command.script)
      seen.add(target)
      if (!hasCommand(target)) lines.push(`MISSING ${relative(skillDir, doc)}:${index + 1} ${shown}`)
    }
  }
  return lines
}

// 옛 일을 하는 저장소 핸들러. 읽지 못한 폴더와 파일도 알린다. 하나를 읽지 못해도 나머지 진단은 낸다
function retiredHandlers(hookDir: string): string[] {
  if (!existsSync(hookDir)) return []
  const lines: string[] = []
  const read = <T>(path: string, work: () => T): T | null => {
    try {
      return work()
    } catch (e) {
      lines.push(`UNKNOWN-HOOK ${path}`, `  고칠 것: 읽지 못했다(${(e as Error).message}). 저장소 핸들러를 부를 수 없으니 폴더와 파일을 읽을 수 있게 고친다`)
      return null
    }
  }
  for (const name of read(hookDir, () => readdirSync(hookDir)) ?? []) {
    const file = join(hookDir, name)
    if (!isFile(file)) continue
    const text = read(file, () => readFileSync(file, "utf8"))
    if (text === null) continue
    if (/(?:worker[\s'",]+nudge|nudge-worker)/.test(text)) lines.push(`NUDGE-HANDLER ${file}: orch worker send 로 바꾼다`)
    // 옛 문서의 예시 핸들러는 코어 기본(pipeline.stall_error_retries)과 같은 일만 한다
    if (name.startsWith("worker-stalled.") && text.includes("stall-retries.json"))
      lines.push(`STALL-RETRY-HANDLER ${file}: 코어 기본과 같은 일만 하면 지워도 된다(pipeline.stall_error_retries). 달리 하는 일이 있으면 둔다`)
  }
  return lines
}

export function main(argv: string[], runner?: Runner): Promise<number> {
  return runner ? withRun(runner, () => executeMain(argv)) : executeMain(argv)
}

async function executeMain(argv: string[]): Promise<number> {
  let values
  try {
    const options = {
      "skill-dir": { type: "string" },
      remote: { type: "string" },
      branch: { type: "string", default: "main" },
      "skip-version": { type: "boolean", default: false },
      run: { type: "string" },
      "skip-questions": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      apply: { type: "boolean", default: false },
      repo: { type: "string" },
      help: { type: "boolean", short: "h" },
    } as const
    values = parseArgs({ args: expandArgs(argv, options), options }).values
    if (values.apply && values["dry-run"]) throw new Error("--apply 와 --dry-run 은 함께 쓰지 않는다")
  } catch (e) {
    process.stderr.write(`${USAGE}\norch-doctor: ${(e as Error).message}\n다음: orch doctor --help 로 옵션을 확인한다\n`)
    return 2
  }
  if (values.help) {
    process.stdout.write(`${renderHelp(DOCTOR)}\n`)
    return 0
  }
  const skillDir = real(values["skill-dir"] ?? fileURLToPath(new URL("../..", import.meta.url)))
  if (!isFile(join(skillDir, "SKILL.md"))) {
    process.stderr.write(`orch-doctor: SKILL.md 가 없다: ${skillDir}\n`)
    return 2
  }
  // 없는 경로를 그대로 보면 설정과 기록이 하나도 없어 문제 없는 저장소로 나온다
  if (values.repo !== undefined && !isDirectory(values.repo)) {
    process.stderr.write(`orch-doctor: --repo 가 디렉터리가 아니다: ${values.repo}\n`)
    return 2
  }
  const repo = mainCheckout(values.repo ?? process.cwd())
  const fragmentDir = orchContext().repo === "cwd" ? process.cwd() : (values.repo ?? process.cwd())
  const runId = values.run ?? null

  const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")
  const version = values["skip-version"] ? { lines: [], code: 0 } : checkVersion(skillDir, values.remote, values.branch as string, configDir, () => loopWillUpdate(skillDir, repo))
  const scripts = checkScripts(skillDir)
  const { lines: installLines } = checkInstallPaths(configDir)
  const { schema, problem: schemaProblem } = await loadSchema()
  const config = readRepoConfig(repo)
  const feedback = checkFeedback(repo, config.value)
  const repoLines = [
    ...(schemaProblem ? [`CLI-DEPS-MISSING ${schemaProblem}`] : []),
    ...(await checkRepo(repo, schema, config)),
    ...shellSshAgentLines(),
    ...worktreeSshAgentLines(repo, values.apply),
    ...mainDoctorLines(repo),
    ...privateWordsLines(repo),
    ...machineConfigLines(),
    ...distributeLines(repo),
    ...unattendedLines(),
    ...peerDeviceLines(repo, runId),
    ...feedback.lines,
    ...checkQueueStuck(repo),
    ...checkStudy(repo),
    ...nightLogLines(repo, undefined, repoOption(repo)),
    ...checkCalls(repo),
    ...fragmentDoctorLines(fragmentDir, fragmentPrs(repo)),
  ]
  repoLines.push(...retiredHandlers(pathOf("hooks", repo)))
  if (runId) for (const pid of waiterPids(runId)) repoLines.push(`WAITER-LEFT ${pid}: 옛 대기를 직접 종료한다: kill ${pid}`)
  const questions = values["skip-questions"] ? { lines: [], code: 0, pending: [] } : checkQuestions(runId, repo)
  let loop = runId ? loopStatus(repo, Date.now()) : null
  if (loop && !loop.alive && loop.recheck) {
    await sleep(recheckMs())
    loop = loopStatus(repo, Date.now())
  }
  // 살아 있어도 이 Run 이 등록되지 않았으면 이 Run 에는 루프가 없다(머리 주석의 loop_alive)
  const unregistered = loop?.alive === true && !isRegistered(repo, runId as string)
  const loopLines =
    loop && (!loop.alive || unregistered)
      ? [loop.alive ? `LOOP-DEAD ${repo} run ${runId} 미등록` : `LOOP-DEAD ${repo} ${loop.reason}`, `  ${orchWord()} loop start --repo ${shQuote(repo)} --run ${shQuote(runId as string)}`]
      : []
  const workerLines = [...(runId ? checkWorkers(runId, repo) : []), ...checkHeldWorktrees(runId, repo)]
  const orcaFlags = checkOrcaFlags()
  const shapeLines = [...checkOrcaShape(), ...orcaFlags.lines]
  const codexLines = [...(await codexOutdatedLines()), ...codexArgsLines(), ...hookTrustLines(repo, { dryRun: values["dry-run"], quietOk: true })]
  // 짧은 출력(진입점의 orch doctor)은 판정 줄과 들여 쓴 고칠 줄만 낸다. `  안내:` 줄은 --full 이다(lib/output.ts 의 emit)
  emit(
    `${doctorNext([...version.lines, ...scripts.lines, ...installLines, ...checkCli(skillDir), ...repoLines, ...questions.lines, ...loopLines, ...staleLoops(configDir), ...staleWaiters(configDir), ...workerLines, ...shapeLines, ...codexLines]).join("\n")}`,
    [],
    { fix: true },
  )
  // 파이프로 가는 출력은 늦게 나갈 수 있어 다 나간 것을 확인한 뒤에 옮기고 지운다. 읽는 쪽이 끊겼으면 그대로 둔다
  const delivered = !values["dry-run"] && (await new Promise<boolean>((done) => process.stdout.write("", (error) => done(!error))))
  if (delivered) orcaFlags.forget()
  const untrashed = delivered ? feedback.trash() : []
  if (untrashed.length) emit(doctorNext(untrashed).join("\n"), [], { fix: true })

  if (runId) {
    try {
      await fire(
        "session-resume",
        { loop_alive: (loop?.alive ?? false) && !unregistered, waiters: waiterPids(runId), unanswered: questions.pending },
        { repo, base: defaultBase(repo) ?? "", run: runId },
      )
    } catch (e) {
      // 진단 줄은 이미 냈다. 이벤트 실행기의 오류(설정 파일 오류 포함)로 진단 결과의 종료 코드를 바꾸지 않는다
      process.stderr.write(`orch-doctor: session-resume 을 내지 못했다: ${(e as Error)?.message ?? String(e)}\n`)
    }
  }
  return Math.max(version.code, scripts.code, questions.code, repoLines.some((line) => line.startsWith("INVALID-CONFIG")) ? 1 : 0)
}

export function reportError(e: unknown): void {
  process.stderr.write(`orch-doctor: ${(e as Error)?.stack ?? String(e)}\n`)
  process.exitCode = 1
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  }, reportError)
}
