// worker 를 띄우기 전에 지시서끼리, 그리고 저장소 계약과 어긋나는 곳을 찾는다.
//
// 지시서를 띄운 뒤에야 담당 파일이 겹치거나, 가리킨 함수가 없거나, 금지 명령을 요구한다는 것을 알게 되면
// worker 가 ask 로 멈추거나 먼저 머지된 쪽 때문에 뒤 PR 이 충돌한다. 띄우기 전에 한 번 돌린다.
//
// 사용법:
//     spec-lint.ts --repo DIR [--overlay FILE] [--base BRANCH] [--spec-ref REF | --spec-root DIR] [--worktree DIR] [--active FILE ...] [--json] SPEC [SPEC ...]
//     spec-lint.ts --repo DIR [--overlay FILE] --check-overlay [--base main] [SPEC ...]
//
//     --repo     대상 저장소. 존재 확인과 담당 경로 확장을 이 저장소의 git 으로 한다
//     --overlay  저장소 값을 읽을 파일. 없으면 <orch 작업 폴더>/overlay.md 를 읽고, 그것도 없으면 저장소 값 없이 돈다
//     SPEC       검사할 지시서. 공통 지시서(spec-common.md)는 넘기지 않는다
//     --active   이미 띄운 지시서. 여러 번 준다. 선택 검사와 루프 검사는 하지 않고, 활성 지시서끼리의 겹침과 검사 대상 밖 활성 지시서의 위반은 경고로 낸다.
//                두 줄을 강제하기 전에 띄운 worker 의 지시서가 새 지시서의 띄우기를 막지 않게 한다(launch-worker 가 쓴다)
//     --check-overlay  오버레이와 <orch 작업 폴더>/config.json 이 가리키는 경로가 origin/<base> 에 있는지도 본다.
//                      이 옵션을 주면 SPEC 을 생략할 수 있다. `--overlay` 는 지금처럼 오버레이 파일 위치다
//     --base     --check-overlay 와 루프 검사의 상대경로 스펙이 대조할 기준 브랜치. fetch 하지 않고 지금 있는 origin/<base> 를 본다.
//                기본은 --check-overlay 가 main, 루프 검사가 origin/HEAD 의 브랜치(없으면 main)다
//     --spec-ref 루프 검사가 상대경로 스펙을 읽을 git ref. 기본 origin/<base>. launch-worker 가 --resume-remote 면 origin/<지시서 브랜치> 를 준다
//     --spec-root 루프 검사가 상대경로 스펙을 이 폴더 아래 디스크에서 읽는다. --spec-ref 보다 앞선다. launch-worker 가 --worktree 면 그 워크트리를 준다
//     --worktree 보드 검사가 같은 워크트리의 항목을 찾을 워크트리. 이름만 본다. launch-worker 가 --worktree 로 이어 띄울 때 준다
//     --json     발견 줄 대신 표준 출력에 발견 목록 JSON 한 줄(`{"findings": [Finding, ...]}`)을 낸다. stderr 요약과 종료 코드는 같다
//
// 지시서에서 읽는 줄:
//     담당: `src/a/**`, `docs/a.md`     그 worker 가 고치는 경로. glob 을 쓴다. 여러 줄이어도 된다
//     예외: ...                          그 줄은 금지 문구와 존재 확인에서 뺀다
//     worker 선택: ...                   고른 에이전트, 모델, effort 와 행, 고른 이유. 형식은 lib/spec/spec.ts 의 selectionsOf 가 소유한다
//     ## 할 일 아래 첫 줄                 기능 루프를 쓰는지. 아래 「루프」 의 세 꼴 가운데 하나다
//
// 오버레이의 `## spec-lint` 절에서 읽는 줄 (저장소 값은 여기에만 둔다):
//     코디네이터 소유: `docs/adr/**`, `CHANGELOG.md`   어느 지시서도 담당으로 가질 수 없는 경로
//     소유: `src/net/**` spec-net                       그 경로는 이름이 그 값인 지시서만 담당으로 가질 수 있다
//     금지 문구: `rm -rf`, `pkill`                      지시서가 요구하면 안 되는 명령. 기본 목록에 더한다
//     추가 전용 폴더: `.changelog/fragments/`           PR 마다 새 파일만 더하는 폴더. 겹침과 경로 경고에서 뺀다. `changes` 폴더는 적지 않아도 뺀다
//
// 지시서와 오버레이의 경로는 앞의 `./` 를 떼고 읽는다.
// glob 은 Python 의 fnmatch 규칙이다. `*` 는 `/` 도 넘는다. 옮기기 전 spec-lint.py 와 판정이 같게 하려는 것이다.
//
// 검사 (발견마다 `<파일>:<줄>: <종류>: <내용>` 한 줄):
//     겹침        두 지시서가 같은 파일을 구체 경로(glob 과 폴더가 아닌 것)로 적었거나, 먼저 띄운 worker 가 실제로 고친 파일이
//                 새 지시서의 담당 경로에 든다. 고친 파일은 띄운 기록의 워크트리에서 그 worker 의 기준 브랜치와 갈라진 뒤의 커밋, 커밋하지 않은 변경,
//                 추적하지 않는 새 파일을 모두 센다(lib/launch/worker-changes.ts). 리뷰와 검증 지시서의 워크트리는 세지 않는다. 선언이 겹치지 않아도 막는다.
//                 폴더나 glob 만 겹치면 `겹침 경고` 로 알리고 통과한다. 아직 띄우지 않은 지시서끼리도 같다.
//                 띄운 worker 의 워크트리를 읽지 못하면 선언이 겹치는 것만으로 막는다.
//                 클라우드에서 도는 작업의 지시서(lib/cloud/records.ts)도 띄운 지시서로 본다. 워크트리가 없어 push 하지 않은 변경은 볼 수 없다.
//                 PR 이 열렸으면 PR 이 고친 파일을 읽어 맥 worker 와 같은 규칙으로 막는다. 받아 둔 origin/<작업 브랜치> 가 PR 의 head 와 같으면 git 비교로,
//                 다르면 PR 의 파일 목록으로 읽는다. PR 이 없거나, 읽지 못했거나, 고친 파일이 0개면 선언이 겹치는 것만으로 막는다.
//                 GitHub 에서 MERGED 로 확인된 PR 의 작업은 기록이 끝나기 전이라도 비교하지 않는다. 상태를 읽지 못했거나 머지되지 않고 닫혔으면 비교한다.
//                 그 작업과 같은 브랜치를 이어받는 지시서와는 비교하지 않는다.
//                 변경 조각 폴더(`*/changes`, 끝의 `/`, `/*`, `/**`)와 오버레이의 `추가 전용 폴더` 는 겹침으로 보지 않는다. 조각은 PR 마다 다른 파일이다.
//                 같은 조각 파일 경로를 두 지시서가 적으면 지금처럼 겹침이다. 고친 파일 대조에서도 조각 파일은 담당에 그 경로를 적었을 때만 본다
//     코디네이터  담당 경로가 코디네이터 소유 경로와 겹친다
//     소유        담당 경로가 다른 지시서 소유로 정한 경로와 겹친다
//     없음        백틱 안의 함수 호출 꼴(`name()`, `Class.method()`)이 저장소에 없다(`git grep -w`)
//     금지        금지 문구가 든 줄인데 그 줄에 부정 표현(않, 말고, 대신, 금지, 없이)이 없다
//     선택        `worker 선택:` 줄이 없거나, 둘 이상이거나, 에이전트, 모델, effort, 행, 이유 가운데 빠진 것이 있다.
//                 행과 다른 worker 에 이유가 없거나 비교 칸·experiment 줄이 있는 새 지시서도 막는다. launch-worker 도 같은 줄로 --agent, --model 을 대조한다
//     루프        `## 할 일` 제목(뒤에 띄어 쓴 설명은 받는다)이 없거나, 그 아래 첫 줄이 아래 셋 가운데 하나로 시작하지 않는다.
//                 빈 줄은 건너뛰고 목록 기호(`-`, `*`, `+`, `1.`, `1)`, 체크 상자)와 굵게는 벗긴다. 지시서와 스펙 모두 코드 블록 안의 줄은 보지 않는다.
//                   `루프를 쓴다(스펙: <경로>)`   경로의 스펙이 파일로 있고 그 제목과 첫 `## ` 절 사이에 `확인: YYYY-MM-DD` 줄이 있어야 한다.
//                                                  상대경로는 --repo 루트 기준이고 worker 가 시작할 곳(--spec-root, --spec-ref, 기본 origin/<base>)에서 읽는다.
//                                                  커밋하지 않은 스펙은 절대경로(`~/` 는 홈)로 적고 디스크에서 읽는다. 경로는 백틱으로 감싸도 된다.
//                                                  괄호 앞 띄어쓰기는 받는다
//                   `루프를 쓴다(스펙: 새로 쓴다)` 스펙 파일을 보지 않는다. 그 worker 는 spec 단계부터 하고 확인 전에는 plan 과 구현을 하지 않는다
//                   `루프 없이: <이유>`           이유가 비면 막는다. 이유가 타당한지는 보지 않는다(코디네이터가 `orch spec --help` 의 기준으로 정한다)
//                 `리뷰 PR:` 줄(lib/review/review.ts 의 reviewPrOfSpec)이나 머리의 `중간 과정:` 줄(lib/spec/spec.ts 의 interimOf)이 있는 지시서와
//                 --active 지시서는 보지 않는다. 기능 구현이 아니거나 이미 떠 있다.
//                 확인받은 스펙 없이 기능 구현 worker 를 띄우는 일을 막는다. 지침만으로는 바쁠 때 건너뛰었다
//     단계        루프를 쓰는 지시서의 기능 단계(프론트매터 loop.stages, 줄 형식 `기능 단계:`)가 core/feature-stages.ts 의 순서로 읽히지 않는다.
//                 plan 처럼 PR 없이 끝나는 단계(PRLESS_STAGES)만 맡는 지시서가 PR 을 연다고 정해도(lib/spec/completion.ts 의 prDecisionOf 가 'pr') 막는다.
//                 보드는 그 worker 의 PR 머지를 기다려 단계를 끝내는데 머지할 PR 이 없어 단계가 남는다. 루프 발견과 같은 지시서만 본다
//     경로        본문(코드 블록 밖) 백틱 안의 경로가 없다. 확장자가 있는 상대 경로는 저장소에서 본다. 파일 이름만 적었으면 어느 폴더에든 있으면 된다.
//                 절대경로와 홈 경로(`~/…`)는 아래 공통 지시서 몫과 같은 낱말 규칙으로 디스크에서 본다. worker 반환 자리(from-workers/, handoff/)는 「인계」 몫이라 뺀다.
//                 `/` 로 끝나는 상대 폴더는 첫 마디가 저장소 최상위 항목일 때만 저장소에서 본다(`feature/` 같은 접두와 `.orch/` 같은 로컬 폴더 제외).
//                 `.orch/data/`, `.orch/specs/` 의 폴더는 코디네이터가 주는 자료라 첫 마디와 상관없이 본다.
//                 같은 줄에 「새로 만든다」(새로 만들, 새로 생성)가 있으면 보지 않는다.
//                 지시서와 함께 복사할 자료가 상대 경로로 적은 옆 파일과 폴더가 worker 쪽에 없으면 자료마다 한 줄을 낸다
//                 (lib/launch/worker-spec-copy.ts 의 besideWarnings). 글에 나온 이름이 우연히 옆에 있을 수 있어 막지 않는다.
//                 지시서가 저장소와 이력 어디에도 없는 측정 도구 폴더를 재사용하라고 적어 worker 가 찾다가 새로 만들었다(후보 spec-path-exists-lint).
//                 새로 만들 파일일 수 있어 경고이고 종료 코드에 넣지 않는다.
//                 담당 경로(`담당:` 줄, 프론트매터 `paths`)는 glob 을 저장소 파일 목록으로 풀어 맞는 파일이 없으면 같은 경고를 낸다.
//                 담당의 절대경로와 홈 경로는 디스크에서 보고, 변경 조각 폴더와 추가 전용 폴더와 --active 지시서는 보지 않는다.
//                 설계 문서의 예상 경로를 담당에 옮겨 worker 가 실제 위치를 다시 찾아야 했다(후보 spec-owned-path-missing)
//     계획 경로   지시서가 가리키는 tasks/<계획>/ 의 phase 문서에서 변경 파일 표를 읽어 paths 나 담당에 없는 경로를 경고한다.
//                 신규 파일도 경로 글자와 담당 glob 으로 대조한다. 계획 폴더나 index.json 을 가리키면 그 폴더 바로 아래 phase 를 본다.
//                 --plan <계획 폴더> 지시서 는 예상 경로 밖 파일을 도는 작업의 실제 변경과 대조한다. 겹치거나 대조하지 못하면 `PLAN-PATHS-MISSING` 과 1,
//                 겹치지 않으면 `PLAN-PATHS-EXTRA` 로 범위 밖 파일을 알리고 `PLAN-PATHS-OK` 와 0 이다.
//                 변경 파일 표를 읽지 못하거나 경로 하나를 읽지 못한 행(`PLAN-PATHS-UNREAD`)이 있으면 2 다. 담당 경로가 없는 지시서는 대조하지 않고 0 이다. worker 가 계획 검사를 통과한 뒤 부른다
//     시작 전 실측 설계의 `PR N 시작 전 실측: …` 줄이 이번 PR 에 해당하는데 지시서의 `## 배경` 에 `PR N 시작 전 실측 결과: …` 줄이 없으면 경고한다.
//                 지시서가 적은 설계와, 그 경로를 생략한 구현 단계의 스펙 옆 design.md 를 본다. PR 번호는 보드 줄, 브랜치, 구현 단계 순으로 고른다.
//                 번호가 없고 설계에서 실측을 요구한 PR 이 하나면 그 PR 을 본다. 두 검사 모두 새 작업 지시서의 코드 블록 밖을 본다.
//                 지시서 폴더의 spec-common.md 는 코드 블록 밖 백틱 안의 절대경로(`/…`)와 홈 경로(`~/…`)가 디스크에 있는지 본다.
//                 명령이면 낱말마다 본다. `<...>`, `{{...}}`, `$`, glob 이 든 낱말과 임시 폴더 경로는 보지 않는다.
//                 절대경로는 파일시스템 뿌리(`/Users/`, `/home/` 같은 FS_ROOTS)로 시작하는 것만 본다(API 주소 제외).
//                 줄 번호와 앵커는 떼고 보며, `>`, `--out` 뒤의 출력 파일과 4칸 들여쓴 코드 블록은 보지 않는다.
//                 스킬 폴더를 옮긴 뒤 공통 지시서의 검사 명령이 없는 파일을 가리켜 worker 마다 같은 실패를 되풀이했다
//     폴더        담당 경로가 `skills/orch/scripts/<폴더>/` 아래인데 그 폴더가 명령 표(lib/commands.ts 의 GROUPS)의 묶음과
//                 SCRIPT_BASE_DIRS 밖이다. 묶음은 tests/structure/script-folders.spec.ts 의 폴더 규칙과 같은 원본(GROUPS)에서 읽는다.
//                 폴더 이름에 glob 이 든 담당과 scripts 바로 아래 파일은 보지 않는다. --active 지시서는 보지 않는다.
//                 담당 `skills/orch/scripts/guard/**` 가 폴더 규칙을 어겨 전체 테스트에서야 실패했다(PR #833, 후보 spec-path-folder-rule).
//                 경고이고 종료 코드에 넣지 않는다
//     새 명령     본문(코드 블록 밖, `예외:` `담당:` 줄 제외)의 `orch <묶음> <동작>` 이 명령 표(lib/commands.ts 의 COMMANDS)에 없는데
//                 담당이 명령 표 파일과 그 묶음의 진입 폴더(`skills/orch/scripts/<묶음>/`)를 덮지 않는다. 동작 없는 행이 있는 묶음은 보지 않는다.
//                 새 명령을 더하는 지시서의 담당에 명령 표가 빠져 worker 가 범위 밖을 고치거나 범위를 다시 물었다
//                 (후보 spec-paths-miss-command-table, orch-cli-dispatch-scope). --active 지시서는 보지 않는다. 경고이고 종료 코드에 넣지 않는다
//     공통 참조   개별 지시서 머리(첫 `## ` 절 전, 코드 블록 밖)가 공통 지시서(spec-common.md)를 절대경로나 홈 경로가 아닌 꼴로 가리킨다.
//                 .orch/ 는 git 이 무시해 새 워크트리에 없어 worker 가 공통 규칙을 읽지 못했다(PR #732). launch-worker 의 복사가
//                 `/` 가 든 상대 경로는 풀지만 지시서를 직접 읽는 경우가 있어 절대 경로를 안내한다. 경고이고 종료 코드에 넣지 않는다
//     원격        `허락:` 줄이 ssh, 원격 조회(머신 이름을 쓴 조회 포함)를 허락하는데 `worker 선택:` 의 에이전트가 codex 다(lib/spec/spec.ts 의 remoteWithCodex).
//                 Codex worker 는 ssh 가 권한 거부로 막혀 코디네이터가 대신 조회해야 했다. claude 로 고르라고 알린다.
//                 --active 로만 넘긴 지시서는 보지 않는다. 막을 발견이며 launch-worker 의 --lint-ack 으로 넘기지 못한다
//     추천        고른 후보가 공통 순위의 공동 1등에 들지 않으면 추천 후보와 선택 이유를 안내한다.
//                 머신 스냅샷의 행별 공동 1등을 읽는다.
//                 --recommended 의 단일 후보(JSON 의 {agent, model, effort})나 none 을 받으면 다시 계산하지 않는다.
//                 launch-worker 는 미리 계산한 공동 1등을 전달한다. 조회 실패, 시간 초과, 원격 띄우기와 --active 에서는 안내를 생략한다.
//                 경고이며 띄우기나 종료 코드에 영향을 주지 않는다.
//     Grok        `worker 선택:` 의 에이전트가 grok 인데 코드 블록 밖 본문에 결제나 잠금 낱말이 있다(lib/spec/selection.ts 의 riskyGrokChoice).
//                 결제 경로 작은 수정에서 Grok 이 잠금 순서 교착을 놓쳤다(worker-model-choice 스펙 REQ2). 첫 낱말의 줄에 한 줄만 낸다.
//                 Grok 을 고른 지시서가 spec 단계를 맡으면 기능 단계 줄에도 경고 한 줄을 낸다.
//                 --active 로만 넘긴 지시서는 보지 않는다. 경고이고 종료 코드에 넣지 않는다. 띄우기는 막지 않는다
//     공통        지시서가 가리키는 저장소의 공통 지시서 파일이 정리되지 않은 옛 사본이거나, 공통 규칙에 없는 이름, 겹친 이름, 자리가 틀린 이름을 적었거나,
//                 합친 문서에 쓰이는 값(worker.common)이 빠졌다. 판정은 lib/spec/common-document.ts 가 한다.
//                 경고이고 종료 코드에 넣지 않는다. 막는 판단은 띄우기만 한다. lint 가 막으면 허용할 후속 지시까지 멈추고,
//                 이유를 적어 넘기는 --lint-ack 으로 검사를 피할 수도 있다
//     임시        지시서가 임시 폴더 아래 경로(`/tmp/…`, `/private/tmp/…`, `/var/folders/…`, `$TMPDIR/…`, `…/scratchpad/…`)를 가리킨다.
//                 세션이 끝나거나 재부팅하면 그 파일이 사라져 다시 띄운 worker 가 막힌다. 내용을 지시서 본문에 옮기거나 저장소나
//                 orch 폴더에 둔다. `예외:` 줄은 보지 않는다. 경고이고 종료 코드에 넣지 않는다
//     본문        PR 본문 파일 이름이 `pr-body.md`, `body.md` 처럼 작업 이름 없는 고정 공용 이름이다. 세션 임시 폴더를 나눠 쓰면 다른 PR 의 본문이
//                 덮이거나 올라간다(ai-analysis #1338). 이름에 작업(워크트리) 이름을 넣는다. `예외:`, `담당:` 줄은 보지 않는다.
//                 경고이고 종료 코드에 넣지 않는다
//     인계        옛 orch 루트의 handoff/ 아래 경로는 오류다. 접두 없는 handoff/ 도 같은 자리로 본다.
//                 다른 경로의 하위 폴더와 git ls-files 에 있는 경로는 제외한다. 옛 자리는 from-workers/ 의 같은 꼴을 안내하고,
//                 옛 경로 대응 기록(state/from-workers-moves.json)에 있으면 옮긴 곳도 적는다. 그 파일이 남아 있고 자기 반환 자리 밖이면
//                 코디네이터 입력이라 specs/<지시서 이름>/ 를 안내한다.
//                 from-workers/ 아래 경로가 `pr-<번호>/` 나 `pending/<워크트리 이름>/` 두 꼴 밖이거나, 두 꼴 안이라도 미리보기
//                 (`preview` 가 든 이름이나 `.html`)처럼 한 번 쓰고 끝나는 파일이다. 앞에 경로가 있으면 `.orch/`,
//                 `$(orch paths root)/`, 또는 orchDir() 이 내는 절대 경로여야 한다. ORCH_DIR 로 폴더 이름을 바꿔도
//                 그 절대 경로는 공백이 있어도 통과한다. 따옴표로 감싼 `$(orch paths root)` 도 통과한다.
//                 Markdown 링크와 문장 괄호는 접두가 아니다. 그 밖 절대 경로와 상대 경로는 orch 루트 밖이라 오류이고, 메시지에 그 절대 경로의
//                 from-workers/ 를 적는다. 접두 없는 `from-workers/...` 는 꼴만 본다.
//                 꼴 안의 경로라도 이미 있는 파일이고, 지시서 자신의 반환 자리(`pending/<자기 워크트리 이름>/`, `pr-<머리의 pr>/`) 밖이고,
//                 `재개` 절 밖이면 코디네이터가 준 입력으로 보고 오류를 내며 specs/<지시서 이름>/ 를 안내한다. worker 가 돌려줄 파일은 띄우기 전에 없다.
//                 꼴과 지우는 때는 `orch paths --help` 와 lib/cleanup/folder-retention.ts 가 갖는다. 꼴 밖 파일이 정리되지 않고 쌓였다(2026-11-24). 오류다
//                 정리한 공통 지시서 파일의 저장소 규칙이 코드 블록 밖에서 옛 handoff/ 를 적어도 줄마다 오류를 낸다. 정리하지 않은 사본은 띄우기가 막는다.
//                 PR 허락이 없는 worker 가 사본대로 handoff/pending/ 에 둔 본문을 worker-report 가 거절했다(후보 spec-common-handoff-path)
//     첨부        `$(orch paths root)/specs/...` 로 적은 지시서 첨부. worker 사본 복사기가 셸 치환을 풀지 못한다. `.orch/specs/<지시서 이름>/` 나
//                 절대경로로 적는다. 오류다
//     자료        `.orch/data/<x>` 나 `$(orch paths root)/data/<x>` 의 x 가 지시서의 `보드 항목 id` 가 아니다. data 는 보드 항목을
//                 지우면 함께 정리하므로 이름이 보드 id 여야 한다. 보드 항목 id 가 없는 지시서는 보지 않는다. 오류다
//     제목        `# ` 제목 줄도 `보드 항목 id:` 줄도 없다. 보드 항목 제목이 업무 연결 줄, `## 목표` 첫 문장, 워크트리 이름으로 밀려나
//                 보드에 업무 목적이 보이지 않을 수 있다(lib/board/board.ts 의 specTitle). 경고이고 종료 코드에 넣지 않는다
//     보드        `보드 항목 id:` 줄에 id 뒤 설명이 붙었다. id 는 백틱 안의 글이나 공백 앞 첫 토큰으로만 읽는다(lib/spec/spec.ts 의 boardIdOf).
//                 설명이 붙은 id 가 보드에 없으면 launch-worker 가 항목을 만들지 않는다. 설명은 다른 줄에 둔다. 경고이고 종료 코드에 넣지 않는다
//                 `보드 항목: 새로` 와 `보드 항목 id:` 를 함께 쓰면 새로 만들지 붙일지가 갈려 오류다.
//                 보드 파일이 있는 저장소에서는 붙일 항목도 본다(core/board-find.ts 의 findBoardItem, 질의는 lib/board/board.ts 의 boardQuery).
//                 머리에 `보드 항목 id:` 도 `보드 항목 없음: <이유>` 도 `보드 항목: 새로` 도 없는데 붙일 항목이 없거나 둘 이상이면 오류다.
//                 찾지 못했다는 오류에는 제목이나 브랜치의 낱말이 겹치는 열린 항목을 최대 세 개(id 와 제목) 붙인다(core/board-find.ts 의 similarItems).
//                 「보드」 오류는 launch-worker 의 --lint-ack 으로 넘기지 못한다. 넘기면 워크트리 이름으로 따로 항목이 생기기 때문이다.
//                 `보드 항목 id:` 의 항목이 다른 기능 폴더를 따라가면 오류다. `보드 항목 없음:` 은 이유를 적고 기존 항목 id 를 넣지 않는다.
//                 붙일 항목이 정해지고 지시서에 `기능 단계:` 가 있으면 첫 단계를 보드의 다음 단계와 맞춘다(startStageProblem). 어긋나면 오류다.
//                 브랜치는 `브랜치:` 줄에서 읽는다. `리뷰 PR:`, `중간 과정:` 지시서와 --active 지시서는 보지 않는다.
//                 `PR 줄:` 번호는 기능 단계가 없는 지시서와 항목 id 를 적은 리뷰, 중간 과정 지시서에서도 본다. 없는 줄이면 오류고, 머지된 줄은 리뷰와 검증만 받는다.
//                 확인되지 않은 일로 worker 가 보드 항목 없이 떠서 코디네이터가 항목을 손대야 했다(R39)
//     완료        `## 완료 기준` 절(또는 `완료 기준:` 줄)에 PR 이 둘 이상 든다. `PR1`, `PR #12` 처럼 번호가 다른 PR 이 둘 이상이거나
//                 `PR1~PR3`, `PR 두 개` 꼴이다. 지시서 하나의 완료 기준은 PR 하나의 MERGED 다. 이 지시서는 PR1 만 맡고 뒤 PR 은
//                 코디네이터가 앞 PR 이 머지된 뒤 새 지시서로 띄운다(SKILL.md 「순서」). 뒤 PR 목록은 완료 기준이 아닌 참고 절에 둔다.
//                 경고이고 종료 코드에 넣지 않는다
//     채움        `{{채울 것: …}}` 자리표시가 남았다. `orch spec review <PR>` 이 만든 리뷰 지시서에서 코디네이터가 채울 「배경」 과 「특히 볼 것」 이다.
//                 작업 틀(templates/spec-work.md)의 안내 주석도 같은 표시로 시작해, 주석을 지우지 않으면 나온다.
//                 채우지 않고 띄우면 worker 가 자리표시를 지시로 읽는다. 코드 블록 안은 보지 않는다. 경고이고 종료 코드에 넣지 않는다
//     허락        프론트매터 work 지시서인데, 완료 기준(코드 블록 밖)이 PR 을 연다고 적거나 loop.stages 에 implementation 이 있는데
//                 permissions 에 push, pr-create, review-comment 가운데 빠진 것이 있다. 빠진 값과 permissions 줄을 함께 낸다.
//                 빈 permissions 로 띄운 지시서가 PR 을 열지 못하고, 충돌 해소를 맡지 못하고, 봇 리뷰 회신을 코디네이터에게 넘겼다(2026-12-10).
//                 막을 발견이다. --active 로만 넘긴 지시서는 보지 않는다
//     완료 보고   허락 줄이 PR 을 열지 않는다고 정했는데(core/completion.ts 의 prDecisionOf) 완료 기준에 `worker_done` 첫 줄 `완료:` 규칙이 없다.
//                 완료 기준이 PR 을 연다고 적거나, 프론트매터 work 의 구현 단계면 이 경고를 내지 않는다.
//                 그 지시서는 PR 을 여는 일인데 빈 permissions 를 PR 없는 일로 읽어 경고하던 오탐이다. 빠진 허락은 「허락」 발견이 막는다.
//                 경고이고 종료 코드에 넣지 않는다
//     완료 시점   완료 기준(코드 블록 밖)이 PR 을 연다고 적었는데 MERGED 나 머지 확인 문장이 없고, 사람이 머지한다는 표시
//                 (프론트매터 `merge.by: human`, 줄 형식 `머지는 사람이 한다`, lib/spec/spec.ts 의 assignsMergeToHuman)도 없다.
//                 dispatch 머리말은 CI 나 리뷰를 기다리면 바로 worker_done 을 보내라 하고 공통 지시서는 MERGED 뒤에 보내라 해서
//                 worker 가 PR 을 열자마자 완료를 보내 작업을 다시 맡겨야 했다(후보 worker-completion-gate).
//                 --active 지시서는 보지 않는다. 경고이고 종료 코드에 넣지 않는다
//     PR 여부     허락 줄이 있는데 PR 생성도 PR 없음도 읽히지 않는다(prDecisionOf 가 'unknown'). `리뷰 PR:` 지시서는 보지 않는다.
//                 완료 판정이 준비됨 status 를 기다려 PR 없는 운영 worker 의 완료를 DONE-SUSPECT 로 알렸다. 경고이고 종료 코드에 넣지 않는다
//     머지 보류   머지 조건 문장이 있는데 `merge.draft` 가 없다. 완료 담당 문장과 코드 블록은 제외한다.
//                 `merge.draft` 인데 `pr-create` 가 없으면 코디네이터가 대신 Draft 로 연다는 경고를 낸다. 경고이고 종료 코드에 넣지 않는다
//     전환        검사 대상이 줄 형식 지시서다. 경고이고 종료 코드에 넣지 않는다. 저장소 설정 worker.require_frontmatter 가 true 이고
//                 --active 로 받지 않았고 이 지시서로 띄운 기록(lib/launch/launched.ts, 지금 파일이 생긴 뒤의 lib/launch/launch-history.ts 행)도 없으면 오류다.
//                 기록을 읽지 못하면 막지 않고 경고한다.
//                 오류는 `orch spec migrate` 를 안내하고, launch-worker 의 --lint-ack 으로 넘기지 못한다(docs/features/orch/spec-frontmatter/spec.md 의 REQ5)
//     이슈        띄우면 GitHub 이슈를 만들 수 있는 지시서(lib/board/issues.ts 의 launchMayCreateIssue)인데 공개용 칸(프론트매터 `public`)이 없거나
//                 틀의 자리표시를 채우지 않았다. 이슈 본문은 지시서에서 이 칸만 써서, 비면 제목이나 스펙의 목표만 남는다. 새 작업(work)과 줄 형식 지시서만 본다.
//                 이미 만들어 둔 지시서와 대기 중인 지시서를 막지 않게 경고이고 종료 코드에 넣지 않는다. 오류로 올릴 조건은 docs/features/orch/issue-tracking/design.md 의 「남긴 것」 에 있다
//     클라우드    저장소의 cloud.enabled 가 켜졌고 지시서에 `cloud: true` 가 있는데 클라우드 세션에 맡길 수 없는 지시서다(lib/cloud/gate.ts 의 cloudSpecProblems).
//                 구현 단계 지시서는 확인된 스펙과 기술 설계가 origin/<base> 에 없어도 같은 오류다(같은 파일의 featureDocs).
//                 본문의 `~/`, `/Users/`, `.orch/` 경로와, 독립 검증이 필요한지 적지 않은 것은 경고다.
//                 pr_base 없이 `## 할 일` 이 PR 여럿이나 다른 시작 브랜치를 시켜도 경고다(같은 파일의 cloudOrderNotices). 설정이 꺼져 있으면 표시를 보지 않는다.
//                 도는 클라우드 작업의 기록을 읽지 못해도 이 종류의 오류다
//     오버레이    (--check-overlay) 오버레이의 백틱 값과 config.json 의 문자열 값에서 읽은 상대 경로가 origin/<base> 에 없다.
//                 명령(`bash scripts/verify.sh --fast`)이면 낱말마다 본다. `/` 가 든 확장자 있는 낱말만 경로로 본다.
//                 파일 이름만 적은 것(스킬 스크립트일 수 있다), 절대경로, `~`, `$`, glob, `<...>` 가 든 값,
//                 git 이 무시하는 경로(`.orch/` 같은 로컬 폴더)는 보지 않는다.
//                 첫 마디가 origin/<base> 의 최상위 항목이 아닌 경로(다른 저장소, 스킬 문서, scratchpad, `origin/...`)도 보지 않는다.
//                 오버레이에서 `예외:` 로 시작하는 줄은 건너뛴다.
//                 로컬에만 있는 스크립트를 오버레이가 부르면 다른 워크트리와 worker 에서 그 단계가 「파일 없음」 으로 멈춘다
//
// 짧은 출력(진입점의 orch spec lint, lib/output.ts): 막을 발견은 `SPEC-ERROR <줄>`, 경고는 `SPEC-WARN <줄>` 이고 줄 끝에 할 일(lib/help/spec.ts 의 lintLine)이 붙는다. stderr 의 요약은 그대로다.
// 종료 코드:
//     0  막을 발견이 없다(경로, 공통, 임시, 제목, 보드, 완료, 완료 시점, 완료 보고, PR 여부, 머지 보류, 이슈, Grok 경고는 있을 수 있다)
//     1  겹침, 코디네이터, 소유, 없음, 금지, 선택, 루프, 단계, 원격, 허락, 인계(공통 지시서 사본 포함), 첨부, 자료, 보드(id 설명 경고 제외), 전환(설정을 켠 저장소의 새 지시서), 오버레이 중 하나 이상
//     2  사용법 오류, 또는 저장소, 지시서, origin/<base>, config.json 을 읽지 못했다.
//        --overlay 없이 orch 작업 폴더를 옮기기 전에 돌려도 2 다(lib/paths.ts 머리 주석의 「옛 구조」)
//
// 옵션은 고유 접두로 줄여 쓸 수 있다(lib/args.ts).
//
// 모듈로 부르기: lintSpecs 가 발견 목록(Finding: 종류, 막는지, 파일, 줄, 글)을 돌려준다. CLI 는 그 목록을 renderFinding 과
// lintSummary 로 위 꼴대로 그리기만 한다. launch-worker 는 글을 다시 읽지 않고 이 목록의 종류로 거부를 정한다.
// 「추천」 의 1등 조회는 recommend 인자로 받는다. liveRecommend 는 머신 스냅샷을 읽고,
// fixedRecommend 는 정해 둔 값(--recommended, launch-worker 가 읽은 1등, 테스트)을 돌려준다.

import { confirmProblem, splitLines } from "../lib/spec/spec-confirm.ts"
import { commonRefOf, headingDepth, isOwn, missingText, readCommonDocument } from "../lib/spec/common-document.ts"
import { nameIssues, outsideFences } from "../lib/spec/common-rules.ts"
import { featureStageLineHead, featureStageText, ORDER, parseFeatureStages, parseFeatureStagesWithError, prlessStages } from "../core/feature-stages.ts"
import { allLiveSpecPaths, featureSpecOf, featureSpecTarget, featureStageLine, prRowLine, prRowOf, taskFirstLine, workerRoleOf } from "../lib/spec/spec.ts"
import { legacyMergeHoldLines, readSpecFrontmatter, specDiagnostics, specOutputPaths, verificationChoiceNotice, type FrontmatterRead } from "../lib/spec/spec-frontmatter.ts"
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, extname, isAbsolute, join, normalize, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { changeFiles, changeRows, dispatchReferences, ownedPaths, phasePaths, readDispatchDocument, type LoopSource } from "../lib/spec/dispatch-plan.ts"
import { isFile, realPath } from "../lib/fs.ts"
import { readKeys } from "../core/config-zone.ts"
import { loadConfig } from "../lib/config.ts"
import { allLaunches } from "../lib/launch/launched.ts"
import { besideWarnings } from "../lib/launch/worker-spec-copy.ts"
import { launchedChanges } from "../lib/launch/worker-changes.ts"
import { launchHistory } from "../lib/launch/launch-history.ts"
import { codexEnabled, cloudEnabled, cloudOrderNotices, cloudSpecProblems, featureDocs } from "../lib/cloud/gate.ts"
import { repoRelative } from "../lib/cloud/outgoing.ts"
import { CloudRecordsError, unfinishedClouds } from "../lib/cloud/records.ts"
import { withRepoReads } from "../lib/machine/work-repo.ts"
import { defaultBase, git, mainCheckout } from "../lib/git.ts"
import { apiTarget } from "../lib/github/gh.ts"
import { github } from "../lib/github/port.ts"
import { GITHUB_PR_FILES_MAX } from "../lib/pr/pr-files.ts"
import { orchDir, pathOf, requireMigrated } from "../lib/paths.ts"
import { WORK_FOLDER_NAMES, workFolderNamePattern } from "../lib/work-folder.ts"
import { readMoves } from "../lib/cleanup/legacy-handoff.ts"
import { reviewPrOf, reviewPrOfSpec, verifySpecOf } from "../lib/review/review.ts"
import { prDecisionOf } from "../lib/spec/completion.ts"
import { boardPath } from "../lib/board/board-file.ts"
import { launchMayCreateIssue } from "../lib/board/issues.ts"
import { publicText } from "../core/issue-text.ts"
import { boardQuery, readBoard } from "../lib/board/board.ts"
import { itemById, type BoardItem } from "../core/board.ts"
import { findBoardItem, similarItems, startStageProblem } from "../core/board-find.ts"
import { adoptsAskStage, stepSource } from "../../../../modules/work-board/item.ts"
import { branchRowNumber, hiddenStageLine, pickRow, prRowsOf, rowMerged } from "../../../../modules/work-board/pr-rows.ts"
import { sections } from "../../../../modules/kit/markdown-tables.ts"
import {
  assignsMergeToHuman,
  autoStepNumberOf,
  boardIdOf,
  branchesOf,
  boardNewOf,
  boardNoneOf,
  boardIdOfLine,
  featureStagesOf,
  interimOf,
  launchBranch,
  remoteWithCodex,
  SELECTION_FORMAT,
  selectionsOf,
} from "../lib/spec/spec.ts"
import { computedDefault, riskyGrokChoice, routingPin, rowWorkers, selectionVerdict } from "../lib/spec/selection.ts"
import { fnmatchRegExp } from "../core/fnmatch.ts"
import { MODEL_TABLE } from "../core/model-table.ts"
import { canonicalEffort, canonicalModel, sameCandidate } from "../core/model-names.ts"
import { readRoutingSnapshot, snapshotTop } from "../lib/usage/routing-snapshot.ts"
import { workerName } from "../core/routing-score.ts"
import type { Worker } from "../core/routing-candidates.ts"
import { short } from "../lib/output.ts"
import { TEMP_PATH } from "../lib/spec/temp-path.ts"
import { COMMANDS, GROUPS } from "../lib/commands.ts"
import { renderHelp, usageLine } from "../lib/help/format.ts"
import { SPEC_HELP, lintLine } from "../lib/help/spec.ts"
import { rethrowUnavailable } from "../lib/folder-place.ts"
import { existsMoved } from "../lib/folder-paths.ts"

const HELP = SPEC_HELP["spec lint"]
const USAGE = usageLine(HELP)

const DEFAULT_FORBIDDEN = ["--no-verify", "push --force", "push -f ", "reset --hard", "pkill", "killall"]
const NEGATION = ["않", "말고", "대신", "금지", "없이"]
const TICK = /`([^`]+)`/g
// 낱말 글자는 Python 의 \w 처럼 한글을 포함한 유니코드 글자와 숫자, 밑줄이다. JavaScript 의 \w 는 ASCII 만 본다.
const W = "\\p{L}\\p{N}_"
const CALL = new RegExp(`^(?:[A-Za-z_][${W}]*\\.)*([A-Za-z_][${W}]*)\\(\\)$`, "u")
// 마지막 마디에 확장자가 있는 것만 경로로 본다. `mac/battle-join` 같은 브랜치 이름과 `feature/` 같은 접두를 빼려는 것이다
const PATHLIKE = new RegExp(`^(?:[${W}.\\-]+/)*[${W}\\-]+(?:\\.[${W}\\-]+)*\\.[A-Za-z]{1,5}$`, "u")
// `/` 로 끝나는 상대 폴더 경로. 첫 마디가 저장소 최상위 항목일 때만 본다(`feature/` 같은 접두와 `.orch/` 같은 로컬 폴더를 빼려는 것이다)
const FOLDER_LIKE = new RegExp(`^(?:[${W}.\\-]+/)+$`, "u")
// 코디네이터가 worker 에게 주는 자료 폴더. git 이 추적하지 않아도 디스크에 있어야 한다
export const INPUT_FOLDER = new RegExp(`^(?:\\.\\/)?${workFolderNamePattern()}\\/(?:data|specs)\\/`)
// 같은 줄에 이 말이 있으면 새로 만들 경로라 「경로」 경고를 내지 않는다
const NEW_PATH_MARK = /새로\s*(?:만들|만든|만드|생성)/

const COMMON = "spec-common.md"
// 개별 지시서 머리에서 공통 지시서를 가리키는 경로 낱말
const COMMON_REF = /(?:^|[\s`'"(<[:])([^\s`'"()<>[\]]*spec-common\.md)(?![\w.-])/g
// PR 본문 파일 이름이 작업 이름 없이 고정된 공용 이름. 세션 임시 폴더를 여럿이 나눠 쓰면 다른 PR 의 본문이 덮이거나 올라간다
const BODY_NAME = /(?:^|[\s`'"(/=])((?:pr[-_]?body|pr[-_]?description|body)\.md)(?![\w-])/g
const BODY_HINT = "고정된 공용 이름이라 다른 작업의 PR 본문과 섞인다. 파일 이름에 작업(워크트리) 이름을 넣는다(예: pr-body-<워크트리 이름>.md)"
// handoff/ 뒤 파일은 자리표시(`<워크트리 이름>`)도 받는다. 실제 인계 자리인지는 legacyHandoffs 가 확인한다
const HANDOFF_PATH = /(?<![\w-])handoff\/((?:<[^>\n]*>|[^\s`'"()<])+)?/g
// worker 반환 자리 from-workers/ 아래 경로. 두 꼴(`pr-<번호>/`, `pending/`)은 이름 자리표시(`<PR 번호>`, `<번호>`, `<N>`)도 받는다
const FROM_WORKERS_PATH = /(?<![\w-])from-workers\/((?:<[^>\n]*>|[^\s`'"()<])+)/g
// 지시서 첨부를 셸 치환으로 적은 경로. worker 사본 복사기(lib/launch/worker-spec-copy.ts)가 풀지 못한다
const SHELL_SPECS_PATH = /\$\(\s*orch paths root\s*\)["']?\/specs\/[^\s`'"()<]*/g
// orch scripts 바로 아래에 둘 수 있는 묶음 밖 폴더. 묶음은 tests/structure/script-folders.spec.ts 와 같이 명령 표의 GROUPS 에서 읽는다
export const SCRIPT_BASE_DIRS = ["core", "handlers", "lib"]
const ORCH_SCRIPTS = "skills/orch/scripts/"

// 담당 경로가 orch scripts 폴더 규칙 밖의 폴더를 가리키면 그 폴더 이름. 규칙 안이거나 판단할 수 없으면 null
export function scriptFolderOutsideRule(glob: string): string | null {
  const rest = removePrefix(glob.replace(/^\.\//, ""), ORCH_SCRIPTS)
  if (rest === glob.replace(/^\.\//, "")) return null
  const slash = rest.indexOf("/")
  if (slash <= 0) return null
  const folder = rest.slice(0, slash)
  if (/[*?[\]<>{}]/.test(folder)) return null
  return GROUPS.includes(folder) || SCRIPT_BASE_DIRS.includes(folder) ? null : folder
}

// 새 orch 명령을 더하는 지시서가 담당으로 가져야 할 명령 표. 진입 스크립트는 `skills/orch/scripts/<묶음>/` 에 둔다(lib/commands.ts 의 SCRIPTS_DIR)
export const COMMAND_TABLE = "skills/orch/scripts/lib/commands.ts"
// 본문의 `orch <묶음> <동작>`. 앞이 경로나 낱말의 일부(`.orch`, `fos-orch`)면 명령이 아니다
const ORCH_FORM = /(?<![\w./-])orch\s+([a-z][a-z0-9-]*)\s+([a-z][a-z0-9-]*)/g

// glob 이 그 파일을 덮는가. 담당은 폴더(`a/`, `a`)나 fnmatch glob 이다
function covers(glob: string, file: string): boolean {
  const p = glob.trim().replace(/^\.\//, "").replace(/\/+$/, "")
  return p !== "" && (fnmatch(file, p) || file.startsWith(`${p}/`))
}

// 명령 표에 없는 `orch <묶음> <동작>` 이면 true. 동작 없는 행이 있는 묶음(`orch status`)은 뒤 낱말이 인자라 새 명령으로 보지 않는다
function newCommandForm(group: string, verb: string): boolean {
  const rows = COMMANDS.filter((c) => c.group === group)
  if (rows.length === 0) return true
  if (rows.some((c) => c.verb === null)) return false
  return !rows.some((c) => (c.verb as string).split(" ")[0] === verb)
}

// 본문(코드 블록 밖, `예외:` `담당:` 줄 제외)의 새 orch 명령마다, 담당이 덮지 못한 명령 표와 진입 폴더.
// 둘 다 덮으면 내지 않는다. 같은 명령은 처음 나온 줄에 한 번만 낸다(후보 spec-paths-miss-command-table, orch-cli-dispatch-scope)
export function newCommandGaps(lines: string[], owned: string[]): { no: number; form: string; missing: string[] }[] {
  const found: { no: number; form: string; missing: string[] }[] = []
  const seen = new Set<string>()
  outsideFences(lines).forEach((line, index) => {
    if (field(line, "예외") !== null || field(line, "담당") !== null) return
    for (const m of line.replace(/[`*]/g, "").matchAll(ORCH_FORM)) {
      const [, group, verb] = m
      const form = `orch ${group} ${verb}`
      if (seen.has(form) || !newCommandForm(group, verb)) continue
      seen.add(form)
      const entry = `${ORCH_SCRIPTS}${group}/`
      const missing = [...(owned.some((g) => covers(g, COMMAND_TABLE)) ? [] : [COMMAND_TABLE]), ...(owned.some((g) => covers(g, `${entry}${verb}.ts`)) ? [] : [entry])]
      if (missing.length > 0) found.push({ no: index + 1, form, missing })
    }
  })
  return found
}

const HANDOFF_FORM = /^(?:pr-(?:[1-9]\d*|<[^>]+>)|pending)\//

// from-workers/ 아래 상대 경로가 그 지시서 자신의 반환 자리인가. 워크트리 이름은 lib/spec/spec.ts 의 specCandidates 와 같은 규칙
// (지시서 이름, 브랜치의 / 를 - 로 바꾼 것, 브랜치의 첫 / 뒤), PR 번호는 머리의 pr 이다. 다시 띄울 때 앞 worker 의 결과를 가리키는 정상 사례다
function ownReturn(spec: Spec, rest: string): boolean {
  const pending = /^pending\/([^/]+)/.exec(rest)?.[1]
  const pr = /^pr-([1-9]\d*)(?:\/|$)/.exec(rest)?.[1]
  const meta = spec.document.format === "frontmatter" ? spec.document.meta : null
  if (pr !== undefined) return meta?.pr !== undefined && String(meta.pr) === pr
  if (pending === undefined) return false
  const names = new Set([removePrefix(spec.stem, "spec-")])
  for (const branch of branchesOf(spec.text)) {
    const slash = branch.indexOf("/")
    names.add(branch.replaceAll("/", "-"))
    names.add(slash < 0 ? branch : branch.slice(slash + 1))
  }
  return names.has(pending)
}

const ONE_TIME_FILE = /(?:preview[^/]*|\.html)$/i
// `$(orch paths root)/` 는 명령 치환 안 공백을 접두에 남긴다.
// 깊이 0의 `(` 는 Markdown 링크나 문장 괄호라 접두에 넣지 않는다. 깊이 0의 공백, 백틱, 따옴표에서 멈춘다.
const ORCH_HANDOFF_PREFIX = /\$\(\s*orch paths root\s*\)\/$/

function pathBefore(line: string, at: number): string {
  let depth = 0
  let i = at
  while (i > 0) {
    const ch = line[i - 1]
    if (ch === ")") depth += 1
    else if (ch === "(") {
      if (depth === 0) break
      depth -= 1
    } else if (depth === 0 && /[\s`'"]/.test(ch)) break
    i -= 1
  }
  return line.slice(i, at)
}

function orchRootPrefix(repoRoot: string): string {
  return `${orchDir(repoRoot).replace(/\/+$/, "")}/`
}

function orchHandoffPrefix(prefix: string, repoRoot: string): boolean {
  const slashes = WORK_FOLDER_NAMES.map((name) => `${name}/`)
  if (prefix === "" || slashes.some((slash) => prefix === slash || prefix.endsWith(`/${slash}`)) || ORCH_HANDOFF_PREFIX.test(prefix)) return true
  const root = orchRootPrefix(repoRoot)
  return prefix === root || prefix.endsWith(root)
}

// 접두 추출은 공백에서 멈춘다. 백틱 안 절대 경로에 공백이 있으면 잘린 접두 대신 줄에서 orch 루트 전체를 본다.
function lineHasOrchRoot(line: string, at: number, repoRoot: string): boolean {
  const root = orchRootPrefix(repoRoot)
  return at >= root.length && line.slice(at - root.length, at) === root
}

// `"$(orch paths root)"/` 처럼 명령 치환만 따옴표로 감싸면 접두 추출이 닫는 따옴표에서 멈춘다.
const QUOTED_ORCH_PREFIX = /["']\$\(\s*orch paths root\s*\)["']\/$/

function quotedOrchHandoff(line: string, at: number): boolean {
  return QUOTED_ORCH_PREFIX.test(line.slice(0, at))
}

function legacyHandoffs(repo: Repo, line: string): string[] {
  const found: string[] = []
  for (const match of line.matchAll(HANDOFF_PATH)) {
    const at = match.index
    const prefix = pathBefore(line, at)
    const rest = (match[1] ?? "").replace(/[.,;:]+$/, "")
    const knownRoot = lineHasOrchRoot(line, at, repo.root) || quotedOrchHandoff(line, at) || (prefix !== "" && orchHandoffPrefix(prefix, repo.root))
    if (line[at - 1] === "/" && prefix !== "./" && !knownRoot) continue
    const path = `${prefix}handoff/${rest}`
    const absolute = path.startsWith("~/") ? join(homedir(), path.slice(2)) : path
    const tracked = (isAbsolute(absolute) ? relative(repo.root, absolute) : normalize(absolute)).replace(/\/$/, "")
    if (!repo.files.some((file) => file === tracked || file.startsWith(`${tracked}/`))) found.push(rest)
  }
  return found
}

export const DATA_PATH = new RegExp(`(?:${workFolderNamePattern()}|paths root\\s*\\)["']?)\\/data\\/((?:<[^>\\n]*>|[^\\s\`'"()/<])+)`, "g")
export const CLOUD_LOCAL = new RegExp(`(?:^|[\\s\`'"(])((?:~\\/|\\/Users\\/|${workFolderNamePattern()}\\/)[^\\s\`'")]*)`)
const TEMP_HINT = "임시 폴더라 세션이 끝나거나 재부팅하면 사라진다. 내용을 지시서 본문에 옮기거나 저장소나 orch 폴더에 둔다"
const GROK_HINT = "결제와 잠금 경로의 일에는 Grok 을 고르지 않는다. 그 행의 Codex 나 Claude 후보로 바꾼다(orch routing models)"
const REMOTE_HINT = "Codex worker 는 ssh 가 권한 거부로 막힌다. worker 선택을 claude 로 바꾸고 `이유: 후보 밖: 원격 조회` 를 적는다"
// 공통 지시서의 백틱 안 낱말 가운데 디스크에서 확인할 절대경로와 홈 경로. 자리표시와 변수, glob 이 든 낱말은 뺀다
// 홈 경로나 파일시스템 뿌리로 시작하는 것만 본다. `/v1/runs`, `/orch` 같은 API 주소와 명령 이름을 빼려는 것이다
const FS_ROOTS = ["Users", "home", "root", "opt", "usr", "etc", "var", "private", "Volumes", "Applications", "Library", "System", "srv", "mnt"]
const ABS_WORD = new RegExp(`^(?:~/|/(?:${FS_ROOTS.join("|")})/)[^\\s<>{}$*?\\[\\]]+$`)
// 이 낱말 뒤의 경로는 명령이 새로 만들 출력 파일이라 보지 않는다
const OUTPUT_FLAGS = new Set([">", ">>", "2>", "&>", "--out", "--output", "-o"])
const RESUME_TEMP_HINT = "임시 폴더라 PC 를 다시 켜면 사라진다. 재개 절에는 회신과 측정 결과를 본문에 옮겨 적고 임시 경로를 가리키지 않는다"

// 저장소, 지시서, origin/<base>, config.json 을 읽지 못했다. CLI 는 종료 코드 2 로 바꾼다
export class UsageError extends Error {}

// 발견 하나. kind 는 머리 주석 「검사」 의 종류 이름(겹침, 보드, 전환 같은 것)이고 blocking 이면 종료 코드 1 이다.
// 파일과 줄이 없는 발견(설정을 읽지 못한 경고)은 file 과 line 이 null 이다
export type Finding = { kind: string; blocking: boolean; file: string | null; line: number | null; text: string }
type Draft = Omit<Finding, "blocking">

function draft(file: string, line: number, kind: string, text: string): Draft {
  return { kind, file, line, text }
}

// 발견 한 줄. `<파일>:<줄>: <종류>: <글>` 이고, 파일이 없으면 `<종류>: <글>` 이다
export function renderFinding(finding: Finding): string {
  const head = finding.file === null ? "" : `${finding.file}:${finding.line}: `
  return `${head}${finding.kind}: ${finding.text}`
}

function ticks(line: string): string[] {
  return [...line.matchAll(TICK)].map((m) => m[1])
}

function stripChars(text: string, chars: string): string {
  let start = 0
  let end = text.length
  while (start < end && chars.includes(text[start])) start += 1
  while (end > start && chars.includes(text[end - 1])) end -= 1
  return text.slice(start, end)
}

function removePrefix(text: string, prefix: string): string {
  return text.startsWith(prefix) ? text.slice(prefix.length) : text
}

// 앞의 `./` 를 뗀 경로. 저장소 파일 목록에는 `./` 가 없어 그대로 두면 어느 파일과도 맞지 않는다. 저장소 전체를 뜻하는 `./` 와 `.` 는 모든 파일에 맞는 glob 으로 바꾼다
function plainPath(path: string): string {
  const trimmed = path.trim()
  const rest = trimmed.replace(/^(?:\.\/+)+/, "")
  return trimmed !== "" && (rest === "" || rest === ".") ? "**" : rest
}

// `이름:` 으로 시작하는 줄이면 그 뒤 글. 목록 기호와 굵게는 무시한다. 아니면 null.
function field(line: string, name: string): string | null {
  let stripped = removePrefix(removePrefix(line.trim(), "- "), "* ").trim()
  stripped = stripped.replace(/^\*\*([^*]+?)\*\*/, "$1")
  if (!stripped.startsWith(`${name}:`)) return null
  return stripped.slice(name.length + 1)
}

// glob 마다 만든 정규식을 기억한다. 바꾸는 규칙은 core/fnmatch.ts 가 갖는다
const PATTERNS = new Map<string, RegExp>()

function matchesGlob(name: string, pattern: string): boolean {
  let re = PATTERNS.get(pattern)
  if (!re) {
    re = fnmatchRegExp(pattern)
    PATTERNS.set(pattern, re)
  }
  return re.test(name)
}

// 대괄호는 글자 묶음과 글자 그대로 두 뜻으로 본다. `app/[id]/page.tsx` 처럼 폴더 이름에 대괄호가 든 저장소가 있다
function fnmatch(name: string, pattern: string): boolean {
  return matchesGlob(name, pattern) || (pattern.includes("[") && matchesGlob(name, pattern.replaceAll("[", "[[]")))
}

class Repo {
  root: string
  files: string[]

  constructor(root: string) {
    this.root = root
    const done = git(root, ["ls-files", "-z"])
    if (done.code !== 0) throw new UsageError(`git 저장소가 아니다: ${root}`)
    this.files = done.stdout.split("\0").filter(Boolean)
  }

  expand(pattern: string): Set<string> {
    const p = pattern.replace(/\/+$/, "")
    const hits = new Set(this.files.filter((f) => fnmatch(f, p) || f.startsWith(`${p}/`)))
    return hits.size > 0 ? hits : new Set([p])
  }

  exists(target: string): boolean {
    const p = target.replace(/\/+$/, "")
    // 파일 이름만 적은 것은 어느 폴더에든 있으면 있다고 본다
    if (!p.includes("/")) return this.files.some((f) => f === p || f.endsWith(`/${p}`))
    return existsSync(join(this.root, p)) || this.files.some((f) => f === p || f.startsWith(`${p}/`))
  }

  // 담당 경로에 맞는 파일이 있는가. 상대 경로는 저장소 파일 목록과 디스크에서, 절대경로와 홈 경로는 디스크에서 본다.
  // 자리표시와 변수가 든 것, glob 이 든 절대경로는 풀지 못해 있다고 본다
  owns(pattern: string): boolean {
    const p = pattern.trim().replace(/\/+$/, "")
    if (!p || /[<{$]/.test(p)) return true
    const absolute = p.startsWith("~/") ? join(homedir(), p.slice(2)) : isAbsolute(p) ? p : null
    if (absolute !== null) return /[*?[]/.test(absolute) || existsSync(absolute)
    if (/[*?[]/.test(p)) return this.files.some((f) => fnmatch(f, p))
    // `src` 처럼 빗금 없이 적은 최상위 폴더도 있는 담당이다
    return this.exists(p) || this.topLevel(p)
  }

  // 저장소 최상위 항목(추적 파일의 첫 마디)인가
  topLevel(name: string): boolean {
    return this.files.some((f) => f === name || f.startsWith(`${name}/`))
  }

  hasName(name: string): boolean {
    return git(this.root, ["grep", "-qw", name]).code === 0
  }
}

// 값에서 저장소 상대 경로로 볼 낱말. 명령이면 낱말마다 본다.
function pathWords(value: string): string[] {
  const found: string[] = []
  for (const raw of value.split(/\s+/)) {
    const word = removePrefix(stripChars(raw, `"'(),;`), "./")
    if (!word.includes("/") || /^[/~-]/.test(word) || /[$*?<>{}[\]=]/.test(word)) continue
    if (PATHLIKE.test(word)) found.push(word)
  }
  return found
}

function* strings(node: unknown): Generator<string> {
  if (typeof node === "string") yield node
  else if (Array.isArray(node)) for (const value of node) yield* strings(value)
  else if (typeof node === "object" && node !== null) for (const value of Object.values(node)) yield* strings(value)
}

type Ref = { file: string; no: number; word: string }

// 오버레이는 백틱 값, config.json 은 문자열 값에서 읽는다.
function overlayRefs(repoRoot: string, overlay: string | null): Ref[] {
  const refs: Ref[] = []
  if (overlay && isFile(overlay)) {
    splitLines(readFileSync(overlay, "utf8")).forEach((line, index) => {
      if (field(line, "예외") !== null) return
      for (const tok of ticks(line)) for (const word of pathWords(tok)) refs.push({ file: overlay, no: index + 1, word })
    })
  }
  const config = pathOf("config", repoRoot)
  if (isFile(config)) {
    const text = readFileSync(config, "utf8")
    const lines = splitLines(text)
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (e) {
      throw new UsageError(`${config} 를 JSON 으로 읽지 못했다: ${(e as Error).message}`)
    }
    for (const value of strings(parsed)) {
      for (const word of pathWords(value)) {
        const no = lines.findIndex((line) => line.includes(word)) + 1
        refs.push({ file: config, no, word })
      }
    }
  }
  return refs
}

// origin/<base> 에 없는 오버레이 경로마다 한 줄.
function checkOverlay(repoRoot: string, overlay: string | null, base: string): Draft[] {
  const ref = `origin/${base}`
  const done = git(repoRoot, ["ls-tree", "-r", "--name-only", ref])
  if (done.code !== 0) throw new UsageError(`${ref} 를 읽지 못했다`)
  const files = new Set(splitLines(done.stdout))
  const top = new Set([...files].map((f) => f.split("/", 1)[0]))
  const errors: Draft[] = []
  for (const { file, no, word } of overlayRefs(repoRoot, overlay)) {
    // 다른 저장소나 스킬 쪽 경로일 수 있다. 이 저장소의 경로인지 알 수 없으면 막지 않는다
    if (!top.has(word.split("/", 1)[0])) continue
    const dir = `${word.replace(/\/+$/, "")}/`
    if (files.has(word) || [...files].some((f) => f.startsWith(dir))) continue
    if (git(repoRoot, ["check-ignore", "-q", "--no-index", word]).code === 0) continue
    errors.push(draft(basename(file), no, "오버레이", `\`${word}\` 가 ${ref} 에 없다`))
  }
  return errors
}

function overlap(repo: Repo, a: string, b: string): boolean {
  // 아직 없는 파일은 저장소 목록으로 풀리지 않는다. 폴더로 적은 담당(`docs/adr/`)이 그 아래 새 파일을 덮는지 글자로도 본다
  if (covers(a, b) || covers(b, a)) return true
  const left = repo.expand(a)
  for (const hit of repo.expand(b)) if (left.has(hit)) return true
  return false
}

// 끝의 / 와 /* 와 /** 를 벗긴 폴더 경로
function bareFolder(pattern: string): string {
  return pattern
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/\*\*$/, "")
    .replace(/\/\*$/, "")
}

// 담당에 적은 변경 조각 폴더. 끝의 / 와 /* 와 /** 를 벗기면 changes 로 끝나거나 오버레이의 추가 전용 폴더와 같다.
// 조각 파일(`changes/foo.patch.md`)과 폴더보다 넓은 glob(`skills/orch/**`)은 여기 들지 않는다.
function changesDirClaim(pattern: string, appendOnly: readonly string[] = []): boolean {
  const bare = bareFolder(pattern)
  return /(?:^|\/)changes$/.test(bare) || appendOnly.includes(bare)
}

// glob 도 폴더도 아닌, 파일 하나를 가리키는 담당 경로
function singleFile(repo: Repo, pattern: string): string | null {
  const p = pattern.trim().replace(/^\.\//, "")
  if (repo.files.includes(p)) return p
  if (!p || /[*?[]/.test(p) || p.endsWith("/") || repo.files.some((f) => f.startsWith(`${p}/`))) return null
  return p
}

// 담당 glob 에 드는 고친 파일. 변경 조각은 PR 마다 다른 파일이라 담당에 그 경로를 그대로 적었을 때만 센다
function changedHits(repo: Repo, glob: string, changed: string[], appendOnly: readonly string[]): string[] {
  const named = singleFile(repo, glob)
  return changed.filter((file) => covers(glob, file) && (file === named || !(/(?:^|\/)changes\//.test(file) || appendOnly.some((dir) => file.startsWith(`${dir}/`)))))
}

function readOverlay(path: string | null): { coordinator: string[]; owners: [string, string][]; forbidden: string[]; appendOnly: string[] } {
  const coordinator: string[] = []
  const owners: [string, string][] = []
  const forbidden = [...DEFAULT_FORBIDDEN]
  const appendOnly: string[] = []
  if (!path || !isFile(path)) return { coordinator, owners, forbidden, appendOnly }
  let inSection = false
  for (const line of splitLines(readFileSync(path, "utf8"))) {
    if (line.startsWith("## ")) {
      inSection = line.slice(3).trim() === "spec-lint"
      continue
    }
    if (!inSection) continue
    let rest: string | null
    if ((rest = field(line, "코디네이터 소유")) !== null) {
      coordinator.push(...ticks(rest).map(plainPath))
    } else if ((rest = field(line, "소유")) !== null) {
      // 경로를 쉼표로 여러 개 적으면 경로를 뺀 자리에 쉼표가 남는다
      const owner = stripChars(rest.replace(TICK, ""), ", \t")
      if (owner) for (const glob of ticks(rest)) owners.push([plainPath(glob), owner])
    } else if ((rest = field(line, "금지 문구")) !== null) {
      forbidden.push(...ticks(rest))
    } else if ((rest = field(line, "추가 전용 폴더")) !== null) {
      appendOnly.push(
        ...ticks(rest)
          .map((folder) => bareFolder(plainPath(folder)))
          .filter((folder) => folder),
      )
    }
  }
  return { coordinator, owners, forbidden, appendOnly }
}

// 제목 경고의 본문. 고르는 순서는 lib/board/board.ts 의 specTitle 이 소유한다
const titleHint = (idField: string) =>
  `\`# \` 제목 줄도 ${idField} 도 없다. 보드 항목 제목은 제목 줄, 기존 항목 제목, 업무 연결 줄의 제목, ` + "`## 목표` 첫 문장, id 순으로 고른다. 첫 줄 예: `# 보드 항목이 업무의 목적을 보이게 한다`"

// 지시서 머리에서 보드 항목을 정하는 세 줄. 붙일 항목을 찾지 못하면 이 가운데 하나가 있어야 띄운다(launch-worker 의 --lint-ack 으로 넘기지 못한다)
const BOARD_HEADS = "`보드 항목 id: <id>`, `보드 항목: 새로`, `보드 항목 없음: <이유>`"

// 머리 주석의 「보드」. 고치는 방법을 함께 적는다
const BOARD_HINT = "`보드 항목 id:` 뒤에 설명이 붙었다. id 만 적고 설명은 다른 줄로 옮긴다(그대로면 id 는 첫 토큰으로 읽고, 보드에 없으면 항목을 만들지 않는다)"

// 머리 주석의 「완료」. 완료 기준 절에서 PR 이 둘 이상인 근거를 찾는다
const PR_NUMBER = /\bPR\s*#?(\d+)/gi
const PR_RANGE = /\bPR\s*#?\d+\s*[~\-–]\s*(?:PR\s*)?#?\d+/i
const PR_COUNT = /\bPR\s*(?:[2-9]|\d{2,}|두|세|네|여러)\s*(?:개|건)/i
const DONE_HINT =
  "완료 기준에 PR 이 둘 이상 보인다. 지시서 하나의 완료 기준은 PR 하나의 MERGED 다. " +
  "이 지시서는 PR1 만 맡는다고 적고, 뒤 PR 은 코디네이터가 앞 PR 이 머지된 뒤 새 지시서로 띄운다. 뒤 PR 목록은 참고 절에만 둔다"
const NO_PR_DONE_HINT = "PR 을 열지 않는 지시서는 완료 기준에 `worker_done` 첫 줄을 `완료:`로 쓴다고 적는다"
// PR 을 여는 work 지시서에 필요한 허락. ci-rerun, pr-comment 는 그 작업이 쓸 때만 더한다
const PR_FLOW_PERMISSIONS = ["push", "pr-create", "review-comment"] as const
// 「PR 을 연다」, 「PR 을 하나 열고」, 「PR 을 연 뒤」, 「PR 을 Ready 로 열고」. 「PR 을 열지 않는다」, 「열 필요가 없다」, 「열 수 없다」 는 빠진다
const OPENS_PR = /(?<![A-Za-z])PR(?:\s*(?:을|를))?(?:\s*하나(?:를|을)?)?(?:\s*[\w가-힣]+(?:\s+[\w가-힣]+)?\s*(?:으로|로)(?=\s))?\s*(?:열(?!지|\s*(?:필요|일|수\s*없))|엽니다|연(?:다|다고|\s*뒤))/
// 완료 기준이 PR 을 결과물로 적은 꼴. 「PR 하나에 고침과 테스트가 있다」, 「PR 이 머지됐다」, 「PR 이 MERGED 다」, 「PR 이 열리고 CI 가 통과했다」.
// 「리뷰 PR」 은 남의 PR 이라 빼고, 맞은 곳부터 그 문장 끝까지에 「없」, 「않」, 「아니」 가 있으면 PR 을 열지 않는 꼴로 본다(「PR 이 머지되지 않았음을 확인한다」)
const PR_RESULT = /(?<![A-Za-z])(?<!리뷰\s*)PR\s*(?:하나\s*(?:에|가|로|만)|(?:이|가)\s+(?:MERGED|머지|병합|[^.\n]*?CI\s*(?:가|를|이)?\s*통과))/

function opensPrText(text: string): boolean {
  if (OPENS_PR.test(text)) return true
  const found = PR_RESULT.exec(text)
  if (found === null) return false
  const sentence = text.slice(found.index).split(/[.\n]/)[0]
  return !/없|않|아니/.test(sentence)
}

const PR_DECISION_HINT =
  "허락 줄에서 PR 을 여는지 읽지 못했다. `PR 생성(base main)은 사용자가 허락했다` 나 `PR 은 열지 않는다` 를 적는다. " +
  "둘 다 없으면 완료 판정이 준비됨 status 를 기다려 PR 없는 worker_done 을 DONE-SUSPECT 로 알린다"

// 완료 기준(코드 블록 밖)의 줄. `## 완료 기준` 절 안의 줄과 `완료 기준:` 한 줄의 뒤쪽이다. no 는 1부터 센다
function completionLines(lines: string[]): { no: number; text: string }[] {
  const found: { no: number; text: string }[] = []
  let level = 0
  outsideFences(lines).forEach((line, index) => {
    const heading = /^\s*(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading) {
      if (level && heading[1].length <= level) level = 0
      if (/^완료 기준(?:\s|$)/.test(heading[2])) level = heading[1].length
      return
    }
    const rest = field(line, "완료 기준")
    if (rest !== null) found.push({ no: index + 1, text: rest })
    else if (level > 0) found.push({ no: index + 1, text: line })
  })
  return found
}

// 완료 기준(코드 블록 밖)이 이 지시서가 PR 을 연다고 적었는지. `완료 기준:` 한 줄도 본다
function completionOpensPr(lines: string[]): boolean {
  return completionLines(lines).some(({ text }) => opensPrText(text))
}

// 머리 주석의 「완료 시점」. 완료 기준이 PR 을 여는 데서 끝나고 머지 확인도, 사람이 머지한다는 표시도 없으면 PR 을 연다고 적은 줄 번호
const MERGED_DONE = /MERGED|머지(?:되|된|될|까지|\s*확인|를\s*확인|한\s*뒤|한\s*것)/i
const OPEN_PR_DONE_HINT =
  "완료 기준이 PR 을 여는 데서 끝나고 머지 확인도, 사람이 머지한다는 표시도 없다. " +
  "dispatch 머리말은 CI 나 리뷰를 기다리면 바로 worker_done 을 보내라 하고 공통 지시서는 MERGED 를 확인한 뒤 보내라 해서 worker 가 완료 시점을 헷갈린다. " +
  "사람이 머지하면 `merge.by: human`(줄 형식은 `머지는 사람이 한다`)을 적고, 아니면 완료 기준에 MERGED 확인을 적는다"

function openPrDoneProblem(spec: Spec): number | null {
  const rows = completionLines(spec.lines)
  const opens = rows.find(({ text }) => opensPrText(text))
  if (!opens || rows.some(({ text }) => MERGED_DONE.test(text))) return null
  try {
    if (assignsMergeToHuman(spec.text)) return null
  } catch {
    // 프론트매터를 읽지 못한 지시서는 「전환」 과 진단이 알린다
    return null
  }
  return opens.no
}

// 프론트매터 work 가 구현 단계를 맡는지. 완료 기준 문장과 함께 PR 흐름 허락을 요구하는 조건이다
function implementationWork(spec: Spec): boolean {
  return spec.document.format === "frontmatter" && spec.document.meta.kind === "work" && (featureStagesOf(spec.text) ?? []).some((stage) => stage.name === "implementation")
}

// 머리 주석의 「허락」. 검사 대상 프론트매터 work 만. 빠진 값과 permissions 줄을 돌려준다
function missingPrPermissions(spec: Spec): { line: number; missing: string[]; why: string } | null {
  const { document } = spec
  if (document.format !== "frontmatter" || document.meta.kind !== "work") return null
  const completion = completionOpensPr(spec.lines)
  const implementation = implementationWork(spec)
  if (!completion && !implementation) return null
  const granted = document.meta.permissions
  const missing = PR_FLOW_PERMISSIONS.filter((name) => !granted.includes(name))
  if (missing.length === 0) return null
  const why = completion && implementation ? "완료 기준이 PR 을 연다고 적었고 구현 단계인데" : completion ? "완료 기준이 PR 을 연다고 적었는데" : "구현 단계인데"
  return { line: document.line(["permissions"]), missing: [...missing], why }
}

// PR 을 열지 않는 지시서(core/completion.ts 의 prDecisionOf 가 'no-pr')인데 완료 기준에 `완료:` 첫 줄 규칙이 없으면 그 허락 줄 번호.
// 완료 기준이 PR 을 연다고 적거나 구현 단계면 PR 없는 일이 아니므로 경고하지 않는다
function noPrDoneProblem(spec: Spec): number | null {
  const { text, lines, document } = spec
  if (document.format === "frontmatter" && document.meta.kind === "review") return null
  if (completionOpensPr(lines) || implementationWork(spec)) return null
  const decided = prDecisionOf(text)
  if (decided.decision !== "no-pr" || decided.line === null) return null
  const visible = outsideFences(lines)
  let completionLevel = 0
  let hasMarker = false
  visible.forEach((line) => {
    const heading = /^\s*(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading) {
      if (completionLevel && heading[1].length <= completionLevel) completionLevel = 0
      if (/^완료 기준(?:\s|$)/.test(heading[2])) completionLevel = heading[1].length
    }
    if (completionLevel && /`?worker_done`?\s+첫 줄.*완료\s*:`?/i.test(line)) hasMarker = true
  })
  return hasMarker ? null : decided.line
}

// 허락 줄이 있는데 PR 을 여는지도 열지 않는지도 읽히지 않으면 그 줄 번호. 리뷰 지시서는 PR 을 열지 않는 것이 정해져 있어 보지 않는다
function prDecisionProblem(text: string): number | null {
  if (reviewPrOfSpec(text) !== null) return null
  const decided = prDecisionOf(text)
  return decided.decision === "unknown" ? decided.line : null
}

// 이 줄까지 읽은 뒤 title 절의 제목 단계. 0 이면 절 밖이다. 절은 같은 단계나 위 단계의 제목에서만 끝난다.
// `# ` 은 지시서 전체의 제목이라 첫 `## ` 에서 끝낸다. `# 재개 …` 라는 제목 때문에 본문 전체를 재개 절로 읽지 않으려는 것이다
function sectionDepth(current: number, line: string, title: RegExp): number {
  const depth = headingDepth(line)
  if (depth === 0 || (current > 1 && depth > current)) return current
  return title.test(line) ? depth : 0
}

function doneProblem(lines: string[]): { no: number; found: string } | null {
  let section = 0
  const numbers = new Map<string, number>()
  let first = 0
  let loose: string | null = null
  const scan = (text: string, no: number) => {
    for (const m of text.matchAll(PR_NUMBER)) {
      if (!numbers.has(m[1])) numbers.set(m[1], no)
      first ||= no
    }
    const hit = PR_RANGE.exec(text) ?? PR_COUNT.exec(text)
    if (hit && loose === null) {
      loose = hit[0]
      first ||= no
    }
  }
  outsideFences(lines).forEach((line, index) => {
    const no = index + 1
    section = sectionDepth(section, line, /^#{1,6}\s*완료 기준/)
    if (section > 0 && headingDepth(line) === 0) scan(line, no)
    const rest = field(line, "완료 기준")
    if (rest !== null) scan(rest, no)
  })
  if (numbers.size < 2 && loose === null) return null
  const found = loose ?? [...numbers.keys()].map((n) => `PR${n}`).join(", ")
  return { no: first, found }
}

// 담당의 절대경로와 홈 경로가 이 저장소 안이면 저장소 상대 경로로 바꾼다. 그대로 두면 상대 경로로 적은 같은 파일과 겹치지 않는다고 본다
function ownedPath(repoRoot: string, path: string): string {
  const plain = plainPath(path)
  const absolute = plain.startsWith("~/") ? join(homedir(), plain.slice(2)) : plain
  if (!isAbsolute(absolute)) return plain
  const rel = relative(resolve(repoRoot), absolute)
  if (rel === "") return "**"
  if (rel === ".." || rel.startsWith("../")) return plain
  return absolute.endsWith("/") ? `${rel}/` : rel
}

type Spec = { key: string; path: string; name: string; stem: string; owned: [string, number][]; lines: string[]; text: string; document: FrontmatterRead }

function readSpec(repoRoot: string, path: string): Spec {
  const text = readFileSync(path, "utf8")
  const document = readSpecFrontmatter(text)
  const lines = document.format === "frontmatter" ? [...Array<string>(document.bodyLine - 1).fill(""), ...document.body.split(/\r?\n/)] : splitLines(text)
  const owned = ownedPaths(lines, document).map(([glob, no]): [string, number] => [ownedPath(repoRoot, glob), no])
  const name = basename(path)
  return { key: realPath(path), path: normalize(path), name, stem: basename(path, extname(path)), owned, lines, text, document }
}

// 머리 주석의 「공통 참조」. 제목 아래 첫 `## ` 절 전까지만 본다. 배경 절에서 상대 경로를 예로 든 것은 지시가 아니다
function commonRefWarnings(spec: Spec): Draft[] {
  const head = outsideFences(spec.lines)
  const end = head.findIndex((line, index) => index > 0 && /^##\s/.test(line))
  const common = join(dirname(spec.path), COMMON)
  const example = existsSync(common) ? common : `$(orch paths root)/specs/${COMMON} 의 절대 경로`
  if (spec.document.format === "frontmatter") {
    const { common } = spec.document.meta
    if (isAbsolute(common) || common.startsWith("~/")) return []
    return [draft(spec.name, spec.document.line(["common"]), "공통 참조", `\`${common}\` 는 상대 경로라 워크트리에서 열지 못할 수 있다. 절대 경로를 적는다(예: ${example})`)]
  }
  const found: Draft[] = []
  head.slice(0, end < 0 ? head.length : end).forEach((line, index) => {
    for (const m of line.matchAll(COMMON_REF)) {
      if (m[1].startsWith("/") || m[1].startsWith("~/")) continue
      found.push(draft(spec.name, index + 1, "공통 참조", `\`${m[1]}\` 는 상대 경로라 워크트리의 worker 가 열지 못한다(.orch/ 는 git 이 무시해 워크트리에 없다). 절대 경로로 적는다(예: ${example})`))
    }
  })
  return found
}

// 머리 주석의 「인계」 가운데 정리한 공통 지시서 파일 몫. 코드 블록 밖에서 옛 handoff/ 자리를 적은 줄마다 하나씩 낸다
function commonHandoff(repo: Repo, common: string, text: string, fromWorkers: string): Draft[] {
  const found: Draft[] = []
  for (const [index, line] of outsideFences(splitLines(text)).entries()) {
    if (legacyHandoffs(repo, line).length === 0) continue
    found.push(
      draft(
        common,
        index + 1,
        "인계",
        `공통 지시서가 옛 \`handoff/\` 자리를 가리킨다. 아무도 읽지 않아 worker 가 그대로 둔 파일이 코디네이터에게 닿지 않는다. ` + `worker 가 돌려줄 파일의 자리를 \`${fromWorkers}/\` 로 고친다`,
      ),
    )
  }
  return found
}

// 머리 주석의 「공통」. 공통 지시서 파일마다 한 번 본다. 정리한 파일의 옛 인계 자리만 막을 발견이라 errors 로 낸다
function commonFindings(specs: string[], repo: Repo): { errors: Draft[]; warnings: Draft[] } {
  const errors: Draft[] = []
  const warnings: Draft[] = []
  for (const common of new Set(specs.map((spec) => commonRefOf(spec, repo.root)))) {
    const text = isFile(common) ? readFileSync(common, "utf8") : null
    if (text !== null) warnings.push(...commonPaths(common, text))
    if (text !== null && isOwn(text)) {
      errors.push(...commonHandoff(repo, common, text, join(orchDir(repo.root), "from-workers")))
      const issues = nameIssues(text)
      for (const issue of [...issues.errors, ...issues.warnings]) warnings.push(draft(common, issue.no, "공통", issue.message))
      if (issues.errors.length) continue
    }
    const done = readCommonDocument(repo.root, { file: common })
    const rest = done.missing.length ? missingText(done.missing) : done.errors
    for (const message of rest) warnings.push(draft(common, 1, "공통", message))
  }
  return { errors, warnings }
}

// 백틱 한 덩이에서 디스크에 없는 절대경로와 홈 경로. 명령이면 낱말마다 본다.
// 출력 파일(`>`, `--out` 뒤), 자리표시, 변수, glob, 임시 폴더 아래 경로는 보지 않고 줄 번호와 앵커는 뗀다
function missingDiskWords(tok: string): string[] {
  const found: string[] = []
  const words = tok.split(/\s+/)
  words.forEach((raw, at) => {
    if (at > 0 && OUTPUT_FLAGS.has(words[at - 1])) return
    if (/^(?:\d?>>?|&>)\S/.test(raw)) return
    // 줄 번호(`:12`, `:12-20`, `:12:3`)와 앵커(`#L3`)를 뗀다
    const word = stripChars(raw, `"'(),;:`)
      .replace(/[.。]+$/, "")
      .replace(/#.*$/, "")
      .replace(/(?::\d+(?:[-:]\d+)?)+$/, "")
    if (!ABS_WORD.test(word) || new RegExp(TEMP_PATH.source).test(word)) return
    const abs = word.startsWith("~/") ? join(homedir(), word.slice(2)) : word
    if (!existsSync(abs)) found.push(word)
  })
  return found
}

// 머리 주석의 「경로」 가운데 공통 지시서 몫. 백틱 안의 절대경로와 홈 경로가 디스크에 없으면 한 줄씩 낸다
function commonPaths(common: string, text: string): Draft[] {
  const found: Draft[] = []
  for (const [index, line] of outsideFences(splitLines(text)).entries()) {
    // 4칸 이상 들여쓴 줄은 들여쓴 코드 블록이다. 예시라 보지 않는다
    if (/^(?: {4}|\t)/.test(line)) continue
    for (const tok of ticks(line)) {
      for (const word of missingDiskWords(tok)) {
        found.push(draft(common, index + 1, "경로", `\`${word}\` 가 없다. 공통 지시서의 명령이 없는 파일을 가리키면 worker 마다 같은 실패를 되풀이한다`))
      }
    }
  }
  return found
}

// 개별 지시서 본문 줄의 「경로」 경고. 확장자 있는 상대 경로는 저장소에서, 절대경로와 홈 경로는 디스크에서,
// `/` 로 끝나는 상대 폴더는 첫 마디가 저장소 최상위 항목일 때 저장소에서 본다. 같은 줄에 「새로 만든다」 가 있으면 보지 않는다
function bodyPathWarnings(repo: Repo, line: string): string[] {
  if (NEW_PATH_MARK.test(line)) return []
  const found: string[] = []
  for (const raw of ticks(line)) {
    const tok = raw.trim()
    if (CALL.test(tok)) continue
    if (PATHLIKE.test(tok)) {
      if (!/[*<{]/.test(tok) && !repo.exists(tok)) found.push(`\`${tok}\` 가 저장소에 없다(새 파일이면 무시)`)
      continue
    }
    if (FOLDER_LIKE.test(tok) && (INPUT_FOLDER.test(tok) || repo.topLevel(tok.slice(0, tok.indexOf("/")))) && !repo.exists(tok)) {
      found.push(`폴더 \`${tok}\` 가 저장소에 없다(새로 만들 폴더면 같은 줄에 새로 만든다고 적는다)`)
      continue
    }
    // worker 반환 자리와 옛 인계 자리는 「인계」 가 본다. 띄우기 전에는 없는 것이 정상이다
    if (/(?<![\w-])from-workers\//.test(tok) || legacyHandoffs(repo, tok).length > 0) continue
    for (const word of missingDiskWords(tok)) found.push(`\`${word}\` 가 디스크에 없다(새로 만들 경로면 같은 줄에 새로 만든다고 적는다)`)
  }
  return found
}

// 머리 주석의 「경로」 가운데 함께 복사할 자료 몫. 새 워크트리에는 저장소가 추적하는 파일만 있다
function besidePaths(spec: Spec, repo: Repo): Draft[] {
  const tracked = new Set(repo.files)
  const inWorktree = (rel: string) => tracked.has(rel) || repo.files.some((file) => file.startsWith(`${rel.replace(/\/+$/, "")}/`))
  return besideWarnings(spec.path, repo.root, inWorktree).map(({ line, text }) => draft(spec.name, line, "경로", text))
}

export type Recommend = (repo: string, row: string) => Worker[]

export function liveRecommend(): Recommend {
  const snapshot = readRoutingSnapshot()
  return (_, row) => snapshotTop(snapshot?.rows.find((entry) => entry.id === row))
}

export function fixedRecommend(top: Worker[] | Worker | null): Recommend {
  return () => (Array.isArray(top) ? top : top ? [top] : [])
}

function recommendWarnings(spec: Spec, repo: string, recommend: Recommend): Draft[] {
  const [selection] = selectionsOf(spec.text)
  if (!selection?.row || !selection.agent || !selection.model) return []
  const row = selection.row
  if (routingPin(repo, row)) return []
  const tops = recommend(repo, row)
  if (!tops.length || tops.some((worker) => sameCandidate(selection, worker))) return []
  const current = computedDefault(repo, row)
  const allowed = [...rowWorkers(MODEL_TABLE, row), ...(current ? [current] : [])]
  const suggested = tops.filter((top) => allowed.some((worker) => sameCandidate(worker, top)))
  if (!suggested.length) return []
  const names = suggested.map((worker) => `\`${workerName(worker)}\``).join(", ")
  const chosen = { ...selection, model: canonicalModel(selection.model), effort: canonicalEffort(selection.effort) }
  return [
    draft(
      spec.name,
      selection.no,
      "추천",
      `행 ${row} 의 ${suggested.length > 1 ? "공동 1등" : "1등"}은 ${names} (orch routing recommend --row ${row}). 고른 \`${workerName(chosen)}\` 로 띄우려면 worker 선택의 이유 칸에 선택한 이유를 적는다`,
    ),
  ]
}

// 머리 주석의 「선택」. 줄이 없으면 1번 줄에 낸다
function selectionErrors(spec: Spec, repo: string): Draft[] {
  const { document } = spec
  const line = document.format === "frontmatter" ? document.line(["worker"]) : 1
  const format = document.format === "frontmatter" ? "프론트매터의 worker" : SELECTION_FORMAT
  return selectionVerdict(spec.text, repo).map((error) => draft(spec.name, line, "선택", `${error}. 형식: ${format}`))
}

// 머리 주석의 「루프」. 첫 줄 꼴과 스펙 확인 줄 규칙은 지시서 틀(templates/spec-work.md)의 loop 칸 안내와 plan 의 check_feature.ts 를 따른다
const LOOP_FORMAT = "`루프를 쓴다(스펙: <경로>)`, `루프를 쓴다(스펙: 새로 쓴다)`, `루프 없이: <이유>`"
const LOOP_NONE = /^루프 없이\s*:(.*)$/
const LOOP_NEW = "새로 쓴다"

// 상대경로 스펙을 읽을 곳. 기본은 origin/<base> 이고, launch-worker 가 worker 가 실제로 일할 곳을 준다
// 스펙 경로를 읽는다. 절대경로(`~/` 는 홈)는 디스크에서, 상대경로는 source 에서 읽는다. 못 읽으면 이유
function readLoopSpec(repoRoot: string, source: LoopSource, target: string): { text: string } | { why: string } {
  const abs = target.startsWith("~/") ? join(homedir(), target.slice(2)) : target
  const disk = (file: string, shown: string) => (isFile(file) ? { text: readFileSync(file, "utf8") } : { why: `스펙 \`${shown}\` 을 파일로 읽지 못했다` })
  if (isAbsolute(abs)) return disk(abs, target)
  const rel = removePrefix(target, "./")
  if ("root" in source) return disk(join(source.root, rel), target)
  const { ref } = source
  if (git(repoRoot, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]).code !== 0) {
    return { why: `${ref} 가 없어 상대경로 스펙 \`${target}\` 을 읽지 못했다. 기준 브랜치를 --base 로 주거나 스펙을 절대경로로 적는다` }
  }
  const kind = git(repoRoot, ["cat-file", "-t", `${ref}:${rel}`])
  if (kind.code !== 0) return { why: `스펙 \`${target}\` 이 ${ref} 에 없다. 상대경로는 기준 브랜치에 커밋된 스펙만 받는다. 커밋하지 않은 스펙은 절대경로로 적는다` }
  if (kind.stdout.trim() !== "blob") return { why: `스펙 \`${target}\` 이 ${ref} 에서 파일이 아니다` }
  return { text: git(repoRoot, ["show", `${ref}:${rel}`]).stdout }
}

const PREMEASURE = /^\s*(?:[-*+]\s+)?PR\s+([1-9]\d*)\s+시작 전 실측(?:\s*\(\d{4}-\d{2}-\d{2}\))?\s*:\s*\S/
const PREMEASURE_RESULT = /^\s*(?:[-*+]\s+)?PR\s+([1-9]\d*)\s+시작 전 실측 결과\s*:[ \t]*[^\s<{]/

// 계획 문서의 변경 파일 가운데 예상 경로 밖의 것. 띄울 때의 「계획 경로」 경고와 --plan 대조가 같이 쓴다
function outsideOwned(doc: string, owned: [string, number][]): string[] {
  return changeFiles(doc).filter((path) => !owned.some(([glob]) => covers(glob, path)))
}

// 예상 경로 밖 파일은 함께 도는 작업의 실제 변경과 대조한다. 읽지 못한 작업은 빈 변경으로 보지 않는다.
function planPeers(repo: string, spec: Spec): Map<string, string[] | null> | null {
  const live = allLiveSpecPaths()
  if (live === null) return null
  const launches = allLaunches(repo)
  const sources = new Set(launches.flatMap((launch) => (launch.spec ? [realPath(launch.spec)] : [])))
  const ownSources = new Set(launches.flatMap((launch) => (launch.spec && spec.key.startsWith(`${realPath(launch.worktree)}/`) ? [realPath(launch.spec)] : [])))
  const folders = new Set([dirname(spec.key), realPath(pathOf("specs", repo))])
  const base = defaultBase(repo) ?? "main"
  const errors: Draft[] = []
  const clouds = cloudSpecs(repo, [spec.path, ...ownSources], errors)
  if (errors.length) return null
  const changes = new Map<string, string[] | null>()
  for (const file of live) {
    if (file === spec.key || ownSources.has(file) || basename(file) === "spec-common.md" || clouds.has(file)) continue
    if (!sources.has(file) && !folders.has(dirname(file))) continue
    const other = isFile(file) ? readSpec(repo, file) : null
    if (other && readsPr(other)) continue
    const prBase = other?.document.format === "frontmatter" ? other.document.meta.pr_base : undefined
    changes.set(file, other ? launchedChanges(repo, file, prBase, base) : null)
  }
  const headOf = cloudHeads(repo)
  for (const [file, cloud] of clouds) {
    const files = cloudChanges(repo, cloud, base, headOf)
    if (files !== "merged") changes.set(file, files)
  }
  return changes
}

// worker 가 계획 검사를 통과한 뒤 구현하기 전에 부른다
function checkPlanPaths(repo: string, specPath: string, plan: string): number {
  const spec = readSpec(repo, specPath)
  // 프론트매터가 틀리면 담당 경로를 읽지 못한 것이지 없는 것이 아니다
  if (spec.document.format === "invalid") {
    process.stderr.write(`spec-lint: 지시서를 읽지 못해 대조하지 못했다\n${specDiagnostics(spec.document, specPath).join("\n")}\n`)
    return 2
  }
  if (spec.owned.length === 0) {
    process.stdout.write("PLAN-PATHS-OK 지시서에 예상 경로가 없어 대조하지 않았다\n")
    return 0
  }
  const source: LoopSource = { root: repo }
  const docs = phasePaths(repo, source, resolve(plan)).map((phase) => ({ phase, doc: readDispatchDocument(repo, source, phase) ?? "" }))
  const unread = docs.flatMap(({ phase, doc }) => changeRows(doc).unread.map((row) => `PLAN-PATHS-UNREAD (${basename(phase)}) 첫 칸에서 경로 하나를 읽지 못했다: ${row}\n`))
  process.stdout.write(unread.join(""))
  if (unread.length === 0 && !docs.some(({ doc }) => changeFiles(doc).length > 0)) {
    process.stderr.write(`spec-lint: ${plan} 의 phase 문서에서 변경 파일 표를 읽지 못해 대조하지 못했다\n`)
    return 2
  }
  const extra = new Map<string, string>()
  for (const { phase, doc } of docs) for (const path of outsideOwned(doc, spec.owned)) if (!extra.has(path)) extra.set(path, basename(phase))
  let blocked = false
  if (extra.size > 0) {
    let peers: Map<string, string[] | null> | null = null
    try {
      peers = planPeers(mainCheckout(repo), spec)
    } catch (error) {
      process.stderr.write(`spec-lint: 도는 작업의 변경을 읽지 못했다: ${(error as Error).message}\n`)
    }
    const changes = [...(peers ?? [])]
    const unknown = changes.flatMap(([file, files]) => (files === null ? [basename(file)] : []))
    for (const [path, phase] of extra) {
      const pattern = ownedPath(repo, path)
      const hits = changes.flatMap(([file, files]) => (files?.some((changed) => covers(pattern, changed)) ? [basename(file)] : []))
      const mark = `\`${path}\` (${phase})`
      const why = [
        hits.length > 0 ? `도는 작업과 겹친다(${hits.join(", ")})` : "",
        peers === null ? "도는 작업 목록을 읽지 못했다" : unknown.length > 0 ? `도는 작업의 변경을 읽지 못했다(${unknown.join(", ")})` : "",
      ].filter(Boolean)
      if (why.length > 0) {
        blocked = true
        process.stdout.write(`PLAN-PATHS-MISSING ${mark} ${why.join(". ")}\n`)
      } else process.stdout.write(`PLAN-PATHS-EXTRA ${mark} 예상 경로 밖이다. 파일과 이유를 PR 본문에 적는다\n`)
    }
  }
  if (blocked) return 1
  if (unread.length > 0) return 2
  process.stdout.write("PLAN-PATHS-OK\n")
  return 0
}

function dispatchDocumentWarnings(spec: Spec, repo: Repo, source: LoopSource): Draft[] {
  if (spec.document.format === "frontmatter" && spec.document.meta.kind !== "work") return []
  if (reviewPrOfSpec(spec.text) !== null || interimOf(spec.text) !== null) return []
  const body = spec.document.format === "frontmatter" ? spec.document.body : spec.text
  const offset = spec.document.format === "frontmatter" ? spec.document.bodyLine - 1 : 0
  const { plans, designs } = dispatchReferences(body, offset)

  const warnings: Draft[] = []
  const seenPhases = new Set<string>()
  for (const [target, line] of plans) {
    for (const phase of phasePaths(repo.root, source, target)) {
      if (seenPhases.has(phase)) continue
      seenPhases.add(phase)
      const doc = readDispatchDocument(repo.root, source, phase)
      if (doc === null) continue
      for (const path of outsideOwned(doc, spec.owned)) {
        warnings.push(draft(spec.name, line, "계획 경로", `\`${phase}\` 의 변경 파일 \`${path}\` 가 예상 경로 밖에 있다. 구현 전에 \`orch spec lint --plan\` 으로 겹침을 확인한다`))
      }
    }
  }

  const implementation = featureStagesOf(spec.text)?.find((stage) => stage.name === "implementation")
  const feature = featureSpecOf(spec.text)
  if (!designs.size && implementation && feature && feature !== LOOP_NEW) designs.set(join(dirname(feature), "design.md"), featureStageLine(spec.text)?.line ?? 1)
  const pr = prRowOf(spec.text) ?? branchRowNumber(branchesOf(spec.text)[0]) ?? implementation?.part
  const background = sections(body).get("배경") ?? ""
  const results = new Set(splitLines(background).flatMap((line) => PREMEASURE_RESULT.exec(line)?.[1] ?? []))
  for (const [path, line] of designs) {
    const doc = readDispatchDocument(repo.root, source, path)
    if (doc === null) continue
    const required = new Set(outsideFences(splitLines(doc)).flatMap((line) => PREMEASURE.exec(line)?.[1] ?? []))
    for (const number of required) {
      if ((pr === undefined ? required.size === 1 : Number(number) === pr) && !results.has(number)) {
        warnings.push(draft(spec.name, line, "시작 전 실측", `\`${path}\` 의 PR ${number} 시작 전 실측 결과가 배경 절에 없다. \`PR ${number} 시작 전 실측 결과: <측정한 값과 결론>\` 을 붙인다`))
      }
    }
  }
  return warnings
}

const GOAL_FIELDS = ["지금 값과 맞출 값", "재는 명령", "그대로 있어야 하는 동작이나 조건", "멈출 때의 시간 한도나 시도 횟수"]
const GOAL_HEADING = /^##\s+목표와 채점\s*$/
const MEASURABLE_QUANTITY =
  /(?<!\p{L})(?:(?:(?:실행|응답|지연|처리|빌드|검색)\s*)?(?:속도|시간)|처리량|용량|크기|횟수|사용량|CPU\s*사용(?:량|률)?|비용|비율|정확도|정확률|오류율)(?=(?:을|를|이|가|은|는|의|에|도)?(?:[^\p{L}]|$))|\b(?:latency|runtime|throughput|capacity|costs?|accuracy)\b/iu
const IMPROVEMENT =
  /(?:개선|최적화|향상|높(?:인다|이도록)|올(?:린다|리도록)|줄(?:인다|이도록)|낮(?:춘다|추도록)|단축|절감|감축|늘(?:린다|리도록)|빠르게)|\b(?:improve|reduce|increase|decrease|lower|optimi[sz]e)\b/iu
const DURATION_IMPROVEMENT = /(?:느린|오래\s*걸리는).*(?:빠르게|\d+(?:\.\d+)?\s*(?:ms|초|분|시간)\s*(?:이내|안)에\s*(?:끝|마치|완료))/iu

function describesMeasurableImprovement(line: string): boolean {
  // 같은 문장에 지표와 개선 동작이 모두 있어야 한다. 숫자에 붙은 소수점은 문장을 가르지 않는다.
  return line
    .replaceAll("**", "")
    .replace(/`[^`]*`/g, "")
    .split(/[.!?。！？](?=\s|$)/)
    .some((sentence) => (MEASURABLE_QUANTITY.test(sentence) && IMPROVEMENT.test(sentence)) || DURATION_IMPROVEMENT.test(sentence))
}

function measurableGoalWarning(spec: Spec): Draft[] {
  const { document } = spec
  // 비교 리뷰는 PR 번호를 숨기려고 kind: work 와 review 행을 쓴다.
  if (document.format !== "frontmatter" || document.meta.kind !== "work" || document.meta.worker.row === "review") return []

  const lines = outsideFences(splitLines(document.body))
    .join("\n")
    .replace(/<!--[\s\S]*?(?:-->|$)/g, (comment) => comment.replace(/[^\n]/g, ""))
    .split("\n")
  const goalAt = lines.findIndex((line) => GOAL_HEADING.test(line))
  const lineNo = (index: number) => index + document.bodyLine
  if (goalAt < 0) {
    const titleAt = lines.findIndex((line) => /^#\s+\S/.test(line))
    const taskAt = lines.findIndex((line) => /^##\s+할 일(?:\s.*)?$/.test(line))
    const taskEnd = lines.findIndex((line, index) => index > taskAt && [1, 2].includes(headingDepth(line)))
    const taskLines = taskAt < 0 ? [] : lines.slice(taskAt + 1, taskEnd < 0 ? undefined : taskEnd)
    const taskMatch = taskLines.findIndex(describesMeasurableImprovement)
    const at = titleAt >= 0 && describesMeasurableImprovement(lines[titleAt]) ? titleAt : taskMatch >= 0 ? taskAt + 1 + taskMatch : -1
    if (at < 0) return []
    return [draft(spec.name, lineNo(at), "목표와 채점", "측정할 개선 목표가 보인다. `## 목표와 채점` 절에 지금 값과 목표, 재는 명령, 유지할 조건, 멈출 기준을 적는다")]
  }

  const end = lines.findIndex((line, index) => index > goalAt && [1, 2].includes(headingDepth(line)))
  const values = new Map<string, string>()
  let index = 0
  for (const line of lines.slice(goalAt + 1, end < 0 ? undefined : end)) {
    const item = /^(?:[-*+]|\d+[.)])(?:[ \t]+(.*))?$/.exec(line.trimEnd())
    if (!item) continue
    const value = (item[1] ?? "")
      .replace(/^\[[ xX]\](?:\s+|$)/, "")
      .replaceAll("**", "")
      .trim()
    const named = GOAL_FIELDS.find((field) => value.startsWith(`${field}:`))
    const field = named ?? GOAL_FIELDS[index]
    if (field === undefined) continue
    // 작업 틀의 목록은 이름 없이 네 칸을 순서대로 채운다. 이름을 쓴 칸은 적은 자리에서 찾는다.
    index = Math.max(index, GOAL_FIELDS.indexOf(field) + 1)
    values.set(field, named ? value.slice(named.length + 1).trim() : value)
  }
  const missing = GOAL_FIELDS.filter((field) => {
    const value = values.get(field)
    return !value || /^\{\{.*\}\}$/.test(value)
  })
  return missing.length === 0 ? [] : [draft(spec.name, lineNo(goalAt), "목표와 채점", `비어 있는 칸을 채운다: ${missing.join(", ")}`)]
}

function loopErrors(spec: Spec, repoRoot: string, source: LoopSource): Draft[] {
  const { text, document } = spec
  if (reviewPrOfSpec(text) !== null || interimOf(text) !== null) return []
  if (document.format === "frontmatter") {
    const target = document.meta.loop.spec
    if (!target) return []
    const got = readLoopSpec(repoRoot, source, target)
    const problem = "why" in got ? got.why : confirmProblem(got.text)
    return problem ? [draft(spec.name, document.line(["loop", "spec"]), "루프", problem)] : []
  }
  const task = taskFirstLine(text)
  if (!task) return [draft(spec.name, 1, "루프", `\`## 할 일\` 제목이 없다. 제목 아래 첫 줄에 ${LOOP_FORMAT} 가운데 하나를 적는다`)]
  const first = task.text
  const no = task.line
  const loop = (text: string) => draft(spec.name, no, "루프", text)
  const none = LOOP_NONE.exec(first)
  if (none) return none[1].trim() ? [] : [loop(`\`루프 없이:\` 뒤에 이유가 없다. 루프 없이 가는 이유를 한 줄로 적는다`)]
  const target = featureSpecTarget(first)
  if (target === null) return [loop(`\`## 할 일\` 아래 첫 줄이 ${LOOP_FORMAT} 가운데 하나가 아니다${first ? `: ${first.slice(0, 60)}` : "(첫 줄이 없다)"}`)]
  if (target === LOOP_NEW) return []
  if (!target) return [loop(`\`스펙:\` 뒤에 경로가 없다. 스펙이 아직 없으면 \`루프를 쓴다(스펙: 새로 쓴다)\` 를 쓴다`)]
  const got = readLoopSpec(repoRoot, source, target)
  if ("why" in got) return [loop(got.why)]
  const problem = confirmProblem(got.text)
  return problem ? [loop(`스펙 \`${target}\`: ${problem}`)] : []
}

function featureStageErrors(spec: Spec): Draft[] {
  const { text, document } = spec
  if (reviewPrOfSpec(text) !== null || interimOf(text) !== null) return []
  if (featureSpecOf(text) === null) return []
  const stage = featureStageLine(text)
  const parsed = parseFeatureStagesWithError(stage?.text ?? "")
  if ("stages" in parsed) {
    if (!prlessStages(parsed.stages) || prDecisionOf(text).decision !== "pr") return []
    const line = stage?.line ?? 1
    const fix = document.format === "frontmatter" ? "`permissions` 에서 `pr-create` 를 빼고" : "허락 줄에 `PR 은 열지 않는다` 를 적고"
    return [
      draft(
        spec.name,
        line,
        "단계",
        `${parsed.stages.map(featureStageText).join(" ")} 단계는 PR 없이 끝나는데 지시서가 PR 을 연다. ${fix} 완료 기준에 \`worker_done\` 첫 줄 \`완료:\` 보고와 계획 경로를 적는다`,
      ),
    ]
  }
  const invalid = parsed.invalidToken ? ` \`${parsed.invalidToken}\`에서 막혔다.` : ""
  const line = stage?.line ?? (document.format === "frontmatter" ? document.line(["loop"]) : (taskFirstLine(text)?.line ?? 1))
  const where = document.format === "frontmatter" ? "프론트매터의 loop.stages" : "지시서 머리의 기능 단계 줄"
  return [
    draft(
      spec.name,
      line,
      "단계",
      `${invalid ? `${invalid.trim()} ` : ""}허용하는 단계 이름은 ${ORDER.join(", ")}이다. ${where}에 PR이 맡는 단계를 순서대로 적고 공백으로 구분한다. 예) \`implementation 1/1 verify\`, 계획만 맡으면 \`plan\``,
    ),
  ]
}

// 머리 주석의 「보드」 가운데 붙일 항목 찾기와 시작 단계 대조. 보드 파일을 읽지 못하면 보지 않는다
function boardErrors(spec: Spec, repoRoot: string, source: LoopSource, worktree: string): Draft[] {
  const { text, document } = spec
  const reviewPr = reviewPrOfSpec(text)
  // 리뷰와 중간 과정 지시서는 붙일 항목을 PR 로 찾으므로, 적은 항목의 PR 줄 번호만 본다
  const rowOnly = reviewPr !== null || interimOf(text) !== null
  if (rowOnly && (!prRowLine(text) || !boardIdOf(text))) return []
  const yaml = document.format === "frontmatter"
  const idField = yaml ? "`board.id`" : "`보드 항목 id:`"
  const board = (no: number, text: string) => draft(spec.name, no, "보드", text)
  const given = boardIdOf(text)
  const none = boardNoneOf(text)
  if (none) {
    if (given) return [board(none.line, `\`보드 항목 없음:\` 과 \`보드 항목 id:\` 를 함께 쓰지 않는다. 하나만 남긴다`)]
    if (!none.reason) return [board(none.line, `\`보드 항목 없음:\` 뒤에 이유가 없다. 보드 항목 없이 띄우는 이유를 한 줄로 적는다`)]
  }
  if (!none && boardNewOf(text)) return []
  let file: string
  let items: ReturnType<typeof readBoard>
  try {
    file = boardPath(repoRoot)
    if (!existsMoved(file)) return []
    items = readBoard(file)
  } catch (error) {
    rethrowUnavailable(error)
    return []
  }
  if (none) {
    const ids = new Set(items.map((item) => item?.id))
    const words = none.reason.match(/[\p{L}\p{M}\p{N}_/-]+(?:\.[\p{L}\p{M}\p{N}_/-]+)*/gu) ?? []
    const id = words.find((word) => ids.has(word))
    if (!id) return []
    const fix = yaml ? `\`board.none\` 대신 \`board.id: ${id}\` 를 적는다` : `지시서 머리에 \`보드 항목 id: ${id}\` 를 적는다`
    return [board(none.line, `${yaml ? "`board.none`" : "`보드 항목 없음:`"} 이유에 기존 항목 ${id} 가 있다. ${fix}`)]
  }
  if (rowOnly) return prRowErrors(spec, itemById(items, given!.id), given!.id, reviewPr)
  const query = boardQuery(repoRoot, text, worktree ? basename(worktree) : "")
  const found = findBoardItem(items, { ...query, explicit: given?.id })
  const idLine = document.format === "frontmatter" ? document.line(["board", "id"]) : spec.lines.findIndex((line) => boardIdOfLine(line)) + 1
  if ("conflict" in found) {
    const other = items.find((item) => item.id === found.conflict)?.feature
    return [board(idLine, `항목 ${found.conflict} 는 다른 기능 폴더 ${other} 를 따라간다. 이 기능의 항목 id 를 적는다`)]
  }
  if ("many" in found) {
    const fix = yaml ? `${idField} 에 붙일 항목을 적는다` : "지시서 머리에 `보드 항목 id: <id>` 를 적는다"
    return [board(1, `붙일 보드 항목이 둘 이상이다(${found.many.join(", ")}). ${fix}`)]
  }
  if ("none" in found && !given) {
    const where = `브랜치 ${query.branch || "없음"}, 업무 ${query.ref ?? "없음"}, 기능 폴더 ${query.feature?.path ?? "없음"}`
    const like = similarItems(items, { title: text.match(/^#\s+(.+)$/m)?.[1], branch: query.branch, worktree: query.worktree })
    const hint = like.length > 0 ? `. 비슷한 열린 항목: ${like.map((item) => `${item.id}(${typeof item.title === "string" ? item.title : "제목 없음"})`).join(", ")}` : ""
    const fields = yaml ? "`board.id`, `board.new: true`, `board.none`" : `지시서 머리에 ${BOARD_HEADS}`
    return [board(1, `붙일 보드 항목을 찾지 못했다(${where}). ${fields} 가운데 하나를 적는다${hint}`)]
  }
  const stages = featureStagesOf(text)
  const target = featureSpecOf(text)
  const item = "item" in found ? found.item : undefined
  const id = item?.id ?? given!.id
  if (!stages?.length || target === null) return prRowErrors(spec, item, id)
  const designAt = target && target !== LOOP_NEW ? `${dirname(target)}/design.md` : null
  const hasDesign = !!designAt && !("why" in readLoopSpec(repoRoot, source, designAt))
  const rows = prRowsOf(item)
  // PR 줄이 있는 항목은 숨긴 구현 이후 단계 줄을 빼고 보고, 뺀 줄은 PR 줄이 모두 머지된 뒤의 verify, docs-consolidate 판정에 따로 넘긴다
  const allLines = item ? stepSource(item)[1] : []
  const stepLines = allLines.filter((line) => !hiddenStageLine(item!, line.text))
  const problem = startStageProblem(stepLines, stages[0], {
    id,
    newSpec: target === LOOP_NEW,
    hasDesign,
    adopts: (stage, line) => adoptsAskStage(stage, featureStageLineHead(line)),
    rows: rows.length > 0 ? { open: rows.filter((row) => !rowMerged(row)).length, later: allLines.filter((line) => hiddenStageLine(item!, line.text)) } : null,
  })
  const problems = problem ? [board(featureStageLine(text)?.line ?? 1, problem)] : []
  return [...problems, ...prRowErrors(spec, item, id)]
}

// `PR 줄:` 은 있는 줄의 번호여야 한다. 틀린 채 띄우면 worker 가 PR 줄이나 보드 줄 없이 뜬다. 머지된 줄은 리뷰와 검증 지시서만 받는다
function prRowErrors(spec: Spec, item: BoardItem | undefined, id: string, reviewPr: number | null = null): Draft[] {
  const { text, document } = spec
  const rowLine = prRowLine(text)
  if (!rowLine) return []
  const problem = (message: string) => [draft(spec.name, rowLine.line, "보드", message)]
  const rows = prRowsOf(item)
  if (!/^[1-9]\d*$/.test(rowLine.text)) return problem(`${document.format === "frontmatter" ? "`board.pr_row`" : "`PR 줄:`"} 에는 PR 줄 번호 하나를 적는다: ${rowLine.text || "빈 값"}`)
  if (!item || rows.length === 0) return problem(`항목 ${id} 에 PR 줄이 없다. PR 줄은 PR 나눔 표가 있는 설계 PR 이 머지될 때 생긴다`)
  const row = rows.find((one) => String(one.number) === rowLine.text)
  if (!row) {
    const listed = rows.filter((one) => one.number !== null).map((one) => `${one.number} ${one.name}`)
    return problem(`항목 ${id} 에 PR 줄 ${rowLine.text} 가 없다. 있는 줄: ${listed.join(", ")}`)
  }
  const picked = reviewPr === null ? row : pickRow(item, { number: Number(rowLine.text), pr: reviewPr })
  if (typeof picked === "string") return problem(`항목 ${id}: ${picked}`)
  if (rowMerged(row) && reviewPr === null && workerRoleOf(text) === null) return problem(`항목 ${id} 의 PR 줄 ${rowLine.text} ${row.name} 은 이미 머지됐다`)
  return []
}

// 머리 주석의 「이슈」. 설정이나 보드를 읽지 못하면 보지 않는다
function publicTextWarnings(spec: Spec, repoRoot: string): Draft[] {
  const { document, text } = spec
  const yaml = document.format === "frontmatter"
  if (yaml ? document.meta.kind !== "work" : verifySpecOf(text)) return []
  const written = yaml ? publicText(document.meta.public) : null
  const empty = [...(written?.summary ? [] : ["`public.summary`"]), ...(written?.done.length ? [] : ["`public.done`"])]
  if (empty.length === 0 || interimOf(text) !== null) return []
  try {
    if (!launchMayCreateIssue(repoRoot, text, spec.path)) return []
  } catch (error) {
    rethrowUnavailable(error)
    return []
  }
  const fix = yaml ? "" : ". 줄 형식에는 이 칸이 없으므로 `orch spec migrate` 로 바꾼 뒤 적는다"
  return [
    draft(
      spec.name,
      yaml ? document.line(["public"]) : 1,
      "이슈",
      `띄우면 GitHub 이슈를 만드는 지시서인데 ${empty.join(", ")} 가 비었다. 지시서의 배경과 할 일은 이슈에 옮기지 않는다. 무엇이 달라지는지 한두 문장과 끝나는 조건을 공개해도 되는 글로 적는다${fix}`,
    ),
  ]
}

// 머리 주석의 「전환」. 설정 worker.require_frontmatter 가 켜졌는지. 설정을 읽지 못하면 막지 않고 경고로 남긴다
function requiresFrontmatter(root: string, warnings: Draft[]): boolean {
  try {
    return readKeys(loadConfig(root), "worker", ["require_frontmatter"]).require_frontmatter
  } catch (e) {
    warnings.push({ kind: "설정", file: null, line: null, text: `worker.require_frontmatter 를 읽지 못해 줄 형식 지시서를 막지 않는다: ${(e as Error).message}` })
    return false
  }
}

// 이 지시서로 띄운 기록(launched-workers 와 영구 이력)이 있는가. 재시도와 재시작처럼 진행 중인 작업은 옛 형식으로 끝낼 수 있다.
// 지시서 이름은 워크트리 이름에서 오므로 정리한 옛 작업과 같은 경로를 다시 쓸 수 있다. 영구 이력은 지금 파일이 생긴 뒤의 행만 인정한다.
// 기록을 읽지 못하면 막지 않고 경고로 남긴다(설정을 읽지 못할 때와 같다)
function launchedBefore(root: string, path: string, warnings: Draft[]): boolean {
  const target = realPath(path)
  const same = (spec: string | null | undefined) => !!spec && (spec === path || realPath(spec) === target)
  try {
    if (allLaunches(root).some((launch) => same(launch.spec))) return true
    const born = statSync(path).birthtimeMs || 0
    return launchHistory(root).some((launch) => same(launch.spec) && Date.parse(launch.at) >= born - 1000)
  } catch (e) {
    warnings.push({ kind: "설정", file: null, line: null, text: `띄운 기록을 읽지 못해 줄 형식 지시서를 막지 않는다: ${(e as Error).message}` })
    return true
  }
}

// 리뷰와 검증 지시서의 워크트리는 남의 PR head 를 꺼낸 것이라 그 차이가 그 worker 의 변경이 아니다
function readsPr(spec: Spec): boolean {
  const { document } = spec
  if (document.format === "frontmatter" && ["review", "verify"].includes(document.meta.kind)) return true
  return reviewPrOf(spec.name, spec.text) !== null || verifySpecOf(spec.text)
}

// base 는 마지막으로 본 PR 의 base, 없으면 지시한 pr_base 다. 둘 다 없으면 기본 브랜치에서 시작한 작업이다
type Cloud = { id: string; branch: string; pr: number | null; base: string | null }

// 클라우드에서 도는 작업의 지시서와 브랜치, PR. 이미 띄운 지시서로 넣고 고친 파일은 cloudChanges 로 읽는다.
// 검사할 지시서 자신은 뺀다. 같은 지시서를 다시 띄우는 일은 띄우기가 거부한다
function cloudSpecs(root: string, specs: string[], errors: Draft[]): Map<string, Cloud> {
  try {
    const targets = new Set(specs.map(realPath))
    const rows = unfinishedClouds(root).filter((row) => isFile(row.spec) && !targets.has(realPath(row.spec)))
    return new Map(rows.map((row) => [realPath(row.spec), { id: row.id, branch: row.branch, pr: row.pr, base: row.prBase ?? row.base ?? null }]))
  } catch (e) {
    if (!(e instanceof CloudRecordsError)) throw e
    errors.push({ kind: "클라우드", file: null, line: null, text: `도는 클라우드 작업과 겹치는지 볼 수 없다. ${e.message}` })
    return new Map()
  }
}

type CloudHead = { url?: unknown; headRefOid?: unknown; state?: unknown }

// 클라우드 작업들의 PR 주소와 HEAD. 열린 PR 목록을 처음 물을 때 한 번 읽어 나눠 쓰고, 목록에 없는 번호만 하나씩 읽는다. 읽지 못하면 null 이다.
// 옛 HEAD 로 겹침을 놓치지 않게 공유 캐시는 쓰지 않는다. 틱 안에서는 그 틱에 받은 목록을 쓴다(lib/github/gh-open-prs.ts)
function cloudHeads(root: string): (number: number) => CloudHead | null {
  let open: Map<unknown, CloudHead> | undefined
  const readOpen = (): Map<unknown, CloudHead> => {
    try {
      const got = github().pulls.list({ state: "open", limit: 1000, fields: "number,url,headRefOid" }, { cwd: root, cache: false })
      const rows = got.ok && Array.isArray(got.value) ? (got.value as (CloudHead & { number?: unknown })[]) : []
      return new Map(rows.filter((row) => typeof row?.url === "string" && typeof row.headRefOid === "string").map((row) => [row.number, row]))
    } catch {
      // 호출 한도(GhRateLimit)는 던져진다. 하나씩 읽는 조회가 판정한다
      return new Map()
    }
  }
  return (number) => {
    open ??= readOpen()
    const known = open.get(number)
    if (known) return known
    const viewed = github().pulls.view(number, "url,headRefOid,state", { cwd: root })
    return viewed.ok ? viewed.value : null
  }
}

// PR 이 열린 클라우드 작업이 그 작업의 base 와 다르게 고친 파일. 받아 둔 원격 브랜치가 PR 의 head 와 같을 때만 git 비교를 믿고, 다르면 PR 의 파일 목록을 읽는다.
// 전체를 알 수 없으면 null 이라 부르는 쪽이 선언한 경로로 막는다. PR 이 없으면 원격 브랜치가 일부이거나 옛 작업의 것일 수 있고,
// PR 의 파일이 0개면 아직 고치기 전일 수 있다. 머지된 것으로 확인됐으면 "merged" 다
function cloudChanges(root: string, cloud: Cloud, defaultBranch: string, headOf: ReturnType<typeof cloudHeads>): string[] | "merged" | null {
  if (cloud.pr === null) return null
  try {
    const head = headOf(cloud.pr)
    if (!head) return null
    if (head.state === "MERGED") return "merged"
    const { url, headRefOid } = head
    const branch = `refs/remotes/origin/${cloud.branch}`
    const fetched = git(root, ["rev-parse", "--verify", "--quiet", `${branch}^{commit}`])
    if (fetched.code === 0 && fetched.stdout.trim() === headRefOid) {
      const compared = git(root, ["diff", "--name-only", "--no-renames", "-z", `refs/remotes/origin/${(cloud.base ?? defaultBranch).replace(/^origin\//, "")}...${branch}`, "--"])
      const files = compared.code === 0 ? compared.stdout.split("\0").filter(Boolean) : []
      if (files.length > 0) return files
    }
    const target = typeof url === "string" ? apiTarget(url) : null
    return target && pullFiles(root, target, cloud.pr)
  } catch {
    // 호출 한도(GhRateLimit)는 던져진다. 검사를 멈추지 않고 읽지 못한 것으로 본다
    return null
  }
}

// PR 의 파일 목록. 이름을 바꾼 파일은 옛 이름도 넣는다. 조회가 실패하거나, 0개거나, GitHub 의 상한에서 잘렸으면 null 이다
function pullFiles(root: string, target: { host: string; slug: string }, number: number): string[] | null {
  const got = github().pulls.files(target, number, "all", { cwd: root })
  if (!got.ok || !Array.isArray(got.value) || got.value.length === 0 || got.value.length >= GITHUB_PR_FILES_MAX) return null
  const rows = got.value as { filename?: unknown; previous_filename?: unknown }[]
  if (!rows.every((row) => typeof row?.filename === "string")) return null
  return rows.flatMap((row) => [row.filename, row.previous_filename].filter((name): name is string => typeof name === "string"))
}

function lint(
  repo: Repo,
  specs: string[],
  overlay: string | null,
  active: string[],
  source: LoopSource,
  defaultBranch: string,
  worktree: string,
  recommend: Recommend,
): { errors: Draft[]; warnings: Draft[] } {
  const { coordinator, owners, forbidden, appendOnly } = readOverlay(overlay)
  const errors: Draft[] = []
  const warnings: Draft[] = []
  // 같은 지시서를 두 번 넘기면 한 번만 본다. 자기 자신과 겹친다고 하지 않게 한다
  const targets = new Set(specs.map(realPath))
  const clouds = cloudSpecs(repo.root, specs, errors)
  const headOf = cloudHeads(repo.root)
  const cloudFiles = new Map<string, string[] | null>()
  for (const [key, cloud] of clouds) {
    const files = cloudChanges(repo.root, cloud, defaultBranch, headOf)
    // 기록은 머지한 다음 틱에야 끝난다. 그 전에 머지된 작업의 지시서로 새 지시서를 막지 않는다
    if (files === "merged") clouds.delete(key)
    else cloudFiles.set(key, files)
  }
  const launched = new Set([...active, ...clouds.keys()].map(realPath))
  const parsed = [...new Map([...specs, ...active, ...clouds.keys()].map((s) => [realPath(s), s])).values()].map((s) => readSpec(repo.root, s))
  let required: boolean | undefined
  let cloudOn: boolean | undefined

  // 새로 띄우는 지시서가 아닌, 이미 띄운 지시서만 고친 파일을 읽는다
  const running = (spec: Spec) => launched.has(spec.key) && !targets.has(spec.key) && !clouds.has(spec.key) && !readsPr(spec)
  const changes = new Map([
    ...cloudFiles,
    ...parsed.filter(running).map((spec) => [spec.key, launchedChanges(repo.root, spec.path, spec.document.format === "frontmatter" ? spec.document.meta.pr_base : undefined, defaultBranch)] as const),
  ])

  // 클라우드 작업의 브랜치를 맥에서 이어받는 지시서는 같은 파일을 고치는 것이 정상이다
  const continues = (spec: Spec, cloud: Cloud | undefined) => cloud !== undefined && !clouds.has(spec.key) && branchesOf(spec.text).includes(cloud.branch)

  for (let i = 0; i < parsed.length; i += 1) {
    for (const b of parsed.slice(i + 1)) {
      const a = parsed[i]
      const fresh = targets.has(a.key) || targets.has(b.key)
      const cloud = clouds.get(a.key) ?? clouds.get(b.key)
      if ([a, b].some((spec) => continues(spec, cloud))) continue
      const unread = fresh && [a, b].some((spec) => changes.get(spec.key) === null)
      for (const [ga, na] of a.owned) {
        for (const [gb] of b.owned) {
          // 조각 폴더는 PR 마다 다른 파일이라 폴더끼리, 폴더와 다른 경로를 겹침으로 보지 않는다.
          // 같은 조각 파일 경로와, 폴더가 아닌 glob 과 조각 파일은 overlap 이 그대로 본다.
          if (changesDirClaim(ga, appendOnly) || changesDirClaim(gb, appendOnly)) continue
          if (!overlap(repo, ga, gb)) continue
          const file = singleFile(repo, ga)
          const blocking = fresh && (unread || (file !== null && file === singleFile(repo, gb)))
          const why = !unread
            ? ""
            : cloud
              ? ` (클라우드에서 도는 작업 ${cloud.id} 는 고친 파일을 다 알 수 없어 선언한 경로로 막는다)`
              : " (띄운 worker 의 워크트리를 읽지 못해 고친 파일을 확인하지 못했다)"
          const findings = blocking ? errors : warnings
          findings.push(draft(a.name, na, blocking ? "겹침" : "겹침 경고", `\`${ga}\` 와 ${b.name} 의 \`${gb}\`${why}`))
        }
      }
    }
  }

  for (const spec of parsed.filter((s) => targets.has(s.key))) {
    for (const other of parsed.filter((s) => running(s) || clouds.has(s.key))) {
      const cloud = clouds.get(other.key)
      if (continues(spec, cloud)) continue
      const who = cloud ? `클라우드 작업 ${cloud.id} 에서` : "worker 가"
      for (const [glob, no] of spec.owned) {
        const hits = changedHits(repo, glob, changes.get(other.key) ?? [], appendOnly)
        if (hits.length === 0) continue
        const shown = hits
          .slice(0, 5)
          .map((f) => `\`${f}\``)
          .join(", ")
        const more = hits.length > 5 ? ` 외 ${hits.length - 5}개` : ""
        errors.push(draft(spec.name, no, "겹침", `\`${glob}\` 와 ${other.name} 의 ${who} 고친 ${shown}${more}`))
      }
    }
  }

  for (const spec of parsed) {
    const { text, document } = spec
    // 이미 띄운 지시서의 위반은 새 지시서를 막지 않는다
    const lineFindings = targets.has(spec.key) ? errors : warnings
    if (document.format === "invalid") {
      const diagnostics = document.errors.map(({ line, message }) => draft(spec.name, line, "프론트매터", message))
      if (targets.has(spec.key)) errors.push(...diagnostics)
      else warnings.push(...diagnostics)
      continue
    }
    if (document.format === "legacy" && targets.has(spec.key)) {
      required ??= requiresFrontmatter(repo.root, warnings)
      if (required && !launched.has(spec.key) && !launchedBefore(repo.root, spec.path, warnings)) {
        errors.push(
          draft(spec.name, 1, "전환", `저장소 설정 worker.require_frontmatter 가 켜져 처음 띄우는 지시서는 YAML 프론트매터를 쓴다. \`orch spec migrate ${spec.path}\` 로 미리 본 뒤 --write 로 바꾼다`),
        )
      } else warnings.push(draft(spec.name, 1, "전환", `줄 형식 지시서는 계속 읽는다. 새 지시서는 YAML 프론트매터를 쓴다`))
    }
    if (document.format === "frontmatter" && document.meta.cloud && targets.has(spec.key) && !launched.has(spec.key)) {
      cloudOn ??= cloudEnabled(repo.root)
      if (cloudOn && (document.meta.worker.agent !== "codex" || document.meta.cloud === "only" || codexEnabled(repo.root))) {
        errors.push(...cloudSpecProblems(document.meta, defaultBranch).map(({ path, text }) => draft(spec.name, document.line(path), "클라우드", text)))
        // 구현이 아닌 지시서는 위에서 막히고, 두 칸을 받지도 않는다
        const notice = document.meta.kind === "work" ? verificationChoiceNotice(document.meta) : null
        if (notice) warnings.push(draft(spec.name, document.line(["cloud"]), "클라우드", notice))
        for (const { line, text } of cloudOrderNotices(document.meta, spec.lines, defaultBranch)) warnings.push(draft(spec.name, line, "클라우드", text))
        // 이어받는 띄우기의 source 는 작업 브랜치라 쓰지 않는다. 세션은 늘 기본 브랜치에서 시작한다
        const docs = featureDocs(repo.root, defaultBranch, document.meta)
        if (!docs.ok) errors.push(draft(spec.name, document.line(["loop", "spec"]), "클라우드", [docs.reason, docs.fix].filter(Boolean).join(". ")))
        spec.lines.forEach((line, index) => {
          // 저장소 안의 절대 경로는 보낼 때 상대 경로로 바뀐다
          const local = CLOUD_LOCAL.exec(repoRelative(line, repo.root))
          if (local) warnings.push(draft(spec.name, index + 1, "클라우드", `\`${local[1]}\` 는 클라우드 세션에 없는 경로다. 필요한 내용을 지시서에 옮긴다`))
        })
      }
    }
    const pathFindings = specOutputPaths(document).map(({ line, message }) => draft(spec.name, line, "작업 경로", message))
    if (document.format === "frontmatter" && targets.has(spec.key)) errors.push(...pathFindings)
    else warnings.push(...pathFindings)
    if (targets.has(spec.key) && !launched.has(spec.key) && reviewPrOfSpec(text) === null && interimOf(text) === null) {
      const branch = launchBranch(text)
      if ("error" in branch) errors.push(draft(spec.name, branch.no, "브랜치", branch.error))
    }
    if (boardNewOf(text) && boardIdOf(text)) {
      const no = spec.lines.findIndex((line) => /^\s*(?:[-*]\s*)?보드 항목\s*:\s*새로\s*$/.test(line)) + 1
      lineFindings.push(draft(spec.name, no, "보드", `\`보드 항목: 새로\` 와 \`보드 항목 id:\` 를 함께 쓰지 않는다. 하나만 남긴다`))
    }
    try {
      autoStepNumberOf(text)
    } catch (e) {
      lineFindings.push(draft(spec.name, 1, "보드 자동 단계", (e as Error).message))
    }
    if (!launched.has(spec.key))
      errors.push(...selectionErrors(spec, repo.root), ...loopErrors(spec, repo.root, source), ...featureStageErrors(spec), ...boardErrors(spec, repo.root, source, worktree))
    if (targets.has(spec.key) && !launched.has(spec.key))
      warnings.push(...commonRefWarnings(spec), ...recommendWarnings(spec, repo.root, recommend), ...besidePaths(spec, repo), ...publicTextWarnings(spec, repo.root), ...measurableGoalWarning(spec))
    const remote = targets.has(spec.key) ? remoteWithCodex(text) : null
    if (remote) errors.push(draft(spec.name, remote.no, "원격", `허락 줄의 \`${remote.phrase}\` 와 codex 선택이 함께 있다. ${REMOTE_HINT}`))
    const risky = targets.has(spec.key) ? riskyGrokChoice(text) : null
    if (risky) warnings.push(draft(spec.name, risky.no, "Grok", `본문의 \`${risky.word}\` 는 결제나 잠금 경로의 일로 보인다. ${GROK_HINT}`))
    if (targets.has(spec.key) && selectionsOf(text)[0]?.agent === "grok") {
      const stage = featureStageLine(text)
      if (stage && parseFeatureStages(stage.text)?.some(({ name }) => name === "spec")) {
        warnings.push(draft(spec.name, stage.line, "Grok", "사용자 인터뷰와 스펙을 쓰는 spec 단계에는 Grok 을 고르지 않는다. 그 단계의 모델 후보로 바꾼다(orch routing models)"))
      }
    }
    if (!(document.format === "frontmatter" ? document.title || document.meta.board.id : spec.lines.some((line) => /^#\s+\S/.test(line) || field(line, "보드 항목 id") !== null))) {
      warnings.push(draft(spec.name, 1, "제목", titleHint(document.format === "frontmatter" ? "`board.id`" : "`보드 항목 id:`")))
    }
    spec.lines.forEach((line, index) => {
      const given = boardIdOfLine(line)
      if (given?.note) warnings.push(draft(spec.name, index + 1, "보드", `${BOARD_HINT}(${given.id})`))
    })
    const hasDraft = document.format === "frontmatter" && document.meta.merge?.draft !== undefined
    const retiredHold = "옛 보류는 읽지 않는다. Draft 로 열려면 보류 이유를 merge.draft 에 적는다"
    if (document.format === "frontmatter" && Object.hasOwn(document.meta.merge ?? {}, "hold")) {
      warnings.push(draft(spec.name, document.line(["merge", "hold"]), "머지 보류", `merge.hold: ${retiredHold}`))
    }
    const legacyHolds = document.format === "frontmatter" ? legacyMergeHoldLines(document.body, document.bodyLine) : legacyMergeHoldLines(text, 1)
    for (const { line } of legacyHolds) warnings.push(draft(spec.name, line, "머지 보류", retiredHold))
    if (hasDraft && !document.meta.permissions.includes("pr-create")) {
      warnings.push(draft(spec.name, document.line(["merge", "draft"]), "머지 보류", "merge.draft 를 적었지만 permissions 에 pr-create 가 없다. 코디네이터가 대신 PR 을 열 때는 Draft 로 연다"))
    }
    if (!hasDraft) {
      for (const [index, line] of outsideFences(spec.lines).entries()) {
        const no = index + 1
        const plain = line.replace(/\*\*|`/g, "")
        // 「머지를 확인한 뒤」는 완료 확인이다. 머지를 주제로 쓴 조건과 명시적인 금지만 본다.
        // 담당/금지 문장 뒤에 이어지는 후속 작업의 시간 조건은 같은 조건으로 읽지 않는다.
        const clauses = plain.split(/[,。.!?\n]|(?:하고|않고|말고)(?:\s|$)/)
        if (clauses.some((clause) => /머지는\s*.*(?:뒤에|이후에|후에|전에는|전까지|때까지)/.test(clause) || /(?:전에는|전까지|때까지).*머지(?:하지|하지는|를\s*하지|\s*금지)/.test(clause))) {
          warnings.push(draft(spec.name, no, "머지 보류", "머지 조건을 적었지만 merge.draft 가 없다. 자동 머지를 막으려면 보류 이유를 merge.draft 에 적는다"))
        }
      }
    }
    const done = doneProblem(spec.lines)
    if (done) warnings.push(draft(spec.name, done.no, "완료", `${DONE_HINT}(${done.found})`))
    for (const [index, line] of outsideFences(spec.lines).entries()) {
      if (/\{\{채울 것:/.test(line)) warnings.push(draft(spec.name, index + 1, "채움", `자리표시가 남았다. 채운 뒤에 띄운다`))
    }
    if (targets.has(spec.key)) {
      const gap = missingPrPermissions(spec)
      if (gap) {
        const names = gap.missing.map((name) => `\`${name}\``).join(", ")
        errors.push(draft(spec.name, gap.line, "허락", `${gap.why} ${names} 가 없다. ${gap.line}줄 permissions 에 넣는다`))
      }
    }
    const openPrDone = targets.has(spec.key) && !launched.has(spec.key) ? openPrDoneProblem(spec) : null
    if (openPrDone !== null) warnings.push(draft(spec.name, openPrDone, "완료 시점", OPEN_PR_DONE_HINT))
    const noPrDone = noPrDoneProblem(spec)
    if (noPrDone !== null) warnings.push(draft(spec.name, noPrDone, "완료 보고", NO_PR_DONE_HINT))
    const prDecision = prDecisionProblem(text)
    if (prDecision !== null) warnings.push(draft(spec.name, prDecision, "PR 여부", PR_DECISION_HINT))
    if (targets.has(spec.key) && !launched.has(spec.key)) {
      warnings.push(...dispatchDocumentWarnings(spec, repo, source))
      for (const gap of newCommandGaps(
        spec.lines,
        spec.owned.map(([glob]) => glob),
      )) {
        const names = gap.missing.map((m) => `\`${m}\``).join(", ")
        warnings.push(draft(spec.name, gap.no, "새 명령", `\`${gap.form}\` 는 명령 표에 없다. 새 명령이면 담당에 ${names} 를 넣는다(명령 표에 행을 더하고 진입 스크립트를 그 묶음 폴더에 둔다)`))
      }
    }
    for (const [glob, no] of spec.owned) {
      // 조각 폴더는 릴리스 뒤 비어 있을 수 있어 보지 않는다
      if (targets.has(spec.key) && !changesDirClaim(glob, appendOnly) && !repo.owns(glob)) {
        warnings.push(draft(spec.name, no, "경로", `담당 \`${glob}\` 에 맞는 파일이 저장소에 없다(새 파일이면 무시)`))
      }
      const folder = targets.has(spec.key) ? scriptFolderOutsideRule(glob) : null
      if (folder !== null) {
        const allowed = [...GROUPS, ...SCRIPT_BASE_DIRS].sort().join(", ")
        warnings.push(
          draft(spec.name, no, "폴더", `담당 \`${glob}\` 의 \`${folder}\` 는 ${ORCH_SCRIPTS} 폴더 규칙 밖이라 전체 테스트(script-folders)가 실패한다. 허용 폴더 아래에 둔다(허용: ${allowed})`),
        )
      }
      for (const c of coordinator) {
        if (overlap(repo, glob, c)) lineFindings.push(draft(spec.name, no, "코디네이터", `\`${glob}\` 가 코디네이터 소유 \`${c}\` 와 겹친다`))
      }
      for (const [g, owner] of owners) {
        if (owner !== spec.stem && owner !== removePrefix(spec.stem, "spec-") && overlap(repo, glob, g)) {
          lineFindings.push(draft(spec.name, no, "소유", `\`${glob}\` 는 ${owner} 소유 \`${g}\` 와 겹친다`))
        }
      }
    }
    let resume = 0
    const boardId = boardIdOf(text)?.id ?? ""
    const fromWorkers = join(orchDir(repo.root), "from-workers")
    const attachName = removePrefix(spec.stem, "spec-")
    const attachDir = join(orchDir(repo.root), "specs", attachName)
    const movedTo = new Map((readMoves(repo.root)?.moves ?? []).map((move) => [move.from, move.to]))
    const visible = outsideFences(spec.lines)
    spec.lines.forEach((line, index) => {
      const no = index + 1
      // 코드 블록 안의 `# ...` 은 셸 주석이다. 제목으로 보면 재개 절이 거기서 끝난다
      resume = sectionDepth(resume, visible[index], /^#{1,6}\s*재개/)
      const inResume = resume > 0
      if (field(line, "예외") !== null || field(line, "담당") !== null) return
      for (const m of line.matchAll(TEMP_PATH)) {
        const path = m[1].replace(/[.,;:]+$/, "")
        warnings.push(draft(spec.name, no, "임시", `\`${path}\` 는 ${inResume ? RESUME_TEMP_HINT : TEMP_HINT}`))
      }
      if (document.format === "legacy") {
        for (const m of line.matchAll(BODY_NAME)) warnings.push(draft(spec.name, no, "본문", `\`${m[1]}\` 는 ${BODY_HINT}`))
      }
      for (const rest of legacyHandoffs(repo, line)) {
        const moved = movedTo.get(join(orchDir(repo.root), "handoff", rest))
        const hint = moved && existsSync(moved) && !ownReturn(spec, rest) ? `. 옮긴 곳 \`${moved}\` 은 코디네이터 입력이라 \`${attachDir}/\` 에 둔다` : moved ? `. 옮긴 곳: \`${moved}\`` : ""
        lineFindings.push(draft(spec.name, no, "인계", `\`handoff/${rest}\` 는 옛 자리라 아무도 읽지 않는다. worker 가 돌려줄 파일은 \`${fromWorkers}/${rest}\` 에 둔다${hint}`))
      }
      for (const m of line.matchAll(FROM_WORKERS_PATH)) {
        const rest = m[1].replace(/[.,;:]+$/, "")
        const at = m.index ?? 0
        const prefix = pathBefore(line, at)
        if (!lineHasOrchRoot(line, at, repo.root) && !quotedOrchHandoff(line, at) && !orchHandoffPrefix(prefix, repo.root)) {
          const shown = `${prefix}from-workers/${rest}`
          lineFindings.push(draft(spec.name, no, "인계", `\`${shown}\` 는 orch 루트 밖에 있다. \`${fromWorkers}/\` 아래에 둔다`))
          continue
        }
        if (!HANDOFF_FORM.test(rest)) lineFindings.push(draft(spec.name, no, "인계", `\`from-workers/${rest}\` 는 \`pr-<번호>/\` 나 \`pending/<워크트리 이름>/\` 아래에만 둔다`))
        else if (ONE_TIME_FILE.test(rest)) lineFindings.push(draft(spec.name, no, "인계", `\`from-workers/${rest}\` 는 한 번 쓰는 파일이라 세션 임시 폴더에 둔다`))
        // 이미 있는 파일이고 자기 반환 자리 밖이며 재개 절 밖이면 코디네이터가 준 입력이다(설계 DECISION3). worker 가 돌려줄 파일은 띄우기 전에 없다
        else if (!inResume && !rest.includes("<") && existsSync(join(fromWorkers, rest)) && !ownReturn(spec, rest)) {
          lineFindings.push(
            draft(
              spec.name,
              no,
              "인계",
              `\`from-workers/${rest}\` 는 이미 있는 파일이라 코디네이터 입력으로 본다. worker 에게 줄 입력은 \`${attachDir}/\` 에 두고 \`.orch/specs/${attachName}/\` 나 절대경로로 적는다`,
            ),
          )
        }
      }
      for (const m of line.matchAll(SHELL_SPECS_PATH)) {
        lineFindings.push(draft(spec.name, no, "첨부", `\`${m[0]}\` 는 worker 사본 복사기가 풀지 못한다. \`.orch/specs/${attachName}/\` 나 절대경로로 적는다`))
      }
      if (boardId && document.format === "legacy") {
        for (const m of line.matchAll(DATA_PATH)) {
          if (m[1] !== boardId && !/^<[^>]+>$/.test(m[1])) lineFindings.push(draft(spec.name, no, "자료", `\`data/${m[1]}\` 는 \`data/${boardId}/\` 로 둔다(보드 항목 id)`))
        }
      }
      // `push -f ` 처럼 빈칸으로 끝나는 문구는 줄 끝이나 백틱 앞에서도 맞아야 한다
      const words = `${line.replaceAll("`", " ")} `
      for (const phrase of forbidden) {
        if (words.includes(phrase) && !NEGATION.some((n) => line.includes(n))) {
          lineFindings.push(draft(spec.name, no, "금지", `\`${phrase.trim()}\` 를 요구한다`))
        }
      }
      for (const raw of ticks(line)) {
        const call = CALL.exec(raw.trim())
        if (call && !repo.hasName(call[1])) lineFindings.push(draft(spec.name, no, "없음", `\`${raw.trim()}\` 를 저장소에서 찾지 못했다`))
      }
      // 코드 블록 안 줄은 예시라 경로를 보지 않는다
      if (visible[index] !== "") {
        for (const found of bodyPathWarnings(repo, line)) warnings.push(draft(spec.name, no, "경로", found))
      }
    })
  }
  const common = commonFindings(specs, repo)
  errors.push(...common.errors)
  warnings.push(...common.warnings)
  return { errors, warnings }
}

// lintSpecs 의 입력. 이름은 CLI 옵션과 같다(머리 주석의 「사용법」). overlay 가 없으면 <orch 작업 폴더>/overlay.md 를 읽는다.
// recommend 가 없으면 liveRecommend 로 조회한다
export type LintOptions = {
  repo: string
  specs: string[]
  overlay?: string
  base?: string
  specRoot?: string
  specRef?: string
  worktree?: string
  active?: string[]
  checkOverlay?: boolean
  recommend?: Recommend
}

// 지시서를 검사해 발견 목록을 돌려준다. 막을 발견을 먼저, 경고를 뒤에 둔다(CLI 가 그 순서로 그린다).
// 저장소, origin/<base>, config.json 을 읽지 못하면 UsageError 를 던진다. 지시서 파일이 있는지와 orch 폴더 이전은 부르는 쪽이 본다
export function lintSpecs(options: LintOptions): Finding[] {
  const repo = new Repo(options.repo)
  const overlay = options.overlay ?? pathOf("overlay", options.repo)
  // 루프 검사의 기준 브랜치는 --base, 없으면 origin/HEAD 의 브랜치, 그것도 없으면 main 이다. --check-overlay 의 기본은 지금처럼 main 이다
  const loopBase = (options.base ?? defaultBase(options.repo) ?? "main").replace(/^origin\//, "")
  const source: LoopSource = options.specRoot ? { root: options.specRoot } : { ref: options.specRef ?? `origin/${loopBase}` }
  const { errors, warnings } =
    options.specs.length > 0
      ? lint(repo, options.specs, overlay, options.active ?? [], source, defaultBase(options.repo) ?? "main", options.worktree ?? "", options.recommend ?? liveRecommend())
      : { errors: [], warnings: [] }
  if (options.checkOverlay) errors.push(...checkOverlay(options.repo, overlay, options.base ?? "main"))
  return [...errors.map((d) => ({ ...d, blocking: true })), ...warnings.map((d) => ({ ...d, blocking: false }))]
}

// stderr 요약에서 따로 세는 경고 종류와 순서. 여기 없고 아래 FORMAT_KINDS 도 아닌 경고는 「경로 경고」 로 센다
const COUNTED_KINDS = [
  "겹침 경고",
  "제목",
  "공통",
  "보드",
  "완료",
  "임시",
  "본문",
  "공통 참조",
  "Grok",
  "폴더",
  "새 명령",
  "추천",
  "머지 보류",
  "계획 경로",
  "시작 전 실측",
  "목표와 채점",
  "클라우드",
  "이슈",
]
// 요약에 세지 않는 형식 경고
const FORMAT_KINDS = new Set(["전환", "프론트매터", "작업 경로"])

// stderr 의 요약 한 줄(끝 줄바꿈 없이)
export function lintSummary(findings: Finding[]): string {
  const warnings = findings.filter((f) => !f.blocking)
  const count = (kind: string) => warnings.filter((f) => f.kind === kind).length
  const tail = COUNTED_KINDS.map((kind) => [kind, count(kind)] as const)
    .filter(([, n]) => n > 0)
    .map(([kind, n]) => `, ${kind === "겹침 경고" ? kind : `${kind} 경고`} ${n}건`)
    .join("")
  const paths = warnings.filter((f) => !COUNTED_KINDS.includes(f.kind) && !FORMAT_KINDS.has(f.kind)).length
  return `spec-lint: 막을 발견 ${findings.length - warnings.length}건, 경로 경고 ${paths}건${tail}`
}

// --recommended 값. 없으면 undefined(조회한다), none 이나 읽지 못한 값이면 null, 아니면 {agent, model, effort} JSON
function recommendedArg(value: string | undefined): Worker | null | undefined {
  if (value === undefined) return undefined
  if (value === "none") return null
  let got: Partial<Worker> | null
  try {
    got = JSON.parse(value)
  } catch {
    got = null
  }
  // 1등 계산은 경고만 내므로 읽지 못한 값은 사용법 오류로 끝내지 않고 추천 검사만 건너뛴다(design 「실패와 일관성」)
  if (typeof got?.agent !== "string" || typeof got.model !== "string") return null
  return { agent: got.agent, model: got.model, effort: typeof got.effort === "string" ? got.effort : null }
}

export function main(argv: string[], recommend?: Recommend): number {
  let parsed
  try {
    const options = {
      repo: { type: "string" },
      overlay: { type: "string" },
      "check-overlay": { type: "boolean" },
      base: { type: "string" },
      "spec-root": { type: "string" },
      "spec-ref": { type: "string" },
      worktree: { type: "string" },
      active: { type: "string", multiple: true },
      plan: { type: "string" },
      recommended: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    } as const
    parsed = parseArgs({ args: expandArgs(argv, options), options, allowPositionals: true })
  } catch (e) {
    process.stderr.write(`${USAGE}\nspec-lint: ${(e as Error).message}\n`)
    return 2
  }
  const { values, positionals: specs } = parsed
  if (values.help) {
    process.stdout.write(`${renderHelp(HELP)}\n`)
    return 0
  }
  if (!values.repo) {
    process.stderr.write(`${USAGE}\nspec-lint: --repo 가 필요하다\n`)
    return 2
  }
  if (specs.length === 0 && !values["check-overlay"]) {
    process.stderr.write("spec-lint: 지시서를 하나 이상 주거나 --check-overlay 를 준다\n")
    return 2
  }
  if (values.plan !== undefined) {
    if (specs.length !== 1 || !isFile(specs[0])) {
      process.stderr.write(`${USAGE}\nspec-lint: --plan 은 읽을 수 있는 지시서 하나와 함께 준다\n`)
      return 2
    }
    return checkPlanPaths(values.repo, specs[0], values.plan)
  }
  const active = values.active ?? []
  const missing = [...specs, ...active].filter((s) => !isFile(s))
  if (missing.length > 0) {
    process.stderr.write(`spec-lint: 지시서를 읽지 못했다: ${missing.join(", ")}\n`)
    return 2
  }
  try {
    if (!values.overlay && !requireMigrated(values.repo, "spec-lint", "오버레이를 --overlay 로 직접 준다")) return 2
    // --recommended 가 있으면 그 값을 쓰고, 없으면 부르는 쪽이 준 조회기(테스트), 그것도 없으면 실제 조회기다
    const given = recommendedArg(values.recommended)
    const findings = withRepoReads(() =>
      lintSpecs({
        repo: values.repo,
        specs,
        active,
        overlay: values.overlay,
        base: values.base,
        specRoot: values["spec-root"],
        specRef: values["spec-ref"],
        worktree: values.worktree,
        checkOverlay: values["check-overlay"],
        recommend: given !== undefined ? fixedRecommend(given) : recommend,
      }),
    )
    // 짧은 출력(진입점의 orch spec lint)은 발견마다 판정 낱말을 붙인다
    const brief = short()
    if (values.json) process.stdout.write(`${JSON.stringify({ findings })}\n`)
    else for (const finding of findings) process.stdout.write(`${brief ? lintLine(finding, renderFinding(finding)) : renderFinding(finding)}\n`)
    process.stderr.write(`${lintSummary(findings)}\n`)
    return findings.some((f) => f.blocking) ? 1 : 0
  } catch (e) {
    if (!(e instanceof UsageError)) throw e
    process.stderr.write(`spec-lint: ${e.message}\n`)
    return 2
  }
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
