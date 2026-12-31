// 워크트리를 만들거나 확인한 뒤 허락 줄이 있는 지시서로 Orca worker 를 띄운다.
//
// 사용법:
//     launch-worker.ts --spec FILE (--repo DIR --name NAME | --worktree DIR | --repo DIR --task ID)
//         [--task ID [--retry-of DISPATCH] [--preflight]] [--base BRANCH] [--resume-remote] [--run ID] [--watch SEC] [--lint-ack REASON] [--dirty-ack REASON] [--grade-ack REASON] [--impl-agent claude|codex|grok] [--open-pr-ack REASON] -- WORKER_ARGS...
//
//     --spec           지시서. spec-line 으로 첫 지시 줄을 만든다. 허락 범위(`permissions`, 기존 줄 형식은 `허락:`)가 없으면 거부한다.
//                      `worker 선택:` 줄(형식은 lib/spec/spec.ts 의 selectionsOf)이 없거나 빠진 요소가 있거나, 그 줄의 에이전트, 모델, effort 가
//                      WORKER_ARGS 의 --agent, --model, --effort 와 다르면 거부한다. effort `기본` 은 옵션을 주지 않는다.
//                      --terminal 도 선택 정책은 검사한다. --lint-ack 으로 넘길 수 없다.
//                      WORKER_ARGS 에 --agent, --model, --effort, --terminal 이 모두 없으면 그 줄의 값을 넣고 띄운다(stderr 에 넣은 값을 알린다).
//                      하나라도 주면 넣지 않고 준 값을 대조한다
//     --lint-ack       spec-lint 가 막을 발견을 냈지만 의도한 것이라 넘기는 이유. 이유 없이 넘기는 옵션은 없다(빈 값은 사용법 오류).
//                      이유는 `lint-ack: <이유>` 줄로 출력하고 띄운 worker 의 기록(lib/launch/launched.ts 의 lint_ack)에 남긴다
//                      「보드」 발견(붙일 보드 항목을 정하지 못함)은 넘기지 못한다(1-1)
//     --task           같은 Task 다시 띄우기. failed/blocked 는 --retry-of 를 함께 주고 ready 는 생략한다.
//                      워크트리는 이전 이력에서 읽는다. 이력 도입 전 기록은 launched-workers 에서 읽는다
//     --repo, --name   새 워크트리를 make-worktree 로 만든다. --base(없으면 지시서의 pr_base), --resume-remote 는 make-worktree 에 넘긴다.
//                      지시서 브랜치가 origin 에 있는지와 --resume-remote 가 어긋나면 대기열에 넣기 전에 고칠 명령과 함께 거부한다
//     --worktree       기존 워크트리(`path:` 접두를 받는다). 그 경로에 터미널이 남아 있으면 목록을 보이고 거부한다.
//                      같은 워크트리에 이어 띄우면 앞 세션이 닫히지 않고 쌓인다. --terminal 로 이어 쓰는 터미널은 세지 않는다.
//                      거부하기 전에 Orca 가 다시 연 빈 셸(lib/cleanup/idle-shells.ts 의 판정이 닫으라고 한 것)을 닫고
//                      `LAUNCH-SHELL <handle>` 줄을 낸다. 빈 셸 하나로 대기열의 이어 받기가 거부돼 빠졌다(2026-12-07 ai-analysis).
//                      relaunch-worker 의 빈 셸 닫기와 같은 일이다. 판정이 남기라고 하면 닫지 않고 지금처럼 거부한다.
//                      커밋 안 된 변경(`git status --porcelain --untracked-files=all`)이 있어도 목록을 보이고 거부한다.
//                      재사용한 워크트리에 다른 PR 의 변경이 남아 있으면 worker 가 그것을 자기 일로 알고 커밋한다.
//                      make-worktree 가 복사한 .claude/settings.local.json 과 git 저장소가 아닌 폴더는 보지 않는다.
//                      --terminal 로 이어 쓰면 그 에이전트가 하던 변경이라 보지 않는다. 리뷰 worker(`리뷰 PR:` 줄)는 차례 2-1 이 따로 본다
//     --dirty-ack      커밋 안 된 변경이 이어 할 일의 것이라 그대로 띄우는 이유. 빈 값은 사용법 오류다.
//                      이유는 `dirty-ack: <이유>` 줄로 출력한다. 끊긴 worker 를 이어 띄울 때 쓴다(순서는 orch worker --help)
//     --grade-ack      리뷰 모델이 구현 모델보다 낮지만 의도한 것이라 그대로 띄우는 이유. 빈 값은 사용법 오류다. 이유는 `grade-ack: <이유>` 줄로 출력한다(0-0-0)
//     --impl-agent     리뷰할 PR 을 구현한 제공자. 클라우드 기록과 맥의 이력이 달라 구현한 쪽을 모를 때 준다. 주면 기록보다 먼저 쓴다(0-0-0)
//     --open-pr-ack    열린 PR 상한(설정 pipeline.max_open_prs)을 이번 한 번만 넘기는 이유. 빈 값은 사용법 오류다. `open-pr-ack: <이유>` 줄로 출력하고
//                      띄운 기록과 이력의 open_pr_ack, 기다리는 항목의 openPrAck 에 남긴다. 이미 기다리는 같은 지시서에 주면 그 항목이 이유를 받는다.
//                      --task, --worktree, --resume-remote, --terminal 과 kind 가 work 가 아닌 지시서는 상한을 보지 않아 필요 없다(launchWaitRequest)
//     --run            worker-start 와 다시 띄우기에 줄 Run. 없으면 코디네이터에 묶인 Run 이다
//     --no-pr      PR 없는 작업으로 기록해 완료 근거 경고를 생략한다
//     --preflight      --task 와 함께 준다. 차례 0~1-1(선택, 모델, Claude 프로필, orch PATH, `허락:` 줄, orch 폴더 이전, worker.commit_check 설정, spec-lint)만 하고
//                      통과하면 `PREFLIGHT-OK` 와 0, 걸리면 같은 거부와 종료 코드로 끝난다. 번호 예약, 워크트리 확인, before-launch 는 하지 않는다.
//     --limited-provider  실행 중 한도에 걸린 제공자(claude, codex, grok. 여럿이면 쉼표로 잇는다). 이번 띄우기에서 소진으로 보고 다음 제공자로 간다. relaunch-worker 가 준다
//     --watch          띄운 뒤 worker-show 의 단계를 볼 초. 기본 90. 0 이면 보지 않는다
//     WORKER_ARGS      worker-start 에 그대로 넘긴다(--agent, --model, --effort, --terminal 같은 것). 생략하면 지시서의 `worker 선택:` 값이다.
//                      --terminal 은 --agent, --model, --effort 와 함께 쓰지 못한다
//                      launch 의 옵션(--lint-ack 같은 것)이 -- 뒤에 있으면 대기열 등록과 워크트리 생성 전에 종료 코드 2 로 거절한다.
//                      worker-start 도 받는 이름(ALSO_WORKER_START)은 통과한다. --task 와 --retry-of 는 거절한다
//                      `--agent=값` 처럼 등호로 붙인 꼴은 `--agent 값` 과 같게 다룬다(splitWorkerArgs)
//
// 차례:
//     0. 선택 인자가 모두 없으면 fillSelectionDefaults 가 지시서 값을 넣는다. 넣은 값은 직접 준 값과 같게 이어하기 판단과 기록을 거친다.
//        selectionVerdict 로 지시서의 행별 worker 와 후보 밖 이유를 검사한다. 새 지시서의 비교 칸과 experiment 줄은 거절한다.
//        새 실행은 agent/model/effort 도 대조한다. 지시서와 다른 조합은 같은 행의 후보라도 거부한다. 같은 지시서·설정의 이어하기는 옛 형식을 허용한다.
//        이어 띄울 때 저장한 최초 배정과 지시서(또는 인자)의 조합이 다르면 지시서를 따른다. 최초 요청과 같으면 최초 배정을 그대로 쓰고, 추첨 배정은 다시 추첨하지 않는다.
//        최초 요청은 배정에 requested 로 함께 저장한다. 그 칸이 없는 옛 추첨 배정은 추첨 결과가 아니라 첫 실행 기록의 요청값이다. 시작하지 못한 배정도 추첨이 아니면 같은 규칙을 새 띄우기에 적용한다.
//        같은 작업의 앞 시작이 확인 중이면 거절한다. dispatch 번호 없이 한 시간이 지난 표시는 그 띄우기가 끝났고 그 워크트리나 지시서를 쓰는 worker 가 어느 Run 에도 없을 때만 풀고 시작한다(releaseStalePending). dispatch 번호가 있으면 한 시간 뒤 그 실행을 조회해 없거나 끝났거나 끊겼을 때만 푼다. 조회하지 못하면 풀지 않는다.
//        요청과 배정이 어긋나면 LAUNCH-EFFECTIVE 와 실행 이력의 selection_changes 에 이유를 남긴다: spec_changed(지시서를 고쳐 배정을 버림),
//        explicit_selection(인자로 고름), assignment_skipped(원격이나 고정 설정처럼 지시서 변경 없이 배정을 쓰지 않음), review_floor(리뷰 등급에 못 미쳐 버림), weighted_assignment(추첨 배정이 지시서와 다른 조합으로 띄움),
//        assignment_unlaunchable(배정이나 지시서의 조합이 모두 소진돼 띄울 수 있는 후보에서 다시 뽑음. 배정 기록은 그대로 둔다).
//     0-0-0. `리뷰 PR:` 이 있는 지시서는 리뷰 모델이 구현 모델보다 낮은 등급이면 거부한다(사용자 결정 2026-12-18). 구현 모델은 그 PR 브랜치의 띄우기 이력에 남은
//        실제 실행 설정이고, 등급은 core/model-table.ts 의 MODEL_GRADES 다. 같은 브랜치를 여러 모델이 만들었으면 가장 높은 등급과 대조한다.
//        추첨과 한도 대체도 낮은 후보를 뺀다. 남는 후보가 없으면 띄우지 않는다. --grade-ack 이 있으면 대조하지 않는다.
//        클라우드 기록과 맥의 이력에 있는 제공자가 달라 구현한 쪽을 모르면, 그쪽일 수 있는 제공자로는 --impl-agent 를 받기 전에 띄우지 않는다. 지시서를 만든 뒤에 이력이 달라졌을 수 있다. 보안 리뷰는 보지 않는다.
//        PR 이나 구현 모델의 등급을 알 수 없으면 경고하고 띄운다(직접 연 PR, 이력 도입 전). --terminal 은 모델을 바꾸지 못해 보지 않는다.
//     0-0. 지시서의 조합 그대로 세대를 정한다(교대 없음, worker-model-choice 스펙 REQ1). 사용 한도가 소진됐으면 한도 표에 적힌 대체 모델로 바꾼다.
//        옛 저장소 설정 worker.prefer_provider 가 남아 있으면 띄우기를 막지 않고 지우라는 경고 한 줄을 낸다. 제공자는 바꾸지 않는다.
//        Grok 은 `grok usage --json` 의 요금제 한도를 읽는다(lib/accounts/grok-limits.ts). 읽지 못하면 `USAGE-UNKNOWN grok <이유>` 한 줄을 내고 그대로 띄운다.
//        Grok 이 소진되면 지시서 행의 후보를, Codex 나 Claude 가 소진되면 한도 표에 적힌 대응을 순서대로 본다. 본 후보도 소진이면 그 후보의 대응까지 이어서 본다.
//        한도가 남은 후보가 없어도 지금 클라우드에서 시작할 수 있는 지시서(cloud 칸)는 거절하지 않고 클라우드 대기열에 먼저 넣는다. 클라우드 계정의 한도는 따로다. 넣지 못해 맥에서 띄울 차례가 되면 그때 거절한다.
//        Codex 나 Claude 에서 시작하면 Grok 은 다른 후보를 모두 본 뒤, 두 제공자를 모두 쓸 수 없을 때(한도, 또는 Codex 의 hook 승인 대기)만 고른다(usage-limit 스펙 DECISION5).
//        hook 승인 대기만으로는 고르지 않는다. Claude 의 한도가 남았으면 등급이 낮은 모델뿐이어도 Grok 을 쓰지 않는다.
//        대체의 대체로 닿은 조합이 처음 조합보다 낮은 등급이면 띄우지 않는다(같은 스펙 DECISION7). 한도 표가 그 모델에 직접 적은 대응과 보안이 아닌 리뷰는 이 등급을 보지 않는다.
//        행이 security-review 면 Claude 후보로만 바꾼다(worker-model-choice 스펙 REQ3).
//        --limited-provider 는 relaunch-worker 가 실행 중 한도에 걸린 제공자를 넘기는 값이다. 한도 기록에 아직 보이지 않아도 이번 띄우기에서 소진으로 본다.
//        풀리는 시각을 모르는 소진(Codex 크레딧)이면 `USAGE-DEPLETED <제공자> <푸는 방법>` 한 줄을 낸다. Orca 경보가 초기화 시각을 알렸으면 그 시각을 함께 보인다.
//        행 후보로 바꿀 때 effort 는 그 후보 칸의 값이다. 한도로 Grok 이 정해졌는데 지시서 본문에 결제나 잠금 낱말이 있으면 경고 한 줄을 낸다(멈추지 않는다).
//        모든 후보가 소진됐으면 워크트리와 Task 를 만들기 전에 초기화 시각을 안내하고 멈춘다. 자료가 없으면 USAGE-UNKNOWN 을 내고 이용을 허용한다.
//        직접 고른 모델(후보 밖:)에도 한도 검사를 한다. 세대 고정 규칙은 원래 모델에만 적용한다.
//        codex 후보는 그 계정 홈에서 `codex app-server` 의 hooks/list 로 신뢰를 기다리는 hook(untrusted, modified)이 있는지 본다(lib/accounts/codex-hook-trust.ts).
//        있으면 설치된 플러그인과 그 홈 hooks.json 의 hook 을 먼저 신뢰로 기록하고(keepHookTrust, HOOK-* 줄을 stdout 에 낸다) 다시 읽는다.
//        그래도 남으면 codex 가 「Hooks need review」 에서 멈추므로 codex 후보를 빼고 한도 표의 `same` 칸 순서에서 다음 후보로 바꾸며(등급이 낮은 모델도 있다. usage-limit 스펙 DECISION7), 경고 한 줄에 사람이 신뢰를 고를 방법을 적는다.
//        기록에는 candidateOverride 의 이유로 남긴다. 다른 후보가 없으면 1 로 멈춘다. 상태를 읽지 못하면 codex 를 그대로 띄운다.
//        출근 모드(orch work on)가 켜져 있으면 cloud 칸이 없는 개인 저장소의 지시서도 그렇게 하고, 어디로 왜 보냈는지 `WORK-PLACE 클라우드|맥 <이유>` 한 줄을 낸다(lib/cloud/work-place.ts).
//     0-1. 최종 모델과 effort 를 검사한다. relaunch-worker 는 abandon 전에 launch-worker --preflight 를 불러 같은 검사를 한다.
//     0-2. --agent claude 면 지금 선택된 Orca 의 Claude 프로필에 plugins 링크와 settings.json 이 있는지 본다(lib/accounts/claude-profile.ts).
//        선택된 프로필에 빠진 것이 있으면 link-claude-profile.ts 로 맞추는 명령을 내고 1 로 멈춘다.
//        로컬에서 띄울 때 전역과 대상 저장소·워크트리의 설치 기록을 확인한다. 대체 경로가 있으면 경고하고, 없으면 1 로 멈춘다.
//     0-3. 새 터미널이고(--terminal 이 없고) claude 가 아닌 에이전트면 worker 의 셸이 PATH 로 orch 실행기를 찾는지 본다(lib/launch/worker-path.ts). 못 찾으면 고칠 명령을 내고 1 이다.
//        공통 지시서가 `orch …` 로만 부르고 Orca 의 worker-start 가 터미널 환경을 받지 않아서, 띄우는 쪽이 PATH 를 넣을 수 없다. 워크트리를 만들기 전에 멈춘다.
//        원격 환경 옵션(--on, --environment, --pairing-code)이 있으면 이 머신의 PATH 를 보지 않는다. 워크트리가 정해진 뒤 before-launch 이전에 같은 워크트리의 원격 터미널을
//        `orca terminal create --environment … --command` 로 열어 `command -v orch`, `command -v node` 와 합친 공통 지시서, 지시서의 해시를 찍고 `terminal read` 로 읽은 뒤 닫는다.
//        해시는 에이전트와 관계없이 이 컴퓨터의 파일과 비교한다. 다르거나 확인하지 못하면(터미널을 못 열었거나 LAUNCH_PROBE_WAIT 초=20 안에 못 읽음) `orch board handoff` 를 안내하며 1 로 멈춘다.
//        명령 가운데 없는 것이 있으면 원격에서 install-cli 를 하라고 안내하며 1 로 멈춘다. 워크트리는 남는다
//     1. spec-line 의 specLine(--require-permission 과 같다)으로 첫 지시 줄을 만든다
//     1-0. 공통 지시서를 정한다(docs/features/orch/common-rules-from-skill/design.md 의 「띄우기」). 새 worker 면 저장소 상태를 보고 공통 규칙, 저장소 값,
//        고유 규칙을 메모리에서 합친다. 정리하지 않은 사본, 처음 쓰는 저장소의 빠진 값, 틀린 규칙 이름, 없는 common 경로면 아무것도 바꾸지 않고 1 이다.
//        워크트리가 정해지면 모든 에이전트에 <워크트리>/.orch/worker-specs/spec-common.md 로 쓰고 지시서가 그 파일을 가리키게 한다. 쓰지 못하면 1 이다.
//        --terminal 로 이어 쓰면 처음 받은 문서를 계속 쓴다
//     1-1. spec-lint 로 이 지시서를 검사한다. 함께 넘기는 활성 지시서는 살아 있는 dispatch(pending, dispatched, running)가 쓰는 지시서
//        가운데 이 지시서와 같은 폴더에 있는 것이다(lib/spec/spec.ts 의 liveSpecPaths. 이 지시서 자신과 spec-common.md 는 뺀다).
//        활성 지시서는 --active 로 넘겨 선택 검사를 하지 않는다. 활성 지시서끼리의 겹침은 경고만 낸다.
//        띄울 지시서끼리 겹치는 것은 먼저 띄운 쪽이 활성이 된 뒤 나중 지시서를 띄울 때 잡힌다. 아직 안 띄운 지시서는 보지 않는다.
//        spec-lint 가 1 로 끝나면(막을 발견) 워크트리를 만들기 전에 발견 줄을 내고 5 로 멈춘다. --lint-ack 이 있으면 이유와 함께 넘긴다.
//        막을 발견이 모두 단계 불일치이고 itemFinishRunning 이 참이면 발견 줄을 내지 않고 대기열에 넣은 뒤 0 으로 끝난다. 자리는 잡지 않는다.
//        --preflight 와 원격 띄우기는 그 경우에도 5 다. 정리가 돌지 않으면 발견 줄이 정리가 끝났는지 확인하라고 안내한다.
//        활성 지시서를 읽지 못하면 경고하고 이 지시서 하나만 검사한다. spec-lint 가 1 이 아닌 코드로 끝나도(저장소를 읽지 못함 같은 것) 경고만 하고 진행한다
//        --base(없으면 지시서의 pr_base, 그것도 없으면 origin/HEAD 의 브랜치)를 spec-lint 의 --base 로 넘긴다. 「할 일」 첫 줄의 상대경로 스펙은 worker 가 시작할 곳에서 읽는다.
//        새 워크트리면 origin/<base>, --resume-remote 면 --spec-ref origin/<지시서 브랜치>, --worktree 면 --spec-root <그 워크트리> 다.
//        첫 줄 검사(spec-lint 의 「루프」)에 걸려도 같은 5 다. 확인받은 스펙 없이 기능 worker 를 띄우지 않게 한다
//        지시서에 보드 항목 id 가 없는데 붙일 항목을 찾지 못해도(spec-lint 의 「보드」) 같은 5 다. --worktree 면 그 워크트리를 --worktree 로 넘긴다
//        「보드」 발견은 --lint-ack 이 있어도 5 로 멈춘다. 지시서 형식에 맞게 보드 항목을 명시하고 다시 띄운다.
//        저장소 설정 worker.require_frontmatter 를 켠 뒤 처음 띄우는 줄 형식 지시서(spec-lint 의 「전환」 막을 발견)도 --lint-ack 으로 넘기지 못하고 5 다
//        「원격」 발견도 --lint-ack 으로 넘기지 못하고 5 로 멈춘다.
//        spec-lint 에 앞서 스냅샷에서 그 행의 공동 1등을 읽어 검사에 넘긴다. 원격 띄우기는 추천 안내를 생략한다.
//        표시 순서의 첫 공동 1등과 worker.reason 을 띄우기 이력의 recommended, reason 에 남긴다(model-measurement 스펙 REQ5).
//        spec-lint 는 같은 프로세스에서 모듈로 부르고(spec/spec-lint.ts 의 lintSpecs) 발견 목록의 종류로 거부를 정한다. 출력 글을 다시 읽지 않는다.
//        테스트는 main 의 네 번째 인자로 검사 함수를 바꿔 넣는다
//     1-1-1. 저장소(주 checkout)가 Orca 에 등록됐는지 `orca repo show` 로 본다(lib/orca.ts 의 repoRegistered). repo_not_found 면 번호 예약과
//        워크트리를 만들기 전에 `orca repo add --path <저장소>` 를 안내하고 1 로 멈춘다. 등록되지 않은 저장소의 워크트리는 Orca 가 알아보지 못해
//        worker-start 전에 실패하고, 다시 부르면 남은 경로 때문에 make-worktree 가 거부했다(2026-11-20 OCR.Metering).
//        읽지 못하면 경고만 내고 진행한다. 원격 환경 옵션이 있으면 이 머신의 Orca 를 보지 않으므로 건너뛴다
//     1-1-2. 독립 검증 등록(lib/verification/register.ts). 검증 지시서와 `merge.verification` 칸이 있는 지시서만 한다. 대기열에 넣기 전에 등록해 기다리는 동안에도 머지를 막는다.
//            PR 전 검증의 대상 브랜치나 커밋이 원격에 없거나 원격을 읽지 못하면 등록하지 않고 띄우지 않는다.
//        등록하지 못하면 띄우지 않고 1 로 끝난다. 검증 worker 가 뜨면 담당자로 적는다. --preflight 는 등록하지 않는다.
//     1-2. 지시서에 `번호 예약:` 줄(lib/spec/spec-reserve.ts)이 있으면 줄마다 reserve-migration(`orch queue reserve`)을
//        --branch <지시서의 첫 브랜치 줄> --kind --module --name 으로 부르고(--base 나 지시서의 pr_base 는 넘긴다), 받은 번호를 지시서의 예약 블록에 적는다.
//        줄마다 `RESERVED-FOR-SPEC <종류> <모듈> <label> <경로>` 를 낸다. 같은 브랜치, 모듈, 이름이면 다시 띄워도 같은 번호다(reused).
//        줄 꼴이 틀리거나 브랜치 줄이 없거나 예약이 2(사용법 오류, 모르는 모듈 같은 것)로 끝나면 워크트리를 만들기 전에 2 로 멈춘다.
//        1(조회 실패)이나 4(잠금)면 경고만 내고 그 줄은 적지 않는다. worker 가 공통 지시서대로 직접 예약한다.
//        잡은 번호는 지금 예약처럼 PR 이 머지되거나 브랜치가 없어지면(지시서 정리와 워크트리 정리가 지운다) 다음 예약의 정리가 푼다.
//        RESERVE_MIGRATION 으로 예약 명령을 바꾼다
//     2. 워크트리를 만들거나 확인한다
//     2-0-1. 한국어 커밋 검사를 건다(lib/launch/commit-check.ts). 에이전트를 보지 않는다. 그 워크트리에만 걸리는 git 설정 core.hooksPath 를
//        워크트리 git 관리 폴더의 훅 폴더로 두고, 훅 pre-commit 이 금지어가 든 .md 커밋을 거절한다(docs/adr/036-worker-commit-korean-check.md).
//        걸었으면 진행 줄 `한국어 커밋 검사를 걸었다: <훅 폴더>` 를 낸다. 걸지 않았으면 `COMMIT-CHECK-SKIP <이유>`(주 checkout, 원격 환경 옵션,
//        검사기 번들 없음, 워크트리에 사용자가 둔 core.hooksPath, 켤 수 없는 공유 설정), 쓰지 못했으면 `COMMIT-CHECK-FAIL <이유>` 를 stdout 에 낸다.
//        그 줄이 나온 worker 의 커밋은 검사받지 않는다. git 작업 트리가 아닌 폴더는 알리지 않는다. 어느 결과든 띄운다.
//        config.json 의 worker.commit_check 가 false 면 걸지 않고, 앞서 건 훅이 있으면 푼 뒤 진행 줄만 낸다. 풀지 못하면 `COMMIT-CHECK-FAIL` 이다.
//        그 값은 워크트리를 만들기 전에 읽고, true 나 false 가 아니면 설정 오류(2)로 멈춘다
//     2-0. --agent codex 이고 코디네이터 환경에 SSH_AUTH_SOCK 이 있으면 그 워크트리에만 걸리는 git 설정 core.sshCommand 에
//        `ssh -o IdentityAgent=<소켓>` 을 둔다(lib/launch/ssh-agent.ts). Codex 의 `inherit = "core"` 가 SSH_AUTH_SOCK 을 빼 git 의 SSH 인증이
//        막히는 것을 막는다. worker-start 에는 Codex 인자(-c)를 넘길 옵션이 없다. 이미 정한 core.sshCommand 는 덮지 않고, 설정이 실패해도 띄운다.
//        로컬 Codex worker 에는 일반 ssh 가 명령 단위로 읽을 소켓도 설정한다. 새 Task 의 첫 지시 줄과 띄우기 출력에 사용법을 적는다.
//     2-1. 리뷰 worker 준비. 지시서에 `리뷰 PR: #<N>` 줄(lib/review/review.ts 의 reviewPrOfSpec)이 있을 때만 한다. 새 워크트리도 --worktree 도 같다.
//        PR head 는 이 프로세스가 주 checkout 에서 `git fetch origin +refs/pull/<N>/head:refs/orch/review/pr-<N>-<UUID>` 로 받는다.
//        worker 가 직접 fetch 하지 않게 하려는 것이다. 원격이 SSH 별칭이면 worker 세션에서는 인증이 막혔다(10-31 실측).
//        받은 커밋을 읽은 뒤 그 임시 ref 는 지운다. 받지 못하면 `리뷰 PR head 를 받지 못했다` 를 내고 1 이다.
//        워크트리가 이미 그 커밋에 detached 로 있으면 `REVIEW-CHECKOUT #<N> <SHA> 이미 준비됨` 을 내고 아래 준비 명령을 다시 돌리지 않는다.
//        같은 커밋이어도 브랜치에 붙어 있으면 아래처럼 detached 로 꺼낸다.
//        아니면 커밋 안 된 변경이 없는지 보고(있으면 1) `git checkout --detach <SHA>` 로 그 커밋에 둔 뒤 `REVIEW-CHECKOUT #<N> <SHA>` 를 낸다.
//        PR head 를 받지 못해 멈춘 워크트리를 --worktree 로 다시 띄우면 여기서 다시 꺼낸다. 기준 브랜치 커밋으로 worker 가 뜨지 않는다.
//        공유 저장소에 로컬 브랜치(`pr-<N>`)를 만들지 않는다. 워크트리를 만든 브랜치는 remove-worktree --delete-branch 가 reflog 로 찾아 지운다.
//        config.json 의 review.prepare(bash 명령 문자열)가 있으면 꺼낸 뒤 그 워크트리에서 한 번 돌린다. 저장소가 정한 생성물 준비 명령이다.
//        환경에 ORCH_REVIEW_PR(<N>)과 ORCH_REPO(주 checkout)를 둔다. 시간 제한은 PREPARE_MS(30분)이고 그룹 전체를 끝낸다.
//        끝나면 `REVIEW-PREPARE <종료 코드>` 를 낸다. 0 이 아니면 출력 끝 20줄과 경고를 stderr 에 내고 그대로 띄운다.
//        생성물이 없어도 코드 읽기 리뷰는 할 수 있어서다. review.prepare 가 문자열이 아니면 설정 오류(2)다
//     2-2. PR 전 검증 worker 준비. `리뷰 PR:` 줄이 없고 `검증 대상: \`<브랜치>\` [<SHA>]` 줄(lib/review/review.ts 의 verifyTargetOfSpec)이 있을 때만 한다.
//        줄 꼴이 틀리면 워크트리를 만들기 전에 `거부:` 를 내고 2 다. 주 checkout 에서 `git fetch origin +refs/heads/<브랜치>:refs/orch/verify/<해시>-<UUID>` 로
//        브랜치 끝을 받고 임시 ref 는 지운다. SHA 를 적었으면 그 커밋, 아니면 브랜치 끝을 꺼낸다. 받지 못하거나 SHA 가 그 브랜치에 없으면 1 이다.
//        꺼내기와 준비 명령은 2-1 과 같고 출력은 `VERIFY-CHECKOUT <브랜치> <SHA>` 다. 준비 명령 환경에는 ORCH_REVIEW_PR 대신 ORCH_VERIFY_BRANCH 를 둔다.
//        검증 worker 가 직접 detached 로 옮기지 않게 하려는 것이다. 정리는 cleanup/steps/worktrees.ts 머리 주석의 「검증 워크트리」 가 맡는다
//     3. before-launch 이벤트를 낸다. 결과가 pass 나 none 이 아니면(거부, 실패, 시간 초과, 잠금 실패) 띄우지 않고 1 이다.
//        거부만 보고 실패를 지나치면 죽은 핸들러가 막으려던 띄우기를 하게 된다(docs/features/orch/orch-events/flow.md 「핸들러 결과에 따른 동작」 의 「거부처럼 멈춘다」)
//     4. `orca worktree list` 에 그 경로가 보일 때까지 기다린다
//     5. worker-start 로 띄우고 --watch 초 동안 단계를 본다
//        실패하면 출력의 error 를 `worker-start 오류: <code>: <message>` 한 줄로 낸다
//        단계는 `worker-show --full` 의 worker.stage 다. --full 없이 읽은 줄인 보기는 이 키가 없어 늘 「단계 없음」 으로 보였고,
//        살아 일하는 worker 를 abandon 하고 같은 워크트리에 하나 더 띄웠다(2026-11-02 세 번)
//        --watch 초가 지나도 worktree_creating 이거나 단계가 없으면 일하는 흔적을 본다(아래 「일하는 흔적」).
//        흔적이 있으면 `<dispatch> 단계는 <단계> 지만 일하는 흔적이 있어(<근거>) 다시 띄우지 않는다` 를 내고 그대로 LAUNCHED 다
//        흔적을 확인하지 못하면 `STALLED-START <dispatch> <단계 또는 -> watch=<초>s,no-signs-of-life terminal=<handle 또는 -> screen=<화면 상태>` 와 종료 코드 1 로 멈춘다.
//        시간 초과나 흔적 부재는 종료 증거가 아니다. abandon 과 재시도는 하지 않고 코디네이터가 화면을 보고 판단한다
//        멈춤도 재개·정리용 launched-workers 기록, 보드와 worker-launched 이벤트는 남긴다. 배정 통계의 성공 이력은 남기지 않는다
//     사람 대기: worker-start 가 실패했어도 receipt 의 blockedReason 이 첫 화면 대기(agent-trust-workspace)이고 dispatch 가 있으면
//        worker 는 이미 떠서 사람의 선택을 기다린다. `LAUNCH-WAITING-PERSON <dispatch> <터미널 또는 -> <워크트리> <이유>` 를 내고
//        멈춤과 같이 기록, 보드, worker-launched 를 남긴 뒤 1 로 끝난다. 예전에는 START-FAIL 로만 끝나 사람이 고른 뒤 일한 worker 가 보드에 없었다(2026-12-04)
//     시작 실패 기록: 그 밖의 실패 receipt 에 dispatch 와 Task 가 있으면 launched-workers 기록만 남기고
//        stderr 에 `--task <Task> --retry-of <dispatch>` 를 넣은 전체 명령을 낸다. 이때 --worktree 명령은 내지 않는다. 기록이 없으면 --retry-of 가 「이력에서 찾지 못했다」 로 거절했다(2026-12-04)
//        receipt 에 dispatch 가 없으면(Orca 연결이 끊긴 실패) 기록하지 못한다. 그 dispatch 로 --retry-of 를 주면 Orca 의 worker-show 로 같은 Task 인지 확인하고 그 Task 의 앞 기록을 쓴다(launchForRetry)
//        receipt 의 키 위치는 Orca 버전마다 달라 dispatchId, taskId, runId, blockedReason 이름으로 깊이 찾는다(failedStartOf)
//     Grok: --agent grok 이면 첫 지시 끝에 워크트리의 AGENTS.md 를 먼저 읽으라는 문장을 붙인다. ~/.grok/config.toml(GROK_HOME)에
//        paths.extra_rule_dirs 가 없으면 개인 지침을 받지 못한다고 stderr 에 경고한다(grokRules)
//     일하는 흔적(하나라도 있으면): dispatch 의 lastHeartbeatAt, dispatch.status 가 running, worker-start 직전과 비교해
//        워크트리의 HEAD 나 `git status --porcelain` 이 바뀜, worker 터미널 화면이 작업 중이거나 권한 확인 창(core/screen.ts)
//     6. `LAUNCHED <dispatch id> <워크트리>` 를 낸 뒤 worker-launched 이벤트를 낸다. 그 실패는 종료 코드를 바꾸지 않는다.
//        짧은 출력(진입점의 orch worker launch, lib/output.ts)은 `LAUNCHED <dispatch id> <터미널 또는 -> <워크트리>` 이고, worker-start 가 성공할 때마다
//        `LAUNCH-EFFECTIVE <launch.effective 의 JSON 한 줄 또는 ->` 를, 실패하면 receipt 전체를 `START-FAIL <receipt 한 줄>` 로 낸다. 거부는 `REFUSED <이유 첫 줄>`,
//        행과 다른 worker 의 후보 밖 이유가 있으면 LAUNCH-EFFECTIVE 와 기록의 effective.candidateOverride 에 행·에이전트·모델·effort·이유를 남긴다.
//        effort 가 다르면 effortLimit 에 행의 값을 남긴다.
//        시작 확인 시간 초과는 `STALLED-START <dispatch> <단계 또는 -> <근거>` 다. 성공으로 알리지 않고 기록·이벤트 처리를 마친 뒤 1 로 끝난다.
//        첫 화면의 사람 대기는 `LAUNCH-WAITING-PERSON <dispatch> <터미널 또는 -> <워크트리> <이유>` 다. 종료 코드는 멈춤과 같은 1 이다.
//        ack 줄과 REVIEW-*, SSH-AGENT*, COMMIT-CHECK-* 판정 줄 밖의 진행 줄과 worker-start JSON 은 내지 않는다
//        그에 앞서 띄운 worker 의 터미널 handle, dispatch id, 워크트리와 브랜치를 orch 상태 폴더에 기록한다(lib/launch/launched.ts).
//        cleanup-sweep 이 그 터미널을 코디네이터의 것으로 알아보는 근거다. 다시 띄우기와 `--terminal` 이어 쓰기도 새 dispatch 로 기록한다.
//        기록 실패는 stderr 로만 알리고 LAUNCHED 와 종료 코드는 유지한다.
//        붙인 worker 는 `BOARD-ATTACH <항목> <역할>` 한 줄을 낸다. PR 줄에 붙었으면 `BOARD-PR-ROW <항목> PR<번호> <이름>` 도 낸다.
//        보드가 있으면 지시서의 항목 id, 제목과 마일스톤 단계(lib/board/milestones.ts)로 doing 항목을 갱신한다. 실패는 stderr 로 알리고 LAUNCHED 는 유지한다.
//        설정이 보드를 가리키는데 파일이 없으면 그 사실을 알린다.
//        지시서의 항목 id 를 붙일 보드가 대상 저장소에 없으면 `BOARD-MISS <항목 또는 -> <파일>`, 이 세션의 /board 창이 다른 보드를 보면
//        `BOARD-OTHER <파일>` 한 줄을 stderr 에 낸다(lib/board/board-window.ts). LAUNCHED 와 종료 코드는 유지한다.
//        핸들러의 실패와 이벤트 실행기의 예외(설정 파일 오류, state 폴더를 쓰지 못함 같은 것)가 모두 그렇다.
//        stderr 에 `worker-launched 를 내지 못했다: <이유>` 를 남긴다. worker 가 이미 떠 있어 코디네이터는 LAUNCHED 를 믿고 다음 단계로 가야 한다
//     새로 만든 워크트리는 띄우지 못하고 멈춰도 남긴다. 지시서의 브랜치 이름을 다시 쓸 때 사람이 판단할 근거라서다.
//     그때 stderr 에 `--worktree` 로 이어 띄우는 명령(`node --disable-warning=ExperimentalWarning <이 파일의 절대경로> ...`)을 낸다.
//     worker-start 가 이미 성공했으면 내지 않는다(같은 일의 Task 가 하나 더 생긴다)
//
// 이벤트 입력(lib/coordinator/events.ts 머리 주석의 「이벤트별 필드」):
//     repo     --repo, --worktree 로 불렀으면 그 경로의 주 checkout
//     base     --base, 없으면 지시서의 pr_base, 없으면 origin/HEAD 의 브랜치, 그것도 없으면 빈 문자열. 앞의 `origin/` 은 뗀다(--base origin/main 도 main)
//     run      --run, 없으면 null
//     worker   task, dispatch, terminal, worktree(절대경로), spec(절대경로). before-launch 의 task 는 --task, terminal 은 WORKER_ARGS 의
//              --terminal 이고 dispatch 는 null 이다. worker-launched 의 task 는 worker-start 결과, dispatch 는 LAUNCHED 의 id,
//              terminal 은 마지막 worker-show 의 worker.agentTerminalHandle, dispatch.assigneeHandle, WORKER_ARGS 의 --terminal 순이다
//     branch   워크트리의 현재 브랜치. 없으면 null
//     agent, model, effort   WORKER_ARGS 의 값. 없으면 null
//
// 대기를 등록할 때 맡을 상주 루프가 없으면 LAUNCH-QUEUED 줄에 자동 재시도가 멈춘 이유와 해결 방법을 적는다.
// 종료 코드: 0 LAUNCHED, LAUNCH-QUEUED, 1 STALLED-START, LAUNCH-WAITING-PERSON, 거부, 실행 실패, before-launch 가 막음, 리뷰 PR head 를 받거나 꺼내지 못함, 2 사용법 오류, --repo 를 저장소 루트로 풀지 못함(lib/coordinator/main-coordinator.ts 의 resolveRepoArg), orch 폴더 미이전, 설정 파일 오류,
//            3 --terminal 의 터미널이 에이전트를 인식하지 못함(agent_unconfigured),
//            4 --agent 에 없는 --model, 그 모델이 지원하지 않는 --effort, `후보 밖:` 으로 고른 낡은 세대(MODEL-OUTDATED)(worktree 를 만들기 전에 멈춘다),
//            5 spec-lint 가 막을 발견을 냈고 --lint-ack 이 없거나, 넘길 수 없는 발견을 냈다. 단계 불일치만 있고 같은 항목의 정리가 돌면 LAUNCH-QUEUED 다(worktree 를 만들기 전에 멈춘다)
//
// 다시 시도: 대기열이 다시 부른 실행이 worker-start 전에 네트워크 오류, 원격의 5xx, 요청이 잦다는 거절, 초기화 시각을 아는 사용 한도로 멈추면
//            stderr 에 `LAUNCH-RETRY <JSON>` 을 낸다. 대기열이 이 줄로 항목을 남길지 정한다(lib/launch/launch-retry.ts). 종료 코드는 그대로다.
//
// 환경 변수: ORCA, MAKE_WORKTREE 로 실행 도구를 바꾼다. 첫 지시 줄은 spec-line.ts 의 specLine 을 같은 프로세스에서 부른다. ORCA_CLAUDE_PROFILES 로 0-2 의 프로필 폴더를 바꾼다. ORCH_WORKER_PATH 는 0-3 이 보는 worker 셸의 PATH 를 정하고, ORCH_WORKER_SHELL 은 그 셸을 정한다. 도구는 확장자로 인터프리터를 고른다(lib/proc.ts 의 scriptCommand).
//            확인 간격(초)은 LAUNCH_POLL=5, LAUNCH_WT_WAIT=30, LAUNCH_WT_POLL=2, LAUNCH_MODEL_WAIT=60 이 기본값이다. 소수도 받는다.
//
// 옵션은 고유 접두로 줄여 쓸 수 있다(lib/args.ts). WORKER_ARGS 는 펼치지 않는다.

import { callerRun, guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { artifactBoardId, boardQuery, newBoardItemId, readBoard, registerBoard, specItemId } from "../lib/board/board.ts"
import { findBoardItem, isNextStageMismatch } from "../core/board-find.ts"
import { ignoredPrs } from "../lib/board/board-unmatched.ts"
import { specLine } from "../spec/spec-line.ts"
import { fixedRecommend, lintSpecs, renderFinding, UsageError as LintUsageError, type Finding, type LintOptions } from "../spec/spec-lint.ts"
import { prNumbers } from "../core/board-pr-stages.ts"
import { boardWorkerRows } from "../core/board-workers.ts"
import { boardPath } from "../lib/board/board-file.ts"
import { launchBoardNotice } from "../lib/board/board-window.ts"
import { featureStageText } from "../core/feature-stages.ts"
import { issueLine } from "../core/issue-text.ts"
import { issuesConfig, launchIssueInput, linkPreparedIssue, prepareIssue, tellsConditions, type Prepared } from "../lib/board/issues.ts"
import { expandArgs } from "../lib/args.ts"
import { readKeys } from "../core/config-zone.ts"
import { ConfigError, loadConfig } from "../lib/config.ts"
import { fire, handlerFile } from "../lib/coordinator/events.ts"
import type { FireContext } from "../lib/coordinator/events.ts"
import { atomicWrite, isFile, realPath } from "../lib/fs.ts"
import { homeOf, profilesRoot, selectedReadiness } from "../lib/accounts/claude-profile.ts"
import { checkInstallPaths } from "../lib/install-record.ts"
import { checkLaunchSettings } from "../lib/accounts/model-check.ts"
import { claudeGeneration, codexGeneration, parseModel, pinnedCheck, readCodexModels, sameFamily, type Generation, type WorkerHome } from "../lib/accounts/model-generation.ts"
import { claudeModelOf } from "../lib/usage/tokens-claude.ts"
import { defaultBase, git, mainCheckout, remoteBranch } from "../lib/git.ts"
import { lintLine } from "../lib/help/spec.ts"
import { launchNext } from "../lib/help/worker.ts"
import { launchesAt, readLaunch, recordLaunch } from "../lib/launch/launched.ts"
import { recordDispatchLink } from "../lib/board/dispatch-links.ts"
import type { CandidateOverride, Effective } from "../lib/launch/launched-workers.schema.ts"
import type { RoutingAllocation } from "../lib/launch/work-assignments.schema.ts"
import { closeTerminal, orca, orcaBin, repoRegistered, repoVisibility, repoVisibilityActions, withFull } from "../lib/orca.ts"
import { closeRechecked, idleShellVerdict, orcaTerminals, type Holder, type ShellTerminal } from "../lib/cleanup/idle-shells.ts"
import { holdersOf, REAL_HOST } from "../cleanup/steps/processes.ts"
import { writeReviewLaunch } from "../lib/review/review-launch.ts"
import { implementationOf } from "../lib/review/implementation-history.ts"
import { belowReviewFloor, reviewerFor, reviewFloorOf, type ReviewFloor } from "../lib/review/review-spec.ts"
import { github, jsonResult } from "../lib/github/port.ts"
import { pathOf, requireMigrated } from "../lib/paths.ts"
import { pidFileAlive } from "../lib/process.ts"
import { readScreen, screenLines } from "../core/screen.ts"
import { runAsync, scriptCommand, withRun } from "../lib/proc.ts"
import type { Runner } from "../lib/proc.ts"
import type { RunResult } from "../lib/proc.ts"
import { orchWord, scriptPath } from "../lib/commands.ts"
import { shQuote } from "../lib/py.ts"
import { emit, oneLine, short } from "../lib/output.ts"
import type { Rule } from "../lib/output.ts"
import { installCommitCheck, removeCommitCheck } from "../lib/launch/commit-check.ts"
import { configureShellSshAgent, configureSshAgent } from "../lib/launch/ssh-agent.ts"
import { checkWorkerOrch } from "../lib/launch/worker-path.ts"
import { oldQueueWarnings } from "../lib/verification/old-queue.ts"
import { assignRegistered, registerSpec } from "../lib/verification/register.ts"
import { reviewPrOfSpec, verifyTargetOfSpec } from "../lib/review/review.ts"
import {
  assignedWorkId,
  claimAssignment,
  releaseStalePending,
  rememberAssignmentReceipt,
  sameSpecKey,
  settleAssignment,
  STALE_START_MS,
  workAssignments,
  type AssignmentClaim,
} from "../lib/launch/work-assignment.ts"
import { startProbe } from "../lib/launch/pending-start.ts"
import { lastLaunchOfTask, latestTerminal, launchForRetry, launchHistory, recordHistory, specCounts } from "../lib/launch/launch-history.ts"
import { candidateOverrideOf, pinnedSelection, riskyWord, routingPin, rowWorkers, selectionVerdict } from "../lib/spec/selection.ts"
import { MODEL_TABLE, type ModelTable } from "../core/model-table.ts"
import { limitRowOf } from "../lib/accounts/limit-table.ts"
import { gradeOf } from "../lib/accounts/model-grade.ts"
import { codexCapBlock, recentCodexWeekly } from "../lib/accounts/codex-cap.ts"
import { commonModel } from "../lib/accounts/codex-limits.ts"
import { launchLimits, type LimitReading } from "../lib/accounts/launch-limits.ts"
import { terminalRows } from "../lib/worker/sessions.ts"
import { limitCheckFor, limitResetAt } from "../lib/worker/worker-limited.ts"
import { isPolicyCandidate, type PolicyCandidate, type StoredRow as RoutingPolicyRow } from "../lib/usage/routing-policy.schema.ts"
import { readRoutingSnapshot, snapshotTop } from "../lib/usage/routing-snapshot.ts"
import { normalizePolicyCandidate } from "../lib/usage/routing-policy.ts"
import { canonicalEffort, sameCandidate as samePolicyCandidate, sameWorker } from "../core/model-names.ts"
import type { Worker } from "../core/routing-candidates.ts"
import { recordLimitCycles } from "../lib/usage/limit-cycles.ts"
import { allocateRouting } from "../lib/usage/routing-allocation.ts"
import { claimStartRefusal } from "../lib/launch/claim-start.ts"
import { readLoop } from "../lib/coordinator/loop.ts"
import { boardMoved, connectWaitItem, type WaitBoard } from "../lib/cloud/board.ts"
import { cloudText, placedMeta, workPlace, type WorkPlace } from "../lib/cloud/work-place.ts"
import { codexEnabled, codexVerdict, cloudEnabled, cloudLoop, cloudTarget, cloudVerdict, MAC_FIX, prBaseOf } from "../lib/cloud/gate.ts"
import { macWork } from "../lib/cloud/mac-work.ts"
import type { ModelSwap } from "../lib/launch/launch-wait-row.ts"
import { cloudRefusal, sessionRefusal } from "../lib/cloud/records.ts"
import {
  admitLaunch,
  LaunchRefused,
  deferLaunch,
  launchWaitLoopWarning,
  launchWaitRoot,
  dropHanded,
  releaseHeld,
  type LaunchRequest,
  launchWaits,
  lowerWaitItem,
  newWorkOfSpec,
  queueCloudFirst,
  raiseCloudWaits,
  REPLAY_FROM,
  REPLAY_ID,
  TAKES_OVER,
  REPLAY_RUN,
  replayHandedOver,
  START_CALL,
  START_FENCED,
  verificationNumber,
} from "../lib/launch/launch-queue.ts"
import { currentTicket, requestStart, UNSENT, UNCERTAIN } from "../lib/launch/start-channel.ts"
import { ghTransient, gitTransient, retryLine, type LaunchRetry } from "../lib/launch/launch-retry.ts"
import { launchLoopRuns, otherLoopRepo, resolveRepoArg } from "../lib/coordinator/main-coordinator.ts"
import type { WorkerLease } from "../lib/machine/machine-capacity.ts"
import { loadMachineSection } from "../lib/machine/machine-config.ts"
import { withRepoReads } from "../lib/machine/work-repo.ts"
import { releaseRelaunchesAt } from "../lib/launch/relaunch-hold.ts"
import { blockedWindows, chooseWithinLimits, exhaustedWindows, refusalLines, withUsageCap, type LimitEvidence } from "../core/model-limits.ts"
import { keepHookTrust, pendingSummary, type HookTrust } from "../lib/accounts/codex-hook-trust.ts"
import type { Candidate } from "../lib/spec/spec.ts"
import { reservedLine, reserveRequestsOf, withReservedBlock } from "../lib/spec/spec-reserve.ts"
import type { Reserved } from "../lib/spec/spec-reserve.ts"
import { launchSkipsPr } from "../lib/spec/completion.ts"
import {
  artifactInstruction,
  autoStepNumberOf,
  boardIdOf,
  boardNewOf,
  branchesOf,
  coordinatorCommandWarning,
  experimentOf,
  featureStagesOf,
  launchBranch,
  liveSpecPaths,
  SELECTION_FORMAT,
  selectionsOf,
  siblingSpecs,
} from "../lib/spec/spec.ts"
import { recordStepLaunch } from "../lib/advance/auto-advance.ts"
import { receivedCommon, workerSpecLine as copiedWorkerSpecLine, writeOwnFile, writeWorkerCommon } from "../lib/launch/worker-spec-copy.ts"
import { commonRefOf, readCommonDocument } from "../lib/spec/common-document.ts"
import { cloudOnlySpec, readSpecFrontmatter, specDiagnostics, specOutputPaths, type SpecFrontmatter } from "../lib/spec/spec-frontmatter.ts"
import { prRowsOf } from "../../../../modules/work-board/pr-rows.ts"
import { rethrowUnavailable } from "../lib/folder-place.ts"
import { movePartsBeforeLaunch } from "../lib/layout/folder-move.ts"
import { existsMoved } from "../lib/folder-paths.ts"

const USAGE = [
  "사용법: launch-worker.ts --spec FILE (--repo DIR --name NAME | --worktree DIR | --repo DIR --task ID)",
  "            [--task ID [--retry-of DISPATCH] [--preflight]] [--base BRANCH] [--resume-remote] [--run ID] [--watch SEC] [--lint-ack REASON] [--dirty-ack REASON] [--grade-ack REASON] [--impl-agent claude|codex|grok] [--open-pr-ack REASON]",
  "            [--origin returned|stopped --continued-from DISPATCH | --follows DISPATCH] [--limited-provider claude,codex,grok] -- WORKER_ARGS...",
].join("\n")
// worker-start 는 에이전트가 뜰 때까지, make-worktree 는 fetch 와 worktree add 가 끝날 때까지 기다린다. 기본 60초로는 모자랄 수 있다
const LONG_MS = 600_000
// 리뷰 생성물 준비(review.prepare)의 시간 제한. 저장소의 생성기를 모두 돌리는 명령이라 띄우기보다 길게 준다
const PREPARE_MS = 1_800_000
const PREPARE_TAIL = 20

class Stop extends Error {
  code: number
  constructor(message: string, code: number) {
    super(message)
    this.code = code
  }
}

// 짧은 출력(진입점의 orch worker launch)의 줄 규칙. 거부 이유는 첫 줄만 판정 줄로 남긴다. ack 줄은 띄운 근거라 그대로다
const SHORT_RULES: Rule[] = [
  [/^거부: ([^\n]*)/, (m) => `REFUSED ${m[1]}`],
  [/^((?:lint|dirty|grade|open-pr)-ack: .*)$/, (m) => m[1]],
]

function out(line: string): void {
  // 여러 줄 거부(남은 터미널 목록, 변경 목록)는 첫 줄의 규칙만 탄다. 나머지 줄은 판정 줄이 아니라 빠진다
  if (short() && line.startsWith("거부: ")) emit(line.split("\n")[0], SHORT_RULES)
  else emit(launchNext(line), SHORT_RULES)
}

function err(line: string): void {
  process.stderr.write(`${line}\n`)
}

function seconds(name: string, fallback: string): number {
  const value = Number(process.env[name] ?? fallback)
  if (!Number.isFinite(value) || value < 0) throw new Stop(`${name} 는 0 이상의 초여야 한다: ${process.env[name]}`, 2)
  return value
}

// Python 의 `{초:g}` 와 같은 꼴. 유효 숫자 여섯 자리이고 끝의 0 을 지운다. 0.1 을 세 번 더한 값이 0.30000000000000004 가 아니라 0.3 이다
function secondsText(value: number): string {
  const [mantissa, exponent] = value.toExponential(5).split("e")
  const power = Number(exponent)
  if (power < -4 || power >= 6) {
    const digits = mantissa.replace(/\.?0+$/, "")
    return `${digits}e${power < 0 ? "-" : "+"}${String(Math.abs(power)).padStart(2, "0")}`
  }
  const fixed = value.toFixed(Math.max(0, 5 - power))
  return fixed.includes(".") ? fixed.replace(/\.?0+$/, "") : fixed
}

// 결과 JSON 의 result 에서 key 후보를 | 로 나눠 차례로 읽는다. 처음 나온 빈 값 아닌 것을 문자열로 낸다. 없으면 빈 문자열.
// 후보를 여럿 보는 것은 Orca 버전에 따라 같은 값이 다른 자리에 오기 때문이다(dispatch.id 와 dispatchId 같은 것).
// 한 자리만 보다 놓치면 이미 뜬 worker 의 dispatch id 를 읽지 못해 실패로 알리게 된다.
// worker-start 실패 출력의 receipt 한 줄. JSON 이면 줄바꿈 없이 다시 쓰고, 아니면 stdout 과 stderr 를 한 줄로 잇는다
function receiptLine(result: RunResult): string {
  try {
    return JSON.stringify(JSON.parse(result.stdout))
  } catch {
    return oneLine(`${result.stdout} ${result.stderr}`) || "-"
  }
}

function jget(text: string, keys: string): string {
  let result: unknown
  try {
    result = (JSON.parse(text) as { result?: unknown }).result
  } catch {
    return ""
  }
  for (const key of keys.split("|")) {
    let value: unknown = result
    for (const part of key.split(".")) {
      value = typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>)[part] : undefined
    }
    if (value !== undefined && value !== null && value !== "") return typeof value === "string" ? value : JSON.stringify(value)
  }
  return ""
}

// Grok 은 저장소의 AGENTS.md 를 프로젝트 규칙으로 읽지 않고, ~/.claude/CLAUDE.md 의 @ 참조도 펼치지 않는다(grok 1.0.100 실측, 2026-12-04).
// 첫 지시에 AGENTS.md 를 읽으라는 문장을 붙이고, 개인 지침 폴더를 읽게 하는 설정(paths.extra_rule_dirs)이 없으면 경고한다
export function grokRules(worktree: string, grokHome = process.env.GROK_HOME || join(homedir(), ".grok")): { line: string; warning: string | null } {
  const agents = join(worktree, "AGENTS.md")
  const line = existsSync(agents) ? ` 일을 시작하기 전에 ${agents} 를 읽고 따른다.` : ""
  const config = join(grokHome, "config.toml")
  let text = ""
  try {
    text = readFileSync(config, "utf8")
  } catch {
    /* 설정 파일이 없으면 extra_rule_dirs 도 없다 */
  }
  const ruleDirs = /^\s*extra_rule_dirs\s*=\s*\[\s*["']/m.test(text)
  return { line, warning: ruleDirs ? null : `Grok 이 개인 지침 폴더를 읽지 않는다. ${config} 의 [paths] 에 extra_rule_dirs = ["<개인 지침 폴더>"] 를 더하라고 사용자에게 알린다` }
}

// 실패한 worker-start receipt 에서 dispatch, Task, 터미널, 사람 대기 이유를 찾는다. Orca 는 실패 receipt 를 result 나 error 아래 어디에 둘지
// 버전마다 달라 이름으로 깊이 찾는다. 못 찾은 값은 null 이다
export function failedStartOf(text: string): { dispatch: string | null; task: string | null; run: string | null; terminal: string | null; blockedReason: string | null } {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { dispatch: null, task: null, run: null, terminal: null, blockedReason: null }
  }
  const find = (names: string[]): string | null => {
    const queue: unknown[] = [parsed]
    while (queue.length) {
      const value = queue.shift()
      if (typeof value !== "object" || value === null) continue
      if (Array.isArray(value)) {
        queue.push(...value)
        continue
      }
      for (const name of names) {
        const hit = (value as Record<string, unknown>)[name]
        if (typeof hit === "string" && hit) return hit
      }
      queue.push(...Object.values(value))
    }
    return null
  }
  return {
    dispatch: find(["dispatchId"]),
    task: find(["taskId"]),
    run: find(["runId"]),
    terminal: find(["agentTerminalHandle", "terminalHandle"]),
    blockedReason: find(["blockedReason"]),
  }
}

// 시작이 실패가 아니라 사람의 선택을 기다리는 첫 화면 대기. 사람이 고르면 Orca 가 지시를 넣고 worker 가 일을 이어 간다
const PERSON_WAITS = new Set(["agent-trust-workspace"])

// 워크트리의 HEAD 와 `git status --porcelain`. 읽지 못하면 빈 문자열이다
function worktreeSnapshot(worktree: string): string {
  const head = git(worktree, ["rev-parse", "HEAD"])
  const status = git(worktree, ["status", "--porcelain"])
  if (head.code !== 0 || status.code !== 0) return ""
  return `${head.stdout.trim()}\n${status.stdout}`
}

// 머리 주석의 「일하는 흔적」. 흔적 근거와 터미널·화면 관측을 함께 돌려 멈춤 보고에 쓴다.
// worker 의 Claude 세션 기록에 첫 응답 모델이 적힐 때까지 LAUNCH_MODEL_WAIT 초(기본 60)를 LAUNCH_POLL 간격으로 기다린다. 0 이면 보지 않는다.
// 끝내 못 읽으면 null 이다. 띄우기는 이미 끝났으므로 결과와 종료 코드에 영향이 없다
async function claudeModelId(worktree: string, since: number): Promise<string | null> {
  const wait = seconds("LAUNCH_MODEL_WAIT", "60")
  if (wait <= 0) return null
  const poll = Math.max(seconds("LAUNCH_POLL", "5"), 0.5)
  for (let spent = 0; ; spent += poll) {
    const found = claudeModelOf(worktree, since)
    if (found || spent >= wait) return found
    await sleep(poll * 1000)
  }
}

async function signsOfLife(
  show: string,
  worktree: string,
  snapshot: string,
  call: (args: string[], timeoutMs?: number) => Promise<RunResult>,
): Promise<{ evidence: string; terminal: string; screen: string }> {
  const observation = { terminal: jget(show, "worker.agentTerminalHandle|dispatch.assigneeHandle|terminal") || "-", screen: "unavailable" }
  if (jget(show, "dispatch.lastHeartbeatAt")) return { ...observation, evidence: `heartbeat ${jget(show, "dispatch.lastHeartbeatAt")}` }
  if (jget(show, "dispatch.status") === "running") return { ...observation, evidence: "dispatch running" }
  const now = worktreeSnapshot(worktree)
  if (snapshot && now && now !== snapshot) return { ...observation, evidence: "워크트리 변경" }
  if (observation.terminal !== "-") {
    const read = await call(["terminal", "read", "--terminal", observation.terminal, "--screen", "--json"])
    let result: Record<string, unknown> = {}
    try {
      result = ((JSON.parse(read.stdout) as { result?: Record<string, unknown> }).result ?? {}) as Record<string, unknown>
    } catch {
      result = {}
    }
    observation.screen = read.code === 0 ? readScreen(screenLines(result)).state : "unknown"
    if (observation.screen === "working" || observation.screen === "permission") return { ...observation, evidence: `터미널 화면 ${observation.screen}` }
  }
  return { ...observation, evidence: "" }
}

// --json 응답의 오류 값만 본다. 메시지나 stderr에 우연히 나온 오류 이름은 거절 증거가 아니다.
function startErrorFields(text: string): { code: string; message: string } {
  let parsed: { error?: unknown; result?: { error?: unknown } }
  try {
    parsed = JSON.parse(text)
  } catch {
    return { code: "", message: "" }
  }
  const found = parsed?.error ?? parsed?.result?.error
  if (typeof found === "string") return { code: found, message: "" }
  if (typeof found !== "object" || found === null) return { code: "", message: "" }
  const { code, message } = found as { code?: unknown; message?: unknown }
  return { code: typeof code === "string" ? code : "", message: typeof message === "string" ? message : "" }
}

// Orca 가 반환한 실패 응답에서 생성된 자원이 없을 때 최초 배정을 해제할 수 있다.
function rejectedBeforeStart(result: RunResult, priorTask: string | null): boolean {
  if (result.code <= 0 || result.timedOut) return false
  if (!startErrorFields(result.stdout).code && !jget(result.stdout, "failedStage")) return false
  const failed = failedStartOf(result.stdout)
  const dispatch = failed.dispatch || jget(result.stdout, "dispatch.id|worker.dispatchId")
  const task = failed.task || jget(result.stdout, "task.id|dispatch.taskId")
  return !dispatch && (!task || task === priorTask)
}

// WORKER_ARGS 에서 옵션의 값. 없거나 값이 빠졌으면 null.
// 새 터미널의 실행 환경을 확인한다. 원격 PATH 는 워크트리를 고른 뒤 remoteOrchProbe 에서 본다.
function launchEnvironmentReady(passthru: string[], remote: ReturnType<typeof remoteSelectorOf>, projectDirs: string[]): boolean {
  if (passthru.includes("--terminal")) return true
  if (passValue(passthru, "--agent") === "claude") {
    const root = profilesRoot()
    const profile = selectedReadiness(root)
    if (profile?.missing.length) {
      err(
        `거부: 선택된 Orca 의 Claude 프로필 ${profile.id} 에 ${profile.missing.join(", ")} 가 없어 worker 에게 플러그인과 지침이 보이지 않는다. 아래 명령으로 맞춘 뒤 다시 띄운다(--apply 를 빼면 목록만 본다)`,
      )
      err(`${orchWord()} worker link-profile ${profile.id} --apply`)
      return false
    }
    if (remote && !(remote.option === "--environment" && remote.args[1] === "local")) return true
    const configDir = profile ? homeOf(root, profile.id) : process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")
    const install = checkInstallPaths(configDir, projectDirs)
    if (install.lines.length > 0) {
      err(install.blocked ? "거부: Claude 플러그인 설치 경로를 찾지 못했다. 아래 안내에 따라 고친 뒤 다시 띄운다" : "경고: Claude 플러그인의 기록이 옛 경로를 가리킨다")
      for (const line of install.lines) err(line)
    }
    return !install.blocked
  }
  if (remote) return true
  const orchOnPath = checkWorkerOrch()
  if (orchOnPath.ok) return true
  err(`거부: worker 터미널에서 orch 를 부를 수 없다. ${orchOnPath.reason}. 지시서가 \`orch …\` 로만 부르므로 worker 가 첫 명령에서 막힌다. 아래대로 고친 뒤 다시 띄운다`)
  for (const line of orchOnPath.fix) err(line)
  return false
}

function passValue(passthru: string[], name: string): string | null {
  const at = passthru.indexOf(name)
  return at >= 0 && at + 1 < passthru.length ? passthru[at + 1] : null
}

// 띄우기와 다시 띄우기가 값을 읽는 WORKER_ARGS 옵션
const READ_WORKER_ARGS = ["--agent", "--model", "--effort", "--terminal", "--task", "--retry-of", "--worktree", "--spec"]

// 첫 `--` 뒤의 `--이름=값` 을 `--이름 값` 으로 나눈 argv. 뒤의 검사와 대기열은 띄어 적은 꼴만 읽는다
export function splitWorkerArgs(argv: string[]): string[] {
  const split = argv.indexOf("--")
  if (split < 0) return argv
  const words = argv.slice(split + 1).flatMap((word) => {
    const name = READ_WORKER_ARGS.find((option) => word.startsWith(`${option}=`))
    return name ? [name, word.slice(name.length + 1)] : [word]
  })
  return [...argv.slice(0, split + 1), ...words]
}

// 그 워크트리에 붙은 터미널(handle 과 제목). reuse 는 이어 쓸 터미널이라 뺀다. 읽지 못하면 Stop(1).
export function leftTerminals(worktree: string, reuse = ""): string {
  let rows: Record<string, unknown>[]
  try {
    rows = terminalRows()
  } catch (e) {
    throw new Stop(`거부: 남은 터미널을 확인할 수 없다: ${(e as Error).message}`, 1)
  }
  // Orca 는 링크를 푼 경로를 줄 수 있다. 부른 쪽이 링크로 적은 경로와도 맞춘다
  const target = realPath(worktree)
  return rows
    .filter((t) => typeof t?.worktreePath === "string" && realPath(t.worktreePath) === target && t.handle !== reuse)
    .map(
      (t) =>
        `${t.handle} ${Array.from(String(t.title ?? ""))
          .slice(0, 60)
          .join("")}`,
    )
    .join("\n")
}

export type IdleShellIo = {
  terminals: () => ShellTerminal[] | null
  holders: (path: string) => Holder[]
  close: (handle: string) => boolean
}
const IDLE_SHELL_IO: IdleShellIo = {
  terminals: orcaTerminals,
  holders: (path) => holdersOf(path, REAL_HOST),
  close: (handle) => closeTerminal(handle, { mode: "result" }).ok,
}

// 머리 주석 --worktree 의 빈 셸 닫기. reuse 는 이어 쓸 터미널이라 판정에서 뺀다. 닫은 handle 을 돌려준다.
// 목록을 읽지 못하거나, 판정이 남기라고 하거나, 닫기 바로 앞에서 끝난 탭의 셸이 다시 열려 있으면 거기서 멈춘다. 뒤의 남은 터미널 검사가 지금처럼 거부한다
export function closeIdleShells(worktree: string, reuse = "", io: IdleShellIo = IDLE_SHELL_IO): string[] {
  const listed = io.terminals()
  if (listed === null) return []
  // Orca 가 준 경로와 worktree(실경로)를 같은 꼴로 맞춘다. macOS 임시 폴더는 /var 와 /private/var 로 갈린다
  const terminals = listed.filter((t) => !reuse || t.handle !== reuse).map((t) => (typeof t.worktreePath === "string" ? { ...t, worktreePath: realPath(t.worktreePath) } : t))
  if (!terminals.some((t) => t.worktreePath === worktree)) return []
  const verdict = idleShellVerdict({ path: worktree, terminals, holders: io.holders(worktree) })
  if ("keep" in verdict) return []
  const closed: string[] = []
  const close = (handle: string) => {
    if (!io.close(handle)) return
    closed.push(handle)
    out(`LAUNCH-SHELL ${handle} 에이전트 없는 빈 셸을 닫았다`)
  }
  closeRechecked(verdict, close, io.terminals)
  return closed
}

// Orca 가 워크트리를 알아보지 못했을 때 원인을 짐작할 근거와 사용자 조치. 설정은 바꾸지 않는다.
function unrecognizedHelp(worktree: string, waited: number): string {
  const common = git(worktree, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  const commonDir = common.stdout.trim()
  const repo = common.code === 0 && commonDir ? dirname(commonDir) : null
  const value = repo ? repoVisibility(repo) : ""
  const lines = [
    `Orca 가 워크트리를 알아보지 못했다. \`orca worktree list\` 로 확인한다: ${worktree} (${secondsText(waited)}초 기다림)`,
    `  만든 경로: ${worktree}`,
    `  저장소의 externalWorktreeVisibility: ${value || "(읽지 못함)"}`,
  ]
  if (value === "hide" && repo) {
    lines.push("  hide 면 git worktree add 로 만든 워크트리를 Orca 가 외부 워크트리로 보고 숨긴다. 사용자가 아래 중 하나를 한다(스크립트는 설정을 바꾸지 않는다)")
    lines.push(repoVisibilityActions(repo))
  } else if (repo) {
    lines.push("  hide 가 아니면 Orca 가 아직 알아보지 못한 것일 수 있다. 잠시 뒤 `orca worktree list` 를 다시 보고, 계속 안 보이면 Orca 화면에서 등록한다")
  }
  return lines.join("\n")
}

function listed(worktree: string): boolean {
  const done = orca(["worktree", "list", "--limit", "1000", "--json"])
  if (done.code !== 0) return false
  let rows: unknown
  try {
    rows = (JSON.parse(done.stdout) as { result: { worktrees?: unknown } }).result.worktrees
  } catch {
    return false
  }
  if (!Array.isArray(rows)) return false
  const target = realPath(worktree)
  return rows.some((row) => realPath(String((row as { path?: unknown })?.path || "/nonexistent")) === target)
}

// 시작 브랜치. --base, 없으면 지시서의 pr_base 다. 둘 다 없거나 pr_base 가 기본 브랜치면 빈 문자열이라 부르는 쪽의 기본값을 쓴다.
// 사람이 인자를 주었는지 보는 곳(cloudWish, keptOptions)은 a.base 를 그대로 본다. 섞으면 pr_base 를 적은 작업이 클라우드 표시를 잃는다
function launchBase(a: Args, repo: string): string {
  if (a.base) return a.base
  const spec = readSpecFrontmatter(readFileSync(a.spec, "utf8"))
  const own = spec.format === "frontmatter" ? prBaseOf(spec.meta) : null
  return own && own !== (defaultBase(repo) ?? "main") ? own : ""
}

// 루프 검사가 상대경로 스펙을 읽을 곳. --worktree 면 그 워크트리, --resume-remote 면 origin/<지시서 브랜치>, 아니면 spec-lint 의 기본(origin/<base>)이다
function loopSource(a: Args, specPath: string): Pick<LintOptions, "specRoot" | "specRef"> {
  if (a.worktree) return { specRoot: realPath(a.worktree.replace(/^path:/, "")) }
  if (!a.resumeRemote) return {}
  let branch: string | undefined
  try {
    branch = branchesOf(readFileSync(specPath, "utf8"))[0]
  } catch {
    branch = undefined
  }
  return branch ? { specRef: `origin/${branch}` } : {}
}

// launch 가 stderr 에 보이는 spec-lint 줄. 막을 발견과 띄우는 지시서 자신의 발견은 줄마다 남긴다.
// 공통 지시서 표지처럼 그 밖 경고는 개수 한 줄로 줄이고, 전부 보려면 `orch spec lint` 를 안내한다.
// 같은 줄은 한 번만 낸다. 발견이 없으면 빈 문자열이다. 짧은 출력이면 orch spec lint 처럼 줄마다 판정 낱말을 붙인다
export function lintLaunchLines(findings: Finding[], specPath: string): string {
  const name = basename(specPath)
  const own = (finding: Finding) => finding.file !== null && (finding.file === name || finding.file.endsWith(`/${name}`))
  const brief = short()
  const seen = new Set<string>()
  const kept: string[] = []
  let rest = 0
  for (const finding of findings) {
    const line = brief ? lintLine(finding, renderFinding(finding)) : renderFinding(finding)
    if (seen.has(line)) continue
    seen.add(line)
    if (finding.blocking || own(finding)) kept.push(line)
    else rest += 1
  }
  if (rest > 0) kept.push(`spec-lint: 그 밖 경고 ${rest}건(orch spec lint ${specPath} 로 전부 본다)`)
  return kept.join("\n")
}

// --lint-ack 으로도 넘기지 못하는 막을 발견의 종류와 거부 글. 머리 주석의 「1-1」. 앞의 것부터 본다
const UNACKABLE: [kind: string, refusal: (ack: string | null, yaml: boolean) => string][] = [
  [
    "보드",
    (ack, yaml) => {
      const fields = yaml ? "`board.id`, `board.new: true`, `board.none`" : "`보드 항목 id: <id>`, `보드 항목: 새로`, `보드 항목 없음: <이유>`"
      return `거부: 보드 항목을 정하지 못한 지시서는 --lint-ack 으로도 넘기지 못한다. ${fields} 가운데 하나를 적는다${ack === null ? "" : ` (받은 --lint-ack: ${ack})`}`
    },
  ],
  [
    "전환",
    (ack) =>
      `거부: 저장소 설정 worker.require_frontmatter 가 켜져 처음 띄우는 줄 형식 지시서는 --lint-ack 으로도 넘기지 못한다. \`orch spec migrate <지시서>\` 로 YAML 프론트매터로 바꾼 뒤 띄운다${ack === null ? "" : `(받은 --lint-ack: ${ack})`}`,
  ],
  ["원격", () => "거부: 원격 조회를 허락한 Codex 지시서는 --lint-ack 으로도 넘기지 못한다."],
]

// 넘기지 못하는 막을 발견이 있으면 그 거부 글, 없으면 null
export function unackableRefusal(findings: Finding[], ack: string | null, yaml: boolean): string | null {
  for (const [kind, refusal] of UNACKABLE) {
    if (findings.some((f) => f.blocking && f.kind === kind)) return refusal(ack, yaml)
  }
  return null
}

// spec-lint 를 돌린 결과. code 는 CLI 의 종료 코드와 같다(0 통과, 1 막을 발견, 2 검사하지 못함).
// problem 은 2 일 때의 이유이거나, 검사가 예기치 않게 던진 오류다. 예기치 않은 오류는 CLI 가 1 로 죽던 것처럼 1 로 보고 --lint-ack 없이는 막는다
type LintRun = { code: number; findings: Finding[]; problem: string }

// 지시서 검사 함수. 기본은 spec/spec-lint.ts 의 lintSpecs 이고 테스트가 main 의 인자로 바꾼다
export type SpecLint = (options: LintOptions) => Finding[]

// 같은 프로세스에서 지시서 검사 함수를 부른다(머리 주석의 「1-1」)
function runSpecLint(options: LintOptions, lint: SpecLint): LintRun {
  try {
    const findings = lint(options)
    return { code: findings.some((f) => f.blocking) ? 1 : 0, findings, problem: "" }
  } catch (e) {
    const message = `spec-lint: ${(e as Error).message}`
    return e instanceof LintUsageError ? { code: 2, findings: [], problem: message } : { code: 1, findings: [], problem: (e as Error).stack ?? message }
  }
}

// 같은 보드 항목의 정리(finish-pr)가 도는지. 머리 주석의 「1-1」.
// 기준: 항목의 pr, merged-pr, worker 줄의 pr, PR 줄(pr-rows)의 prs 번호 가운데
// 하나라도 <주 checkout>/.orch/queue/finish-<번호>.pid 가 살아 있으면 참이다(lib/process.ts 의 pidFileAlive).
// finish-pr 는 기능 단계 줄을 고친 뒤(10단계 featureAdvance)에야 프로세스가 끝나므로, pid 가 살아있는 동안 다음 단계는 아직 앞 단계를 가리킨다.
// 항목에서 제외한 PR(orch board ignore)은 뺀다. 그 PR 의 정리는 이 항목을 고치지 않아 기다려도 단계가 바뀌지 않는다. 연결 기록을 읽지 못하면 빼지 않는다.
// 커스텀 --pid-file 은 보지 않는다(board-sync 와 같다). 보드를 못 읽거나 항목이 없거나 번호가 없으면 거짓이다.
export function itemFinishRunning(repo: string, specPath: string, worktree: string): boolean {
  try {
    const text = readFileSync(specPath, "utf8")
    const board = boardPath(repo)
    if (!existsMoved(board)) return false
    const place = worktree.replace(/^path:/, "")
    const found = findBoardItem(readBoard(board), { ...boardQuery(repo, text, place ? basename(place) : ""), explicit: boardIdOf(text)?.id })
    if (!("item" in found)) return false
    const item = found.item
    const numbers = new Set<string>()
    for (const field of [item.pr, item["merged-pr"]]) for (const number of prNumbers(field)) numbers.add(number)
    for (const row of boardWorkerRows(item)) {
      if (typeof row.pr === "number" && Number.isInteger(row.pr) && row.pr > 0) numbers.add(String(row.pr))
    }
    for (const row of prRowsOf(item)) {
      for (const pr of row.prs) if (Number.isInteger(pr.number) && pr.number > 0) numbers.add(String(pr.number))
    }
    for (const number of ignoredPrs(repo, { ...item, id: String(item.id) })) numbers.delete(number)
    const queue = pathOf("queue", repo)
    for (const number of numbers) if (pidFileAlive(join(queue, `finish-${number}.pid`))) return true
    return false
  } catch (error) {
    rethrowUnavailable(error)
    return false
  }
}

// spec-lint 로 이 지시서를 검사한다. 머리 주석의 「1-1」. 막으면 종료 코드, 통과하거나 넘기면 null 이다.
// acked 는 --lint-ack 으로 넘긴 발견의 이유다. 넘길 발견이 없으면 null 이라 기록에 남지 않는다.
// deferFinish 는 단계 불일치만 있고 같은 항목의 정리가 도는 때다. 발견 줄을 내지 않고 부르는 쪽이 대기열에 넣는다.
function lintGate(
  a: Args,
  continuation: boolean,
  lint: SpecLint,
  allowFinishWait: boolean,
  recommendations: Worker[],
  yaml: boolean,
): { stop: number | null; acked: string | null; deferFinish: boolean } {
  const specPath = resolve(a.spec)
  const repo = a.repo || mainCheckout(realPath(a.worktree.replace(/^path:/, "")))
  const live = liveSpecPaths(a.run || null)
  if (live === null) err("경고: 활성 지시서를 읽지 못해 이 지시서 하나만 검사한다(다른 지시서와의 겹침은 보지 못한다)")
  const others = siblingSpecs(specPath, live ?? [])
  // 루프 검사가 상대경로 스펙을 worker 가 시작할 곳에서 읽게 한다. 머리 주석의 「1-1」
  const base = (launchBase(a, repo) || defaultBase(repo) || "").replace(/^origin\//, "")
  const source = loopSource(a, specPath)
  // 이어 띄우면 보드 검사(spec-lint 의 `보드`)가 그 워크트리의 worker 줄로 항목을 찾는다
  const worktree = a.worktree ? realPath(a.worktree.replace(/^path:/, "")) : undefined
  const active = [...others, ...(continuation ? [specPath] : [])]
  const options: LintOptions = { repo, specs: [specPath], active, ...(base ? { base } : {}), ...source, worktree, recommend: fixedRecommend(recommendations) }
  const done = runSpecLint(options, lint)
  if (done.code !== 1) {
    if (done.code === 0) {
      const shown = lintLaunchLines(done.findings, specPath)
      if (shown) err(shown)
    }
    if (done.code !== 0) err(`경고: spec-lint 가 종료 코드 ${done.code} 로 끝나 검사하지 못했다: ${done.problem}`)
    return { stop: null, acked: null, deferFinish: false }
  }
  const blocking = done.findings.filter((f) => f.blocking)
  if (allowFinishWait && blocking.length > 0 && blocking.every((f) => isNextStageMismatch(f.text)) && itemFinishRunning(repo, specPath, a.worktree)) {
    return { stop: null, acked: null, deferFinish: true }
  }
  const shown = lintLaunchLines(done.findings, specPath)
  if (shown) err(shown)
  if (done.problem) err(done.problem)
  const refusal = unackableRefusal(done.findings, a.lintAck, yaml)
  if (refusal !== null) {
    err(refusal)
    return { stop: 5, acked: null, deferFinish: false }
  }
  if (a.lintAck === null) {
    err(
      `거부: spec-lint 가 막을 발견을 냈다. 지시서를 고치거나, 의도한 발견(겹침 같은 것)이면 --lint-ack "<이유>" 로 이유를 적어 넘긴다${others.length > 0 ? `\n함께 본 활성 지시서: ${others.join(", ")}` : ""}`,
    )
    return { stop: 5, acked: null, deferFinish: false }
  }
  out(`lint-ack: ${a.lintAck}`)
  return { stop: null, acked: a.lintAck, deferFinish: false }
}

// 지시서의 worker.reason. 줄 형식 옛 지시서는 이유를 읽지 않고 null 이다(model-measurement 설계 「기록 항목」)
function workerReason(text: string): string | null {
  const spec = readSpecFrontmatter(text)
  return spec.format === "frontmatter" ? (spec.meta.worker.reason ?? null) : null
}

// WORKER_ARGS 에 --agent, --model, --effort, --terminal 이 모두 없으면 지시서 첫 `worker 선택:` 줄의 값을 넣는다. 머리 주석의 「0」.
// 같은 값을 지시서와 띄우는 명령 두 곳에 적다 빠뜨려 거부되는 일을 막는다. effort `기본` 은 --effort 를 넣지 않는다.
// 넣었으면 알림 문구, 넣지 않았으면(인자가 하나라도 있거나, 지시서를 읽지 못하거나, 줄에 에이전트·모델·effort 가 빠짐) null 이다
export function fillSelectionDefaults(specPath: string, passthru: string[]): string | null {
  if (["--agent", "--model", "--effort", "--terminal"].some((name) => passthru.includes(name))) return null
  let text: string
  try {
    text = readFileSync(specPath, "utf8")
  } catch {
    return null
  }
  const [selection] = selectionsOf(text)
  if (!selection?.agent || !selection.model || !selection.effort) return null
  const filled = ["--agent", selection.agent, "--model", selection.model, ...(selection.effort === "기본" ? [] : ["--effort", selection.effort])]
  passthru.push(...filled)
  const field = readSpecFrontmatter(text).format === "frontmatter" ? "`worker`" : "`worker 선택:`"
  return `지시서 ${selection.no}번 줄의 ${field} 값으로 띄운다: ${filled.join(" ")}`
}

// 지시서의 worker 선택 줄과 WORKER_ARGS 를 대조한다. 머리 주석의 「0」. 어긋나면 거부 문구, 맞으면 null 이다.
// 지시서를 읽지 못하면 null 이다. 그 실패는 다음 단계의 spec-line 이 사용법 오류로 알린다.
export function selectionReject(specPath: string, passthru: string[], repo: string, retry: boolean, continuation: boolean, policyRow?: RoutingPolicyRow | null): string | null {
  let text: string
  try {
    text = readFileSync(specPath, "utf8")
  } catch {
    return null
  }
  const verdict = selectionVerdict(text, repo, { launch: true, retry, continuation, policyRow })
  const yaml = readSpecFrontmatter(text).format === "frontmatter"
  if (verdict.length) return `${verdict.join("; ")}. 형식: ${yaml ? "프론트매터의 worker" : SELECTION_FORMAT}`
  const [selection] = selectionsOf(text)
  const mismatched: string[] = []
  for (const [name, want] of [
    ["--agent", selection.agent],
    ["--model", selection.model],
    ["--effort", selection.effort === "기본" ? null : selection.effort],
  ] as const) {
    const given = passValue(passthru, name)
    if (given !== want) mismatched.push(`${name} ${given ?? "(없음)"}, 지시서 ${want}`)
  }
  if (mismatched.length === 0) return null
  return `지시서 ${selection.no}번 줄의 ${yaml ? "프론트매터의 `worker` 값과" : "`worker 선택:` 과"} 띄우는 값이 다르다: ${mismatched.join("; ")}. 지시서를 고치거나 그 값으로 띄운다`
}

const accountField = (account: string | null): { account?: string } => (account ? { account } : {})

// 저장한 최초 배정. requested 는 그 배정을 만들 때의 요청 조합이다
type RequestedAllocation = RoutingAllocation & { requested?: Candidate }

export type Decided = {
  // limited 는 이 컴퓨터에서 쓸 계정의 한도 때문에 거절한 것이다. 클라우드 계정의 한도와는 따로다
  // retryAt 은 막힌 후보 가운데 하나가 가장 먼저 풀리는 시각이다. 모르면 없다
  reject: { text: string; code: number; limited?: true; retryAt?: number } | null
  warnings: string[]
  notices: string[]
  limitOverride: CandidateOverride | null
  // 한도 때문에 제공자까지 바뀌었으면 그 제공자. hook 승인 때문에 바꾼 제공자는 넣지 않는다(리뷰의 `같은 제공자 리뷰(한도)` 표시)
  limitedTo: string | null
  generation: Generation | null
  accountsChanged: () => boolean
  // 판정에서 읽은 한도(한도 주기 기록이 받는다)와 제공자의 선택 계정 id(model-measurement 설계 「계정 기록」)
  limitReadings: () => LimitReading[]
  accountOf: (agent: string | null) => string | null
}

function candidateOf(args: string[]): Candidate {
  return { agent: passValue(args, "--agent"), model: passValue(args, "--model"), effort: passValue(args, "--effort") }
}

const sameCandidate = (a: Candidate, b: Candidate) => a.agent === b.agent && a.model === b.model && a.effort === b.effort

function effectiveOf(output: string): Effective | null {
  try {
    const result = JSON.parse(output)?.result
    const value = result?.launch?.effective ?? result?.worker?.launch?.effective
    return value && typeof value === "object" && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

// 리뷰 PR 의 구현 제공자와 리뷰 모델이 지켜야 할 등급. 모르는 값은 null 이고, maybe 는 기록이 서로 달라 구현한 쪽을 정하지 못했을 때 그쪽일 수 있는 제공자다
export function reviewTarget(repo: string, pr: number, table: ModelTable = MODEL_TABLE): { agent: string | null; floor: ReviewFloor | null; maybe: string[] } {
  const unknown = { agent: null, floor: null, maybe: [] }
  try {
    const view = jsonResult<{ headRefName: string }>(github().pulls.viewJson(pr, "headRefName,url", { cwd: repo, repoFromCwd: true, timeoutMs: 10_000 }))
    if (!view.ok || typeof view.data?.headRefName !== "string") return unknown
    const { found: implementer, all, agents, unsure } = implementationOf(repo, pr, view.data.headRefName)
    const floor = reviewFloorOf(all, table)
    const execution = launchHistory(repo).find((entry) => entry.dispatch === implementer?.dispatch)?.effective
    if (!implementer || (execution?.model_unverified && !execution.agent)) return { agent: null, floor, maybe: unsure ? agents : [] }
    return { agent: implementer.agent, floor, maybe: [] }
  } catch {
    return unknown
  }
}

// 원래 지시서는 그대로 두고 시작 인자 사본에서 후보를 비교한다. 최종 후보가 정해지면 인자를 바꾼다.
export function decideSettings(
  specPath: string,
  passthru: string[],
  repo: string,
  opts: {
    retry: boolean
    continuation: boolean
    selected?: Candidate
    policyRow?: RoutingPolicyRow | null
    limitedProviders?: readonly string[]
    run?: string
    belowFloor?: (candidate: Candidate) => string | null
    ownReview?: (candidate: Candidate, replaced: boolean) => string | null
    // 여러 조합을 한 번에 확인할 때 같은 한도 조회를 함께 쓴다
    usage?: ReturnType<typeof launchLimits>
  },
): Decided {
  const warnings: string[] = []
  const notices: string[] = []
  const selector = remoteSelectorOf(passthru)
  const local = isLocalEnvironment(selector)
  // 환경 변수로 원격을 고른 경우에도 기존 한도 조회는 유지한다. 머신 상한에는 실행 대상의 local 여부를 쓴다.
  const remote = selector !== null && !local
  const result: Decided = { reject: null, warnings, notices, limitOverride: null, limitedTo: null, generation: null, accountsChanged: () => false, limitReadings: () => [], accountOf: () => null }
  const routing = loadConfig(repo).routing ?? {}
  for (const key of ["usage_boost", "challengers"]) {
    if (Object.hasOwn(routing, key)) warnings.push(`routing.${key} 는 없어졌다. 저장소 설정에서 이 키를 지운다`)
  }
  if (passthru.includes("--terminal")) return result
  function reject(text: string, code: number): Decided {
    return { ...result, reject: { text, code } }
  }

  const rejected = selectionReject(specPath, passthru, repo, opts.retry, opts.continuation, opts.policyRow)
  if (rejected) return reject(rejected, 1)
  let text: string
  try {
    text = readFileSync(specPath, "utf8")
  } catch {
    return result
  } // spec-line 이 파일 오류를 알린다.
  const [selection] = selectionsOf(text)
  const requested = opts.selected ?? candidateOf(passthru)
  if (!selection) return result
  const low = opts.belowFloor?.(requested)
  if (low) return reject(low, 1)
  if (Object.hasOwn(loadConfig(repo).worker ?? {}, "prefer_provider")) {
    warnings.push("worker.prefer_provider 는 없어졌다. 지시서의 worker 선택으로 띄운다. 저장소 설정에서 이 키를 지운다")
  }

  const now = Date.now()
  const usage = opts.usage ?? launchLimits(remote, now)
  result.accountsChanged = usage.changed
  result.limitReadings = usage.readings
  result.accountOf = (agent) => (agent === "claude" || agent === "codex" || agent === "grok" ? usage.account(agent) : null)
  const codexHome = (agent: string | null) => (!remote && agent === "codex" ? usage.codexHome() : undefined)
  type Prepared = Candidate & { generation: Generation | null }
  const prepare = (candidate: Candidate): Prepared => {
    const generation = remote && candidate.agent === "codex" ? null : generationOf(candidate, codexHome(candidate.agent))
    return { ...candidate, model: generation?.to ?? candidate.model, generation }
  }
  let initial: Prepared
  if (pinnedSelection(text)) {
    const pin = pinnedCheck(requested.agent, requested.model, requested.effort, { remote, worker: codexHome(requested.agent) })
    if (pin.kind === "outdated") return reject(pin.message, 4)
    if (pin.kind === "none" && pin.warning) warnings.push(pin.warning)
    initial = { ...requested, generation: pin.kind === "kept" ? pin.generation : null }
  } else if (remote && requested.agent === "codex") {
    warnings.push("원격 worker 라 이 머신의 Codex 모델 목록으로 세대를 바꾸지 않는다")
    initial = { ...requested, generation: null }
  } else initial = prepare(requested)

  const unknown = new Set<string>()
  const depleted = new Set<string>()
  let codexAlert: ReturnType<typeof readCodexAlert> | undefined
  let codexWeeklyCap: number | null | undefined
  const evidenceOf = ({ agent, model }: Candidate): LimitEvidence => {
    if ((agent !== "codex" && agent !== "claude" && agent !== "grok") || !model) return { windows: [] }
    const found = usage.read(agent, model)
    if (agent === "codex" && local && codexWeeklyCap === undefined) codexWeeklyCap = loadMachineSection("limits")?.codex_weekly ?? null
    const alertedAt = found.windows.some((window) => window.resetsAt === null) || opts.limitedProviders?.includes(agent) ? alertedReset(agent, now) : undefined
    // 한도 주기 기록에 넘기는 조회값은 그대로 두고 띄우기 판정에만 설정 상한을 붙인다.
    // 루프가 상한에 이른 것으로 본 사용량을 띄우기가 놓치면 멈춘 worker 를 다시 Codex 로 띄운다. 그래서 같은 관측을 함께 본다.
    const usageCap = (agent === "codex" ? codexWeeklyCap : null) ?? null
    const capped = withUsageCap(found, usageCap, now, usageCap !== null && commonModel(model) ? recentCodexWeekly(usage.account("codex"), now) : null)
    const evidence = { ...capped, windows: capped.windows.map((window) => (window.resetsAt === null && alertedAt ? { ...window, alertedAt } : window)) }
    const when = alertedAt ? `Orca 경보의 초기화 시각은 ${new Date(alertedAt).toISOString()} 다.` : "풀리는 시각을 모른다."
    if (!depleted.has(agent) && evidence.windows.some((window) => window.resetsAt === null)) {
      notices.push(`USAGE-DEPLETED ${agent} ${when} 한도가 풀린 것을 확인했으면 ${orchWord()} worker limit-clear ${agent} 로 푼다. 정상 한도가 적힌 새 기록이 생겨도 풀린다`)
      depleted.add(agent)
    }
    // 실행 중 한도에 걸린 제공자다. 한도 기록이 시각까지 알면 그 값을 쓰고, 모르면 이번 띄우기에서만 소진으로 본다
    if (agent === "codex" && opts.run && opts.limitedProviders?.includes(agent) && found.earlyResets && codexAlert === undefined) {
      codexAlert = readCodexAlert(repo, opts.run, usage.account("codex"))
    }
    const recovered =
      agent === "codex" && found.earlyResets?.some(({ recordedAt, resetAt, observedAt }) => codexAlert && codexAlert.until === resetAt && codexAlert.at >= recordedAt && codexAlert.at < observedAt)
    if (opts.limitedProviders?.includes(agent) && !recovered) {
      if (exhaustedWindows(evidence.windows, now).length) return evidence
      if (!depleted.has(agent)) {
        notices.push(`USAGE-DEPLETED ${agent} 이 Run 의 worker 가 실행 중 한도에 걸렸다. ${when} 한도가 풀린 것을 확인했으면 ${orchWord()} worker limit-clear ${agent} 로 푼다`)
        depleted.add(agent)
      }
      return { windows: [...evidence.windows, { label: "실행 중 한도", used: null, resetsAt: null, reached: true, ...(alertedAt ? { alertedAt } : {}) }] }
    }
    if (evidence.unknown && !unknown.has(agent)) {
      notices.push(`USAGE-UNKNOWN ${agent} ${evidence.unknown}`)
      unknown.add(agent)
    }
    return evidence
  }

  // 한도 대체 후보(usage-limit 스펙 REQ2). 행 후보는 모델 표의 순서와 그 칸의 effort 를 쓴다.
  // 후보를 낼 때마다 그 후보의 대응도 줄에 세워, 앞 후보가 모두 소진이면 다음 제공자까지 이어서 본다. 같은 조합은 한 번만 낸다.
  // 대체의 대체는 처음 조합의 등급(Grok 에서 시작하면 그 행 후보의 등급)보다 낮으면 내지 않는다. 리뷰는 구현 모델의 등급(belowFloor)으로 본다
  const security = selection.row === "security-review"
  const reviewing = !security && (selection.row === "review" || reviewPrOfSpec(text) !== null)
  function* alternatives(): Generator<Prepared> {
    const row = rowWorkers(MODEL_TABLE, selection.row)
    const next = (from: Candidate): Candidate[] =>
      from.agent === "grok"
        ? row.filter((worker) => worker.agent !== "grok").map((worker) => ({ ...worker, effort: worker.effort === "기본" ? null : worker.effort }))
        : (limitRowOf(MODEL_TABLE, from)?.same ?? []).map((entry) => ({ ...entry, effort: entry.effort ?? from.effort }))
    const seen: Candidate[] = [initial]
    const queue: { from: Candidate; grade: number | null }[] = [{ from: initial, grade: null }]
    const late: Prepared[] = []
    const lower: Prepared[] = []
    for (let at = queue.shift(); at; at = queue.shift()) {
      const direct = at.from === initial
      for (const candidate of next(at.from).map(prepare)) {
        if (seen.some((known) => sameCandidate(known, candidate))) continue
        seen.push(candidate)
        const grade = direct ? gradeOf(MODEL_TABLE, initial.agent === "grok" ? candidate : initial) : at.grade
        queue.push({ from: candidate, grade })
        if (security && candidate.agent !== "claude") continue
        if (!direct && !reviewing && grade !== null && (gradeOf(MODEL_TABLE, candidate) ?? 0) < grade) lower.push(candidate)
        else if (candidate.agent === "grok") late.push(candidate)
        else yield candidate
      }
    }
    // Grok 은 두 제공자를 모두 쓸 수 없을 때(한도, 또는 Codex 의 hook 승인 대기)만 쓴다. 등급이 낮아 뺀 조합이라도 쓸 수 있으면 Grok 을 내지 않는다
    const usable = (candidate: Prepared) => !blockedWindows(evidenceOf(candidate).windows, now).length && !hooksPending(candidate)
    if (late.length && !lower.some((candidate) => candidate.agent !== "grok" && usable(candidate))) yield* late
  }
  // Codex 는 신뢰를 기다리는 hook 이 있으면 시작 화면에서 멈춘다. 믿을 출처의 hook 은 먼저 신뢰로 기록하고(lib/accounts/codex-hook-trust.ts 의 keepHookTrust),
  // 그래도 남으면 codex 후보를 빼고 한도 표의 `same` 칸 순서에서 다음 제공자로 띄운다. 그 칸에는 등급이 낮은 모델도 있다
  let hookTrust: HookTrust | null = null
  const hooksPending = (candidate: Candidate): boolean => {
    if (remote || candidate.agent !== "codex") return false
    if (!hookTrust) {
      const kept = keepHookTrust(codexHome("codex")!, repo)
      // 상태를 읽지 못했으면 지금처럼 줄 없이 codex 를 띄운다(없는 codex 로 도는 머신과 테스트)
      if (!kept.after.failure) notices.push(...kept.lines)
      hookTrust = kept.after
    }
    return hookTrust.pending.length > 0
  }
  let start = initial
  let rest: () => Iterable<Prepared> = function* () {
    for (const c of alternatives()) if (!opts.belowFloor?.(c) && !opts.ownReview?.(c, true) && !hooksPending(c)) yield c
  }
  // 한도가 남았는데도 자기 PR 을 리뷰할 수 있어 뺀 조합의 이유
  const skippedReview = (): string | null => {
    if (!opts.ownReview) return null
    for (const c of alternatives()) {
      const why = opts.ownReview(c, true)
      if (why && !blockedWindows(evidenceOf(c).windows, now).length) return why
    }
    return null
  }
  let hookReason: string | null = null
  // 한도 판정까지 끝나야 실제로 띄울 조합을 알므로 경고는 그 뒤에 낸다
  let hookWarning: ((result: string) => string) | null = null
  if (hooksPending(initial)) {
    // hook 대기만으로는 Grok 으로 바꾸지 않는다(usage-limit 설계 「선택과 기록」). 바꿀 Claude 도 한도일 때 고르도록 한도 판정의 다음 후보로만 남긴다
    const all = [...rest()]
    const others = all.filter((c) => c.agent !== "grok")
    const home = codexHome("codex")?.home ?? "~/.codex"
    const pendingText = pendingSummary(hookTrust!.pending)
    const advice = `사람이 CODEX_HOME="${home}" codex 를 한 번 열어 「Hooks need review」 에서 hook 을 검토하고 신뢰를 고르면 다시 codex 로 띄운다`
    const own = others.length === 0 ? (opts.ownReview?.(initial, false) ?? skippedReview()) : null
    if (own) return reject(own, 1)
    if (others.length === 0) return reject(`Codex 계정 홈의 hook 이 신뢰를 기다려(${pendingText}) codex 가 시작 화면에서 멈춘다. 한도 표의 순서에 대신 띄울 Claude 모델이 없다. ${advice}`, 1)
    ;[start] = others
    rest = () => all.filter((c) => c !== start)
    hookReason = `Codex hook 신뢰 대기: ${pendingText}`
    hookWarning = (result) => `Codex 계정 홈의 hook 이 신뢰를 기다려(${pendingText}) ${result}. ${advice}`
  }
  const choice = chooseWithinLimits(start, rest, evidenceOf, now)
  // 바꾼 조합은 rest 가 이미 걸렀다. 한도가 풀려도 띄울 수 없는 조합이면 한도가 아니라 이 이유로 거절한다
  const own = "blocked" in choice || choice.chosen === initial ? opts.ownReview?.(initial, false) : null
  if (own) return reject(own, 1)
  if ("blocked" in choice) {
    if (hookWarning) warnings.push(hookWarning("codex 로 띄우지 않는다"))
    notices.push(...refusalLines(choice.blocked))
    const none = security
      ? "보안 리뷰는 Claude 로만 하는데 사용 한도가 남은 Claude 모델이 없다"
      : initial.agent === "grok" && !choice.blocked.some(({ windows }) => windows.some((w) => w.usageCap !== undefined))
        ? `Grok 과 행 ${selection.row} 의 다른 후보 모두 사용 한도가 남지 않았다`
        : "한도 표의 순서에서 고를 수 있는 모델이 모두 사용 한도에 걸렸다"
    const skipped = skippedReview()
    // 한 모델은 띄우기를 막는 창이 모두 풀려야 쓸 수 있다
    const retryAt = Math.min(...choice.blocked.map((entry) => Math.max(...entry.windows.map((window) => window.resetsAt ?? Infinity))))
    return {
      ...result,
      reject: {
        text: [none, ...(skipped ? [`바꿀 모델은 있지만 ${skipped}`] : []), ...(opts.belowFloor ? ["구현 모델보다 낮은 리뷰 모델로는 바꾸지 않는다"] : [])].join(". "),
        code: 1,
        limited: true,
        ...(Number.isFinite(retryAt) ? { retryAt } : {}),
      },
    }
  }
  const { chosen, reason } = choice
  const { agent, model, effort, generation } = chosen
  if (hookWarning) {
    const [from, to] = [gradeOf(MODEL_TABLE, initial), gradeOf(MODEL_TABLE, chosen)]
    // 등급이 높아졌거나 표에 없어 견줄 수 없으면 등급을 말하지 않는다
    const grade = from === null || to === null || to > from ? "" : to === from ? "같은 등급 " : "등급이 낮은 "
    warnings.push(hookWarning(`${grade}${[agent, model].filter(Boolean).join(" ")} 로 바꿨다`))
  }
  // 결제나 잠금 경로의 일도 한도 때문에 멈추지 않고 Grok 으로 대체한다(usage-limit 스펙 DECISION11). 대체 사실은 이 경고와 candidateOverride 기록으로 보인다
  const risky = reason && agent === "grok" && requested.agent !== "grok" ? riskyWord(text) : null
  if (risky) {
    warnings.push(`한도 때문에 Grok 으로 대체했다. 지시서 ${risky.no}번 줄에 결제나 잠금 낱말(${risky.word})이 있다. 다른 제공자의 리뷰로 결과를 확인한다`)
  }
  result.generation = generation
  if (reason && agent !== start.agent) result.limitedTo = agent
  if (reason || hookReason) {
    result.limitOverride = {
      row: selection.row,
      agent,
      model,
      effort,
      reason: reason ?? hookReason!,
      from: {
        ...requested,
        ...(selection.outsideReason ? { outsideReason: selection.outsideReason } : {}),
      },
    }
  }
  if (remote && agent === "codex") warnings.push("원격 worker 라 이 머신의 codex debug models 로 --model, --effort 를 검사하지 않는다")
  else {
    const settings = checkLaunchSettings(chosen, codexHome(agent))
    warnings.push(...settings.warnings)
    if (settings.reject) return reject(settings.reject, 4)
  }
  setOption(passthru, "--agent", agent)
  setOption(passthru, "--model", model)
  setOption(passthru, "--effort", effort)
  return result
}

// WORKER_ARGS 의 `--name 값` 을 바꾼다. 없으면 끝에 더하고, value 가 null 이면 뺀다
function setOption(passthru: string[], name: string, value: string | null): void {
  const at = passthru.indexOf(name)
  if (at >= 0) passthru.splice(at, 2, ...(value === null ? [] : [name, value]))
  else if (value !== null) passthru.push(name, value)
}

function generationOf({ agent, model, effort }: Candidate, worker?: WorkerHome): Generation | null {
  if (!model) return null
  if (agent === "claude") return claudeGeneration(model)
  if (agent !== "codex") return null
  const list = readCodexModels(undefined, worker)
  return list.failure === null ? codexGeneration(model, effort, list.models) : null
}

// Orca 경보가 알린 초기화 시각. 안내에만 쓰므로 기록을 읽지 못하면 모르는 것으로 본다
function alertedReset(agent: string, now: number): number | undefined {
  try {
    return limitResetAt(agent, now) ?? undefined
  } catch {
    return undefined
  }
}

function readCodexAlert(repo: string, run: string, account: string | null) {
  if (!account) return null
  try {
    const check = limitCheckFor(run, "codex")
    if (!check?.dispatches?.length || !check.until) return null
    const accounts = new Map(launchHistory(repo).map((row) => [row.dispatch, row.account]))
    return check.dispatches.every((dispatch) => accounts.get(dispatch) === account) ? check : null
  } catch {
    return null
  }
}

function isDir(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

// make-worktree 가 워크트리에 복사하는 파일이라 커밋 안 된 변경으로 세지 않는다
const MADE_BY_LAUNCH = new Set([".claude/settings.local.json"])
const DIRTY_SHOWN = 50

// 워크트리의 커밋 안 된 변경(porcelain 줄). 읽지 못하면 그 이유다
export function readUncommitted(worktree: string): { ok: true; lines: string[] } | { ok: false; error: string } {
  const done = git(worktree, ["status", "--porcelain", "--untracked-files=all"])
  if (done.code !== 0) return { ok: false, error: done.stderr.trim().split("\n")[0] || `git status 종료 코드 ${done.code}` }
  return { ok: true, lines: done.stdout.split("\n").filter((line) => line.trim() && !MADE_BY_LAUNCH.has(line.slice(3))) }
}

// --worktree 의 커밋 안 된 변경. git 저장소가 아닌 폴더에도 띄우므로 읽지 못하면 빈 목록이다
function uncommitted(worktree: string): string[] {
  const read = readUncommitted(worktree)
  return read.ok ? read.lines : []
}

type Args = {
  notMain?: string
  noPr: boolean
  spec: string
  task: string
  retryOf: string
  // 이어 맡기기(lib/worker/continue-worker.ts)의 후속 전송이 거절돼 send-to-worker 가 다시 띄울 때 넘기는 까닭과 앞 dispatch. 영구 이력의 origin, retry_of 가 된다
  origin: "returned" | "stopped" | null
  continuedFrom: string
  // send-to-worker 가 까닭 없이 다시 띄울 때 넘기는 앞 dispatch. 이어 띄운 기록(lib/board/dispatch-links.ts)에만 쓰고 배정과 이력은 바꾸지 않는다
  follows: string
  repo: string
  name: string
  base: string
  worktree: string
  run: string
  watch: number
  lintAck: string | null
  dirtyAck: string | null
  gradeAck: string | null
  implAgent: string | null
  openPrAck: string | null
  resumeRemote: boolean
  preflight: boolean
  limitedProviders: string[]
  passthru: string[]
}

// 원격 환경 옵션을 orca terminal 명령의 환경 인자로 바꾼다. --on 과 --environment 는 저장된 환경 이름이고 --pairing-code 는 페어링 코드다.
// 원격 옵션이 없으면 null. `--on=host` 꼴도 받는다
function remoteSelectorOf(passthru: string[]): { option: string; args: string[] } | null {
  for (const name of ["--on", "--environment", "--pairing-code"]) {
    const at = passthru.findIndex((arg) => arg === name || arg.startsWith(`${name}=`))
    if (at < 0) continue
    const value = passthru[at].startsWith(`${name}=`) ? passthru[at].slice(name.length + 1) : (passthru[at + 1] ?? "")
    return { option: name, args: [name === "--pairing-code" ? "--pairing-code" : "--environment", value] }
  }
  return null
}

function isLocalEnvironment(selector: ReturnType<typeof remoteSelectorOf>): boolean {
  if (selector) return selector.option === "--environment" && selector.args[1] === "local"
  return !process.env.ORCA_PAIRING_CODE && (!process.env.ORCA_ENVIRONMENT || process.env.ORCA_ENVIRONMENT === "local")
}

const PROBE_READ_MIN_MS = 1000
const PROBE_LINE = /^__ORCH_PROBE__ orch=(.*?) node=(.*?)\s*$/
const HASH_LINE = /^__ORCH_HASH__ ([0-9a-f]*),([0-9a-f]*)\s*$/
// 화면 한 줄에 두 해시가 들도록 앞 16자만 쓴다
export const fileHash = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16)

type RemoteProbe = { kind: "found"; missing: string[]; hashes: string[] } | { kind: "unknown"; reason: string }

// 머리 주석의 「0-3」. 원격 머신에 짧은 터미널을 열어 orch 와 node 가 PATH 에 있는지와 두 파일의 해시를 읽고 닫는다.
// missing 은 없는 명령의 이름이고, 없는 파일의 해시는 빈 글자다. unknown 은 확인하지 못한 이유다
async function remoteProbe(
  selector: { option: string; args: string[] },
  worktree: string,
  files: [string, string],
  call: (args: string[], timeoutMs?: number) => Promise<RunResult>,
): Promise<RemoteProbe> {
  // macOS 에는 sha256sum 이, 리눅스에는 shasum 이 없을 수 있다
  const hash = (file: string) => `"$({ sha256sum ${shQuote(file)} || shasum -a 256 ${shQuote(file)}; } 2>/dev/null | cut -c1-16)"`
  const command = [`printf '__ORCH_%s__ orch=%s node=%s\\n' PROBE "$(command -v orch)" "$(command -v node)"`, `printf '__ORCH_%s__ %s,%s\\n' HASH ${files.map(hash).join(" ")}`].join("; ")
  const created = await call(["terminal", "create", "--worktree", `path:${worktree}`, "--title", "orch-probe", "--command", command, "--json", ...selector.args], 60_000)
  let handle = ""
  try {
    const result = ((JSON.parse(created.stdout) as { result?: Record<string, any> }).result ?? {}) as Record<string, any>
    handle = String(result.terminal?.handle ?? result.handle ?? "")
  } catch {
    handle = ""
  }
  if (created.code !== 0 || !handle) return { kind: "unknown", reason: `확인 터미널을 열지 못했다: ${(created.stdout + created.stderr).trim().split("\n")[0] || `종료 코드 ${created.code}`}` }
  try {
    const wait = seconds("LAUNCH_PROBE_WAIT", "20")
    const interval = seconds("LAUNCH_PROBE_POLL", "1")
    const deadline = Date.now() + wait * 1000
    for (;;) {
      // 읽기 한 번도 남은 시간 안에 끝내 원격이 멎어도 전체가 대기 한도를 크게 넘지 않는다. 한 번은 읽어 보도록 1초는 남긴다
      const read = await call(["terminal", "read", "--terminal", handle, "--screen", "--json", ...selector.args], Math.max(PROBE_READ_MIN_MS, deadline - Date.now()))
      let result: Record<string, unknown> = {}
      try {
        result = ((JSON.parse(read.stdout) as { result?: Record<string, unknown> }).result ?? {}) as Record<string, unknown>
      } catch {
        result = {}
      }
      const rows = screenLines(result).map((line) => line.trim())
      const path = rows.map((line) => PROBE_LINE.exec(line)).find((m) => m)
      const hashes = rows.map((line) => HASH_LINE.exec(line)).find((m) => m)
      if (path && hashes) return { kind: "found", missing: [...(path[1] ? [] : ["orch"]), ...(path[2] ? [] : ["node"])], hashes: [hashes[1], hashes[2]] }
      const left = deadline - Date.now()
      if (left <= 0) return { kind: "unknown", reason: `${wait}초 안에 확인 터미널의 결과를 읽지 못했다` }
      await sleep(Math.min(Math.max(interval, 0.001) * 1000, left))
    }
  } finally {
    closeTerminal(handle, { extraArgs: selector.args })
  }
}

// launch-worker 의 옵션 가운데 `orca orchestration worker-start` 도 받는 이름. -- 뒤에 있으면 worker-start 의 것이다
const ALSO_WORKER_START = new Set(["spec", "task", "retry-of", "repo", "name", "worktree", "run", "help"])

function parse(argv: string[]): Args | "help" {
  const split = argv.includes("--") ? argv.indexOf("--") : argv.length
  const passthru = argv.slice(split + 1)
  const options = {
    ...MAIN_GUARD_OPTIONS,
    "no-pr": { type: "boolean", default: false },
    spec: { type: "string" },
    task: { type: "string", default: "" },
    "retry-of": { type: "string", default: "" },
    origin: { type: "string", default: "" },
    "continued-from": { type: "string", default: "" },
    follows: { type: "string", default: "" },
    repo: { type: "string", default: "" },
    name: { type: "string", default: "" },
    base: { type: "string", default: "" },
    worktree: { type: "string", default: "" },
    run: { type: "string", default: "" },
    watch: { type: "string", default: "90" },
    "lint-ack": { type: "string" },
    "dirty-ack": { type: "string" },
    "grade-ack": { type: "string" },
    "impl-agent": { type: "string" },
    "open-pr-ack": { type: "string" },
    "resume-remote": { type: "boolean", default: false },
    preflight: { type: "boolean", default: false },
    "limited-provider": { type: "string" },
    help: { type: "boolean", short: "h" },
  } as const
  let values
  try {
    values = parseArgs({ args: expandArgs(argv.slice(0, split), options, ["lint-ack", "dirty-ack", "grade-ack", "open-pr-ack"]), options }).values
  } catch (e) {
    throw new Stop(`${USAGE}\nlaunch-worker: ${(e as Error).message}`, 2)
  }
  if (values.help) return "help"
  const usage = (message: string) => new Stop(`${USAGE}\nlaunch-worker: ${message}`, 2)
  const misplaced = passthru.map((word) => word.split("=")[0]).filter((word) => word.startsWith("--") && Object.hasOwn(options, word.slice(2)) && !ALSO_WORKER_START.has(word.slice(2)))
  if (misplaced.length) throw usage(`${misplaced.join(", ")} 는 launch 의 옵션이다. -- 뒤는 worker-start 에 그대로 넘어가므로 -- 앞으로 옮긴다`)
  if (!values.spec) throw usage("--spec 이 필요하다")
  const watch = values.watch as string
  if (!/^\d+$/.test(watch)) throw usage("--watch 는 초 단위 정수다")
  const lintAck = values["lint-ack"] === undefined ? null : (values["lint-ack"] as string).trim()
  if (lintAck === "") throw usage("--lint-ack 에는 넘기는 이유를 적는다")
  const dirtyAck = values["dirty-ack"] === undefined ? null : (values["dirty-ack"] as string).trim()
  if (dirtyAck === "") throw usage("--dirty-ack 에는 그대로 띄우는 이유를 적는다")
  const gradeAck = values["grade-ack"] === undefined ? null : (values["grade-ack"] as string).trim()
  if (gradeAck === "") throw usage("--grade-ack 에는 낮은 리뷰 모델로 띄우는 이유를 적는다")
  const implAgent = (values["impl-agent"] as string | undefined) ?? null
  if (implAgent !== null && !["claude", "codex", "grok"].includes(implAgent)) throw usage("--impl-agent 는 claude, codex, grok 가운데 하나다")
  const openPrAck = values["open-pr-ack"] === undefined ? null : (values["open-pr-ack"] as string).trim()
  if (openPrAck === "") throw usage("--open-pr-ack 에는 열린 PR 상한을 넘기는 이유를 적는다")
  const resumeRemote = values["resume-remote"] as boolean
  if (!values.task && values["retry-of"]) throw usage("--task 와 --retry-of 를 함께 준다")
  if (!!values.origin !== !!values["continued-from"] || (values.origin && !["returned", "stopped"].includes(values.origin as string)))
    throw usage("--origin(returned 나 stopped)과 --continued-from 을 함께 준다")
  const limitedProviders = values["limited-provider"] === undefined ? [] : (values["limited-provider"] as string).split(",")
  if (limitedProviders.some((provider) => !["claude", "codex", "grok"].includes(provider))) throw usage("--limited-provider 는 claude, codex, grok 를 쉼표로 이은 값이다")
  if (values.preflight && !values.task) throw usage("--preflight 는 --task 와 함께 준다")
  if (values.task && (values.worktree || values.name)) throw usage("다시 띄우기의 워크트리는 이력에서 읽는다. --worktree 와 --name 을 빼고 --spec 에 원래 지시서의 절대경로를 준다")
  if (!values.task && values.worktree && (values.repo || values.name || resumeRemote)) throw usage("--worktree 와 --repo/--name/--resume-remote 은 함께 쓰지 않는다")
  if (!values.task && !values.worktree && !(values.repo && values.name)) throw usage("새 워크트리는 --repo 와 --name, 기존 워크트리는 --worktree 를 준다")
  return {
    notMain: values["not-main"],
    noPr: values["no-pr"] as boolean,
    spec: values.spec,
    task: values.task as string,
    retryOf: values["retry-of"] as string,
    origin: (values.origin || null) as Args["origin"],
    continuedFrom: values["continued-from"] as string,
    follows: values.follows as string,
    repo: values.repo as string,
    name: values.name as string,
    base: values.base as string,
    worktree: values.worktree as string,
    run: values.run as string,
    watch: Number(watch),
    lintAck,
    dirtyAck,
    gradeAck,
    implAgent,
    openPrAck,
    resumeRemote,
    preflight: values.preflight as boolean,
    limitedProviders,
    passthru,
  }
}

// 저장소가 한국어 커밋 검사를 켜 두었는가. config.json 의 worker.commit_check 가 false 일 때만 끈다. 없으면 켜짐이다
function commitCheckEnabled(repo: string): boolean {
  return readKeys(loadConfig(repo), "worker", ["commit_check"]).commit_check
}

// 차례 2-1(머리 주석). 리뷰 PR head 를 받아 워크트리를 그 커밋에 두고 저장소의 생성물 준비 명령을 한 번 돌린다. 멈춰야 하면 종료 코드, 아니면 null 이다
async function prepareReview(worktree: string, repo: string, pr: number, execute: typeof runAsync, markRetry: MarkRetry): Promise<number | null> {
  const ref = `refs/orch/review/pr-${pr}-${randomUUID()}`
  const fetched = git(repo, ["fetch", "-q", "origin", `+refs/pull/${pr}/head:${ref}`], { timeoutMs: LONG_MS })
  const sha = fetched.code === 0 ? git(repo, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]).stdout.trim() : ""
  git(repo, ["update-ref", "-d", ref])
  if (!sha) {
    err(`리뷰 PR head 를 받지 못했다(#${pr}): ${fetched.stderr.trim()}. 다음: 원인을 고친 뒤 같은 지시서로 --worktree 를 주어 다시 띄운다`)
    markRetry(gitTransient(fetched))
    return 1
  }
  return placeAt(worktree, repo, sha, { tag: `REVIEW-CHECKOUT #${pr}`, noun: `리뷰 PR head`, place: "리뷰 워크트리", target: "PR head", who: `#${pr}`, env: { ORCH_REVIEW_PR: String(pr) } }, execute)
}

// 차례 2-2(머리 주석). PR 전 검증 지시서의 검증 대상 커밋을 받아 워크트리를 그 커밋에 둔다. 멈춰야 하면 종료 코드, 아니면 null 이다
async function prepareVerify(worktree: string, repo: string, target: { branch: string; head: string | null }, execute: typeof runAsync, markRetry: MarkRetry): Promise<number | null> {
  const ref = `refs/orch/verify/${createHash("sha256").update(target.branch).digest("hex").slice(0, 16)}-${randomUUID()}`
  const fetched = git(repo, ["-c", "fetch.recurseSubmodules=false", "fetch", "-q", "origin", `+refs/heads/${target.branch}:${ref}`], { timeoutMs: LONG_MS })
  const tip = fetched.code === 0 ? git(repo, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]).stdout.trim() : ""
  const sha = tip && target.head ? git(repo, ["rev-parse", "--verify", "-q", `${target.head}^{commit}`]).stdout.trim() : tip
  const onBranch = Boolean(sha) && (sha === tip || git(repo, ["merge-base", "--is-ancestor", sha, tip]).code === 0)
  git(repo, ["update-ref", "-d", ref])
  if (!tip) {
    err(`검증 대상 브랜치를 받지 못했다(${target.branch}): ${fetched.stderr.trim()}`)
    markRetry(gitTransient(fetched))
    return 1
  }
  if (!onBranch) {
    err(`검증 대상 커밋 ${target.head} 이 ${target.branch} 에 없다`)
    return 1
  }
  return placeAt(
    worktree,
    repo,
    sha,
    { tag: `VERIFY-CHECKOUT ${target.branch}`, noun: "검증 대상 커밋", place: "검증 워크트리", target: "검증 대상 커밋", who: target.branch, env: { ORCH_VERIFY_BRANCH: target.branch } },
    execute,
  )
}

// 차례 2-1 과 2-2 가 함께 쓰는 꺼내기와 생성물 준비
async function placeAt(
  worktree: string,
  repo: string,
  sha: string,
  what: { tag: string; noun: string; place: string; target: string; who: string; env: Record<string, string> },
  execute: typeof runAsync,
): Promise<number | null> {
  // 같은 커밋이어도 브랜치에 붙어 있으면 detached 로 옮긴다. 정리가 detached 워크트리만 리뷰나 검증 워크트리로 본다(PR 742 리뷰)
  const attached = git(worktree, ["branch", "--show-current"]).stdout.trim() !== ""
  if (!attached && git(worktree, ["rev-parse", "HEAD"]).stdout.trim() === sha) {
    out(`${what.tag} ${sha} 이미 준비됨`)
    return null
  }
  const status = git(worktree, ["status", "--porcelain"])
  if (status.code !== 0) {
    err(`${what.place}의 git 상태를 읽지 못해 ${what.target} 로 옮기지 않는다: ${worktree}: ${status.stderr.trim()}`)
    return 1
  }
  if (status.stdout.trim()) {
    err(`${what.place}에 커밋 안 된 변경이 있어 ${what.target} 로 옮기지 않는다: ${worktree}`)
    return 1
  }
  const checked = git(worktree, ["checkout", "-q", "--detach", sha])
  if (checked.code !== 0) {
    err(`${what.noun} 를 꺼내지 못했다(${what.who}): ${checked.stderr.trim()}`)
    return 1
  }
  out(`${what.tag} ${sha}`)
  const command = readKeys(loadConfig(repo), "review", ["prepare"]).prepare
  if (command === undefined) return null
  const done = await execute(["bash", "-c", command], {
    cwd: worktree,
    timeoutMs: PREPARE_MS,
    group: true,
    env: { ...what.env, ORCH_REPO: repo },
  })
  out(`REVIEW-PREPARE ${done.code}`)
  if (done.code !== 0) {
    const tail = (done.stdout + done.stderr).trimEnd().split("\n").slice(-PREPARE_TAIL).join("\n")
    if (tail) err(tail)
    err(
      `경고: 리뷰 생성물 준비가 ${done.timedOut ? "시간 제한을 넘겨" : `종료 코드 ${done.code} 로`} 끝났다. worker 는 생성물 없이 리뷰한다. 다음: 생성물이 없어 돌지 않는 테스트가 있다고 후속 지시로 알린다`,
    )
  }
  return null
}

// 차례 1-2(머리 주석). 멈출 종료 코드를 내거나 null 이다
async function reserveNumbers(a: Args, repo: string, execute: typeof runAsync): Promise<number | null> {
  const text = readFileSync(a.spec, "utf8")
  const { requests, problems } = reserveRequestsOf(text)
  if (problems.length > 0) {
    for (const problem of problems) err(`거부: ${problem}`)
    return 2
  }
  if (requests.length === 0) return null
  const branch = branchesOf(text)[0]
  if (!branch) {
    err("거부: 번호 예약 줄이 있지만 지시서에 `브랜치:` 줄이 없어 예약할 브랜치를 모른다")
    return 2
  }
  const reserve = process.env.RESERVE_MIGRATION || scriptPath("reserve-migration")
  const got: Reserved[] = []
  const base = launchBase(a, repo)
  for (const request of requests) {
    const args = ["--repo", repo, "--kind", request.kind, "--module", request.module, "--name", request.name, "--branch", branch]
    if (base) args.push("--base", base)
    const done = await execute(scriptCommand(reserve, args), { timeoutMs: LONG_MS })
    const line = reservedLine(done.stdout)
    if (done.code === 2) {
      err(`거부: 번호 예약이 사용법 오류로 끝났다(${request.kind} ${request.module} ${request.name}): ${oneLine(done.stderr || done.stdout)}`)
      return 2
    }
    if (done.code !== 0 || !line) {
      err(`경고: 번호를 잡지 못했다(${request.kind} ${request.module} ${request.name}, 종료 코드 ${done.code}): ${oneLine(done.stdout || done.stderr)}. worker 가 직접 예약한다`)
      continue
    }
    got.push({ ...request, ...line })
    out(`RESERVED-FOR-SPEC ${request.kind} ${request.module} ${line.label} ${line.path}`)
  }
  const next = withReservedBlock(text, got)
  if (next !== text) {
    const file = realPath(a.spec)
    if (readFileSync(file, "utf8") !== text) {
      err(`거부: 번호를 잡는 동안 지시서가 바뀌었다. ${file} 를 확인한 뒤 다시 띄운다`)
      return 2
    }
    atomicWrite(file, next)
  }
  return null
}

// 지시서 파일이 없을 때의 거부 문구. 정리(cleanup-sweep)가 끝난 Task 의 지시서를 휴지통(~/.Trash/orch-cleanup-<날짜>)으로 옮겼을 수 있어,
// 같은 이름의 파일을 찾아 경로를 알린다. 첫 지시 줄 오류(`허락:` 줄 없음)로 보이지 않게 먼저 거부한다
export function missingSpecMessage(spec: string, trashRoot = process.env.ORCH_TRASH_ROOT || join(homedir(), ".Trash")): string {
  const name = basename(spec)
  const found: { path: string; mtime: number }[] = []
  let days: string[] = []
  try {
    days = readdirSync(trashRoot).filter((dir) => dir.startsWith("orch-cleanup-"))
  } catch {
    /* 휴지통을 읽지 못하면 경로만 안내한다 */
  }
  for (const day of days) {
    let files: string[] = []
    try {
      files = readdirSync(join(trashRoot, day), { recursive: true }).map(String)
    } catch {
      continue
    }
    for (const rel of files) {
      const file = basename(rel)
      // 같은 이름이 이미 있으면 정리가 `<이름>.2` 처럼 번호를 붙인다(lib/spec/spec.ts 의 uniqueDest)
      if (!file.startsWith(name) || !/^(\.\d+)?$/.test(file.slice(name.length))) continue
      const path = join(trashRoot, day, rel)
      try {
        found.push({ path, mtime: statSync(path).mtimeMs })
      } catch {
        /* 사라진 파일은 건너뛴다 */
      }
    }
  }
  found.sort((x, y) => y.mtime - x.mtime)
  const where = found.length
    ? `휴지통에 같은 이름이 있다: ${found
        .slice(0, 3)
        .map((f) => f.path)
        .join(", ")}. 그 파일을 원래 자리로 되돌려 다시 띄운다`
    : `정리가 옮겼다면 ${join(trashRoot, "orch-cleanup-<날짜>")} 아래를 찾아 되돌린다`
  return `거부: 지시서 파일이 없다: ${spec}. ${where}`
}

// lint 는 지시서 검사 함수다. 테스트가 가짜를 넣는다(머리 주석의 「1-1」)
export async function main(argv: string[], runner?: Runner, asyncRunner: typeof runAsync = runAsync, lint: SpecLint = lintSpecs, random = Math.random): Promise<number> {
  const admission: Admission = {}
  // 회사 저장소의 판정이 읽은 원격을 이 명령 안에서 다시 쓴다
  const execute = () => withRepoReads(() => executeMain(argv, asyncRunner, admission, lint, random))
  try {
    return await (runner ? withRun(runner, execute) : execute())
  } finally {
    admission.lease?.finish()
    if (!admission.mayRun) await admission.giveTurn?.()
    await admission.lower?.()
  }
}

// lower 는 맥이 가져온 대기 항목의 보드를 되돌린다. worker 가 뜨면 지운다
// giveTurn 은 살아 있는 터미널에 직접 맡기려던 지시서의 붙잡은 대기 항목에 차례를 준다. worker-start 가 시작했거나 시작했는지 모르면(mayRun) 부르지 않는다
type Admission = { lease?: WorkerLease; lower?: () => Promise<void>; giveTurn?: () => Promise<void>; mayRun?: boolean }

// 분배가 기다리는 기능을 알아보게 보드 항목과 첫 기능 단계를 함께 적는다. 읽지 못하면 적지 않는다.
// 지시서에 항목 id 가 없으면 띄울 때의 보드 등록(registerBoard)과 같은 찾기로 기존 항목을 찾는다. 하나로 정해지지 않으면 적지 않는다.
function waitFields(repo: string, specPath: string, worktree: string): { item?: string; stage?: string } {
  let text = ""
  try {
    text = readFileSync(specPath, "utf8")
  } catch {
    text = ""
  }
  const item =
    specItemId(repo, text) ??
    (() => {
      try {
        const board = boardPath(repo)
        if (!existsMoved(board)) return undefined
        const place = worktree.replace(/^path:/, "")
        const found = findBoardItem(readBoard(board), boardQuery(repo, text, place ? basename(place) : ""))
        return "item" in found && typeof found.item.id === "string" ? found.item.id : undefined
      } catch (error) {
        rethrowUnavailable(error)
        return undefined
      }
    })()
  let stage: string | undefined
  try {
    const first = featureStagesOf(text)?.[0]
    if (first) stage = featureStageText(first)
  } catch {
    stage = undefined
  }
  return { ...(item ? { item } : {}), ...(stage ? { stage } : {}) }
}

// 독립 검증을 대기열에 넣기 전에 등록한다(lib/verification/register.ts 의 registerSpec). 등록하지 못하면 이유를 내고 null 이다. 그때는 띄우지 않는다.
// 검증도 merge.verification 칸도 없는 지시서면 아무것도 하지 않는다
type Registered = { branch: string; number: string } | "none"

function registerLaunch(a: Args, repo: string, terminal: string | null): Registered | null {
  try {
    const spec = realPath(a.spec)
    const number = verificationNumber(repo, spec)
    const done = registerSpec(repo, spec, readFileSync(a.spec, "utf8"), number, a.worktree ? { terminal, worktree: realPath(a.worktree.replace(/^path:/, "")) } : undefined)
    if (!done) return "none"
    for (const warning of oldQueueWarnings(repo, done.branch, done.pr)) err(`${warning.text}\n다음: ${warning.next}`)
    return done.verify ? { branch: done.branch, number } : "none"
  } catch (error) {
    err(`거부: 독립 검증을 등록하지 못해 띄우지 않는다: ${(error as Error).message}`)
    err("다음: 원인을 고친 뒤 같은 명령으로 다시 띄운다. 이미 등록한 검증은 `orch verification status` 로 본다")
    return null
  }
}

// `cloud` 를 적은 지시서를 클라우드 세션에서 시작할 수 있는지. 표시가 없거나 저장소가 끄고 있으면 null 이라 지금처럼 맥에만 띄운다.
// 맥의 워크트리나 다른 시작 브랜치가 있어야 하는 인자가 있으면 그 이유를 돌려준다
// workAt 은 표시가 없는 지시서를 출근 모드가 클라우드로 보낼 때의 켜진 구간이다(lib/cloud/work-place.ts)
// cloudSwap 은 그때 지시서의 Codex 대신 띄울 Claude 다(lib/cloud/model-pick.ts). model 과 codex 는 실제로 띄울 값이다
type CloudWish = ({ ok: true; model: string; codex: boolean; cloudSwap?: ModelSwap } | { ok: false; reason: string }) & { workAt?: number }

function cloudWish(a: Args, argv: string[], repo: string, remote: boolean): CloudWish | null {
  const spec = readSpecFrontmatter(readFileSync(a.spec, "utf8"))
  if (spec.format !== "frontmatter" || !cloudEnabled(repo)) return null
  const place = spec.meta.cloud ? null : workPlace(repo, a.spec, spec)
  if (!spec.meta.cloud && !place?.cloud) return null
  const mode = place?.cloud ? { workAt: place.at } : {}
  const { worker } = placedMeta(spec.meta, place)
  if (agentBlock(repo, worker) !== null) return null
  const codex = worker.agent === "codex"
  const given = [
    [a.resumeRemote, "--resume-remote"],
    [a.base, "--base"],
    [a.worktree && !a.task, "--worktree"],
    [a.task, "--task"],
    [a.noPr, "--no-pr"],
    [remote, "원격 선택"],
  ].filter(([on]) => on)
  if (given.length) return { ...mode, ok: false, reason: `${given.map(([, name]) => name).join(", ")} 이(가) 있어 ${spec.meta.cloud === "only" ? "클라우드에 맡길 수 없다" : "맥에서만 띄운다"}` }
  // ORCH_DIR 이 한 저장소를 가리키면 다른 저장소의 요청도 그 대기 목록에 들어간다. 그 목록을 처리하는 저장소는 루프 상태에 있다
  const target = cloudTarget(readLoop(repo)?.repo || repo, { args: argv, cwd: process.cwd() })
  if (!target.ok) return { ...mode, ok: false, reason: target.reason }
  // 맥에서 이미 도는 일이면 표시하지 않는다. 읽지 못했으면 표시를 두고, 시작 직전에 루프가 다시 본다
  const mac = spec.meta.branch ? macWork(repo, a.spec, spec.meta.branch, () => liveSpecPaths(a.run || null)) : null
  return mac && "found" in mac ? { ...mode, ok: false, reason: mac.found } : { ...mode, ok: true, model: worker.model, codex, ...(place?.cloud && place.swap ? { cloudSwap: place.swap } : {}) }
}

// 지시서의 에이전트를 클라우드에서 띄우지 않는 이유. 없으면 null 이다
function agentBlock(repo: string, worker: SpecFrontmatter["worker"]): string | null {
  if (worker.agent === "claude") return null
  if (worker.agent !== "codex") return `${worker.agent} 는 클라우드에서 띄우지 않는다`
  return codexEnabled(repo) ? null : "이 저장소의 cloud.codex.enabled 가 꺼져 있다"
}

// 출근 모드가 정한 것을 대기 항목에 옮긴다
const workAt = (wish: CloudWish | null): Pick<LaunchRequest, "workAt" | "cloudSwap"> =>
  wish?.workAt === undefined ? {} : { workAt: wish.workAt, ...(wish.ok && wish.cloudSwap ? { cloudSwap: wish.cloudSwap } : {}) }

const CHANGED_AGENT = "맥 한도로 에이전트를 바꿨다"

// 출근 모드가 켜져 있는 동안 어디로 왜 보냈는지 알리는 한 줄. first 는 클라우드에서 먼저 시작하는지, why 는 맡길 수 있는 지시서인데 맥으로 보내는 이유다
function placeLine(place: WorkPlace, first: boolean, why: string | null): string {
  if (first) return `WORK-PLACE 클라우드 ${place.cloud ? cloudText(place) : place.reason}`
  return `WORK-PLACE 맥 ${place.cloud ? (why ?? "이미 맥의 차례를 기다리거나 클라우드에서 되돌아온 요청이다") : place.reason}`
}

// 지금 클라우드에서 먼저 시작할 수 없는 이유. 없으면 null 이다. 실제 시작은 이 저장소를 맡은 상주 루프만 하므로, 그 루프가 돌지 않으면 기다리게 하지 않는다
// 기억한 사용량으로 시작할 수 있다고 판단했으면 tell 로 그 근거를 알린다
function cloudBlock(repo: string, model: string, codex: boolean, tell: (note: string) => void = () => {}): string | null {
  const loop = cloudLoop(repo)
  if (!loop.ok) return loop.reason
  if (handlerFile("before-launch", repo)) return "before-launch 핸들러가 있는 저장소는 맥에서만 띄운다"
  const verdict = codex ? codexVerdict(repo, model) : cloudVerdict(repo, model)
  if (verdict.ok && verdict.limitsNote) tell(`. ${verdict.limitsNote}`)
  return verdict.ok ? null : verdict.reason
}

// 맥의 대기 줄에 덧붙이는 클라우드 판단
function cloudNote(repo: string, id: string, blocked: string | null, limitsNote: string): string {
  const row = launchWaits(repo).find((entry) => entry.id === id)
  if (!row?.cloud) return row?.cloudReturned ? `. 맥에서만 띄우는 요청이다: ${row.cloudReturned}` : ""
  if (row.prHold !== undefined) return ""
  if (row.cloudOnly) return blocked === null ? `. 상주 루프가 다음 틱에 시작한다${limitsNote}` : `. 지금 시작하지 못하는 이유: ${blocked}`
  return blocked === null ? `. 클라우드: 상주 루프가 다음 틱에 맥보다 먼저 시작해 본다${limitsNote}` : `. 클라우드에서도 시작하지 않는다: ${blocked}`
}

function launchWaitRequest(a: Args, argv: string[], repo: string, terminal: string | null, run: string | null, registered: Registered, item?: string | null): LaunchRequest {
  const fields = waitFields(repo, a.spec, a.worktree)
  const picked = item || fields.item
  // folderNew 는 작업 폴더 이동을 기다릴 새 worker인지 가린다. --follows는 앞 작업과 연결만 하므로 기존 워크트리인지 따로 본다.
  const folderNew = !(a.task || a.retryOf || a.worktree || a.resumeRemote || a.continuedFrom || terminal)
  // newWork 는 그중 열린 PR 상한을 보는 작업이다. 리뷰와 검증은 쌓인 PR을 줄이는 일이라 뺀다.
  const newWork = folderNew ? newWorkOfSpec(readFileSync(a.spec, "utf8"), a.noPr) : null
  const takesOver = Boolean(process.env[TAKES_OVER]) && a.task !== ""
  delete process.env[TAKES_OVER]
  const caller = run ? null : callerRun()
  const owner = run || (caller?.kind === "caller" ? caller.run : null)
  const checkout = mainCheckout(process.cwd())
  const fromHere = owner && checkout !== mainCheckout(repo) && launchLoopRuns(checkout).includes(owner)
  const originRepo = owner && (fromHere ? checkout : otherLoopRepo(repo, owner))
  const originRoot = fromHere ? launchWaitRoot(checkout) : undefined
  return {
    command: "launch",
    spec: realPath(a.spec),
    args: argv,
    cwd: process.cwd(),
    ...(owner ? { run: owner } : {}),
    ...(originRepo ? { originRepo } : {}),
    ...(originRoot ? { originRoot } : {}),
    ...(picked ? { item: picked } : {}),
    ...(fields.stage ? { stage: fields.stage } : {}),
    ...(a.worktree ? { worktree: realPath(a.worktree.replace(/^path:/, "")) } : {}),
    ...(terminal ? { reuseTerminal: terminal } : {}),
    ...(registered === "none" ? {} : { verification: registered.number }),
    folderNew,
    ...(newWork ? { newWork } : {}),
    ...(takesOver ? { takesOver: true as const } : {}),
    // 새 작업이 아니어도 넘긴다. 만든 워크트리로 다시 부른 요청이면 기다리는 항목이 이유를 받는다
    ...(a.openPrAck !== null ? { openPrAck: a.openPrAck } : {}),
  }
}

// Orca 가 그 dispatch 의 것으로 답한 Task. 읽지 못하면 빈 문자열이다
function dispatchTask(dispatch: string): string {
  const shown = orca(["orchestration", "worker-show", "--dispatch", dispatch, "--json"])
  return shown.code === 0 ? jget(shown.stdout, "dispatch.taskId") : ""
}

// 새 워크트리를 만들 때 지시서 브랜치가 원격에 있는지와 --resume-remote 가 맞는지를 대기열에 넣기 전에 본다.
// make-worktree 도 같은 거부를 하지만, 대기열에 들어간 뒤 루프가 띄울 때 나면 원인이 늦게 알림 끝에 묻힌다.
// 원격을 읽지 못하거나 지시서 브랜치를 읽지 못하면 null 이다. 그때는 make-worktree 가 판정한다
export function remoteBranchRefusal(repo: string, specText: string, resumeRemote: boolean, argv: string[]): string[] | null {
  const found = launchBranch(specText)
  if (!("branch" in found)) return null
  const { branch } = found
  const remoteExists = remoteBranch(repo, branch)
  if (remoteExists === null) return null
  if (remoteExists === resumeRemote) return null
  const split = argv.includes("--") ? argv.indexOf("--") : argv.length
  const fixed = remoteExists
    ? [...argv.slice(0, split), "--resume-remote", ...argv.slice(split)]
    : // 고유 접두(--resume-rem 처럼 lib/args.ts 가 받는 줄임)도 같은 옵션이라 함께 뺀다. -- 뒤 전달 인자는 그대로 둔다
      argv.filter((word, at) => at >= split || !(word.length > 2 && word.startsWith("--") && "--resume-remote".startsWith(word)))
  const reason = remoteExists
    ? `원격 브랜치 origin/${branch} 가 이미 있는데 --resume-remote 가 없다. 그 브랜치를 이어 받으려면 --resume-remote 를 더한다`
    : `이어 받을 원격 브랜치 origin/${branch} 가 없다. 새 브랜치로 시작하려면 --resume-remote 를 뺀다`
  return [`거부: ${reason}. 대기열에 넣지 않았고 아무것도 만들지 않았다. 아래로 다시 띄운다`, `${orchWord()} worker launch ${fixed.map(shQuote).join(" ")}`]
}

// 잠깐의 문제로 시작 전에 멈출 때 대기열에 알린다. 구분하지 못했으면 null 이고 아무것도 내지 않는다
type MarkRetry = (retry: LaunchRetry | null) => void

// 같은 일을 이어 띄우는 명령에 그대로 남길 옵션. 대상과 Run 은 부르는 쪽이 정한다
function keptOptions(a: Args): string[] {
  const values: [string, string | null | undefined][] = [
    ["--base", a.base || null],
    ["--not-main", a.notMain],
    ["--lint-ack", a.lintAck],
    ["--dirty-ack", a.dirtyAck],
    ["--grade-ack", a.gradeAck],
    ["--impl-agent", a.implAgent],
    ["--open-pr-ack", a.openPrAck],
    ["--limited-provider", a.limitedProviders.join(",") || null],
    ["--origin", a.origin],
    ["--continued-from", a.continuedFrom || null],
    ["--follows", a.follows || null],
  ]
  return [...values.flatMap(([name, value]) => (value === null || value === undefined ? [] : [`${name}=${value}`])), ...(a.noPr ? ["--no-pr"] : [])]
}

// 새 워크트리를 만든 뒤 멈춘 띄우기를 그 워크트리로 이어 가는 인자. 나머지 인자는 처음 부른 그대로다
function worktreeArgs(a: Args, argv: string[], worktree: string): string[] {
  const split = argv.indexOf("--")
  return ["--spec", a.spec, "--worktree", worktree, "--watch", String(a.watch), ...(a.run ? [`--run=${a.run}`] : []), ...keptOptions(a), ...(split < 0 ? [] : argv.slice(split))]
}

async function executeMain(given: string[], execute: typeof runAsync, admission: Admission, lint: SpecLint, random: () => number): Promise<number> {
  const argv = splitWorkerArgs(given)
  const a = parse(argv)
  if (a === "help") {
    out(USAGE)
    return 0
  }
  const { passthru } = a
  if (passthru.includes("--task") || passthru.includes("--retry-of")) throw new Stop("--task 와 --retry-of 는 -- 앞에 준다", 2)
  // --repo 는 무엇을 만들기 전에 저장소 루트 경로로 푼다. 이름을 상대경로로 쓰면 지금 폴더 아래에 orch 루트를 만든다
  if (a.repo) {
    const resolved = resolveRepoArg(a.repo)
    if (!resolved.ok) {
      out(`거부: ${resolved.error}. 아무것도 만들지 않았다. --repo 에 저장소 루트 경로나 Orca 에 등록된 저장소 이름을 준다`)
      return 2
    }
    a.repo = resolved.repo
  }
  let retryRepo = a.repo || process.cwd()
  // admitLaunch 가 REPLAY_ID 를 지우므로 먼저 읽는다
  const queueReplay = Boolean(process.env[REPLAY_ID])
  const waitWarning = (id: string) => (queueReplay ? "" : launchWaitLoopWarning(retryRepo, id))
  let madeWorktree: string | null = null
  const markRetry: MarkRetry = (retry) => {
    if (!queueReplay || !retry) return
    // 이어 띄우기가 다른 저장소의 대기 목록을 보게 되면 이어 갈 수 없다
    if (madeWorktree && realPath(mainCheckout(madeWorktree)) !== realPath(retryRepo)) return
    err(retryLine({ ...retry, ...(madeWorktree ? { worktree: madeWorktree, args: worktreeArgs(a, argv, madeWorktree) } : {}) }))
  }
  const specExists = isFile(a.spec)
  let yaml = false
  if (!a.task && !specExists) {
    err(missingSpecMessage(a.spec))
    return 1
  }
  if (specExists) {
    const spec = readSpecFrontmatter(readFileSync(a.spec, "utf8"))
    if (spec.format === "invalid") {
      for (const diagnostic of specDiagnostics(spec, a.spec)) err(diagnostic)
      return 5
    }
    if (spec.format === "frontmatter") {
      yaml = true
      const findings = specOutputPaths(spec)
      if (findings.length) {
        for (const { line, message } of findings) err(`${a.spec}:${line}: 작업 경로: ${message}`)
        return 5
      }
    }
  }
  let retryDispatch: string | null = null
  let retryLaunch: ReturnType<typeof readLaunch> = null
  if (a.task) {
    const prior = a.retryOf ? launchForRetry(retryRepo, a.retryOf, a.task, () => dispatchTask(a.retryOf) === a.task) : lastLaunchOfTask(retryRepo, a.task)
    if (!specExists) {
      err(missingSpecMessage(a.spec))
      if (prior?.task === a.task && prior.spec && isFile(prior.spec)) {
        err(`이력에 있는 지시서로 다시 띄운다: --spec ${shQuote(prior.spec)}`)
      }
      return 1
    }
    if (!prior || prior.task !== a.task) throw new Stop("다시 띄울 dispatch 와 Task 를 이력에서 찾지 못했다", 1)
    retryLaunch = prior
    retryDispatch = prior.dispatch
    a.worktree = prior.worktree
    a.run ||= prior.run ?? ""
  }
  const replayFrom = process.env[REPLAY_ID] ? process.env[REPLAY_FROM] : undefined
  if (replayFrom) a.run ||= process.env[REPLAY_RUN] ?? ""
  retryRepo = a.repo || mainCheckout(a.worktree.replace(/^path:/, "") || process.cwd())
  const mainGuard = guardWrite(retryRepo, "worker launch", a.notMain, a.worktree ? { worktree: a.worktree.replace(/^path:/, "") } : {})
  if (mainGuard.code !== 0) return mainGuard.code
  const clouded = cloudRefusal(retryRepo, realPath(a.spec))
  if (clouded) {
    err(`거부: ${clouded}`)
    return 1
  }
  const caller = !a.run && a.notMain !== undefined ? callerRun() : null
  const queueRun = a.run || mainGuard.ownerRun || (caller?.kind === "caller" && caller.run) || mainGuard.stamp.main
  const branchRefused = (): boolean => {
    const refusal = a.worktree ? null : remoteBranchRefusal(retryRepo, readFileSync(a.spec, "utf8"), a.resumeRemote, argv)
    for (const line of refusal ?? []) err(line)
    return refusal !== null
  }
  // 대기열은 한도에 걸린 항목을 15분마다 다시 부른다. 그 실행은 원격을 읽는 이 확인을 한도 확인 뒤로 미룬다
  if (!queueReplay && branchRefused()) return 1
  const explicitSelection = ["--agent", "--model", "--effort"].some((name) => passthru.includes(name))
  // 원래 인자의 출처를 보존한 뒤 이어하기 판단과 지시서 대조에 쓸 기본값을 채운다.
  const filledNotice = fillSelectionDefaults(a.spec, passthru)
  if (filledNotice) err(filledNotice)
  const reusedTerminal = passValue(passthru, "--terminal")
  const terminalLaunch = reusedTerminal
    ? (latestTerminal(retryRepo, reusedTerminal) ??
      launchesAt(retryRepo, a.worktree.replace(/^path:/, ""))
        .filter((row) => row.terminal === reusedTerminal)
        .at(-1) ??
      null)
    : null
  const priorSelection = terminalLaunch ?? retryLaunch ?? (a.continuedFrom ? readLaunch(retryRepo, a.continuedFrom) : null)
  const sameSpec = !!priorSelection && (!priorSelection.spec || realPath(priorSelection.spec) === realPath(a.spec))
  const sameSettings =
    !!priorSelection &&
    ["agent", "model", "effort"].every((name) => {
      const previous =
        (priorSelection.effective?.requested ?? priorSelection.effective?.alternation?.from ?? priorSelection.effective?.candidateOverride?.from ?? priorSelection)[
          name as "agent" | "model" | "effort"
        ] ?? null
      // 기록의 모델은 세대를 바꾼 뒤의 값이다(0-0-1). 같은 계열이면 같은 설정으로 본다
      const given = passValue(passthru, `--${name}`)
      return reusedTerminal || previous === given || (name === "model" && sameFamily(previous, given))
    })
  const continuation = sameSpec && sameSettings
  const reuseOpts = passthru.filter((x) => x === "--agent" || x === "--model" || x === "--effort")
  if (passthru.includes("--terminal") && reuseOpts.length > 0) {
    err(`거부: --terminal 은 ${reuseOpts.join(" ")} 와 함께 쓰지 못한다(invalid_argument)`)
    return 1
  }
  const originalArgs = [...passthru]
  const requestText = readFileSync(a.spec, "utf8")
  const selection = selectionsOf(requestText)[0]
  const requested = candidateOf(originalArgs)
  const pinned = pinnedSelection(requestText)
  const rowId = selection?.row ?? ""
  const pin = routingPin(retryRepo, rowId)
  const remoteSelector = remoteSelectorOf(passthru)
  const local = isLocalEnvironment(remoteSelector)
  // 원격 선택은 admitLaunch 를 거치지 않는다. 클라우드에 맡길 수 없는 only 요청은 이슈, 번호, 워크트리를 만들기 전에 여기서 모두 거절한다
  if (cloudOnlySpec(a.spec)) {
    const wish = cloudWish(a, argv, retryRepo, !local || remoteSelector !== null)
    if (wish && !wish.ok) {
      err(`거부: 클라우드에서만 시작하는 지시서(cloud: only)인데 ${wish.reason}. 인자를 빼거나 맥의 작업을 끝낸 뒤 다시 띄운다. ${MAC_FIX}`)
      return 1
    }
  }
  const routingSnapshot = local ? readRoutingSnapshot() : null
  const policyRow = routingSnapshot?.rows.find((row) => row.id === rowId)
  const tableCandidates = rowWorkers(MODEL_TABLE, rowId)
  const current = policyRow?.default_candidate
  const automaticChoice = tableCandidates.some((worker) => selection && sameWorker(selection, worker)) || (!pin && isPolicyCandidate(current) && samePolicyCandidate(requested, current))
  const continuing = !!(a.task || a.continuedFrom || reusedTerminal)
  const previous = a.continuedFrom || retryDispatch || (sameSpec ? terminalLaunch?.dispatch : null) || null
  const direct = explicitSelection || pinned || !!pin || !automaticChoice
  const baselineReason = continuing ? "input_unverified" : direct ? "explicit_selection" : !local || remoteSelector ? "remote_account" : undefined
  const mayDraw = !baselineReason && !!policyRow?.policy_version && Array.isArray(policyRow.candidates)

  // 머리 주석의 「0-0-0」
  const guardedPr = reusedTerminal ? null : reviewPrOfSpec(requestText)
  const target = guardedPr === null ? null : reviewTarget(retryRepo, guardedPr)
  const review = target && a.implAgent !== null ? { ...target, agent: a.implAgent, maybe: [] } : target
  if (review && !review.floor) err(`경고: 리뷰 PR #${guardedPr} 의 구현 모델 등급을 확인하지 못해 리뷰 모델이 낮은지 대조하지 않는다`)
  const gradeProblem = (candidate: Candidate): string | null => {
    const low = review?.floor ? belowReviewFloor(candidate, review.floor, MODEL_TABLE) : null
    if (!low) return null
    const better = reviewerFor(review!.agent ?? review!.floor!.worker.agent, MODEL_TABLE, review!.floor, rowId === "security-review" ? rowId : "review")
    return `${low}.${better ? ` 지시서의 worker 를 ${better.agent} ${better.model} effort ${better.effort} 로 고친다.` : ""} 일부러 낮추는 것이면 --grade-ack "<이유>" 를 준다`
  }
  if (a.gradeAck !== null && gradeProblem(requested)) out(`grade-ack: ${a.gradeAck}`)
  const belowFloor = review?.floor && a.gradeAck === null ? gradeProblem : undefined
  // 자기 PR 을 리뷰하게 되는 조합의 이유. 한도와 배정까지 보고 고른 조합을 decideSettings 가 확인하므로 모든 띄우기 길이 거친다. 보안 리뷰는 구현 제공자와 관계없이 Claude 다.
  // 한도 때문에 알려 준 제공자로 바뀌는 것(replaced)은 전처럼 두고 리뷰에 표시한다
  const ownReview = (candidate: Candidate, replaced: boolean): string | null => {
    if (!review || rowId === "security-review") return null
    if (review.maybe.includes(candidate.agent!))
      return `리뷰 PR #${guardedPr} 을 구현한 쪽을 모른다. 클라우드 기록과 맥의 이력에 있는 제공자(${review.maybe.join(", ")})가 달라 ${candidate.agent} 가 자기 PR 을 리뷰할 수 있다. orch worker cloud-list 와 PR 로 확인하고 --impl-agent claude|codex|grok 로 구현한 제공자를 알려 주면 띄운다`
    if (replaced || a.implAgent === null || candidate.agent !== a.implAgent) return null
    const other = reviewerFor(a.implAgent, MODEL_TABLE, review.floor)
    return `리뷰 PR #${guardedPr} 을 구현한 ${a.implAgent} 가 리뷰 worker 와 같은 제공자다. 지시서의 worker 를 ${other ? `${other.agent} ${other.model} effort ${other.effort} 로` : "다른 제공자의 모델로"} 고친다`
  }

  let firstRequested: Candidate | undefined
  // 배정에 함께 저장한 최초 요청이 있으면 그것이 기준이다. 이 칸이 없는 옛 배정만 기본 후보나 첫 실행 기록에서 읽는다.
  // 가중 배정의 default는 당시 행의 기본 후보라 최초 요청과 다를 수 있다
  const differsFromFirst = (allocation: RequestedAllocation) => {
    const known = allocation.requested ?? (allocation.kind === "weighted" ? (firstRequested ?? (continuing && explicitSelection ? allocation.selected : undefined)) : allocation.default)
    return !!known && !sameCandidate(requested, known)
  }
  const selectedFor = (allocation: RoutingAllocation | undefined) => {
    if (!allocation || reusedTerminal) return undefined
    if (!continuing && (direct || !local || remoteSelector)) return undefined
    // 최초 요청과 지시서(또는 인자)의 조합이 다르면 배정을 쓰지 않는다(머리 주석의 「0-0」). 최초 요청을 알 수 없으면 추첨 결과를 지킨다
    if (differsFromFirst(allocation)) return undefined
    // 앞 배정 뒤 더 높은 모델이 구현을 이어받았으면 그 배정 대신 지시서의 조합을 쓴다
    if (belowFloor?.(allocation.selected) || ownReview(allocation.selected, false)) return undefined
    return allocation.selected
  }
  let saved: RoutingAllocation | undefined
  try {
    const key = continuing ? assignedWorkId(retryRepo, previous, a.task || null) : undefined
    const work = workAssignments(retryRepo).find((row) =>
      continuing ? row.work_id === key : row.allocation && !sameCandidate(row.allocation.selected, requested) && sameSpecKey(retryRepo, row.spec, a.spec),
    )
    saved = work?.allocation
    // 시작에 실패한 실행만 있으면 first_dispatch 가 없어 가장 앞 dispatch 를 본다
    const firstDispatch = work?.first_dispatch ?? work?.dispatches[0]
    if (saved?.kind === "weighted" && firstDispatch) {
      const first = priorSelection?.dispatch === firstDispatch ? priorSelection : (launchHistory(retryRepo).find((entry) => entry.dispatch === firstDispatch) ?? readLaunch(retryRepo, firstDispatch))
      // requested 칸은 요청과 다르게 띄운 기록에만 있다. 칸이 없으면 추첨 결과가 곧 최초 요청이다
      if (first?.effective) firstRequested = first.effective.requested ?? saved.selected
    }
  } catch {
    // 실행할 때 최초 배정 기록의 오류를 알리고 기본 선택을 쓴다.
  }
  // 추첨에서 고를 수 있는 후보. 워크트리를 만들기 전의 한도 확인과 실제 추첨이 같은 계산을 쓴다
  const unlaunchable: Candidate[] = []
  const isBlocked = (candidate: Candidate) => unlaunchable.some((one) => sameCandidate(one, candidate))
  const reviewRow = guardedPr !== null || rowId === "review" || rowId === "security-review"
  const implementer = mayDraw && reviewRow ? (review?.agent ?? null) : null
  const security = rowId === "security-review"
  const risky = riskyWord(requestText)
  const eligible = (worker: PolicyCandidate) =>
    !isBlocked(worker) &&
    !(risky && worker.agent === "grok") &&
    (!reviewRow || (implementer !== null && (security ? worker.agent === "claude" : worker.agent !== implementer) && !belowFloor?.(worker)))
  const tableFallback = (): PolicyCandidate | null => {
    const worker =
      reviewRow && implementer ? reviewerFor(implementer, MODEL_TABLE, belowFloor ? review!.floor : null, security ? rowId : "review") : tableCandidates.find((candidate) => candidate.agent !== "grok")
    if (!worker) return null
    if (worker.agent === "codex") {
      // 카탈로그는 같은 계열과 effort에서 실행 가능한 최신 Codex 조합을 하나만 담는다.
      return routingSnapshot?.catalog.find((candidate) => sameWorker({ ...worker, effort: canonicalEffort(worker.effort) }, candidate)) ?? null
    }
    return normalizePolicyCandidate(worker, [])
  }
  const fallback = (remaining: PolicyCandidate[]): PolicyCandidate | null => {
    const worker = tableFallback()
    // 띄울 수 없는 후보를 뺀 뒤에는 추첨에 남은 후보 안에서만 고른다
    if (!unlaunchable.length || (worker && remaining.some((candidate) => sameCandidate(candidate, worker)))) return worker
    return remaining[0] ?? null
  }
  // 크기를 재지 못하면 추첨하지 않고 지시서의 조합을 쓴다. 그 조합을 띄울 수 없으면 띄울 수 있는 후보에서 뽑는다
  const allocate = (measured: boolean, draw: () => number) =>
    allocateRouting({
      requested,
      snapshot: routingSnapshot,
      row: policyRow,
      skip: baselineReason ?? (measured || isBlocked(requested) ? undefined : "input_unverified"),
      eligible,
      fallback,
      random: draw,
    })
  const savedSelection = selectedFor(saved)
  const deferDecision = !a.preflight && (mayDraw || (!!savedSelection && !sameCandidate(savedSelection, requested)))
  const decide = (selected?: Candidate, usage?: ReturnType<typeof launchLimits>) => {
    passthru.splice(0, passthru.length, ...originalArgs)
    return decideSettings(a.spec, passthru, retryRepo, {
      retry: !!a.task,
      continuation,
      selected,
      policyRow: policyRow ?? null,
      limitedProviders: a.limitedProviders,
      run: a.run,
      belowFloor,
      ownReview,
      usage,
    })
  }
  const firstDecision = deferDecision ? null : decide(a.preflight ? selectedFor(saved) : undefined)
  let decided = firstDecision
  // 신뢰를 기록한 hook 은 다음 판정에 나오지 않고, 기록하지 못한 hook 은 판정마다 나온다. 판정할 때마다 부르고 같은 줄은 한 번만 낸다
  const reportedHooks = new Set<string>()
  function reportHooks(decided: Decided) {
    for (const notice of decided.notices) {
      if (!notice.startsWith("HOOK-") || reportedHooks.has(notice)) continue
      reportedHooks.add(notice)
      out(notice)
    }
  }
  function reportDecision(decided: Decided): number | null {
    for (const warning of decided.warnings) err(`경고: ${warning}`)
    reportHooks(decided)
    for (const notice of decided.notices) if (!notice.startsWith("HOOK-")) out(notice)
    if (!decided.reject) return null
    const message = `거부: ${decided.reject.text}`
    if (short() && decided.notices.some((line) => line.startsWith("USAGE-LIMIT "))) out(message)
    else err(message)
    if (decided.reject.retryAt !== undefined) markRetry({ cause: "limit", reason: decided.reject.text, resetAt: decided.reject.retryAt })
    return decided.reject.code
  }
  // 맥 계정의 한도는 맥에서 띄울 때만 막는다. 클라우드에 먼저 맡길 수 있는 작업이면 거절을 미루고 등록부터 한다(머리 주석의 0-0)
  const replayId = process.env[REPLAY_ID]
  // 루프가 다시 띄우는 항목은 이미 클라우드에서 시작해 봤다. 정리를 기다리느라 미룬 항목만 처음이다
  const cloudTurn = () => !replayId || launchWaits(retryRepo).some((row) => row.id === replayId && row.cloudPending)
  let cloudTakes: boolean | null = null
  let heldLimit: Decided | null = null
  const holdLimit = (decided: Decided): boolean => {
    if (!decided.reject?.limited || !local || remoteSelector) return false
    if (cloudTakes === null) {
      const wish = cloudWish(a, argv, retryRepo, false)
      cloudTakes = wish?.ok === true && cloudTurn() && (!!cloudOnlySpec(a.spec) || cloudBlock(retryRepo, wish.model, wish.codex) === null)
    }
    if (cloudTakes) heldLimit = decided
    return cloudTakes === true
  }
  // 이미 거부할 상황이면 계정 전환 때문에 이전 한도를 읽은 것인지 바로 확인한다.
  if (decided?.reject && !decided.accountsChanged() && !holdLimit(decided)) return reportDecision(decided)!
  if (deferDecision && !reusedTerminal) {
    const rejected = selectionReject(a.spec, originalArgs, retryRepo, !!a.task, continuation, policyRow ?? null) ?? belowFloor?.(requested)
    if (rejected) {
      err(`거부: ${rejected}`)
      return 1
    }
  }
  const projectDirs = a.worktree ? [retryRepo, a.worktree.replace(/^path:/, "")] : [retryRepo]
  if (decided && !decided.reject && !launchEnvironmentReady(passthru, remoteSelector, projectDirs)) {
    reportDecision(decided)
    return 1
  }
  if (passthru.includes("--terminal")) {
    const text = readFileSync(a.spec, "utf8")
    const rejected = selectionVerdict(text, retryRepo, { launch: true, retry: true, continuation, policyRow: policyRow ?? null })
    if (rejected.length) throw new Stop(rejected.join("; "), 1)
    // 열린 Codex 터미널에 이으면 상한을 넘은 뒤에도 Codex 가 일한다. 상한에 이르렀을 때만 그 터미널의 에이전트를 읽는다
    const capped = isLocalEnvironment(remoteSelector) ? codexCapBlock() : null
    if (capped && terminalRows().some((row) => row.handle === reusedTerminal && row.agentIdentity === "codex"))
      throw new Stop(`${capped}. Codex 터미널 ${reusedTerminal} 에 일을 잇지 않는다. 터미널을 닫고 --terminal 없이 다시 띄우면 다른 제공자로 뜬다`, 1)
  }
  if (!requireMigrated(a.repo || a.worktree.replace(/^path:/, ""), "launch-worker", null)) return 2
  // 설정은 워크트리를 만들고 번호를 잡기 전에 읽는다. 설정 오류(2)로 멈출 때 만들다 만 것이 남지 않는다
  const commitCheck = commitCheckEnabled(retryRepo)
  const poll = seconds("LAUNCH_POLL", "5")
  const wtWait = seconds("LAUNCH_WT_WAIT", "30")
  const wtPoll = seconds("LAUNCH_WT_POLL", "2")
  const call = (args: string[], timeoutMs?: number): Promise<RunResult> => execute([orcaBin(), ...withFull(args)], { timeoutMs })

  const firstLine = specLine(a.spec, true)
  if (!firstLine.ok) {
    err(`거부: 첫 지시 줄을 만들지 못했다. ${firstLine.message}`)
    return 1
  }

  // 공통 지시서. 대기 목록, --preflight 의 통과, 이슈, 번호 예약, 워크트리보다 먼저 본다(머리 주석의 「1-0」).
  // 터미널을 이어 쓰는 worker 는 처음 받은 문서를 계속 쓰고 저장소 상태를 보지 않는다
  const received = reusedTerminal ? receivedCommon(realPath(a.worktree.replace(/^path:/, "")), retryRepo, a.spec) : null
  const common = received === null ? readCommonDocument(retryRepo, { file: commonRefOf(a.spec, retryRepo) }) : null
  for (const warning of common?.warnings ?? []) err(`경고: 공통 지시서: ${warning}`)
  if (common?.errors.length) {
    for (const error of common.errors) err(`거부: 공통 지시서: ${error}`)
    return 1
  }

  // 추첨은 워크트리를 만든 뒤에 한다. 띄울 수 없는 후보를 뽑으면 번호와 워크트리만 남으므로 추첨에서 미리 빼고,
  // 남는 후보가 없으면 여기서 멈춘다(usage-limit 스펙 REQ3). 뽑은 조합의 한도는 추첨 뒤에 다시 본다
  const stopIfAllBlocked = (): number | null => {
    const before = [...passthru]
    const usage = launchLimits(remoteSelector !== null && !local, Date.now())
    const checked: Candidate[] = []
    let firstBlocked: Decided | null = null
    const resets: number[] = []
    let outcomes: Candidate[]
    let added: boolean
    do {
      const allocation = allocate(true, () => 0)
      outcomes = !mayDraw && savedSelection ? [savedSelection] : allocation.kind === "weighted" ? allocation.shares : [allocation.selected]
      added = false
      // 크기를 재지 못하면 지시서의 조합으로, 앞서 저장한 배정이 있으면 그 조합으로 띄우므로 뽑히지 않아도 함께 확인한다
      for (const candidate of [...outcomes, ...(mayDraw ? [requested] : []), ...(savedSelection ? [savedSelection] : [])]) {
        if (checked.some((seen) => sameCandidate(seen, candidate))) continue
        checked.push(candidate)
        const probe = decide(candidate, usage)
        reportHooks(probe)
        if (!probe.reject || probe.accountsChanged()) continue
        firstBlocked ??= probe
        if (probe.reject.retryAt !== undefined) resets.push(probe.reject.retryAt)
        unlaunchable.push(candidate)
        added = true
      }
    } while (added && mayDraw)
    if (firstBlocked?.reject?.limited && resets.length) firstBlocked.reject.retryAt = Math.min(...resets)
    if (firstBlocked && outcomes.every(isBlocked) && !holdLimit(firstBlocked)) return reportDecision(firstBlocked)!
    passthru.splice(0, passthru.length, ...before)
    return null
  }
  const drawLater = !decided && deferDecision && !reusedTerminal
  // 대기열이 다시 부른 실행은 GitHub 를 읽을 수 있는 지시서 검사보다 한도를 먼저 본다
  if (drawLater && queueReplay) {
    const stopped = stopIfAllBlocked()
    if (stopped !== null) return stopped
  }

  const recommendations = pin ? [] : snapshotTop(policyRow)
  const recommended = recommendations[0] ?? null
  const gate = lintGate(a, continuation, lint, local && !a.preflight, recommendations, yaml)
  if (gate.stop !== null) return gate.stop
  // 출근 모드가 정한 자리와, 맡길 수 있는 지시서인데 맥으로 보내는 이유
  const placeNow = () => {
    const read = readSpecFrontmatter(readFileSync(a.spec, "utf8"))
    const place = local && !remoteSelector ? workPlace(retryRepo, a.spec, read) : null
    return { place, agent: place?.cloud && read.format === "frontmatter" ? agentBlock(retryRepo, placedMeta(read.meta, place).worker) : null }
  }
  if (gate.deferFinish) {
    const registered = registerLaunch(a, retryRepo, reusedTerminal)
    if (!registered) return 1
    const wish = cloudWish(a, argv, retryRepo, remoteSelector !== null)
    const { place, agent } = placeNow()
    const changedAgent = wish?.ok === true && wish.codex && !!decided?.limitedTo && !cloudOnlySpec(a.spec)
    const queued = await deferLaunch(retryRepo, {
      ...launchWaitRequest(a, argv, retryRepo, reusedTerminal, queueRun, registered),
      ...workAt(wish),
      ...(changedAgent ? { cloudReturned: CHANGED_AGENT } : wish?.ok ? { cloudPending: true as const } : {}),
    })
    if (place) out(placeLine(place, wish?.ok === true && !changedAgent, wish && !wish.ok ? wish.reason : changedAgent ? CHANGED_AGENT : agent))
    out(`LAUNCH-QUEUED ${queued.id} ${queued.reason}${waitWarning(queued.id)}`)
    return 0
  }
  // 번호와 워크트리를 만들기 직전에 다시 조회한다. 준비 중 계정이 바뀌었으면 새 계정으로 한도를 읽는다.
  if (decided && (decided.reject || decided.accountsChanged())) {
    heldLimit = null
    decided = decide(a.preflight ? selectedFor(saved) : undefined)
    if (decided.accountsChanged()) {
      const message = "거부: Orca 의 선택 계정이 검사 중 계속 바뀌었다. 선택한 뒤 다시 띄운다"
      if (short()) out(message)
      else err(message)
      return 1
    }
  }
  if (decided && !holdLimit(decided)) {
    const decisionStop = reportDecision(decided)
    if (decisionStop !== null) return decisionStop
    if (decided !== firstDecision && !launchEnvironmentReady(passthru, remoteSelector, projectDirs)) return 1
  } else if (drawLater && !queueReplay) {
    const stopped = stopIfAllBlocked()
    if (stopped !== null) return stopped
  }
  // --preflight 는 0~1-1 의 거부만 보고 끝낸다. 지시서, 워크트리, Orca 를 바꾸지 않는다(relaunch-worker 가 옛 worker 를 abandon 하기 전에 부른다)
  if (a.preflight) {
    out("PREFLIGHT-OK")
    return 0
  }

  if (queueReplay && branchRefused()) return 1
  // 등록할 때 보드 항목을 정하지 못한 요청은 인계가 대기 목록에서 지우지 못한다. 이슈를 만들거나 맡기 전에 멈춘다
  const replayBranch = queueReplay ? launchBranch(readFileSync(a.spec, "utf8")) : null
  const elsewhere = replayBranch && "branch" in replayBranch ? replayHandedOver(retryRepo, replayBranch.branch) : null
  if (elsewhere) {
    err(`거부: ${elsewhere}`)
    return 1
  }

  // 보드 항목의 이슈를 worker 시작 전에 만들거나 지시서의 이슈 줄로 붙이고 맡는다(lib/board/issues.ts, docs/features/orch/issue-tracking/design.md 의 "띄우기의 순서").
  // 자동 만들기의 실패와 건너뜀은 알리고 지금처럼 띄운다. 맡음 거절과 지시서가 고른 이슈의 붙이기 실패만 멈춘다
  const issueRepo = a.repo || mainCheckout(realPath(a.worktree.replace(/^path:/, "")))
  let preparedIssue: Prepared = { ok: true, lines: [], issue: null, key: null }
  const issueSpec = readFileSync(a.spec, "utf8")
  const issueInput = launchIssueInput(issueRepo, issueSpec, a.spec)
  const issueConfig = issuesConfig(issueInput.featureRepo)
  if (issueConfig.enabled && issueConfig.scope === "all") {
    if (!local) issueInput.noBoard = true
    if (!issueInput.noBoard && !issueInput.item) {
      const place = a.worktree.replace(/^path:/, "") || a.name
      const artifact = artifactBoardId(issueRepo, issueSpec, place, a.name)
      issueInput.item = artifact ?? (boardNewOf(issueSpec) ? newBoardItemId(issueRepo, place, a.name) : (waitFields(issueRepo, a.spec, place).item ?? null))
    }
  }
  try {
    preparedIssue = await prepareIssue(issueRepo, issueInput)
  } catch (e) {
    // 지시서가 고른 이슈는 붙이지 못하면 멈춘다. 자동 만들기의 실패는 알리고 띄운다
    if (issueInput.ref) preparedIssue = { ok: false, lines: [`ISSUE-ATTACH-REFUSED ${issueInput.item ?? issueInput.ref}: ${(e as Error).message}`], issue: null, key: null }
    else err(`경고: 이슈를 준비하지 못했다: ${(e as Error).message}`)
  }
  for (const line of preparedIssue.lines) out(line)
  if (!preparedIssue.ok) {
    if (!preparedIssue.lines.some((line) => line.startsWith("CLAIM-REFUSED "))) out(`CLAIM-REFUSED 지시서의 이슈를 붙이지 못해 시작하지 않는다. 이슈 줄을 고치거나 지운 뒤 다시 띄운다`)
    markRetry(ghTransient(preparedIssue.lines.filter((line) => line.startsWith("ISSUE-")).join("\n"), preparedIssue.failure))
    return 1
  }

  // 이슈를 연결한 항목은 이 맥이 맡았을 때만 시작한다(lib/distribution/claims.ts, docs/features/orch/multi-mac/design.md). 실행 자리와 번호 예약 전에 본다
  // 지시서에 id 가 없어도 이슈 준비가 같은 기능 폴더로 찾은 항목이면 그 항목으로 본다
  let claimRetry: LaunchRetry | null = null
  const claimRefusal = await claimStartRefusal(issueRepo, preparedIssue.item ?? boardIdOf(readFileSync(a.spec, "utf8"))?.id, { out, err, retry: (cause) => void (claimRetry = cause) })
  if (claimRefusal) {
    out(`CLAIM-REFUSED ${claimRefusal}`)
    markRetry(claimRetry)
    return 1
  }

  // 머리 주석의 「1-1-1」. 번호 예약과 워크트리를 만들기 전에 본다
  if (!remoteSelector) {
    const orcaRepo = mainCheckout(retryRepo)
    const registered = repoRegistered(orcaRepo)
    if (registered === false) {
      err(`거부: 저장소가 Orca 에 등록되지 않았다: ${orcaRepo}. 워크트리를 만들어도 Orca 가 알아보지 못해 worker 가 뜨지 않는다. 아무것도 만들지 않았다. 아래로 등록한 뒤 다시 띄운다`)
      err(`orca repo add --path ${orcaRepo}`)
      return 1
    }
    if (registered === null) err(`경고: 저장소가 Orca 에 등록됐는지 확인하지 못해 그대로 진행한다: ${orcaRepo}`)
  }
  let verifyTarget: ReturnType<typeof verifyTargetOfSpec>
  try {
    verifyTarget = verifyTargetOfSpec(readFileSync(a.spec, "utf8"))
  } catch (e) {
    err(`거부: ${(e as Error).message}`)
    return 2
  }
  const registered = registerLaunch(a, retryRepo, reusedTerminal)
  if (!registered) return 1
  let replayed = false
  // 이 띄우기로 직접 맡긴 지시서의 대기 항목. 시작을 확인한 뒤 뺀다
  let handed: string[] = []
  // 기다리는 동안 보드에 올린 항목. 맥에서 대신 뜬 worker 를 여기에 잇는다
  let taken: WaitBoard | undefined
  const wish = cloudWish(a, argv, retryRepo, remoteSelector !== null)
  const { place, agent } = placeNow()
  if (wish && !wish.ok && wish.workAt === undefined) err(`경고: 지시서에 cloud 표시가 있지만 클라우드에서 시작하지 않는다. ${wish.reason}`)
  if (local) {
    // cloud: only 는 맥에서 띄우지 않아 맥의 한도로 바꾼 담당을 따르지 않는다. 따르면 대기 항목이 띄우기를 끝없이 다시 거친다
    const changedAgent = wish?.ok && wish.codex && !!decided?.limitedTo && !cloudOnlySpec(a.spec)
    const tryCloud = wish?.ok === true && !changedAgent && cloudTurn()
    let limitsNote = ""
    // 루프가 다시 부른 요청이 앞서 클라우드에서 시작하지 못한 이유
    const lastBlocked = replayId ? (launchWaits(retryRepo).find((row) => row.id === replayId)?.cloudBlocked ?? null) : null
    const blocked = tryCloud ? cloudBlock(retryRepo, wish.model, wish.codex, (note) => (limitsNote = note)) : null
    const base = { ...launchWaitRequest(a, argv, retryRepo, reusedTerminal, queueRun, registered, preparedIssue.item), ...workAt(wish) }
    const cloud = { ...(wish?.ok && wish.codex ? { provider: "codex" as const } : {}), key: preparedIssue.key, issue: preparedIssue.issue }
    if (base.openPrAck !== undefined) out(`open-pr-ack: ${base.openPrAck}`)
    let capacity: Awaited<ReturnType<typeof admitLaunch>>
    try {
      const first = tryCloud && blocked === null ? await queueCloudFirst(retryRepo, { ...base, cloud }) : null
      if (first) {
        await raiseCloudWaits(retryRepo, err, { id: first.id })
        if (place) out(placeLine(place, true, null))
        const warning = waitWarning(first.id)
        if (first.hold) {
          out(`LAUNCH-QUEUED ${first.id} ${first.hold}. 열린 PR 이 줄면 상주 루프가 등록한 순서로 띄운다. 클라우드를 먼저 본다${warning}`)
          return 0
        }
        out(
          `LAUNCH-QUEUED ${first.id} 클라우드에서 먼저 시작한다. 상주 루프가 다음 틱에 시작하고 결과를 알린다. 시작하지 못하면 맥에서 띄운다. ` +
            `루프가 멈췄으면 같은 명령을 다시 불러 맥에서 띄운다${limitsNote}${warning}`,
        )
        return 0
      }
      // 클라우드에 맡기지 못해 맥에서 띄울 차례다. 미룬 한도 거절을 여기서 낸다. only 는 맥에서 띄우지 않으므로 그대로 등록한다
      if (heldLimit && !(wish?.ok && cloudOnlySpec(a.spec))) return reportDecision(heldLimit)!
      capacity = await admitLaunch(retryRepo, {
        ...base,
        ...(changedAgent ? { cloudReturned: CHANGED_AGENT } : wish?.ok ? { cloud, ...(blocked ? { cloudBlocked: blocked } : {}) } : {}),
      })
    } catch (e) {
      if (!(e instanceof LaunchRefused)) throw e
      err(`거부: ${e.message}`)
      return 1
    }
    // 클라우드에서만 시작하는 지시서는 맥의 자리가 없다. 기다리는 이유는 LAUNCH-QUEUED 줄에 있다
    if (place) out(placeLine(place, cloudOnlySpec(a.spec) !== null, wish && !wish.ok ? wish.reason : changedAgent ? CHANGED_AGENT : (agent ?? blocked ?? lastBlocked)))
    if ("id" in capacity) {
      await raiseCloudWaits(retryRepo, err, { id: capacity.id })
      out(`LAUNCH-QUEUED ${capacity.id} ${capacity.reason}${tryCloud ? cloudNote(retryRepo, capacity.id, blocked, limitsNote) : ""}${waitWarning(capacity.id)}`)
      return 0
    }
    if (blocked) err(`경고: 클라우드에서 먼저 시작하지 못해 맥에서 띄운다. ${blocked}`)
    admission.lease = capacity.lease ?? undefined
    replayed = capacity.replayed
    handed = capacity.handed ?? []
    admission.giveTurn = async () => {
      for (const line of await releaseHeld(retryRepo, handed)) err(line)
    }
    taken = capacity.taken
    // 다시 시도하는 실행의 항목은 대기 목록에 남아 있어, 목록에서 빠질 때 되돌린다
    if (taken && !replayed) admission.lower = () => lowerWaitItem(retryRepo, taken!)
  }
  // make-worktree 는 origin 을 받지 못한 까닭을 내지 않는다. 대기열이 다시 부른 실행은 번호와 워크트리를 만들기 전에 받아 보고 까닭을 알린다
  if (queueReplay && !a.worktree) {
    const fetched = git(retryRepo, ["fetch", "-q", "origin"], { timeoutMs: LONG_MS })
    const cause = gitTransient(fetched)
    if (cause) {
      err(`거부: origin 을 받지 못해 워크트리를 만들지 않았다: ${cause.reason}`)
      markRetry(cause)
      return 1
    }
  }
  const reserved = await reserveNumbers(a, retryRepo, execute)
  if (reserved !== null) return reserved

  const specText = readFileSync(a.spec, "utf8")
  const commandWarning = coordinatorCommandWarning(specText)
  if (commandWarning) err(`경고: ${a.spec}:${commandWarning.no}: ${commandWarning.command} 명령은 worker 가 직접 실행하지 않는다. 명령과 대상을 ask 로 코디네이터에게 보낸다고 허락 줄에 적는다`)
  const autoStep = autoStepNumberOf(specText)
  const reviewPr = reviewPrOfSpec(specText)
  const created = !a.worktree
  const startBase = launchBase(a, retryRepo)
  let worktree: string
  if (created) {
    const args = ["--repo", a.repo, "--spec", a.spec, "--name", a.name]
    if (a.notMain !== undefined) args.push("--not-main", a.notMain)
    if (startBase) args.push("--base", startBase)
    if (a.resumeRemote) args.push("--resume-remote")
    const made = await execute(scriptCommand(process.env.MAKE_WORKTREE || scriptPath("make-worktree"), args), { timeoutMs: LONG_MS })
    if (made.code !== 0) {
      err(made.stderr)
      return 1
    }
    worktree = made.stdout.trim()
    madeWorktree = worktree
    out(`워크트리를 만들었다: ${worktree}`)
  } else {
    const target = realPath(a.worktree.replace(/^path:/, ""))
    if (!isDir(target)) {
      err(`워크트리가 없다: ${target}`)
      if (retryLaunch) err("정리 기록과 원격 브랜치를 확인해 원래 경로에 워크트리를 복구한 뒤 다시 띄운다. --worktree 로 다른 경로를 줄 수 없다")
      return 1
    }
    worktree = target
    closeIdleShells(worktree, passValue(passthru, "--terminal") ?? "")
    const left = leftTerminals(worktree, passValue(passthru, "--terminal") ?? "")
    if (left) {
      out(
        `거부: 이 워크트리에 터미널이 남아 있다. 이 세션이 띄운 끝난 worker 인지 보고 orca orchestration worker-release --dispatch <id> 로 닫은 뒤 다시 띄운다(터미널 목록은 --full, dispatch 는 orca orchestration worker-list 로 찾는다. 닫히지 않으면 orch worker --help 의 5번)\n${left}`,
      )
      return 1
    }
    // --terminal 로 이어 쓰면 남은 변경은 그 에이전트가 하던 일이라 보지 않는다
    const dirty = reviewPr === null && !passthru.includes("--terminal") ? uncommitted(worktree) : []
    if (dirty.length > 0 && a.dirtyAck === null) {
      const shown = dirty.slice(0, DIRTY_SHOWN).join("\n") + (dirty.length > DIRTY_SHOWN ? `\n... 외 ${dirty.length - DIRTY_SHOWN}개` : "")
      out(
        `거부: 이 워크트리에 커밋 안 된 변경이 ${dirty.length}개 있다. 다른 PR 의 변경이 남았을 수 있다. ` +
          `무엇인지 보고 커밋하거나 정리한 뒤 다시 띄운다. 이어 할 일의 변경이면 --dirty-ack <이유> 를 준다\n${shown}`,
      )
      return 1
    }
    if (dirty.length > 0) out(`dirty-ack: ${a.dirtyAck}`)
    if (!passthru.includes("--terminal")) movePartsBeforeLaunch(worktree, a.spec)
  }

  const repo = a.repo || mainCheckout(worktree)
  const branchOut = git(worktree, ["branch", "--show-current"])
  const specBranch = launchBranch(specText)
  const branch = (branchOut.code === 0 && branchOut.stdout.trim()) || ("branch" in specBranch && (reviewPr !== null || verifyTarget !== null) ? specBranch.branch : null)
  let assignment: AssignmentClaim | undefined
  let startInvoked = false
  let alreadyClaimed = false
  const releaseUnstarted = async () => {
    if (!assignment) return
    try {
      await settleAssignment(repo, assignment, { task: null, dispatch: null, startedAt: null })
      assignment = undefined
    } catch (error) {
      err(`launch-worker: 최초 배정의 시작 실패를 기록하지 못했다: ${(error as Error).message}`)
    }
  }
  // 시작을 확인하지 못한 채 표시가 남았으면 바로 다시 부르는 명령이 거절된다. 언제 되는지 함께 알린다
  const pendingNote = (): string => {
    try {
      const pending = workAssignments(repo).find((row) => row.work_id === assignment?.work_id)?.pending
      if (!pending || pending.token !== assignment?.token || pending.receipt) return ""
      return `\n시작했는지 확인하지 못해 ${new Date(Date.parse(pending.at) + STALE_START_MS).toISOString()} 까지는 이 명령도 거절한다. 그 뒤에는 그 시작의 worker 가 없는 것을 확인하고 띄운다`
    } catch {
      return ""
    }
  }
  let started = false
  // 실패한 시작이 Task 를 남겼는가. 그 Task 로 다시 띄우는 명령을 이미 냈으면 --worktree 명령을 또 내지 않는다. 그 명령을 쓰면 같은 일의 Task 가 하나 더 생긴다
  let taskHinted = false
  // 준비하는 사이 클라우드에서 시작해 worker-start 를 부르지 않았다
  let cloudTaken = false
  const againWith = (target: string[]) => {
    const split = argv.indexOf("--")
    return ["node", "--disable-warning=ExperimentalWarning", scriptPath("launch-worker"), "--spec", a.spec, ...target, ...(split < 0 ? [] : argv.slice(split))].map(shQuote).join(" ")
  }
  try {
    if (branch && (!reusedTerminal || previous)) {
      try {
        const request = {
          spec: a.spec,
          text: specText,
          worktree,
          branch,
          task: a.task || null,
          previous,
          boardItem: preparedIssue.item,
          at: new Date().toISOString(),
          // --environment local 은 이 컴퓨터라 여기서 확인할 수 있다
          remote: !local,
        }
        const claim = () => claimAssignment(repo, request, (input) => ({ requested, ...allocate(!!input.bucket, random) }))
        let claimed = await claim()
        if (claimed === "pending") {
          // 조회 오류로 배정 기록 없이 시작하면 같은 작업이 두 번 뜬다. 확인하지 못한 표시는 그대로 막는다
          const check = await releaseStalePending(repo, request, startProbe(a.spec, worktree)).catch((error: unknown) => ({
            released: false as const,
            reason: `표시를 확인하지 못했다: ${(error as Error).message}`,
          }))
          if (check.released) {
            err("시작을 확인하지 못한 채 남은 최초 배정 표시를 풀었다. 그 시작으로 일하는 worker 가 없다")
            claimed = await claim().catch((): "pending" => "pending")
          }
          if (claimed === "pending") {
            alreadyClaimed = true
            err(`최초 배정의 시작이 확인 중이거나 이미 시작했다. ${check.released ? "확인하는 사이 다른 띄우기가 이 작업을 시작했다" : check.reason}`)
            return 1
          }
        }
        assignment = claimed
      } catch (error) {
        err(`launch-worker: 최초 배정 기록을 쓰지 못해 크기 없이 시작한다: ${(error as Error).message}`)
      }
    }
    const allocation = assignment?.allocation
    const assigned = selectedFor(allocation)
    // 저장된 배정이나 지시서의 조합이 띄울 수 없는 후보면, 워크트리를 만들기 전에 확인해 둔 후보에서 뽑는다. 배정 기록은 바꾸지 않는다
    const redrawn = mayDraw && isBlocked(assigned ?? requested) ? allocate(true, random) : null
    const selected = redrawn?.kind === "weighted" ? redrawn.selected : assigned
    if (!decided || (selected && !sameCandidate(selected, requested))) {
      decided = decide(selected)
      if (decided.accountsChanged()) {
        decided = decide(selected)
        if (decided.accountsChanged()) {
          err("거부: Orca 의 선택 계정이 검사 중 계속 바뀌었다. 선택한 뒤 다시 띄운다")
          return 1
        }
      }
      const decisionStop = reportDecision(decided)
      if (decisionStop !== null) return decisionStop
      if (!launchEnvironmentReady(passthru, remoteSelector, [...projectDirs, worktree])) return 1
    }
    const settings = decided
    const { limitOverride, generation } = settings
    const candidateOverride = limitOverride ?? candidateOverrideOf(specText)
    const selectionChanges = [
      ...(reusedTerminal && allocation ? ["terminal_reused"] : []),
      // 요청한 조합이 저장한 배정과 달라 요청을 따른 이유와, 배정이 요청을 바꾼 이유
      ...(!reusedTerminal && allocation && !selected && !sameCandidate(requested, allocation.selected)
        ? [belowFloor?.(allocation.selected) ? "review_floor" : explicitSelection ? "explicit_selection" : differsFromFirst(allocation) ? "spec_changed" : "assignment_skipped"]
        : []),
      ...(selected && !sameCandidate(selected, requested) ? ["weighted_assignment"] : []),
      ...(selected !== assigned ? ["assignment_unlaunchable"] : []),
      ...(limitOverride ? [limitOverride.reason] : []),
      ...(generation && generation.from !== generation.to ? [generation.reason] : []),
    ]
    const requireActualModel = !!allocation
    const checkPath = !reusedTerminal && passValue(passthru, "--agent") !== "claude"
    try {
      recordLimitCycles(repo, settings.limitReadings())
    } catch (e) {
      err(`LIMIT-CYCLES-FAIL ${(e as Error).message}`)
    }
    // 원격 환경의 worker 는 다른 서버의 셸에서 떠서 이 머신의 경로를 박은 훅 폴더를 쓰지 못한다
    if (remoteSelector) out("COMMIT-CHECK-SKIP 원격 환경의 worker 라 걸지 않는다")
    else if (!commitCheck) {
      // 저장소가 끈 것은 알릴 문제가 아니라 진행 줄로만 남긴다. 앞서 건 것이 있으면 푼다
      const removed = removeCommitCheck(worktree)
      if (removed.status === "failed") out(`COMMIT-CHECK-FAIL 앞서 건 훅을 풀지 못했다: ${removed.reason}`)
      else out(`한국어 커밋 검사를 걸지 않는다: 설정 worker.commit_check 가 false 다${removed.status === "removed" ? ". 앞서 건 훅을 풀었다" : ""}`)
    } else {
      const check = installCommitCheck(worktree)
      if (check.status === "set") out(`한국어 커밋 검사를 걸었다: ${check.hooks}`)
      else if (check.status === "failed") out(`COMMIT-CHECK-FAIL ${check.reason}`)
      else if (!check.quiet) out(`COMMIT-CHECK-SKIP ${check.reason}`)
    }

    const agent = passValue(passthru, "--agent")
    const codex = agent === "codex" || (reusedTerminal && priorSelection?.agent === "codex")
    if (agent === "codex") {
      const ssh = configureSshAgent(worktree, process.env.SSH_AUTH_SOCK)
      if (ssh.status === "set") out(`SSH-AGENT 워크트리 core.sshCommand 를 설정했다: ${ssh.command}`)
      else if (ssh.status === "failed") err(`경고: ssh-agent 설정을 건너뛴다. ${ssh.reason}`)
      else if (ssh.reason.startsWith("core.sshCommand")) err(`SSH-AGENT 건너뜀: ${ssh.reason}`)
    }
    let sshInstruction = ""
    if (codex && local) {
      const shellSsh = configureShellSshAgent(worktree, process.env.SSH_AUTH_SOCK)
      if (shellSsh.status === "set") {
        sshInstruction = `이 워크트리에서 허락된 일반 ssh 명령에는 \`${shellSsh.command} ssh …\` 꼴로 에이전트 소켓을 넘긴다.`
        out(`SSH-AGENT-SHELL ${sshInstruction}`)
      } else if (shellSsh.status === "failed") err(`SSH-AGENT-SHELL-FAIL ${shellSsh.reason}`)
    }

    if (reviewPr !== null || verifyTarget !== null) {
      let stopped: number | null
      try {
        stopped =
          reviewPr !== null
            ? await prepareReview(worktree, repo, reviewPr, execute, markRetry)
            : await prepareVerify(worktree, repo, verifyTarget as NonNullable<typeof verifyTarget>, execute, markRetry)
      } catch (e) {
        if (!(e instanceof ConfigError)) throw e
        err(`launch-worker: ${e.message}`)
        stopped = 2
      }
      if (stopped !== null) {
        err(`워크트리는 남아 있다: ${worktree}`)
        return stopped
      }
    }
    let workerSpecLine = firstLine.line.trim()
    if (sshInstruction) workerSpecLine += ` ${sshInstruction}`
    if (preparedIssue.issue) workerSpecLine += ` ${issueLine(preparedIssue.issue, tellsConditions(issueRepo, preparedIssue.issue))}`
    let commonPath: string
    let copiedSpec: string
    try {
      commonPath = received ?? writeWorkerCommon(worktree, common!.text)
      if (common?.state === "absent") writeOwnFile(repo, common.file)
      const copied = copiedWorkerSpecLine(workerSpecLine, a.spec, repo, worktree, commonPath)
      workerSpecLine = copied.line
      copiedSpec = copied.spec
    } catch (e) {
      err(`거부: 공통 지시서와 지시서를 워크트리에 쓰지 못했다: ${(e as Error).message}`)
      err(`워크트리는 남아 있다: ${worktree}. 원인을 고친 뒤 --worktree 로 이어 띄운다`)
      return 1
    }
    if (passValue(passthru, "--agent") === "grok") {
      const rules = grokRules(worktree)
      workerSpecLine += rules.line
      if (rules.warning) err(`경고: ${rules.warning}`)
    }
    const artifacts = artifactInstruction(specText, repo, worktree, artifactBoardId(repo, specText, worktree, a.name))
    if (artifacts) workerSpecLine += ` ${artifacts}`
    // 핸들러는 base 를 브랜치 이름으로 받는다. --base origin/main 으로 불러도 defaultBase 와 같은 꼴(main)로 넘긴다
    const ctx: FireContext = { repo, base: (startBase || defaultBase(repo) || "").replace(/^origin\//, ""), run: a.run || null }
    const launchFields = {
      branch,
      agent: passValue(passthru, "--agent"),
      model: passValue(passthru, "--model"),
      effort: passValue(passthru, "--effort"),
    }
    const worker = { worktree: resolve(worktree), spec: resolve(a.spec) }

    // 원격 환경이면 원격 머신에서 합친 문서와 지시서가 이 컴퓨터의 것과 같은지, orch 와 node 를 PATH 에서 찾는지 본다.
    // 문서가 다르거나 확인하지 못하면 worker 가 공통 규칙을 모른 채 일하므로 띄우지 않는다
    // 환경 변수로 고른 원격도 같다. 로컬을 명시한 선택자(--environment local)는 이 컴퓨터라 실행기만 본다
    const remote = remoteSelector ?? (local ? null : { option: "환경 변수", args: [] })
    if (remote && (checkPath || !local)) {
      const callRemote = (args: string[], timeoutMs?: number): Promise<RunResult> => execute([orcaBin(), ...args], { timeoutMs })
      const where = `원격 환경(${[remote.option, remote.args[1]].filter(Boolean).join(" ")})`
      const probed = await remoteProbe(remote, worktree, [commonPath, copiedSpec], callRemote)
      const same = probed.kind === "found" && [commonPath, copiedSpec].every((file, index) => probed.hashes[index] === fileHash(file))
      if (local && probed.kind === "unknown") err(`경고: worker 터미널의 PATH 에서 orch 를 찾는지 확인하지 못해 그대로 띄운다. ${probed.reason}`)
      if (!local && !same) {
        err(`거부: ${where}에 이 컴퓨터와 같은 공통 지시서와 지시서가 있는지 확인하지 못했다. ${probed.kind === "unknown" ? probed.reason : "같은 경로의 파일이 없거나 내용이 다르다"}`)
        err("그 인스턴스에는 `orch board handoff` 로 일을 넘긴다. 받는 쪽이 자기 컴퓨터에서 공통 지시서를 합쳐 띄운다")
        err(`워크트리는 남아 있다: ${worktree}`)
        return 1
      }
      if (checkPath && probed.kind === "found" && probed.missing.length) {
        err(`거부: ${where}의 worker 터미널 PATH 에서 ${probed.missing.join(", ")} 를 찾지 못했다. 지시서가 \`orch …\` 로만 부르므로 worker 가 첫 명령에서 막힌다`)
        err("그 머신에서 `orch doctor install-cli` 를 돌리고 ~/.local/bin 을 로그인 셸이 읽는 설정(zsh 는 ~/.zshenv)의 PATH 에 둔다. node 가 없으면 그 머신에 설치한다")
        err(`워크트리는 남아 있다: ${worktree}`)
        return 1
      }
    }
    const before = await fire("before-launch", { worker: { task: a.task || null, dispatch: null, terminal: passValue(passthru, "--terminal"), ...worker }, ...launchFields }, ctx)
    if (before.result !== "pass" && before.result !== "none") {
      err(`before-launch 가 ${before.result} 로 끝나 worker 를 띄우지 않는다`)
      return 1
    }

    let waited = 0
    while (!listed(worktree)) {
      if (waited >= wtWait) {
        err(unrecognizedHelp(worktree, waited))
        return 1
      }
      await sleep(wtPoll * 1000)
      waited += wtPoll || 1
    }
    err(`Orca 가 워크트리를 알아보기까지 ${secondsText(waited)}초 기다렸다`)

    let snapshot = ""
    const start = async (args: string[]): Promise<RunResult> => {
      const stop = (stderr: string): RunResult => {
        err(stderr)
        return { code: 1, stdout: "", stderr, timedOut: false }
      }
      const accountChanged = () => stop(`Orca 의 선택 계정이 준비 중 바뀌었다. 남은 워크트리 ${worktree} 로 다시 띄운다`)
      const prepareReviewLaunch = reviewPr !== null && !reusedTerminal
      if (prepareReviewLaunch) {
        if (settings.accountsChanged()) return accountChanged()
        try {
          writeReviewLaunch(worktree, repo, reviewPr, settings.limitedTo, a.implAgent)
        } catch {
          return stop(`리뷰 실행 정보를 저장하지 못했다. 남은 워크트리 ${worktree} 로 다시 띄운다`)
        }
        // 원격 PR 을 조회하는 동안 사용자 선택이 바뀔 수 있다.
        if (limitOverride && settings.accountsChanged()) return accountChanged()
      }
      try {
        if (!prepareReviewLaunch && settings.accountsChanged()) {
          await releaseUnstarted()
          return accountChanged()
        }
        // 자리를 얻은 뒤 워크트리와 Task 가 생기기 전까지는 클라우드 시작이 이 띄우기를 알아보지 못한다. 그 사이 시작했으면 여기서 멈춘다
        // 여기까지 온 띄우기는 맥이나 원격 인스턴스에서 시작한다. 준비하는 사이 지시서가 only 로 바뀌었으면 브랜치와 상관없이 멈춘다
        const taken = sessionRefusal(retryRepo, realPath(a.spec)) ?? (cloudOnlySpec(a.spec) ? `지시서가 클라우드에서만 시작하도록(cloud: only) 바뀌었다. ${MAC_FIX}` : null)
        if (taken) {
          await releaseUnstarted()
          cloudTaken = true
          return stop(`거부: 준비하는 사이 ${taken}`)
        }
        snapshot = worktreeSnapshot(worktree)
        admission.lease?.starting()
      } catch (error) {
        await releaseUnstarted()
        throw error
      }
      // 대기열 루프가 판정 줄 없이 끝난 실행에서 이 워크트리의 dispatch 를 조회하는 표지다(loop/steps/launch-queue.ts 의 「판정 줄 없는 끝」)
      err(`${START_CALL} ${worktree}`)
      startInvoked = true
      let attempt = 0
      const startWorker = async (): Promise<RunResult> => {
        admission.mayRun = true
        const command = ["orchestration", "worker-start", ...args, "--json"]
        const answer = currentTicket() ? await requestStart({ kind: "worker", args: command, timeoutMs: LONG_MS }, ++attempt) : await call(command, LONG_MS)
        if (answer === "unsent") {
          admission.mayRun = false
          admission.lease?.cancel()
          await releaseUnstarted()
          markRetry({ cause: "busy", reason: "담당이 바뀌어 보내지 않았다" })
          return stop(UNSENT)
        }
        if (answer === "unknown" || (currentTicket() && (answer.timedOut || answer.code >= 128))) return stop(UNCERTAIN)
        admission.mayRun = !rejectedBeforeStart(answer, a.task || null)
        return answer
      }
      let result = await startWorker()
      // 워크트리 선택이 거절된 경우만 같은 소유권으로 한 번 다시 시도한다.
      if (startErrorFields(result.stdout).code === "selector_not_found" && rejectedBeforeStart(result, a.task || null)) {
        err(`worker-start 가 selector_not_found 로 끝나 ${secondsText(wtPoll)}초 뒤 한 번 다시 부른다`)
        try {
          await sleep(wtPoll * 1000)
          if (settings.accountsChanged()) {
            await releaseUnstarted()
            return accountChanged()
          }
        } catch (error) {
          await releaseUnstarted()
          throw error
        }
        result = await startWorker()
      }
      if (rejectedBeforeStart(result, a.task || null)) {
        admission.lease?.cancel()
        if (replayFrom && startErrorFields(result.stdout).code === "consumer_fenced") err(START_FENCED)
        await releaseUnstarted()
      }
      out(result.stdout + result.stderr)
      // 짧은 출력은 worker-start JSON 을 내지 않는다. 코디네이터가 고른 값과 대조하는 launch.effective 만 판정 줄로 남긴다
      if (result.code === 0 && (candidateOverride || generation || selectionChanges.length)) {
        const effective = effectiveOf(result.stdout)
        out(
          `LAUNCH-EFFECTIVE ${JSON.stringify({ ...(limitOverride && allocation?.kind !== "challenger" && allocation?.kind !== "weighted" ? candidateOf(passthru) : {}), ...effective, ...(candidateOverride ? { candidateOverride } : {}), ...(generation ? { generation } : {}), ...(selectionChanges.length ? { selection_changes: selectionChanges } : {}) })}`,
        )
      } else if (short() && result.code === 0) out(`LAUNCH-EFFECTIVE ${jget(result.stdout, "launch.effective") || "-"}`)
      // 실패한 시작의 receipt(failedStage, 남은 자원, request id)는 다시 불러 볼 수 없다. 다시 부르면 Task 가 하나 더 생긴다.
      // 그래서 짧은 출력에서도 receipt 전체를 한 줄로 남긴다
      if (short() && result.code !== 0) out(`START-FAIL ${receiptLine(result)}`)
      return result
    }
    let lastShow = ""
    const watch = async (dispatch: string): Promise<boolean> => {
      let spent = 0
      for (;;) {
        lastShow = (await call(["orchestration", "worker-show", "--dispatch", dispatch, "--json"])).stdout
        const stage = jget(lastShow, "worker.stage|stage")
        if (stage && stage !== "worktree_creating") {
          out(`${dispatch} 단계: ${stage}`)
          return true
        }
        if (spent >= a.watch) {
          const life = await signsOfLife(lastShow, worktree, snapshot, call)
          if (life.evidence) {
            out(`${dispatch} 단계는 ${stage || "단계 없음"} 지만 일하는 흔적이 있어(${life.evidence}) 다시 띄우지 않는다`)
            return true
          }
          out(`STALLED-START ${dispatch} ${stage || "-"} watch=${a.watch}s,no-signs-of-life terminal=${life.terminal} screen=${life.screen}`)
          return false
        }
        await sleep(poll * 1000)
        spent += poll || 1
      }
    }

    const runArgs = a.run ? ["--run", a.run] : []
    const workerArgs = replayFrom ? [...passthru.filter((arg, index) => arg !== "--from" && !arg.startsWith("--from=") && passthru[index - 1] !== "--from"), "--from", replayFrom] : passthru
    const launchedAt = Date.now()
    const result = await start([
      ...runArgs,
      ...(a.task ? ["--task", a.task, ...(a.retryOf ? ["--retry-of", a.retryOf] : [])] : ["--spec", workerSpecLine]),
      "--worktree",
      `path:${worktree}`,
      ...workerArgs,
    ])
    if (cloudTaken) return 1
    const failed = result.code !== 0 ? failedStartOf(result.stdout) : null
    const startedDispatch = failed?.dispatch || jget(result.stdout, "dispatch.id|dispatchId|worker.dispatchId")
    if (startedDispatch) admission.lease?.identify(startedDispatch)
    // 머리 주석의 「사람 대기」. 신뢰 화면 같은 첫 화면 대기는 worker 가 이미 떠 있어 보드와 기록을 남기고 사람에게 넘긴다
    const waiting = failed?.dispatch && failed.blockedReason && PERSON_WAITS.has(failed.blockedReason) ? failed.blockedReason : null
    if (replayed && retryDispatch && startedDispatch && (result.code === 0 || waiting)) {
      try {
        releaseRelaunchesAt(repo, worktree)
      } catch (e) {
        err(`launch-worker: 다시 띄우기의 보존 표시를 지우지 못했다: ${(e as Error).message}`)
      }
    }
    if (result.code !== 0 && !waiting) {
      const output = result.stdout + result.stderr
      if (passthru.includes("--terminal") && output.includes("agent_unconfigured")) {
        err(
          "--terminal 의 터미널이 에이전트를 인식하지 못했다(agent_unconfigured). " +
            "이 세션이 띄운 worker 의 작업이 push 됐는지 확인하고 orca terminal close 로 닫은 뒤 --terminal 을 빼고 --agent, --model, --effort 를 준다",
        )
        return 3
      }
      if (output.includes("agent-hooks-review-prompt")) {
        err(
          "Codex 가 hook 신뢰 확인 화면에서 멈췄다. 그 계정 홈의 어떤 플러그인이든 hook 이 바뀌면 다시 묻는다. 사람이 그 홈으로 codex 를 한 번 열어 hook 을 검토하고 신뢰를 고르기 전까지는 한도 표의 대체 순서에 있는 claude 로 띄운다",
        )
      }
      const { code, message } = startErrorFields(result.stdout)
      const reason = [code, message].filter(Boolean).join(": ")
      if (reason) err(`worker-start 오류: ${reason}`)
      err(`worker-start 가 종료 코드 ${result.code} 로 끝났다. 터미널과 워크트리가 이미 있을 수 있으므로 새 Task 로 띄우지 않는다`)
      // 실패한 dispatch 도 띄운 기록에 남겨 `--task <Task> --retry-of <dispatch>` 가 워크트리와 Run 을 찾게 한다(머리 주석의 「시작 실패 기록」)
      if (!failed?.dispatch || !failed.task) return 1
      err(`원인을 고친 뒤 같은 Task 로 다시 띄운다:\n  ${againWith(["--repo", repo, "--task", failed.task, "--retry-of", failed.dispatch, ...(a.noPr ? ["--no-pr"] : [])])}`)
      taskHinted = true
    }
    const startFailed = result.code !== 0 && !waiting
    if (!startFailed) {
      started = true
      delete admission.lower
    }
    const DISPATCH_KEYS = "dispatch.id|dispatchId|worker.dispatchId"
    const TASK_KEYS = "dispatch.taskId|taskId|task.id"
    const dispatch = failed?.dispatch ?? jget(result.stdout, DISPATCH_KEYS)
    const task = failed?.task ?? jget(result.stdout, TASK_KEYS)
    if (!dispatch) {
      err("worker-start 출력에서 dispatch id 를 읽지 못했다")
      return 1
    }
    // 시작 확인이 늦어도 worker 가 끝났다고 단정할 수 없다. 그대로 두고 코디네이터에게 멈춤만 알린다.
    // 사람 대기와 시작 실패는 단계를 보지 않는다. 성공으로 알리지 않는 것은 멈춤과 같다
    const stalled = !!waiting || startFailed || (a.watch > 0 && !(await watch(dispatch)))
    let settled = false
    const workId = assignment?.work_id
    if (assignment && !result.timedOut && (!stalled || startFailed)) {
      try {
        settled = !!(await settleAssignment(repo, assignment, {
          task: task || null,
          dispatch,
          startedAt: stalled ? null : new Date(launchedAt).toISOString(),
        }))
      } catch (error) {
        err(`launch-worker: 최초 배정의 시작을 기록하지 못했다: ${(error as Error).message}`)
      }
    }
    // worker-show 결과의 터미널 키는 send-to-worker 가 읽는 키와 같다.
    const terminal =
      jget(lastShow, "worker.agentTerminalHandle|dispatch.assigneeHandle") ||
      jget(result.stdout, "worker.agentTerminalHandle|dispatch.assigneeHandle|launch.terminalHandle") ||
      failed?.terminal ||
      passValue(passthru, "--terminal")
    // 짧은 출력은 터미널을 함께 낸다. 직접 실행(send-to-worker 가 읽는다)은 지금 꼴이다
    if (!stalled) for (const line of await dropHanded(retryRepo, handed)) err(line)
    if (!stalled) out(short() ? `LAUNCHED ${dispatch} ${terminal || "-"} ${worktree}` : `LAUNCHED ${dispatch} ${worktree}`)
    if (waiting) {
      out(`LAUNCH-WAITING-PERSON ${dispatch} ${terminal || "-"} ${worktree} ${waiting}`)
      err(`worker 가 첫 화면(${waiting})에서 사람의 선택을 기다린다. 대신 고르지 않는다. 사용자에게 그 터미널에서 고르게 한다. 고르면 Orca 가 지시를 넣고 일이 이어진다`)
    }
    const text = specText
    const reused = passValue(passthru, "--terminal")
    const inherited = reused ? (terminalLaunch ?? retryLaunch) : null
    let effective = effectiveOf(result.stdout)
    if (requireActualModel && !effective?.model && !stalled) {
      if (!lastShow) lastShow = (await call(["orchestration", "worker-show", "--dispatch", dispatch, "--json"]).catch(() => ({ stdout: "" }))).stdout
      const observed = effectiveOf(lastShow)
      if (observed?.model) effective = { ...effective, ...observed }
      else if (reused && !inherited?.effective?.model_unverified && inherited?.effective?.model) {
        const { agent, model, modelId, effort } = inherited.effective
        effective = { ...effective, agent, model, modelId, effort }
      }
    }
    if (candidateOverride) effective = { ...(limitOverride && !requireActualModel ? candidateOf(passthru) : {}), ...effective, candidateOverride }
    // Claude 를 계열 이름으로 띄웠으면 worker 세션 기록에서 실제 모델 ID 를 읽어 남긴다(머리 주석의 「0-0-1」).
    // 세대를 바꾼 띄우기뿐 아니라 지시서가 처음부터 계열 이름(`--model opus`)이거나 모델을 주지 않은 띄우기도 읽는다.
    // 예전에는 세대를 바꾼 때만 읽어 계열 이름으로 띄운 기록의 모델이 `opus` 로 남고 가격을 찾지 못했다(2026-11-28)
    const claude = passValue(passthru, "--agent") === "claude"
    const familyOnly = claude && (!passValue(passthru, "--model") || parseModel(passValue(passthru, "--model"))?.generation === null)
    const modelId = !stalled && (familyOnly || (claude && (generation || (requireActualModel && !effective?.model)))) ? await claudeModelId(worktree, launchedAt) : null
    if (generation) effective = { ...effective, generation, ...(claude ? { modelId } : {}) }
    else if (familyOnly || modelId) effective = { ...effective, modelId }
    if ((allocation && (!effective?.model || !sameCandidate(candidateOf(passthru), requested))) || selectionChanges.length) {
      effective = {
        ...effective,
        ...(allocation ? { requested } : {}),
        ...(selectionChanges.length ? { selection_changes: selectionChanges } : {}),
        ...(requireActualModel && !effective?.model && !effective?.modelId ? { model_unverified: true as const } : {}),
      }
    }
    // 이어 쓰는 워크트리는 처음 갈라진 브랜치를 남긴다. 지시서의 pr_base 는 앞 기록에 없을 때만 쓴다
    const launchedBase = (a.base || (created ? startBase || priorSelection?.base : priorSelection?.base || startBase) || "").replace(/^origin\//, "")
    const launch = {
      main_guard: priorSelection?.main_guard ?? (priorSelection || mainGuard.worktrees ? { ...mainGuard.stamp, main: null } : mainGuard.stamp),
      ...(mainGuard.reason ? { not_main: mainGuard.reason } : {}),
      // 허락 줄의 「PR 은 열지 않는다」 도 PR 없는 작업으로 남긴다. 정리가 지시서를 옮긴 뒤 완료 감시가 이 값으로 분류한다
      ...(launchSkipsPr(a.noPr, text) ? { completion: "none" as const } : {}),
      opens_pr: newWorkOfSpec(text, a.noPr) === "pr",
      dispatch,
      ...(workId ? { work_id: workId } : {}),
      task: task || null,
      terminal: terminal || null,
      worktree,
      branch: launchFields.branch,
      ...(launchedBase ? { base: launchedBase } : {}),
      run: a.run || jget(result.stdout, "dispatch.runId|task.runId|run.id|worker.runId") || failed?.run || null,
      spec: resolve(a.spec),
      agent: reused ? (inherited?.agent ?? null) : launchFields.agent,
      // Claude 를 계열 이름으로 띄웠으면 읽은 실제 모델 ID, 못 읽었으면 표의 모델 ID 다. 가격 집계(routing-report)가 모델 ID 로 단가를 찾는다
      model: reused ? (inherited?.model ?? null) : (modelId ?? (generation && claude ? generation.from : launchFields.model)),
      effort: reused ? (inherited?.effort ?? null) : launchFields.effort,
      effective,
      experiment: experimentOf(text)?.name ?? null,
      // 띄울 때 고른 계정 id. 시스템 기본 계정은 system-default 다. 모르면 칸을 두지 않는다. 같은 터미널을 다시 쓰면 앞 기록의 값이다
      ...accountField(reused ? (inherited?.account ?? null) : settings.accountOf(launchFields.agent)),
      ...(gate.acked ? { lint_ack: gate.acked } : {}),
      ...(a.openPrAck === null ? {} : { open_pr_ack: a.openPrAck }),
      ...(registered === "none" ? {} : { verification: registered.number }),
    }
    try {
      recordLaunch(repo, launch)
    } catch (e) {
      err(`launch-worker: 띄운 worker 를 기록하지 못했다. cleanup-sweep 이 이 터미널을 코디네이터의 것으로 알아보지 못한다: ${(e as Error).message}`)
    }
    // 시작하지 못했어도 남긴다. 그 dispatch 를 다시 띄우면 여기서 이어진다
    try {
      recordDispatchLink(repo, a.continuedFrom || a.follows || retryDispatch || inherited?.dispatch || "", dispatch)
    } catch (e) {
      err(`launch-worker: 앞 dispatch 에서 이어 띄운 기록을 남기지 못했다: ${(e as Error).message}`)
    }
    // 시작하지 못한 worker 는 담당자로 적지 않는다. 등록은 대기로 남아 다시 띄운 worker 가 맡는다
    if (registered !== "none" && !startFailed) {
      try {
        assignRegistered(repo, registered.branch, registered.number, { dispatch, terminal: terminal || null })
      } catch (error) {
        err(`launch-worker: 독립 검증의 담당자를 적지 못했다. 상주 루프가 다음 틱에 채운다: ${(error as Error).message}`)
      }
    }
    // 지시서의 worker.reason 과 띄울 때의 1등(model-measurement 스펙 REQ5)을 이력에 같이 남긴다.
    const historyRow = {
      ...launch,
      at: new Date().toISOString(),
      title: /^#\s+(.+)$/m.exec(text)?.[1] ?? null,
      row: selectionsOf(text)[0]?.row ?? null,
      retry_of: a.continuedFrom || retryDispatch || inherited?.dispatch || null,
      ...specCounts(text),
      reason: workerReason(text),
      recommended,
      ...(a.origin ? { origin: a.origin } : {}),
    }
    if (!settled && assignment) {
      try {
        await rememberAssignmentReceipt(repo, assignment, { ...historyRow, at: new Date(launchedAt).toISOString() })
      } catch (error) {
        err(`launch-worker: 보류한 최초 배정의 실행 정보를 남기지 못했다: ${(error as Error).message}`)
      }
    }
    // 시작 실패는 다시 띄우기용 기록만 남긴다. 보드와 worker-launched 는 일하는 worker 에만 쓴다
    if (startFailed) return 1
    if (!stalled) {
      try {
        recordHistory(repo, historyRow)
      } catch (error) {
        err(`launch-worker: 띄우기 이력을 기록하지 못했다: ${(error as Error).message}`)
      }
    }

    try {
      const id = specItemId(repo, text)
      if (id) recordStepLaunch(repo, id, dispatch, launchFields.branch || null, autoStep)
    } catch (e) {
      err(`launch-worker: 띄운 단계 기록을 남기지 못했다: ${(e as Error).message}`)
    }
    try {
      const spec = readSpecFrontmatter(text)
      // 기다리는 사이 지시서의 board 를 고쳤으면 그 항목을 되돌리고 아래 보드 등록이 다시 찾는다
      if (taken && spec.format === "frontmatter" && boardMoved(taken, spec.meta)) await lowerWaitItem(retryRepo, taken)
      else if (taken) connectWaitItem(repo, taken, { text, worktree: basename(worktree), branch: launchFields.branch || "", dispatch })
    } catch (e) {
      err(`launch-worker: 기다리던 보드 항목에 worker 를 잇지 못했다: ${(e as Error).message}`)
    }
    try {
      const attached = registerBoard(repo, a.spec, worktree, a.name, launchFields.branch || "", dispatch)
      if (attached?.attached) out(`BOARD-ATTACH ${attached.item} ${attached.role}`)
      // worker 가 붙은 PR 줄. 지시서가 번호를 정하지 않았을 때 어느 줄을 골랐는지 보인다
      if (attached?.prRow) out(`BOARD-PR-ROW ${attached.item} ${attached.prRow.number === null ? "" : `PR${attached.prRow.number} `}${attached.prRow.name}`)
      const notice = launchBoardNotice(repo, text)
      if (notice) err(notice)
      // worker 시작 전에 준비한 이슈를 보드 칸에 적는다. 실패하면 다음 루프 틱이 같은 일을 한다
      if (attached && preparedIssue.key) {
        try {
          for (const line of await linkPreparedIssue(repo, attached.item, preparedIssue.key)) out(line)
        } catch (e) {
          err(`launch-worker: 이슈를 보드에 연결하지 못했다: ${(e as Error).message}. 다음 루프 틱이 다시 한다`)
        }
      }
    } catch (e) {
      err(`launch-worker: 보드를 갱신하지 못했다: ${(e as Error).message}`)
    }

    try {
      await fire("worker-launched", { worker: { task: task || null, dispatch, terminal, ...worker }, ...launchFields }, ctx)
    } catch (e) {
      // worker 는 이미 떴다. 어떤 예외로든 종료 코드를 바꾸면 코디네이터가 띄우기 실패로 읽고 같은 일을 다시 띄운다
      err(`launch-worker: worker-launched 를 내지 못했다: ${(e as Error)?.message ?? String(e)}`)
    }
    return stalled ? 1 : 0
  } finally {
    if (!startInvoked) await releaseUnstarted()
    if (created && !started && !alreadyClaimed) {
      err(
        `워크트리는 남아 있다: ${worktree}` +
          (taskHinted
            ? ""
            : cloudTaken
              ? cloudOnlySpec(a.spec)
                ? ". 이 띄우기가 만든 것이다. 클라우드에서만 시작하는 작업이라 맥에서는 띄우지 않는다. 이 워크트리와 로컬 브랜치를 치워 두지 않으면 클라우드에서도 시작하지 못한다"
                : ". 이 띄우기가 만든 것이다. 작업은 클라우드에서 시작했거나 대기 목록으로 돌아가는 중이다. 이 워크트리와 로컬 브랜치를 치워 두지 않으면, 대기 목록으로 돌아왔을 때 맥에서 다시 뜨지 못한다"
              : `\n같은 --name 으로 다시 부르면 make-worktree 가 거부한다. --repo/--name/--base 대신 --worktree 로 이어 띄운다:\n  ${againWith(["--worktree", worktree, ...(a.run ? ["--run", a.run] : []), ...keptOptions(a)])}${pendingNote()}`),
      )
      try {
        const left = leftTerminals(worktree)
        if (left) err(`실패한 띄우기가 남긴 터미널을 확인한다:\n${left}`)
      } catch (e) {
        // oxlint-disable-next-line eslint/no-unsafe-finally -- 진단을 읽는 중 발생한 예상 밖 오류를 호출자에게 전한다.
        if (!(e instanceof Stop)) throw e
      }
    }
  }
}

export function reportError(e: unknown): void {
  if (e instanceof Stop) {
    err(e.message)
    process.exitCode = e.code
  } else if (e instanceof ConfigError) {
    err(`launch-worker: ${e.message}`)
    process.exitCode = 2
  } else {
    err(`launch-worker: ${(e as Error)?.stack ?? String(e)}`)
    process.exitCode = 1
  }
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  }, reportError)
}
