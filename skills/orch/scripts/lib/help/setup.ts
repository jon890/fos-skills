// 저장소를 orch 에 맞추는 묶음(config, init, paths, fragments)의 도움말 뒤에 붙는 안내. index.ts 의 GROUP_GUIDE 가 쓴다.
// 키마다의 뜻은 core/config-details.ts, 복사해 채우는 양식은 templates/ 의 overlay.md, hook.ts, repo-script.md 가 갖는다.

export const CONFIG_GUIDE = `저장소마다 다른 것을 두는 자리(폴더는 \`orch paths root\`)
  값: config.json. 기본값과 다른 키만 두고 이 명령으로 바꾼다. 뜻은 \`orch config show --all <절>\` 로 본다. 바꾼 값은 다음 틱에 반영되고, 루프를 다시 띄워야 하면 set 이 알린다.
  명령: hooks/<이벤트>.ts. 머지 전 검사, 합친 사본 검사, 머지 뒤 배포, 업무 완료처럼 정한 시점에 돌릴 일. templates/hook.ts 를 복사해 채운다.
  글: overlay.md. 값이나 명령으로 적을 수 없는 절차와 판단. templates/overlay.md 를 복사해 채운다.
  worker 가 지킬 고유 규칙: specs/spec-common.md. \`orch spec common-check --help\`
자주 바꾸는 값
  검증 명령: worker.common.verify_command. 기준 브랜치: finish.base_branch. 바꾸면 \`git remote set-head origin <브랜치>\` 도 부른다
  머지 전 최신 base 합치기: queue.require_up_to_date. 겹칠 때만이면 queue.up_to_date_when 을 overlap, 위험한 PR 만이면 risky
  배포 완료 기다리기: finish.deploy_workflow 와 finish.deploy_branch
  루프의 자동 머지: queue.auto_merge 와 queue.auto_review
  이 컴퓨터의 Codex 주간 사용량 상한(%): \`orch config set limits.codex_weekly 70 --machine\`. 이르면 새 일과 도는 Codex worker 를 다른 제공자로 바꾸고, 쉬는 Codex worker 와 worker 의 \`codex exec\` 는 막는다. 직접 연 창은 막지 않는다. 10%p 전에 알린다
  다른 서비스에 남길 GitHub 한도: \`orch config set limits.github_rest_reserve 1000 --machine\`, GraphQL 은 limits.github_graphql_reserve. 남은 수가 그보다 적으면 자동 조회만 초기화 시각까지 쉰다. \`orch doctor gh-usage\` 로 본다
  CI 가 없는 저장소: queue.allow_no_checks
`

export const INIT_GUIDE = `확인 파일
  format, repo, orch_root, state 는 고치지 않는다. 그사이 설정이 바뀌면 INIT-STALE 과 새 제안이 나오니 다시 확인받는다.
  required.<항목>.choice. null 이면 적용하지 않는다.
    proposed: 제안대로. status 가 ready 일 때만
    input: value 의 값. 체크 이름은 목록, 검증 명령은 한 줄(여럿이면 && 로 잇는다)
    keep: 지금 값
    none: CI 가 없다고 확인받았다. 필수 CI 체크에만
  changes: {"op":"set","path":"절.키","value":값} 이나 {"op":"unset","path":"절.키"}. 제안과 정리 후보에서 사용자가 고른 것만 넣는다.
  spec_values: worker.common 의 나머지 값. format_command 는 꼭 정하고(없으면 false), 다른 값은 기본값과 다를 때만 적는다.
확인받기
  기준 브랜치, 필수 CI 체크, 검증 명령은 근거와 함께 묻고 나머지는 기본값을 따른다. trusted_bots(믿는 리뷰 봇)는 반드시 따로 확인받아 changes 에 queue.auto_review.trusted_bots 로 넣는다.
  적용한 검증 명령이 나중에 실패하면 고칠 명령을 확인받아 input 으로 다시 적용한다. 확인 전에는 실행하지 않는다.
`

export const PATHS_GUIDE = `폴더마다 담는 것과 지우는 때(기한은 설정 cleanup 절)
  tmp: 한 번 쓰는 파일(PR 본문 초안, 조사 결과)
  from-workers: worker 가 돌려주는 파일. pr-<번호>/ 는 PR 이 닫히면, pending/<워크트리 이름>/ 은 워크트리가 없어지고 handoff_days 뒤. 옮기지 않은 지식 파일이 든 knowledge/ 는 남긴다
  previews: 사용자가 볼 미리보기. 승인 카드는 <보드 항목 id>/. 카드가 닫히고 30분 뒤나 folder_days 뒤. 끝나지 않은 보드 항목의 것은 남긴다
  data: 여러 날 쓰는 자료. <보드 항목 id>/. 마지막으로 바뀌고 handoff_days 뒤. 끝나지 않은(doing, wait, decide) 항목의 것은 남긴다
  specs: 지시서와 그 자료(<지시서 이름>/). 워크트리를 정리할 때나 specs_days 뒤. spec-common.md 는 남긴다
  queue: 큐와 마무리의 로그. queue_days 뒤. 명령이 기억하는 상태 파일은 state_days 뒤. 상태 파일의 자리는 orch paths state/<이름> 으로 본다
  night-log: 아침 처리 뒤. knowledge, study: 기한으로 지우지 않는다
  feedback: 저장소 몫은 기각하거나 채택한 PR 이 머지되면 cleanup sweep 이나 doctor 가 옮긴다. core 몫은 feedback notify 나 doctor 가 결과를 알린 뒤 옮긴다. 기한으로 지우지 않는다
  나머지는 \`orch cleanup sweep\` 이 휴지통으로 옮긴다. 열린 PR 과 살아 있는 worker 의 것은 남긴다.
저장소에 커밋하기
  이 폴더는 git 이 무시한다. 함께 쓸 파일만 git add -f 로 추적한다. 공개 저장소면 서버 이름, 접속 경로, 프로젝트 코드가 든 파일은 추적하지 않는다.
폴더 옮기기
  ORCH_DIR 을 코디네이터 셸과 훅에 같은 값으로 둔다.
`

export const FRAGMENTS_GUIDE = `여러 저장소가 함께 쓰는 지침 조각
  원본은 fos-skills 의 skills/orch/fragments/<이름>.md 다. 저장소의 사본을 고치지 않는다. 원본의 제목은 ### 부터 쓴다. 원본을 고치면 fragments/history.json 의 그 이름 끝에 새 지문을 더하고 플러그인을 배포한다.
루프로 갱신하기
  pipeline.fragment_prs 가 true 면 상주 루프가 낡은 사본을 맞추는 PR 을 열고, 원본이 또 바뀌면 그 PR 을 갱신한다. 메인이 머지까지 맡은 저장소에서만 켠다. 기본은 꺼짐이다.
  PR 을 닫으면 원본이 다시 바뀌기 전에는 열지 않는다. 직접 고친 사본과 다른 사람이 커밋한 갱신 브랜치는 바꾸지 않고 알린다.
표지 붙이기
  AGENTS.md 나 추적하는 Markdown 에 들여쓰기 없이 두 줄을 넣는다. 이름은 원본 파일에서 .md 를 뺀 것이다.
    <!-- orch-fragment: code-review begin -->
    <!-- orch-fragment: code-review end -->
  저장소 고유 내용은 표지 밖에 둔다. 표지 사이는 원본으로 덮인다. 새 문서는 git add 해야 찾는다.
손으로 반영하기(루프가 갱신하지 않는 저장소)
  1. 작업 워크트리에서 sync 로 차이를 본다.
  2. sync --apply 로 표지 사이만 바꾼다. FRAGMENT-INVALID 가 하나라도 있으면 아무 파일도 쓰지 않는다.
  3. 같은 워크트리에서 부른 orch doctor 의 FRAGMENT-OK 를 확인하고 그 저장소에 PR 을 연다.
`
