# 원격 실행 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ11 | remote 절이 있는 임시 저장소, 가짜 ssh | `remote-run.spec.ts` 의 결과 전달 사례 | 원격 종료 코드와 출력이 맥에 오고 끝에 호스트 줄이 있다. 원격 임시 폴더가 남지 않는다 | 로컬 임시 폴더와 가짜 ssh | worker | 없음 | PR 전 |
| REQ12 | remote 절 없음, local_only 에 맞는 명령 | `remote-run.spec.ts`, `remote-run-config.spec.ts` | ssh 를 부르지 않고 맥 대기열로 돈다 | 로컬 임시 폴더와 가짜 ssh | worker | 없음 | PR 전 |
| REQ13 | 접속 실패(255), 준비 실패, 검사 실패를 내는 가짜 ssh | `remote-run.spec.ts` | 앞 둘은 맥에서 돌고 이유를 낸다. 검사 실패는 그 코드로 끝나고 맥에서 다시 돌지 않는다 | 로컬 임시 폴더와 가짜 ssh | worker | 없음 | PR 전 |
| REQ16 | 원격 자리를 기다리는 사이 설정의 host 를 바꾼다 | `remote-run.spec.ts` | 보내지 않고 맥에서 돈다 | 로컬 임시 폴더와 가짜 ssh | worker | 없음 | PR 전 |
| REQ17 | 위 사례들 | `state/remote-runs.jsonl` 을 읽는다 | 시도마다 저장소, 별칭, hostname, 명령, 결과가 남는다 | 로컬 임시 폴더와 가짜 ssh | worker | 없음 | PR 전 |
| REQ18 | 같은 별칭 자리 1, 검사 둘 | `remote-run.spec.ts` | 둘째는 원격 차례를 기다린다는 줄을 내고 첫째가 끝난 뒤 돈다 | 로컬 임시 폴더와 가짜 ssh | worker | 없음 | PR 전 |
| REQ14 | remote 절이 있는 설정 | `remote-run-doctor.spec.ts` | 별칭 없음 경고와 준비 목록 줄이 나온다 | 로컬 임시 폴더와 가짜 ssh | worker | 없음 | PR 전 |
| REQ11 | 홈서버 별칭과 fos-skills 의 remote 절 | fos-skills 에서 `orch slot heavy -- node scripts/run-tests.ts --concurrency 4` | 홈서버에서 돌고 끝 줄에 호스트가 나온다 | 실제 홈서버 | 코디네이터 | 머지 뒤 홈서버 준비(fos-home-infra)와 사용자 승인 | PR 뒤 |
