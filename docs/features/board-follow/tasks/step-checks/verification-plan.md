# 배포 뒤 확인 명령 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ11 | 열린 배포 뒤 확인 단계가 있는 임시 보드 | `orch board check <항목> <번호> --run "gh pr view 1" --expect MERGED --pr 1` 뒤 `orch board show`, `orch board list --full` 을 돌린다(`skills/orch/tests/board-edit.spec.ts`) | 그 단계 줄에 확인 표시가 보이고 `BOARD-CHECK` 한 줄이 나온다 | 임시 보드 | worker | 없음 | PR 전 |
| REQ13 | 표본 명령 목록 | `skills/orch/tests/core-step-check.spec.ts` 를 돌린다 | `gh api`, `gh pr merge`, 파이프, 세미콜론, `&&`, 리다이렉트, 명령 치환, 등록하지 않은 도구는 거절되고, 등록 도구와 gh 조회 하위 명령은 인자 목록으로 허용된다 | 순수 함수 | worker | 없음 | PR 전 |
| REQ12, REQ13, REQ14 | 확인이 붙은 단계, 가짜 시계, 가짜 배포 판정, 가짜 명령 | `skills/orch/tests/lib-step-checks.spec.ts` 를 돌린다 | 배포 전에는 돌지 않고, 배포 뒤 첫 통과에 단계가 끝난다. 계속 실패하면 30분 뒤 알림 한 번을 받고 그 뒤로 돌지 않는다. 거절 명령은 돌지 않고 알림 한 번을 받는다 | 임시 보드, 가짜 gh | worker | 없음 | PR 전 |
| REQ12 | 배포 뒤 할 일의 미러 줄에 확인이 붙은 보드 | `skills/orch/tests/lib-step-checks.spec.ts`, `lib-followups.spec.ts` 의 미러 사례를 돌린다 | 확인이 붙은 동안 그 할 일로 배포 뒤 할 일 알림이 나가지 않고, 통과하면 할 일도 끝난다 | 임시 보드, 임시 목록 | worker | 없음 | PR 전 |
| REQ12, REQ13 | 이 저장소의 보드 사본 | 사본에 `orch board check ... --run "gh pr view <머지된 PR> --json state" --expect MERGED` 를 붙이고 `node skills/orch/scripts/loop/orch-loop.ts` 대신 `checkStepChecks` 를 한 번 부르는 스크립트를 돌린다 | 그 단계가 끝나고 `auto-undo` 기록이 남으며, `orch board undo` 가 단계를 다시 열고 확인을 지운다 | 로컬 사본, 읽기 전용 gh | worker | 없음 | PR 전 |
