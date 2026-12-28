---
version: 1
kind: work
branch: "feat/{{브랜치}}"
common: "{{SPECS_DIR}}/spec-common.md"
paths: ["{{담당 경로}}"]
worker:
  agent: "{{에이전트}}"
  model: "{{모델}}"
  effort: "{{effort}}"
  row: "{{선택 표의 행}}"
  reason: "{{선택한 이유}}"
board:
  id: "{{보드 항목 id}}"
loop:
  spec: "{{기능 스펙 경로}}"
  stages: "implementation"
permissions: ["push", "pr-create", "review-comment"]
public:
  summary: "{{공개 이슈에 쓸, 무엇이 달라지는지 한두 문장}}"
  done: ["{{공개 이슈에 쓸, 끝나는 조건}}"]
---
# {{업무 목적 한 문장. 보드 항목의 제목이 된다}}

<!-- {{채울 것: 칸을 고른 뒤 이 안내 주석을 지운다}}
머리의 칸
- kind: 새 일은 work. CI 고침, 리뷰 반영, 충돌 해결처럼 열린 PR 을 마무리하는 일은 pr 이고 pr: <번호>, board: {}, loop: {none: <이유>} 를 함께 쓴다.
- branch: 전에 머지된 PR 의 이름을 다시 쓰지 않는다. 지워진 이름은 검사가 알지 못한다.
- paths: 고칠 것으로 예상한 파일이다. 동작과 함께 바뀔 문서와 테스트도 적는다. 빠지면 맥의 worker 는 범위를 다시 묻고, 클라우드 세션은 꼭 필요한 파일이면 고친 뒤 이유를 PR 본문에 적는다. 함께 도는 작업의 파일처럼 고치면 안 되는 것은 할 일에 고치지 말라고 적는다.
- worker: 행과 후보는 orch routing models 에서 고르고, 고르는 규칙은 그 --help 를 따른다. 후보 밖이면 outside: <이유> 를 더한다. 사용 한도는 이유가 아니다. 띄우기가 바꾼다. 기본 effort 는 "기본" 으로 쓴다.
- board: 이어지는 일은 id, 새 일은 {new: true}, 한 번 하고 끝나는 조사는 {none: <이유>}. 한 기능의 PR 여럿을 동시에 구현하면 id 옆에 pr_row: <설계의 PR 나눔 번호> 를 지시서마다 쓴다. 자동 진행 단계를 맡기면 step: <단계 번호> 를 쓴다.
- loop: 기능 루프를 쓸지는 orch spec --help 의 기준으로 정한다.
  - 스펙부터 쓴다: {new: true, stages: spec}. 틀의 spec 칸은 지운다.
  - 확인받은 스펙이 있다: spec 과 이 PR 이 맡은 stages. 설계는 technical-design, 구현은 몇 번째 PR 인지와 검증을 함께 적는다. PR 이 셋이면 implementation 1/3 verify, implementation 2/3 verify, 마지막은 implementation 3/3 verify docs-consolidate 다. 마지막 PR 은 스펙 전체의 요구사항과 통합 동작을 확인한다고 할 일에 적는다.
  - spec 의 상대경로는 worker 가 시작할 브랜치(새 워크트리는 origin 의 기준 브랜치)에 커밋된 파일만 된다. 커밋하지 않은 스펙은 절대경로로 적는다.
  - 루프를 쓰지 않는다: {none: <이유>}. 사용자에게 띄웠다고 알릴 때 이 이유를 한 줄로 적는다.
  - 계획만 맡기면 templates/spec-plan.md 를 쓴다.
- permissions: 사용자가 허락한 것만 쓴다. push, pr-create(연 PR 의 본문 수정 포함), review-comment, pr-comment, ci-rerun(실패한 CI 다시 돌리기), pr-ready. PR 을 여는 일은 앞의 셋이 모두 필요하다.
- PR 없이 보고만 받는 일: permissions 는 [], paths 는 지우고, 완료 기준의 MERGED 줄 대신 worker_done 첫 줄을 `완료:` 로 쓴다고 적는다. 띄울 때 --no-pr 를 준다.
- public: 이 작업의 GitHub 이슈에 그대로 공개된다. 처음 보는 사람이 무엇을 하는 일인지 알게 쓰고, 비공개 이름과 운영 정보는 적지 않는다. 지시서의 다른 글은 이슈에 옮기지 않는다. 이슈를 만들지 않는 저장소나 이슈가 이미 있는 항목이면 지운다.
필요할 때만 더하는 칸
- merge: {draft: <이유>} 는 다른 배포를 기다려야 하는 PR 을 Draft 로 연다. ready_when: <조건> 과 pr-ready 허락을 함께 쓰면 worker 가 조건을 확인해 Ready 로 바꾼다. 사람이 머지하면 merge: {by: human}.
- merge: {verification: <이유>} 는 구현하지 않은 담당자가 독립 검증을 통과시키기 전까지 이 PR 을 머지하지 않게 한다. 띄울 때 등록되고, 검증은 templates/spec-verify.md 로 따로 맡긴다(orch verification --help). 클라우드에 맡기는 일에도 쓴다. 검증은 맥에서 한다. 출근한 동안 Codex 대신 Claude 로 시작하는 일은 이 칸이 있으면 할 일이 적어도 Opus 로 뜬다.
- merge: {no_verification: <이유>} 는 독립 검증이 필요 없다고 미리 고른다. cloud: only 에만 쓰고 verification 과 함께 쓰지 않는다. 클라우드 세션은 스스로 고를 수 없어, 두 칸이 모두 없으면 그 PR 은 자동 머지되지 않는다. 삭제, 저장 형식, 머지 판정, 권한, 비밀값을 다루는 일은 verification 을 쓴다.
- follow_up: true 는 같은 브랜치에 뒤이을 PR 이 있다는 뜻이다. pr_base 는 PR 의 기준 브랜치다.
- reserve: {requests: [{kind: sql, module: <모듈>, name: <영문 이름>}]} 는 마이그레이션(sql, java)과 번호 붙은 ADR(adr)의 번호를 띄울 때 잡는다. 저장소 설정 migrations.out_of_order 를 켜지 않은 저장소에서는 Flyway out-of-order 도 켜지 않는다.
- cloud: true 는 맥에 자리가 있어도 클라우드 세션에서 먼저 시작한다는 뜻이다. 시작할 수 없으면 맥에서 띄운다. 정할 것이 남지 않았고 PR 하나로 끝나며 푸시한 코드만으로 할 수 있는 작은 고침과 아래의 구현 단계에만 쓴다. 비밀값, 집 안 네트워크, 실제 서버, macOS 전용 검사가 필요하면 쓰지 않는다. 저장소 설정 cloud.enabled 가 꺼져 있으면 무시한다.
  - 기능 루프에서는 stages 가 implementation 2/3 처럼 구현뿐이고, 확인된 스펙과 기술 설계가 기준 브랜치에 있을 때만 cloud 를 쓴다. 검증과 문서 통합은 맥에서 따로 맡긴다.
  - 클라우드 세션은 기본 브랜치에서 시작해 PR 하나만 연다. 다른 브랜치에서 시작하면 pr_base 를 적고, PR 이 여럿이면 지시서를 나눈다.
- cloud: only 는 클라우드 환경을 재는 일처럼 맥에서 하면 뜻이 없는 작업에 쓴다. 맡길 수 있는 조건은 true 와 같고, 맥에서는 띄우지 않는다. 자리나 사용량을 기다리며 대기 목록에 남고, 클라우드를 켜지 않은 저장소처럼 기다려도 안 되면 띄우기가 거절한다.
- cloud: false 는 맥에서만 되는 일이라는 뜻이다. 브라우저, 로컬 DB, 비밀값, 집 안 네트워크, macOS 검사가 필요하면 적는다. 출근한 동안(orch work on)에는 cloud 칸이 없는 지시서를 클라우드에서 먼저 시작하기 때문이다.
- 있는 GitHub 이슈를 붙이려면 제목 아래에 이슈: <번호나 주소> 줄을 쓴다.
본문
- 공통 규칙과 저장소 고유 규칙은 띄울 때 합쳐 넘기므로 다시 적지 않는다(고유 규칙을 적는 법은 orch spec common-check --help). PR 본문과 계획, 임시 파일을 둘 자리도 시작 메시지가 알리므로 적지 않는다. 명령은 orch … 로 적고 설치본이나 체크아웃 경로를 박지 않는다.
- worker 에게 줄 자료는 같은 폴더의 <지시서 이름>/ 에 두고(파일 이름에서 spec- 와 .md 를 뺀 이름) 절대경로로 적는다. 임시 폴더에 두면 worker 가 읽는 중에 사라진다. 긴 지시를 메시지로 보내면 잘리므로 후속 지시도 짧게 보내거나 새 파일로 준다.
- 배경: 기대하는 이득, 앞 PR 의 결과, 정하지 못한 것, 이미 있는 계획의 경로를 적는다.
- 할 일: 적지 않은 일은 빠진 채 완료로 온다. 승인을 받고 고칠 일이면 발견 목록을 먼저 내고 멈추라고 적는다.
- 완료 기준: PR 하나의 MERGED 까지 적는다. 이어질 PR 의 목록은 완료 기준 밖의 참고 절에 적는다.
- 이 일만 보드 단계가 다르면 `## 보드 단계` 절에 `1. [merge] 머지` 같은 번호 줄만 적는다. 꼬리표의 뜻은 orch config show --all board.steps 에 있다. PR 없는 일은 할 일의 번호 줄이 단계다.
-->

## 배경

- {{이 작업이 필요한 이유}}

## 할 일

- {{수행할 작업과 검증 방법}}

## 완료 기준

- {{검증 후 관측할 결과}}
- CI 가 통과하고 PR 이 MERGED 다.
