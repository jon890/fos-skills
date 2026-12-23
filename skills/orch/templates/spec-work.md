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
---
# {{업무 목적 한 문장. 보드 항목의 제목이 된다}}

<!-- {{채울 것: 칸을 고른 뒤 이 안내 주석을 지운다}}
머리의 칸
- kind: 새 일은 work. CI 고침, 리뷰 반영, 충돌 해결처럼 열린 PR 을 마무리하는 일은 pr 이고 pr: <번호>, board: {}, loop: {none: <이유>} 를 함께 쓴다.
- branch: 전에 머지된 PR 의 이름을 다시 쓰지 않는다. 지워진 이름은 검사가 알지 못한다.
- paths: 동작과 함께 바뀔 문서와 테스트도 적는다. 빠지면 worker 가 범위를 다시 묻는다.
- worker: 행과 후보는 agent-selection.md 에서 고른다. 후보 밖이면 outside: <이유> 를 더한다. 사용 한도는 이유가 아니다. 띄우기가 바꾼다. 기본 effort 는 "기본" 으로 쓴다.
- board: 이어지는 일은 id, 새 일은 {new: true}, 한 번 하고 끝나는 조사는 {none: <이유>}. 한 기능의 PR 여럿을 동시에 구현하면 id 옆에 pr_row: <설계의 PR 나눔 번호> 를 지시서마다 쓴다. 자동 진행 단계를 맡기면 step: <단계 번호> 를 쓴다.
- loop: 사용자가 확인한 스펙이 있으면 spec 과 이 PR 이 맡은 stages(설계 PR 은 technical-design, 구현 PR 은 implementation 2/3 verify 처럼 몇 번째 구현인지와 검증). 스펙부터 쓰면 {new: true, stages: spec}. 버그 수정, 정리, 설정 값 조정은 {none: <이유>}. 계획만 맡기는 예는 feature-loop.md 에 있다.
- permissions: 사용자가 허락한 것만 쓴다. push, pr-create(연 PR 의 본문 수정 포함), review-comment, pr-comment, ci-rerun(실패한 CI 다시 돌리기), pr-ready. PR 을 여는 일은 앞의 셋이 모두 필요하다.
- PR 없이 보고만 받는 일: permissions 는 [], paths 는 지우고, 완료 기준의 MERGED 줄 대신 worker_done 첫 줄을 `완료:` 로 쓴다고 적는다. 띄울 때 --no-pr 를 준다.
필요할 때만 더하는 칸
- merge: {draft: <이유>} 는 다른 배포를 기다려야 하는 PR 을 Draft 로 연다. ready_when: <조건> 과 pr-ready 허락을 함께 쓰면 worker 가 조건을 확인해 Ready 로 바꾼다. 사람이 머지하면 merge: {by: human}.
- follow_up: true 는 같은 브랜치에 뒤이을 PR 이 있다는 뜻이다. pr_base 는 PR 의 기준 브랜치다.
- reserve: {requests: [{kind: sql, module: <모듈>, name: <영문 이름>}]} 는 마이그레이션(sql, java)과 번호 붙은 ADR(adr)의 번호를 띄울 때 잡는다. Flyway out-of-order 는 켜지 않는다.
- 있는 GitHub 이슈를 붙이려면 제목 아래에 이슈: <번호나 주소> 줄을 쓴다.
본문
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
