// 설정 키의 긴 설명. 값을 고를 때 알아야 하는 타입, 허용 값, 단위, 짝 조건, 켜기 전의 전제를 둔다.
// 짧은 설명과 기본값은 config-keys.ts 의 키 정의 표가 갖는다. 여기 글은 `orch config show --all <절|절.키>` 에서만 덧붙는다.
// 설명의 원본은 이 두 파일이다. 문서에 키 표를 다시 만들지 않는다.
// core 경계: 아무것도 불러오지 않는다.

const REGEXP_LIST = "타입: JS 정규식 문자열 목록(빈 목록 허용)"
const TIMER = "타입: 양수이며 타이머 상한(core/config-schema.ts 의 TIMER_MAX_SEC) 이하"
const BOOL = "타입: true 나 false(`orch config set ... --json`)"
const NEW_BUNDLE = "이 키를 모르는 옛 orch 번들은 설정 오류로 멈춘다. 플러그인을 갱신하고 상주 루프를 다시 띄운 뒤에 넣는다"
const OVERLAP = "up_to_date_when 이 overlap 일 때만 둔다"
const FINISH_MINUTES = "타입: 양수나 그렇게 읽히는 문자열"
const DAYS = "타입: 0 이상의 수나 그렇게 읽히는 문자열"

export const CONFIG_DETAILS: Readonly<Record<string, string>> = {
  "queue.required": "타입: 비지 않은 문자열이나 그 목록. 쉼표가 든 체크 이름은 목록으로 둔다",
  "queue.verify_merged_when":
    "합친 사본 검사 명령은 설정이 아니라 .orch/hooks/verify-merged.ts 에 둔다. overlap 은 같은 파일을 고친 PR 이 앞서 머지됐을 때만, code 는 문서만 바꾼 PR 이 아니면 늘, always 는 모두 검사한다",
  "queue.docs_glob":
    "타입: 비지 않은 문자열이나 그 비지 않은 목록. 코드가 읽는 파일은 넣지 않는다. 겹침과 합친 사본 검사에서 빠진다. 독립 검증을 통과한 뒤 바뀐 파일을 볼 때는 docs/ 아래의 문서와 그림, 그 밖의 Markdown(README.md 같은 것)이 여기 맞으면 문서로 본다. 지침 파일(AGENTS.md, CLAUDE.md, SKILL.md 등), 스킬 폴더, 숨은 폴더의 파일은 맞아도 다시 검증한다",
  "queue.up_to_date_when":
    "risky 는 require_up_to_date 가 true 이고 verification_carry_over 를 켰을 때만 쓴다. reverify_paths 나 reverify_labels 에 맞는 PR 에만 최신화를 요구하고, 나머지는 충돌이 없고 필수 CI 가 통과했으면 합친 상태를 검사하지 않고 머지한다. 라벨이나 바뀐 파일을 읽지 못하면 최신화를 요구한다. 위험한 PR 도 bot_overlap 예외로 앞 독립 검증을 이어 쓰면 요구하지 않는다. 켜는 예시는 `orch config show --all queue.verification_carry_over`. overlap 은 require_up_to_date 가 true 여야 한다. 겹침 규칙은 `orch queue overlap --help`. 공용 경로가 잘 나뉜 모노레포이고, 컴파일 의존이 있는 모듈을 unit_groups 로 묶었고, 한쪽만 바꿔도 다른 모듈이 깨질 수 있는 경로를 shared_paths 에 모두 적었고, 머지 뒤 검사가 따로 있을 때만 쓴다. 겹치지 않으면 합친 상태를 검사하지 않아 런타임 호출만 하는 모듈 쌍, 바뀐 API 를 새로 부르는 PR, 같은 이름 공간의 자원(마이그레이션 번호, 빈 이름, 라우트, 번역 키)을 놓친다. 그런 조합이 있으면 verify_merged_when 을 code 로 둔다. 배포 워크플로가 없으면 머지 뒤 base CI 를 보는 단계가 없다. 깨진 base 는 그 PR 을 되돌리는 PR 로 복구한다",
  "queue.shared_paths": `타입: 비지 않은 Python 정규식 문자열이나 그 비지 않은 목록(| 로 잇는다). PR 과 base 가운데 한쪽만 바꿔도 다른 모듈이 깨질 수 있는 경로(공용 모듈, 루트 빌드 파일, 계약, 공용 테스트 설정)를 적는다. 여기 맞는 파일을 바꾼 PR 은 base 에 문서 밖 변경이 하나만 들어와도 base 를 합치고 CI 를 다시 돈다. CI 설정과 마이그레이션처럼 양쪽이 함께 바꿨을 때만 깨지는 경로는 shared_groups 에 적는다. ${OVERLAP}`,
  "queue.shared_groups": `타입: 이름(영문, 숫자, _, -)에서 비지 않은 Python 정규식 문자열이나 그 목록(| 로 잇는다)으로 가는 비지 않은 객체. PR 과 base 가 함께 바꿨을 때만 깨지는 경로(CI 설정, 순번이 겹치는 마이그레이션)를 묶는다. 한쪽만 바꾼 PR 은 이 값 때문에 base 를 다시 합치지 않는다. base 에 push CI 가 없으면 shared_paths 를 쓴다. ${OVERLAP}`,
  "queue.unit_prefix": "타입: 비지 않은 문자열",
  "queue.unit_groups": `타입: [["web","bff"]] 처럼 이름이 둘 이상인 목록의 비지 않은 목록. 쉼표가 든 이름과 중복 단위는 안 된다. 의존이 사슬이면 사슬 전체를 한 묶음으로 적는다. ${OVERLAP}`,
  "queue.update_docs_on_overlap": "true 면 docs_glob 이 있어야 한다",
  "queue.require_up_to_date": `${BOOL}. 켜면 머지 큐가 뒤처진 PR 에 base 를 합치고 CI 를 다시 기다린 뒤 머지한다. 저장소 오버레이가 켜라고 정한 곳에서만 켠다`,
  "queue.sweep_args": "명령줄에 --sweep-arg 가 하나라도 있으면 통째로 쓰지 않는다. 그때는 여기 둔 --specs-dir 같은 값도 --sweep-arg 로 다시 준다",
  "queue.poll_min_sec": "타입: 1 이상 타이머 상한 이하의 정수. poll_max_sec 이하. 생략한 쪽은 기본값과 비교한다",
  "queue.poll_max_sec": "타입: 1 이상 타이머 상한 이하의 정수. poll_min_sec 이상",
  "queue.ci_expected_sec": "타입: 1 이상 타이머 상한 이하의 정수. 도는 체크는 시작 뒤 이 초가 지나는 시각까지만 자고 그 뒤로 poll_min_sec 마다 본다",
  "queue.allow_no_checks": "필수 체크 이름을 설정했으면 그 체크는 나타나야 한다",
  "queue.block_skipped_required": "필수가 아닌 체크의 SKIPPED 는 늘 통과다",
  "queue.required_rules":
    '타입: [{"when":{"label"?: 문자열,"paths"?: glob 이나 그 목록},"require": 체크 이름이나 그 목록}]. when 에는 하나 이상 두고 둘 다 두면 둘 다 맞아야 한다. paths 는 바뀐 파일(옛 경로 포함)에 맞추고 glob 은 **, *, ? 를 쓴다',
  "queue.verification_carry_over": `타입: {"enabled": 참거짓, "reverify_paths": glob 이나 그 목록, "reverify_labels"?: 라벨 이름이나 그 목록, "without_base_merge"?: 참거짓, "bot_overlap"?: {"paths": glob 이나 그 목록, "bots": 봇 계정이나 그 목록}}. 충돌 없이 합쳐지고 PR 이 더하고 뺀 줄이 검증한 때와 같아야 한다. reverify_paths 의 파일을 고쳤거나 reverify_labels 의 라벨이 있으면 다시 검증한다. 기준 브랜치가 SKILL.md 앞머리의 version 번호만 바꾼 파일은 겹친 것으로 세지 않는다. 기본값인 false 에서는 기준 브랜치를 합친 커밋의 CI 가 통과해야 한다. without_base_merge 가 true 면 현재 PR HEAD 의 CI 가 통과했을 때 이어 쓰고, 합친 결과의 CI 는 머지 뒤 기준 브랜치에서 돈다. queue.require_up_to_date 와 queue.up_to_date_when 이 요구하는 최신화를 먼저 따른다. bot_overlap 은 reverify_paths 와 reverify_labels 의 예외다. 기준 브랜치에서 겹친 파일이 모두 bot_overlap.paths 에 맞고, 그 파일을 바꾼 기준 브랜치의 커밋이 모두 bots 의 봇이 열고 그 봇의 커밋 하나만 든 PR 로 들어왔으면 위험한 PR 도 이어 쓴다. 계정은 GitHub 에 물어 확인하고, 확인하지 못하면 다시 검증한다. 직접 push 한 커밋과 여러 커밋이 든 PR 도 다시 검증한다. bots 는 app/이름, 이름[bot], 이름을 같게 본다. 위험한 PR 에만 최신화를 요구하면서 버전 봇의 변경은 넘기는 queue 절의 예: {"require_up_to_date":true,"up_to_date_when":"risky","verification_carry_over":{"enabled":true,"reverify_paths":["src/auth/**"],"reverify_labels":["security"],"without_base_merge":true,"bot_overlap":{"paths":["api/contract.json"],"bots":["app/release-bot"]}}}. 어느 경로가 로그인, 결제, 권한인지는 저장소가 적는다. glob 은 저장소 최상위 기준이고 **, *, ? 를 쓰며 대소문자를 구분한다. 폴더를 적으면 그 아래가 모두 맞는다. ${NEW_BUNDLE}`,
  "queue.batch": `타입: {"enabled": 참거짓, "risky_paths": glob 이나 그 목록}. 켜도 코디네이터가 시작하기 전에는 묶지 않는다. 묶을 수 있는 PR 인지는 orch queue batch-check 가 보여 준다. 사람의 승인이 필수이거나 머지 커밋을 막은 저장소에서는 켜도 묶지 않는다. glob 은 저장소 최상위 기준이고 **, *, ? 를 쓰며 대소문자를 구분한다. 폴더를 적으면 그 아래가 모두 맞는다. ${NEW_BUNDLE}`,
  "queue.auto_merge": "queue.auto_review 에 review_checks 도 trusted_bots 도 없으면 루프는 어떤 PR 도 걸지 않는다. pipeline.enabled 와 무관하다",
  "queue.auto_review":
    'review_checks 의 체크가 지금 HEAD 에서 success 이거나 trusted_bots 의 봇이 지금 HEAD 를 확인한 영수증을 남기면 독립 리뷰로 본다. 리뷰 댓글의 문구로는 정하지 않는다. review_checks 의 체크는 리뷰 지적이 있으면 실패하는 workflow 여야 하고 필수 체크로도 둔다. trusted_bots 항목: login(GitHub 봇 계정, [bot] 은 있어도 없어도 된다), receipt_marker(리뷰 영수증임을 알리는 고정 문구, 한 줄 전체 일치), reviewed_commit(첫 캡처 그룹이 리뷰한 커밋인 JS 정규식), request_comment(선택, 리뷰가 없는 HEAD 에 다는 요청 댓글). P0, P1, P2 지적을 고친 커밋은 새 영수증이 있어야 하고, 마지막 리뷰에 그런 지적이 없으면 뒤 커밋도 앞 영수증으로 인정한다. review_checks 가 리뷰 계정의 사용 한도로 실패하면 막지 않고 코디네이터가 diff 를 직접 읽는다. skip_authors(선택, review_checks 와 함께 둔다)는 리뷰 workflow 가 일부러 건너뛰는 봇의 목록이다. 성공한 리뷰 체크가 하나라도 있으면 원래대로 통과하고, 성공이 없으면 그 봇이 연 PR 은 지금 HEAD 의 리뷰 체크마다 SKIPPED 실행을 빼고 가장 늦은 실행으로 본다. 남은 실행이 없거나 SUCCESS 면 통과하고, 실패한 뒤 건너뛴 것은 막는다. 실패, 취소, 도는 중, 체크 없음은 그대로 막는다. 건너뛴 결과가 <이름>-run job 에만 남고 review_checks 의 이름으로는 남지 않으면 체크 없음이다. 건너뜀은 기준 브랜치에 없는 커밋이 모두 그 봇의 것일 때만 인정한다. 기준 브랜치만 합친 커밋은 세지 않는다. 다른 커밋이 섞였거나 누구의 커밋인지 확인하지 못했으면 지금 HEAD 의 리뷰가 있어야 하고, 커밋 목록을 읽지 못하면 통과시키지 않고 다음 확인 때 다시 읽는다. app/이름, 이름[bot], 이름은 모두 같은 봇이고 같은 이름의 사람 계정은 통과하지 않는다. 예: {"review_checks":["claude-review"]} 또는 {"review_checks":["claude-review"],"skip_authors":["app/release-bot"]} 또는 {"trusted_bots":[{"login":"chatgpt-codex-connector[bot]","receipt_marker":"<!-- codex-review-receipt:v1 -->","reviewed_commit":"^\\\\*\\\\*Reviewed commit:\\\\*\\\\* `([0-9a-fA-F]{7,40})`[ \\\\t]*\\\\r?$","request_comment":"@codex review"}]}',
  "queue.bot_prs":
    "타입: [{author, head, after_min}] 비지 않은 목록. author 는 앞의 app/ 와 뒤의 [bot] 을 떼고 비교하고 head 는 * 만 아무 글자로 읽는다. after_min 기본 60(분). queue.auto_review 가 없으면 넣지 않고 오류로 알린다. queue.auto_merge 와 따로 돈다",
  "queue.integration_tests":
    "타입: [{paths, command, modules?}]. paths 는 <모듈> 하나가 든 glob 이나 그 목록, modules 를 생략하면 경로에 맞는 모든 모듈이다. PR 본문의 통과 기록 형식은 scripts/core/integration-evidence.ts 머리 주석. modules 는 플러그인을 갱신한 뒤에 더한다",

  "board.task": `dooray 는 web_url(http, https)과 project 가 필수다. url-template 은 {number} 가 든 url 이 필수이고 name 은 생략하면 "업무" 다. 짝 키는 한 호출에 함께 주고 어댑터를 바꿀 때는 객체 전체를 set --json 으로 바꾼다. ${NEW_BUNDLE}`,
  "board.steps":
    '타입: 비지 않은 문자열 목록. 한 줄이 단계 하나다. 줄 앞 꼬리표 [pr](PR 열림), [merge](머지), [deploy](finish.deploy_workflow 의 배포 성공), [release](orch board release)가 단계를 끝낼 사건이고 한 번씩만 쓴다. 꼬리표 없는 줄은 코디네이터가 끝낸다. 항목을 새로 만들거나 done 항목을 다시 열 때만 읽는다. 배포와 릴리스 단계는 그 흐름이 있는 저장소만 둔다. 예: ["[pr] PR", "[merge] 머지", "[deploy] 검증 환경 배포", "[release] 운영 반영"] 과 board.done_after "release"',
  "board.done_after": "항목에 그 단계가 없으면 가장 늦은 사건 단계에서 done 이 된다. 그 지점 뒤에 수동 단계나 열린 [wait] 가 남았으면 done 으로 바꾸지 않는다",
  "board.task_line": "타입: 이름 붙은 묶음 number 가 꼭 있고 title 은 선택인 JS 정규식(m, u 플래그)",
  "board.auto_advance": `${BOOL}. false 면 [wait] 는 깨우지 않고 시각 wait 는 그대로 끝낸다`,
  "board.wait_events": `타입: 이름(영문 소문자나 숫자로 시작, 소문자 숫자 - 32자 이하)에서 {command, timeout_sec(1~600)}. 명령은 주 checkout 에서 sh -c 로 돌고 0 은 끝남, 1 은 아직, 그 밖은 실패다. 출력은 1MB 이하. ${NEW_BUNDLE}`,

  "finish.base_branch": "바꾸면 `git remote set-head origin <브랜치>` 도 부른다. worker 워크트리는 origin/HEAD 에서 만든다",
  "finish.gh_host": "github.com 이 아닌 저장소에서만 둔다",
  "finish.deploy_workflow": "deploy_branch 와 둘 다 채우거나 둘 다 비운다",
  "finish.deploy_branch": "deploy_workflow 와 둘 다 채우거나 둘 다 비운다",
  "finish.task_pattern": "타입: 캡처 그룹이 있는 Python 정규식. 첫 그룹이 업무 번호다. 마지막 PR 판정이 쓴다",
  "finish.spec_task_pattern": "타입: 캡처 그룹이 있는 Python 정규식. 마지막 PR 판정이 같은 업무의 남은 지시서를 찾는다. specs_dir 를 두면 함께 둔다",
  "finish.specs_dir": "마지막 PR 이면 그 브랜치의 지시서를 지운다",
  "finish.board": "상대경로는 주 checkout 기준이다",
  "finish.sweep_arg": "타입: 문자열 목록(빈 목록과 빈 문자열 허용)",
  "finish.complete": "intermediate 와 함께 true 일 수 없다. 보통은 두지 않는다",
  "finish.intermediate": "complete 와 함께 true 일 수 없다. 보통은 두지 않는다",
  "finish.merge_timeout": FINISH_MINUTES,
  "finish.deploy_timeout": FINISH_MINUTES,
  "finish.poll_interval": `${FINISH_MINUTES}. 타이머 상한 이하`,
  "finish.worker_done_timeout": DAYS,

  "cleanup.queue_days": DAYS,
  "cleanup.state_days": `${DAYS}. 기한이 지나도 일이 끝난 근거를 읽지 못한 파일은 남긴다. 집계 기록은 대상이 아니다. 검증을 맡긴 PR 의 독립 검증 기록은 30일 동안 남긴다`,
  "cleanup.gh_log_days": DAYS,
  "cleanup.handoff_days": DAYS,
  "cleanup.specs_days": DAYS,
  "cleanup.folder_days": DAYS,
  "cleanup.apply": BOOL,
  "cleanup.orphan":
    '객체. 예: {"rebuildable": [".turbo"], "delete": false}. rebuildable 의 폴더는 무시 규칙이 그 폴더를 직접 가리킬 때만 버린다. delete 는 기본이 true 다. 끄면 주인 없이 남은 것을 지우지 않고 기록하고 알리기만 한다. bundle_local 은 기본이 false 다. 켜면 고친 파일 없이 이 컴퓨터에만 있는 커밋이 남은 것도 휴지통의 orphan-bundles/ 에 git bundle 로 보관하고 지운다. 원격에 없는 커밋이라 휴지통을 비우면 되살릴 수 없다',

  "heavy.exclusive": `${REGEXP_LIST}. exclusive, normal, light 차례로 맞춰 본다. 예: ["local-ci", "playwright"]`,
  "heavy.normal": REGEXP_LIST,
  "heavy.light": `${REGEXP_LIST}. 예: ["^(git|ls|cat|true|test)(\\\\s|$)"]`,
  "heavy.wait_idle": `${REGEXP_LIST}. 이미지 빌드처럼 대기열 밖의 무거운 프로세스가 대상이다`,
  "heavy.weights": '명령 조각에 맞는 값 가운데 가장 큰 값을 쓰고 안전 상한을 넘으면 상한으로 줄인다. 예: {"gradlew": 2}',
  "heavy.memory_gb":
    '명령 조각에 맞는 값 가운데 가장 큰 값을 쓴다. 소수도 된다. 남은 메모리에서 앞서 시작한 검사의 몫을 뺀 것이 이 값과 여유 1GB 를 더한 것 이상이면 시작한다. 한도보다 크면 시작하지 않고 끝난다. 0 이면 메모리만 기다리는 앞 검사보다 먼저 시작하므로 메모리를 거의 쓰지 않는 명령에만 적는다. macOS 와 한도가 없는 Linux 는 읽지 않는다. 예: {"gradlew test": 4, "^(\\\\S*/)?oxlint": 0}',
  "heavy.local_only": `${REGEXP_LIST}. 화면 비교처럼 macOS 에서만 같은 결과가 나오는 검사와, Gradle spotless 의 ratchetFrom 처럼 기준 브랜치나 앞 커밋을 읽는 검사를 적는다. 원격 복사본에는 커밋과 origin/main 이 없어 이력을 읽는 검사는 늘 실패한다. 한 번만이면 HEAVY_LOCAL=1 을 붙인다`,
  "heavy.require_slot": `${REGEXP_LIST}. light 에도 맞는 조각은 막지 않는다. 쓰는 법과 예시는 orch slot heavy --help`,
  "heavy.long": `${REGEXP_LIST}. 한 번만 이 줄에 세우려면 orch slot heavy --long 을 쓴다. 적지 않으면 모듈 검사 줄에 서서 짧은 검사를 막는다`,

  "remote.host":
    "이 별칭이 허용 목록이고 호출 옵션이나 환경 변수로 바꾸지 못한다. remote 절을 두면 host 와 commands 가 함께 있어야 한다. 회사 저장소에는 회사 장비의 별칭만 적는다. 원격 준비는 orch doctor 의 REMOTE-READY 목록으로 그 인스턴스를 맡은 저장소의 메인 세션에 요청한다",
  "remote.commands": "타입: 비지 않은 JS 정규식의 비지 않은 목록. 명령 조각 하나라도 맞으면 대상이다. 기준 브랜치나 앞 커밋을 읽는 검사와 macOS 전용 검사는 heavy.local_only 에 적어 뺀다",
  "remote.browsers": "headless Chromium 검사는 chromium-headless-shell 도 함께 적는다. 빠지면 준비는 통과하고 검사가 실패한다",
  "remote.deps":
    'package.json 이 하위 폴더에만 있는 저장소에 적는다. 예: web/ 이 pnpm workspace 면 {"commands": ["test:browser"], "deps": ["web"], "browsers": ["chromium", "chromium-headless-shell"]}. 적으면 루트는 자동으로 설치하지 않으니 필요하면 "." 도 적는다. 폴더에 package-lock.json 이나 pnpm-lock.yaml 이 하나 있어야 한다. pnpm 은 원격에 있어야 하고 그 폴더 package.json 의 packageManager 와 버전이 같아야 한다. 어긋나면 맥에서 돈다. 설치 스크립트는 돌리지 않는다',
  "remote.slots": "같은 호스트를 쓰는 저장소끼리 다르면 가장 작은 값을 쓴다",

  "adr.dirs": "타입: 이름에서 저장소 루트 기준 ADR 폴더로 가는 객체. 폴더마다 번호가 따로이고 날짜 꼴(ADR-YYYYMMDD-<설명>.md)은 결정한 날이다. 있으면 spec-lint 가 공통 지시서의 adr 표지를 요구한다",
  "contracts.merge_command":
    "병렬 PR 이 계약 파일 맨 위의 버전과 변경 설명을 함께 고쳐 자주 충돌할 때 둔다. worker 없이 합쳐 push 하고 결과는 PR CI 가 검증한다. paths 와 함께 넣거나 함께 지운다. 임시 워크트리(MERGE_HEAD 가 base)에서 bash 로 돌고, 푼 파일은 git add 하고 못 풀면 0 이 아닌 코드로 끝낸다. 환경에 ORCH_BASE, ORCH_BASE_SHA, ORCH_PR, ORCH_PR_BRANCH 가 있다",
  "contracts.paths": "타입: Python 정규식 문자열이나 그 목록(| 로 잇는다). 충돌 파일이 모두 맞을 때만 자동으로 합친다. merge_command 와 함께 둔다",

  "migrations.dirs": "타입: 모듈 이름에서 저장소 루트 기준 폴더로. 자동 머지도 감시한다. Flyway 버전(V<버전>__<설명>)은 . 과 _ 로 나눈 숫자 목록으로 비교한다",
  "migrations.watch": "Java 마이그레이션 폴더. orch queue reserve --kind java 가 여기에 예약한다. watch 에만 있는 모듈은 --kind java 로만 번호를 받는다",
  "migrations.before": '모듈 이름에서 셸 명령. "*" 는 나머지 모듈이고 {module} 은 모듈 이름으로 바뀐다. 모듈이 여럿이면 && 로 잇는다. 이 키가 있는데 규칙 없는 모듈의 PR 은 자동 머지에 걸지 않는다',
  "migrations.blocked_after_sec": "타입: 양수(초)",
  "migrations.out_of_order":
    "타입: true 나 false. Flyway 의 outOfOrder 처럼 낮은 번호를 나중에 적용하는 설정을 켠 저장소에서만 켠다. 켜지 않은 저장소에서 true 로 두면 늦게 머지된 낮은 번호가 조용히 적용되지 않는다. 다른 열린 PR 이나 예약과 같은 번호는 그대로 막고, 낮은 번호를 기다리거나 번호 순으로 머지하지 않는다. 의존하는 SQL 의 순서는 orch 가 보지 않으므로 앞 SQL 이 필요한 PR 은 그 PR 이 머지된 뒤에 올리거나 --chain 으로 묶는다. watch 폴더도 같은 설정을 따르고 ADR 번호는 영향받지 않는다",

  "docker.containers":
    "label(키 나 키=값)과 name(이름 전체에 맞는 정규식) 중 하나 이상, 둘 다면 둘 다 맞아야 한다. name 에 이름 붙은 묶음 pid 가 있으면 그 프로세스가 없을 때만, 없으면 멈춘 컨테이너만 지운다. 검사 스크립트는 표식과 <이름>-<PID> 이름을 함께 붙인다",
  "docker.images": "repository(저장소 이름 전체 정규식)와 keep(남길 최근 태그 수). 컨테이너가 쓰는 이미지는 남긴다",
  "docker.shared_projects":
    "이름이 정확히 같은 것만 맞아 fos-local-<슬롯> 은 지워진다. 이름 있는 볼륨도 지우지 않고 이름과 크기만 정리 출력에 낸다. 적지 않으면 그 프로젝트를 만든 워크트리의 정리가 컨테이너와 볼륨을 지울 수 있다. compose 의 프로젝트 라벨이 없는 이름 있는 볼륨은 이 목록과 상관없이 남긴다",

  "test_times.workflow": `.github/workflows 아래 파일 이름. 기준 브랜치에 push 로 돈 실행만 보고 skipped 로 끝난 job 이 있는 실행은 건너뛴다. ${NEW_BUNDLE}`,
  "test_times.artifact": "gh run download --pattern 에 주는 glob. 결과 파일의 artifact 이름과 다르면 기록을 찾지 못한다",
  "test_times.format": "junit 은 testsuite 하나를 묶음 하나로 읽는다(Gradle 은 테스트 클래스, Playwright 는 spec 파일)",
  "test_times.total_sec": "run-tests 는 shard 가 걸린 시간의 합, junit 은 묶음 시간의 합이라 junit 쪽이 더 엄격하다",
  "test_times.min_samples": "samples 이하의 양의 정수. 4주 전 비교는 4주 전 기록이 samples 개 있어야 한다",

  "hooks.timeouts": "타입: 이벤트 이름에서 초(양수, 타이머 상한 이하)로. 모르는 이벤트 이름은 받지 않는다. 이름과 처리는 scripts/lib/coordinator/events.ts 머리 주석",

  "pipeline.tick_sec": `${TIMER}. 살아 있는 루프는 다시 띄워야 반영된다`,
  "pipeline.slow_sec": `${TIMER}. 주면 느린 단계가 빠른 틱(머지, CI, 메시지 확인)을 막지 않아 tick_sec 을 짧게 둘 수 있다(예: tick_sec 60, slow_sec 600)`,
  "pipeline.digest_sec": TIMER,
  "pipeline.request_ack_sec": TIMER,
  "pipeline.main_repos": "타입: 비지 않은 문자열 목록(빈 목록 허용). 상대경로는 주 checkout 기준이다",
  "pipeline.authors": "타입: 비지 않은 문자열 목록(빈 목록 허용). 루프, 원격 브랜치 정리, 충돌 알림, 쌓인 PR base 옮기기가 이 PR 만 본다",
  "pipeline.watch_authors": "새 head 커밋과 PR 작성자의 새 댓글을 알린다. 처음 본 PR 은 기준만 적고 봇 작성자는 뺀다",
  "pipeline.stall_ticks": '타입: {"error": 0 이상 정수, "idle": 0 이상 정수}',
  "pipeline.stall_error_retries": "타입: 0 이상의 정수. 0 이면 보내지 않고 바로 코디네이터에게 알린다. 횟수나 보낼 말을 저장소가 달리 정할 때만 hooks/worker-stalled.ts 를 둔다",
  "pipeline.idle_min": "타입: 0 이상의 수(분). worker 없이 남은 보드 단계와 보드 창의 worker 줄 표시도 이 값을 쓴다",
  "pipeline.idle_exited": BOOL,
  "pipeline.refresh_slots":
    "타입: 0 이상의 정수. 루프가 건 최신화 가운데 CI 가 도는 PR 수의 상한이다. CI runner 수보다 작게 둔다. worker 의 push 와 머지 큐도 같은 runner 를 쓰므로 5대면 2~3 을 권하고, PR 하나가 job 여럿을 함께 돌리면 더 줄인다. queue.require_up_to_date 가 false 면 돌지 않고, 최신화 여부는 queue 의 up_to_date_when, shared_paths, shared_groups, unit_groups, docs_glob 으로 정한다",
  "pipeline.max_open_prs": `타입: 0 이상의 정수. 시작했지만 아직 PR 을 열지 않은 작업도 센다. 줄면 상주 루프가 등록한 순서로 띄운다. 있는 브랜치나 PR 을 이어 고치는 띄우기와 리뷰, 검증은 기다리지 않는다. 한 번만 넘기려면 orch worker launch 에 --open-pr-ack "<이유>" 를 준다. 열린 PR 을 읽지 못하면 막지 않는다. ${NEW_BUNDLE}`,
  "pipeline.fragment_prs": `${BOOL}. 메인이 머지까지 맡은 저장소에서만 켠다. 팀이 함께 쓰는 저장소는 끄고 orch doctor 의 알림을 본다. 직접 고친 사본은 바꾸지 않는다. ${NEW_BUNDLE}`,
  "pipeline.refresh_worker_paths": "타입: Python 정규식 문자열이나 목록. refresh_slots 가 0 이면 읽지 않는다. 계약 버전 파일처럼 글자 충돌이 없어도 worker 가 판단해야 하는 파일을 적는다",

  "plugin.auto_update": `${BOOL}. false 여도 다른 저장소의 루프에는 영향이 없다. 갱신에 성공하면 쓰지 않는 옛 버전 폴더를 지운다`,

  "review.prepare":
    "리뷰 worker 를 PR head 에 둔 워크트리에서 돈다. 실패해도 worker 는 뜬다. 생성물이 있어야 테스트가 도는 저장소에 둔다(예: npm ci --ignore-scripts). 무거우면 명령 안에서 orch slot heavy 로 감싼다",
  "review.independent": `${BOOL}. 기능 루프 PR 에도 같다. 절차는 templates/independent-review.md. 머지 조건은 바뀌지 않는다. ${NEW_BUNDLE}`,
  "feedback.reviewer": "타입: 영문이나 숫자로 시작하고 영문, 숫자, _, ., :, - 만 쓰는 문자열. 예: bot:<이름>. 두면 코디네이터는 판정하지 않고 orch request 로 들어온 반영 요청만 처리한다",

  "routing.review_author": "GitHub 로그인. 이 절을 모르는 옛 번들은 설정 오류로 멈춘다",
  "routing.review_pattern": "JS 정규식(m). P1~P5 수를 순서대로 캡처한다",
  "routing.size_pattern": "JS 정규식(m). 첫 캡처가 크기 등급이다",
  "routing.review_sources":
    "항목: author(필수), kind(table 기본, badges), pattern, size_pattern(table), clean_pattern(badges), provider(codex, claude, grok). review_author 가 있으면 맨 앞의 table 출처다. badges 는 그 계정의 첫 리뷰 줄 댓글의 P0 Badge 꼴 배지를 센다",
  "routing.pins": "타입: 작업 종류(행 id)에서 {agent, model, effort}. 사용 한도에 걸리면 한도 표를 따라 바꿔 띄운다. 모르는 행 id 와 빈 값은 거절한다",

  "worker.common": '값 이름은 하위 키와 같다. false 는 "해당 없음" 이라 `orch config set ... --json` 으로 준다. 저장소 경로와 기준 브랜치는 orch 가 읽는다',
  "worker.commit_check": `${BOOL}. 끄면 다시 띄운 워크트리부터 풀린다. 고유명사가 금지어에 걸리면 끄지 않고 저장소의 .claude/korean-check-allow.txt 에 적는다. 한 워크트리만 풀려면 그 안에서 git config --worktree --unset core.hooksPath. 이 절을 모르는 옛 번들은 설정 오류로 멈춘다`,
  "worker.readonly_tools":
    "첫 글자가 영문, 숫자, _ 인 도구 이름(그 뒤 . - 가능). ssh, 셸, 파일 전송 도구처럼 쓰기도 되는 범용 도구는 등록하지 않는다. worker 는 이름이 정확히 같은 도구의 읽기 호출만 직접 하고, 그 밖의 서버 명령은 코디네이터에게 묻는다. 실행 권한을 주는 설정은 아니다",
  "worker.require_frontmatter": `${BOOL}. 켜면 처음 띄우는 줄 형식 지시서를 막고, 이미 띄운 일의 후속은 경고만 한다. orch spec common-check --repo <저장소> 가 COMMON-OK 이고 새 틀로 쓴 지시서가 orch spec lint 를 통과한 뒤 켠다`,

  "issues.enabled": `${BOOL}. 켤 때 이미 있는 기능 항목은 기존 항목으로 남아 이슈를 자동으로 만들지 않는다`,
  "issues.scope": "타입: feature 나 all",
  "issues.link_from_task": `${BOOL}. 다른 인스턴스에서 받은 기능에도 적용한다. 받는 저장소에서 꺼져 있으면 업무에서 연결한 이슈는 끝나도 열린 채로 남는다`,
  "issues.auto_close": `${BOOL}. 저장소 설정이 머신 설정보다 우선한다. 모든 저장소에서 켜려면 orch config set issues.auto_close true --machine 을 쓴다. 옛 버전은 머신 설정의 이 절을 거절할 수 있어 이 컴퓨터의 모든 루프가 새 버전인 뒤에 켠다. 연결 항목이 모두 끝난 이슈의 처음 닫기는 이 설정과 관계없이 상주 루프가 한다. 이 설정은 닫혔다가 사람이 다시 연 이슈를, 연결 항목이 모두 끝나고 다시 연 뒤에 쓴 근거가 있을 때 닫는 일을 더한다. 켠 뒤 이슈와 PR 을 모두 읽고 닫을 목록을 알린 첫 회차까지는 닫지 않는다. 시작하지 못한 이유는 orch board refresh --show 가 보인다. 시작한 뒤에 새로 후보가 된 이슈는 목록으로 먼저 알리지 않고 닫을 수 있다. 근거는 이슈 본문의 <!-- orch-completion-checklist --> 바로 다음에 붙은 모두 체크한 목록이나, 머지된 PR 본문의 <!-- orch-completes-issue --> 바로 다음 줄에 적은 이슈 주소다. 쓰기 권한자가 통째로 쓴 근거만 인정한다. 표식이 이미 있던 본문을 고쳤을 때를 비롯해 그 밖에는 orch board refresh --show 의 승인 댓글을 쓰기 권한자가 이슈에 그대로 단다. 마지막 확인과 닫기 사이에 사람이 고친 것은 막지 못한다. 잘못 닫혔으면 이슈를 다시 연다`,
  "issues.close_by_conditions": `${BOOL}. 저장소 설정에서만 읽는다. 머신 설정에 적거나 issues.auto_close 를 켜도 켜지지 않는다. 컴퓨터마다 따로 켠다. 대상은 지금 gh 계정이 만든 github.com 의 열린 이슈다. 조건은 이슈 본문의 체크 칸이다. 켜면 worker 의 시작 안내에 끝낸 조건을 PR 에 적는 방법이 더해진다. 목록과 닫지 못하는 이유는 orch board conditions 로 본다. 켜기 전에는 orch board conditions --dry-run 으로 미리 본다. 사용자가 q 의 첫 목록을 보고 허락한 뒤에만 시작한다. 마지막 확인과 닫기 요청 사이의 직접 편집은 막지 못한다. 끄면 첫 답을 지우고 되돌릴 기록은 남긴다`,
  "issues.project": "타입: <owner>/<번호> 문자열",
  "distribute.enabled": `${BOOL}. 인스턴스별 상한과 대기 시간은 머신 설정(orch config show --machine distribute)이 둔다`,
  "distribute.instances": "타입: 겹치지 않는 인스턴스 id 문자열 목록",

  "approval.commands":
    '타입: 문자열 목록. 예: ["chat send", "cloud deploy run"]. 낱말이 차례로 맞는 명령만 막으므로 같은 도구의 조회는 적지 않으면 통과한다. npx 로 부르는 도구는 npx 부터 적는다. 모든 저장소에 적용할 꼴은 머신 설정의 같은 키에 적고(orch config set approval.commands \'[...]\' --json --machine), 두 목록을 합쳐 본다',
  "approval.skip_options": '타입: 옵션 이름 목록. 예: ["--preview-only", "-h"]. `--dry-run=false` 처럼 끈 값은 통과시키지 않는다',

  "knowledge.repo": "타입: 비지 않은 문자열",
  "knowledge.layers": "타입: 겹치지 않는 비지 않은 문자열 목록. 있으면 orch knowledge add 의 층 값이 그 가운데 하나여야 한다",
  "knowledge.search": "타입: 비지 않은 문자열 목록(argv)",
  "knowledge.search_timeout_sec": "타입: 1 이상의 정수",
  "knowledge.stale_days": "타입: 1 이상의 정수. 공개 문서에도 같은 기준을 쓴다",
  "knowledge.public_sources": "타입: 비지 않은 문자열 목록",
  "knowledge.public_remote": "타입: 비지 않은 문자열",
}
