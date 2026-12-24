# 검증 하위 에이전트의 워크트리 기술 설계

스펙: [spec.md](spec.md)

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | `worktree/verify-worktree.ts` 의 `add` 가 주 checkout 기준 `worktrees/<저장소>/verify-<이름>` 에 `git worktree add --detach` 로 만들고, `lib/verify-records.ts` 가 기록을 쓴다. 출력은 `VERIFY-WORKTREE <경로>` 와 의존성 설치 안내 한 줄이다 |
| REQ2 | 같은 스크립트의 `remove` 가 `git worktree remove --force` 로 지우고 기록을 지운다. 기록이 없거나 기록의 경로가 다르면 worker 의 워크트리일 수 있어 거부하고, 정리와 같은 함수로 지우면 잃을 커밋(`lostCommit`), 움직인 뒤의 추적 파일 변경(`trackedChanges`), 안쪽 워크트리(`innerWorktree`)를 보아 하나라도 있으면 거부한다 |
| REQ3 | `cleanup/steps/worktrees.ts` 의 `sweepWorktree` 가 브랜치 없는 워크트리에 기록이 있으면 Run 범위 판정보다 먼저 `sweepRecordedVerify` 로 보낸다. 6시간이 지났거나 `verifyUnfinished` 가 검증이 끝났다고 보고, 그 경로나 하위 폴더를 작업 폴더로 쓰는 프로세스가 없으면 지우고 기록도 지운다 |
| REQ4 | 같은 자리에서 기록이 없고, 저장소 안에 있고, 폴더 이름이 `verify-` 로 시작하며, 띄우기 기록과 worker 행이 없는 detached 워크트리는 `옛 검증 워크트리 <경로>: …` 한 줄을 내고 남긴다 |
| REQ5 | `orch worktree --help` 에 하위 에이전트 지시 예시를, `templates/spec-verify.md` 에 하위 에이전트로 검증할 때 쓰는 명령 안내를 둔다 |

## 책임과 경계

| 모듈 | 책임 |
| --- | --- |
| `lib/cleanup/verify-records.ts` | 기록 파일 읽기, 쓰기, 지우기와 경로 계산. 6시간(`VERIFY_TTL_MS`)과 1시간(`VERIFY_MERGED_MS`), 정리와 `verify-remove` 가 함께 쓰는 판정(`verifyHead`, `lostCommit`, `listedWorktrees`, `innerWorktree`, `trackedChanges`)도 여기 둔다 |
| `worktree/verify-worktree.ts` | `orch worktree verify-add`, `verify-remove` 의 진입점 |
| `cleanup/steps/worktrees.ts` | 기록이 있는 검증 워크트리의 자동 정리, 기록 없는 옛 검증 워크트리 알림, 워크트리가 사라진 기록 지우기 |

## 기록

자리: `<orch 루트>/state/verify-worktrees/<이름>.json`.
내용: `{ name, path(실경로), sha, at(ISO 시각), session, shared }`.
`session` 은 만든 쪽 세션을 알아보는 값이다. `CLAUDE_CODE_SESSION_ID`, `ORCA_TERMINAL_HANDLE` 가운데 먼저 있는 것이고 없으면 null 이다.
`shared` 는 HEAD 가 다른 검증 워크트리나 detached 워크트리와 겹친 적이 있는 커밋의 목록이다. 이 칸이 없는 옛 기록은 빈 목록으로 읽는다.
이름은 `[A-Za-z0-9._-]` 로만 쓰고 `.` 으로 시작하지 않는다. 파일 이름과 폴더 이름이 되기 때문이다.

## 정리 순서

`sweepWorktree` 는 `--run` 을 줬을 때 그 Run 의 worker 행이 없는 경로를 건너뛴다.
검증 워크트리는 하위 에이전트가 만들어 worker 행이 없으므로, 기록 확인을 그 판정보다 앞에 둔다. 상주 루프가 `--run` 으로 돌리는 정리에서도 지워진다.
정리 조건은 스펙의 DECISION1 을 따르고 아래 순서로 본다. 하나라도 걸리면 이유를 내고 남긴다.

1. HEAD 와 그 워크트리의 HEAD reflog(`git reflog show --format='%H %gd' --date=unix HEAD`)를 읽는다. 읽지 못했거나, 비었거나, 가장 최근 줄이 지금 HEAD 가 아니면 남긴다.
2. 생성 기록의 `at` 과 reflog 의 가장 늦은 시각 가운데 늦은 쪽을 기준 시각으로 둔다. 오래된 워크트리를 새 커밋으로 옮겨 재검증하는 중일 수 있다. reflog 는 초까지만 적으므로 그 초의 끝으로 본다.
3. 기준 시각에서 6시간이 지나지 않았으면 검증이 끝났는지 본다. 아래 둘 다 아니면 남긴다.
   - 지금 HEAD 가 `origin/<기준>` 에 들어갔고 기준 시각에서 1시간이 지났다.
   - `lib/verification/store.ts` 의 모든 브랜치 기록 가운데 지금 HEAD 커밋의 `result` 사건이 기준 시각 뒤에 적혔다. 통과와 실패를 가리지 않는다. 생성 기록에는 브랜치가 없어 커밋으로 찾는다. 읽지 못한 기록은 결과가 없는 것으로 보고 그 개수를 이유에 적는다.
     - 지금보다 늦은 시각의 결과는 보지 않는다.
     - 결과가 든 브랜치 기록에 대기나 진행 중인 검증(round)이 있으면 쓰지 않는다. round 마다 `core/verification.ts` 의 `verificationState` 로 본다.
     - 지금 HEAD 가 겹친 적이 있으면 어느 쪽의 결과인지 몰라 쓰지 않는다(아래 "겹친 검증 워크트리").
4. 그 경로나 하위 폴더를 작업 폴더로 쓰는 프로세스가 있으면 남긴다.
5. 지우면 잃을 커밋이 있으면 남긴다(`lostCommit`). 움직인 HEAD 는 원격 추적 브랜치에 있어야 하고, reflog 에 나온 나머지 커밋은 로컬 브랜치나 원격 추적 브랜치에 있어야 한다. 워크트리의 reflog 는 워크트리와 함께 사라진다.
   처음 만든 커밋은 보지 않는다. 워크트리에서 만든 커밋이 아니고, 강제 푸시나 머지 뒤 브랜치 삭제로 어느 참조에도 없으면 영영 남기 때문이다.
6. 안쪽에 다른 워크트리가 있으면 남긴다. git 이 무시하는 폴더에 있으면 status 에 보이지 않고 함께 지워진다.
7. 6시간 전에 지우거나 HEAD 가 움직였으면 git 이 추적하는 파일에 변경이 있을 때 남긴다. 서브모듈을 무시하는 설정이 있어도 그 변경을 본다.

그 밖의 커밋 안 된 변경은 막지 않는다. 검증은 의존성 설치와 빌드 산출물을 남기는 것이 보통이고 코드를 고치지 않기 때문이다.
`--apply` 가 없으면 지울 것만 낸다.

## 겹친 검증 워크트리

결과 기록에는 어느 워크트리의 것인지가 없다. 같은 커밋의 워크트리 가운데 하나가 결과를 적고 지워지면 남은 쪽은 하나뿐이라, 지금 목록만 보아서는 겹쳤다는 것을 알 수 없다.
그래서 `noteOverlaps` 가 겹친 검증 워크트리를 찾아 지금 HEAD 를 그 기록의 `shared` 에 더한다. 겹쳤다는 것은 지금 HEAD 를 다른 검증 워크트리가 거쳐 갔거나(만든 커밋과 HEAD reflog), 다른 detached 워크트리가 꺼내 두었다는 뜻이다. 폴더가 이미 사라진 기록도 만든 커밋으로 센다.

| 부르는 때 | 적지 못하면 |
| --- | --- |
| `verify-add` 가 워크트리와 기록을 만든 뒤 | 만든 워크트리와 기록을 되돌린다 |
| `verify-remove` 가 지우기 전 | `VERIFY-WORKTREE-UNMARKED` 를 내고 지우지 않는다 |
| `cleanupWorktrees` 가 첫 워크트리를 지우기 전과 사라진 기록을 지우기 전(`--apply` 일 때만 적는다) | 이번 정리는 기록한 검증 워크트리와 사라진 기록을 지우지 않는다 |

커밋마다 적으므로 다른 커밋으로 옮긴 뒤에는 그 커밋의 결과를 쓴다.

## 검증 전략

`worktree/verify-worktree.spec.ts` 가 임시 폴더의 저장소(git 은 메모리 가짜)에서 `add` 와 `remove` 를 돌려 디스크와 기록을 본다.
`cleanup/cleanup-sweep-verify.spec.ts` 가 `tests/fixtures/cleanup-sweep.ts` 로 정리를 돌려 기한 전, 기한 뒤, 검증 결과의 시각, 기준 브랜치에 들어간 뒤 1시간 전후, 움직인 HEAD, 같은 커밋의 워크트리 둘과 한쪽이 지워진 뒤, 재검증 중인 브랜치, 어느 브랜치에도 없는 커밋, 안쪽 워크트리, 추적 파일 변경, 읽지 못한 검증 기록과 reflog, 하위 폴더를 쓰는 프로세스, 옛 워크트리, `--run` 범위를 본다.
메모리 git 가짜는 커밋과 시각을 담은 reflog 와 서브모듈 옵션을 몰라, 두 테스트가 그 두 꼴의 답을 직접 준다.
