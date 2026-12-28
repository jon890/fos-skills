# Codex 클라우드 구현 단계와 전용 작업 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ1 | 확인 줄이 있는 문서와 없는 문서, 시작 커밋에 없는 문서 | `skills/orch/scripts/lib/cloud/dispatch.spec.ts` 실행 | 확인한 문서만 시작하고 나머지는 이유를 남긴다 | 임시 저장소와 가짜 CLI | worker | 없음 | PR 전 |
| REQ2 | 상한에 이른 전용 작업, 설정이 빠진 전용 작업, 두 저장소의 마지막 자리 | `skills/orch/scripts/lib/cloud/gate.spec.ts`, `skills/orch/scripts/lib/cloud/dispatch.spec.ts` 실행 | 상한과 자리는 기다리고 설정 누락은 거절한다. 맥에서는 띄우지 않는다 | 임시 저장소와 가짜 CLI | worker | 없음 | PR 전 |
| REQ3 | 설명에 표시와 닫는 낱말이 든 완료 답 | `skills/orch/scripts/lib/cloud/codex-pr.spec.ts` 실행 | PR 을 한 번 열고 답의 글을 가려 인용으로만 담는다 | 임시 저장소와 GitHub 메모리 가짜 | worker | 없음 | PR 전 |
| REQ4 | 인자 거절, 세션 유무를 모르는 실패, 줄바꿈으로 나뉜 식별자 | `skills/orch/scripts/lib/cloud/codex-run.spec.ts`, `skills/orch/scripts/lib/cloud/dispatch.spec.ts` 실행 | 확정 거절만 되돌리고 모르면 다시 시작하지 않는다. 식별자가 남지 않는다 | 임시 저장소와 가짜 CLI | worker | 없음 | PR 전 |
| REQ1, REQ3 | 클라우드를 켠 저장소와 확인된 설계 | 구현 단계 하나를 시작해 PR 까지 확인 | 세션이 맡은 단계를 구현하고 맥이 PR 을 연다 | 실제 Codex 클라우드 | 코디네이터 | push | PR 전 |
