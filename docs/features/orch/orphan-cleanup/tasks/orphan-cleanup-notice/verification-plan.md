# 주인 없는 워크트리 알림 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ2 | 임시 저장소의 워크트리에 고친 `.env.local` 과 `node_modules` | `cleanup sweep --orphans --apply` 뒤 알림 본문과 기록을 읽는다 | 알림 대상이고 파일 이름만 있으며 내용이 없다. `node_modules` 는 나오지 않는다 | 임시 git 저장소, 조회 대역 | worker | 없음 | PR 전 |
| REQ3 | 터미널 목록이 잘렸거나 worker 목록 조회 실패 | 같은 정리를 돌린다 | 지울 예정이 없고 이유가 기록된다. 워크트리가 남는다 | 임시 git 저장소, 조회 대역 | worker | 없음 | PR 전 |
| REQ4 | 유예가 지난 앞선 커밋 있는 워크트리 | 정리와 알림 단계를 두 번 돌리고 `cleanup discard` 미리 보기, 파일 변경, `--confirm` 순으로 부른다 | 알림이 한 번이다. 바뀐 뒤의 `--confirm` 은 거부하고 새 지문으로는 지운다 | 임시 git 저장소, 조회 대역 | worker | 없음 | PR 전 |
| REQ7 | 표시한 워크트리 | 정리, `--remove-kept`, `cleanup worktree`, `cleanup discard`, `orch doctor` 를 부른다 | 남고 알림과 지우라는 안내가 없다. 목록에 이유가 보인다 | 임시 git 저장소, 조회 대역 | worker | 없음 | PR 전 |
| REQ3 | 이 저장소의 실제 상태 | `cleanup sweep --orphans` 를 `--apply` 없이 돌린다 | 워크트리, 브랜치, 상태 파일이 바뀌지 않고 지울 예정, 알림 대상, 모름의 수와 이유가 나온다 | 이 저장소 읽기 전용 | worker | 없음 | PR 전 |
