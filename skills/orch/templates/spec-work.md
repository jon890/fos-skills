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
  # pr_row: 2  # 구현 worker 가 맡을 PR 줄을 지정할 때 적는다.
loop:
  spec: "{{기능 스펙 경로}}"
  stages: "implementation"
permissions: []
---
# {{작업 제목}}

<!-- 기능 루프를 쓰지 않으면 loop: {none: "<이유>"}을 쓴다. 스펙부터 맡기면 loop: {new: true, stages: spec}을 쓴다. -->
<!-- 허락받은 외부 쓰기를 permissions에 적는다. 기존 PR 작업은 kind: pr과 pr 번호를 적는다. -->

## 배경

- {{이 작업이 필요한 이유}}

## 할 일

- {{수행할 작업과 검증 방법}}

## 완료 기준

- {{검증 후 관측할 결과}}
