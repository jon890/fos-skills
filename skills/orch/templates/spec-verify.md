---
version: 1
kind: verify
pr: {{N}}
branch: "verify/{{이름}}"
common: "{{SPECS_DIR}}/spec-common.md"
worker:
  agent: "{{에이전트}}"
  model: "{{모델}}"
  effort: "{{effort}}"
  row: review
  reason: "{{선택한 이유}}"
board: {}
loop: {none: 독립 인수 검증}
permissions: []
---
# {{기능 제목}} 인수 검증

<!-- PR 전 검증은 pr을 빼고 target: "<구현 브랜치> <커밋 SHA>"와 board: {id: "<항목 id>"}를 쓴다. SHA를 생략하면 브랜치 끝을 검증한다. -->
<!-- 검증 전용 브랜치와 워크트리를 쓴다. 허락받은 외부 쓰기가 있으면 permissions에 적는다. -->
<!-- 이 지시서를 띄우면 그 PR 이나 브랜치에 독립 검증이 등록되고, 통과를 기록할 때까지 머지되지 않는다. -->
<!-- worker 대신 하위 에이전트로 검증하면 이 양식을 쓰지 않는다. 하위 에이전트는 `orch worktree verify-add --name <이름> --sha <커밋>` 으로 워크트리를 만들고 끝나면 `orch worktree verify-remove --name <이름>` 으로 지운다. 지시에 넣을 글은 `orch worktree --help` 에 있다. -->

## 할 일

1. verify 스킬로 {{스펙 경로}}, {{설계 경로}}, {{계획 경로}}의 인수 검증 계획을 읽고 실행한다.
2. 코드와 문서를 대조하고, 실제 실행 결과와 검증한 커밋을 남긴다. 코드를 고치거나 커밋하지 않는다.
3. 결과를 `orch verification result {{N}} --commit <검증한 커밋> --verdict pass|fail --required all|missing --blocking none|found --evidence <근거>` 로 기록한다. 통과를 기록해야 그 PR 의 머지가 풀린다. PR 전 검증이면 번호 대신 `--branch <구현 브랜치>` 를 준다. 거절되면 출력의 `다음:` 을 따른다.
4. 실패한 조건과 남은 검증을 코디네이터에게 보고한다.

## 완료 기준

- 인수 조건별 실행 결과와 근거를 남긴다. `orch verification result` 로 결과를 기록한 뒤 worker_done 을 보낸다. 기록하지 않고 끝나면 검증이 중단된 것으로 본다. worker_done 첫 줄은 `완료:` 또는 `미완료:`로 시작하고, 검증하지 못한 조건은 미완료로 적는다.
