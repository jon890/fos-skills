# 요청 닫기와 세션 마무리의 지식 점검 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ1 | 임시 orch 루트에 옛 요청 하나와 연동 요청 하나, 후보 폴더는 비어 있음 | `skills/orch/scripts/request/request.spec.ts` 의 지식 점검 사례를 `node scripts/run-tests.ts skills/orch/scripts/request/request.spec.ts` 로 실행 | 점검 없는 `done`, `fail` 은 종료 코드 4 와 `REQUEST-KNOWLEDGE-REQUIRED`, 고치는 방법 줄, 기록과 보드 그대로. `--json` 이면 `code` 가 `REQUEST-KNOWLEDGE-REQUIRED` 이고 종료 코드 4. `--knowledge`, `--no-knowledge`, worker 후보 중 하나가 있으면 닫힘. 거절과 지식 묶음 요청은 옵션 없이 닫힘 | 작업 공간의 임시 orch 루트(프로세스 없음) | worker | 없음 | PR 전 |
| REQ1 | 같은 준비에 없는 후보 id 와 뺀 후보 하나 | 같은 테스트 파일의 잘못된 id 사례 | 종료 코드 2 와 `REQUEST-KNOWLEDGE-UNKNOWN <id>`, `--json` 의 `code` 도 같음 | 작업 공간의 임시 orch 루트 | worker | 없음 | PR 전 |
| REQ2 | 보드 항목 worker 줄과 같은 워크트리 이름으로 기간 안과 밖에 적은 후보, 보류 후보, 뺀 후보 | 같은 테스트 파일의 절 사례와 `skills/orch/scripts/core/knowledge-harvest.spec.ts` | 결과 요약 끝 `지식 후보:` 절에 기간 안 후보만 `주제: 사실 (id)` 꼴로 한 번씩, 보류는 `(출처 없음)`, 뺀 후보 없음. `get --json` 의 `result.summary` 가 같고 닫은 뒤 후보를 바꿔도 그대로. 닫힌 답 알림 글에 같은 절, 받음 알림에는 없음 | 작업 공간의 임시 orch 루트 | worker | 없음 | PR 전 |
| REQ3 | 옛 요청의 마지막 PR 마무리, `pending_done` 이 남은 옛 요청, 연동 요청의 마지막 PR 마무리 | phase 02 가 더한 `skills/orch/scripts/queue/finish-pr.spec.ts`, `skills/orch/scripts/loop/steps/loop-requests-step.spec.ts` 사례와 phase 03 의 안내 줄 사례를 `node scripts/run-tests.ts` 로 실행 | 세 경로 모두 후보가 없어도 닫히고 요약에 `지식 후보 기록 없음`, worker 후보가 있으면 그 줄. 안내 줄에 `--knowledge` 와 `--no-knowledge` | 작업 공간의 임시 orch 루트와 가짜 GitHub 포트 | worker | 없음 | PR 전 |
| REQ4 | 오늘 적은 후보 둘, 어제 후보 하나, 한국 시간 05시의 `now` | `node scripts/run-tests.ts skills/orch/scripts/session/session-report.spec.ts skills/orch/scripts/session/session-wrapup.spec.ts extensions/work-board/tests/prompts.spec.ts` | `[지식 점검]` 묶음에 건수, 주제와 상태와 id, 출처 꼴 예, 안내 줄. 후보가 없으면 `오늘 적힌 지식 후보 없음`. 읽기 실패에도 종료 코드는 루프 상태대로. 요청문에 대화 점검 단계 | 작업 공간의 임시 orch 루트 | worker | 없음 | PR 전 |
| REQ4 | 이 저장소에서 지식 후보를 하나 적은 날 | 실제 코디네이터 세션에서 보드의 `세션 끝내기` 요청문으로 `orch session wrapup` 을 부른다 | 출력에 `[지식 점검]` 묶음과 그날 후보가 보이고, 코디네이터가 보고 전에 대화를 점검해 후보를 적거나 적을 것이 없다고 보고한다. 루프 종료 판정은 이 묶음과 상관없다 | 실제 코디네이터 세션과 설치한 플러그인 번들 | 코디네이터 | 머지 | PR 뒤 |
