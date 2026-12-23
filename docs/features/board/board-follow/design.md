# 보드가 다른 세션 PR, 배포 뒤 확인, 대화 압축을 따라가는 기술 설계

스펙: [spec.md](spec.md)

보드 항목이 실제 진행을 따라가게 하는 장치 셋을 기존 경계 위에 더한다.
압축 뒤 목록은 읽기만 하는 조회 함수 하나를 훅과 새 조회 명령이 함께 쓴다.
다른 세션 PR 연결은 board-sync 밖의 새 스크립트가 맡고, 쓰기는 기존 보드 명령 `feature-advance` 를 그대로 쓴다.
되돌리기 기록은 보드 명령(board.ts)이 반영과 같은 저장 안에서 남긴다.
배포 뒤 확인은 사건 대기(`board.wait_events`)의 실행 장치와 배포 뒤 할 일 목록의 배포 판정을 재사용한다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | 새 조회 함수 `lib/board-events.ts` 의 `unreflectedEvents` 가 진행 중이거나 대기 중인 항목에 관련된 미반영 사건을 모은다. 압축 훅 `hooks/compact-board-context.ts` 가 이 절을 복원 목록 맨 앞에 둔다. 되돌린 PR(항목의 `auto-undone`), 판정할 파일 없음으로 넘긴 PR, 반영을 마친 사건은 함수가 빼고, 알리고 붙이지 않은 PR 은 무시 기록이 생길 때까지 남긴다 |
| REQ2 | 사건 셋을 같은 함수가 판정한다. 머지는 머지된 이 저장소 PR 을 가리키는 열린 단계(PR 번호가 적힌 단계, 사건 꼬리표, worker 줄의 `feature-steps`)가 남은 것과 PR 2 의 연결 기록(대기 중이거나 알린 PR)이다. worker 보고는 성공한 `worker_done` 을 받은 dispatch 의 worker 줄이 `working` 이거나, PR 없는 일에서 그 줄이 맡은 단계가 열린 것이다. 배포는 배포 뒤 할 일 목록에서 배포를 확인한 PR 의 보드 단계가 열렸거나, 열린 `[deploy]` 단계의 PR 이 배포 성공인 것이다. 줄마다 항목 id, 사건, 고칠 명령 한 줄을 쓴다 |
| REQ3 | 사건마다 시각(머지 시각, 보고 시각, 배포 실행 시각)을 두고 최근 것부터 정렬한다. 보이는 줄 수는 훅의 기존 `LIST_LIMIT` 이고, 넘치면 `N개 더, orch board events` 를 끝 줄로 둔다 |
| REQ4 | 사건 절은 훅이 따로 띄우는 자식 프로세스(`--collect-events`)가 기존 수집(`--collect`)과 동시에 계산한다. 사건 쪽 시간 예산이 끝나면 그 절만 빠진다. 함수는 보드와 상태 파일을 읽기만 한다 |
| REQ5 | 새 스크립트 `board/board-follow.ts` 가 루프 보드 단계(`loop/steps/board.ts`)에서 board-sync 다음에 돈다. 틱마다 기준 브랜치를 fetch 한 뒤 새 머지 커밋을 로컬 git 으로 찾고, 새 커밋이 있을 때만 `gh pr list --state merged` 한 번으로 PR 번호와 본문을 받는다. 순수 함수 `core/feature-link.ts` 가 최종 변경 파일, 커밋마다 바꾼 파일, 본문 `기능:` 줄 순서로 기능 폴더를 찾는다 |
| REQ6 | 같은 순수 함수가 바꾼 파일로 단계를 정하고, 그 항목의 첫 미완료 기능 단계와 같을 때만 계획(끝낼 줄, 더할 줄, 상태)을 낸다. 다음 줄과 차수는 기존 `featureMergePlan` 의 `nextFeatureStage` 를 그대로 쓴다. 쓰기는 기존 `feature-advance <id> --pr N` 한 번이다 |
| REQ7 | 판정이 갈리거나, 단계가 다르거나, 같은 기능 폴더 항목이 둘 이상이면 연결하지 않고 연결 기록에 `held` 로 적고 한 번 알린다. 그 항목의 첫 미완료 기능 단계가 바뀌면 다시 판정한다. 새 명령 `orch board ignore <항목> <PR>` 이 기록을 `ignored` 로 바꿔 다시 판정하지 않고 목록에서도 뺀다 |
| REQ8 | 기능 폴더에 관련됐지만 판정할 파일이 없으면 연결 기록에 `skipped` 로만 적는다. 알림도 목록 표시도 없다 |
| REQ9 | 누가 썼든 새 되돌리기 기록이 생기면 루프 보드 단계가 `BOARD-AUTO <id> <종류> PR #<N> <끝낸 단계> -> <더한 단계>, 되돌리기: orch board undo <id>` 를 주 Run 에 한 번 보낸다. 알림을 기록에서 만들어 board-sync, finish-pr, board-follow, 확인 실행의 반영이 같은 알림을 받는다. 다음 단계 알림(`STEP-READY`)은 지금 경로 그대로다 |
| REQ10 | board.ts 가 자동 반영 쓰기에 붙은 `--auto <종류>:<PR>` 를 받아 같은 저장 안에서 항목에 되돌리기 기록(`auto-undo`)을 남긴다. 새 명령 `board.ts undo <id>` 와 진입점 `orch board undo <항목>` 이 기록과 지금 값을 비교해 한 번의 저장으로 되돌리고, 머지 반영과 연결이면 PR 을 `auto-undone` 에 더한다. board-sync, finish-pr, board-follow, `feature-advance` 는 `merged-pr` 와 `auto-undone` 을 합쳐 "이미 반영한 PR" 로 보므로 되돌린 PR 을 다시 반영하지 않는다 |
| REQ11 | 보드 항목에 새 칸 `checks` 를 두고 새 명령 `orch board check <항목> <번호> --command <명령> --expect <글> --pr <N>` 이 붙인다(orch 진입점의 `--run` 은 Run 문맥 이름이라 `--command` 로 받아 board.ts 의 `--run` 으로 넘긴다). 보드 창과 `orch board list`, `show` 가 그 단계 옆에 확인 표시를 보인다 |
| REQ12 | 새 루프 단계 `loop/steps/step-checks.ts` 가 붙은 확인마다 기다릴 PR 의 배포를 보고(`lib/followups.ts` 의 `deployedNow`, 배포 설정이 없으면 머지), 본 뒤에 명령을 돌린다. 통과하면 `step <id> <번호> --auto check:<PR>` 로 끝내고, 그 단계가 배포 뒤 할 일의 보드 줄이면 `orch followup done` 과 같은 경로로 할 일을 끝낸다. 확인이 붙은 단계의 할 일은 `followupTick` 알림에서 뺀다 |
| REQ13 | 새 순수 함수 `core/step-check.ts` 의 `checkCommand` 가 명령을 낱말로 나누고 셸 연결을 찾으면 거절한다. 첫 낱말이 `worker.readonly_tools` 에 있거나 `gh` 의 허용 조회 하위 명령일 때만 실행 인자 목록을 낸다. 셸 없이 그 목록으로 실행한다. 거절은 기록에 남기고 한 번 알린다 |
| REQ14 | 확인 상태 파일이 배포를 본 때, 붙인 때, 마지막 실행과 출력을 갖는다. 둘 가운데 늦은 때부터 30분 동안 틱마다 다시 돌리고, 넘으면 마지막 출력과 함께 한 번 알리고 멈춘다. 다시 붙이면 붙인 시각이 바뀌어 처음부터 센다 |

## 책임과 경계

```mermaid
---
config:
  look: handDrawn
---
flowchart TD
    H["hooks/compact-board-context.ts"] --> E["lib/board-events.ts · unreflectedEvents"]
    EV["orch board events"] --> E
    E --> FL["state/board-follow.json · 연결 기록"]
    E --> FU["state/followups.json"]
    E --> BJ["board.json"]
    L["loop/steps/board.ts"] --> S["board/board-sync.ts"]
    L --> F["board/board-follow.ts"]
    F --> K["core/feature-link.ts · 폴더와 단계 판정"]
    K --> FS["core/feature-stages.ts"]
    F --> FL
    S --> B["work-board board.ts · feature-advance, step, undo, auto-undo"]
    F --> B
    Q["queue/finish-pr.ts"] --> B
    U["orch board undo · ignore · check"] --> B
    U --> FL
    C["loop/steps/step-checks.ts"] --> SC["core/step-check.ts · 명령 허용"]
    C --> CS["state/board-checks.json"]
    C --> D["lib/followups.ts · deployedNow"]
    C --> B
    C --> N["run-notice"]
    F --> N

    classDef hook fill:#fde68a,stroke:#b45309
    classDef core fill:#bbf7d0,stroke:#15803d
    classDef io fill:#bfdbfe,stroke:#1d4ed8
    classDef data fill:#e9d5ff,stroke:#7e22ce
    class H,EV,U hook
    class K,FS,SC core
    class E,L,S,F,Q,B,C,D,N io
    class FL,FU,BJ,CS data
```

| 모듈 | 소유하는 것 | 바뀌는 점 |
| --- | --- | --- |
| `extensions/work-board/bin/board.ts`, `modules/work-board/item.ts` | 보드 쓰기와 잠금, 항목 칸 | 모든 쓰기 명령이 `--auto <종류>:<PR>` 와 `--auto-extend <종류>:<PR>` 를 받는다. `feature-advance` 는 `auto-undone` 의 PR 도 무시한다. 새 명령 `undo`, `step-check`. 새 칸 `auto-undo`, `auto-undone`, `checks`, `createdAt`(항목을 만드는 모든 경로, `set` 과 `worker-add`. 출력 칸 목록에도 더한다). `auto-undo` 와 `auto-undone` 은 `set` 으로 쓰지 못하고 창에 그리지 않는다 |
| 새 `skills/orch/scripts/lib/board-events.ts` | 미반영 사건 판정과 정렬 | 읽기만 한다. 시간 예산을 인자로 받고, 넘으면 던진다. 훅과 `orch board events` 가 같이 쓴다 |
| `skills/orch/hooks/compact-board-context.ts` | 압축 뒤 복원 목록 | 사건 절을 맨 앞에 두는 두 번째 자식 프로세스. 기존 절의 계산은 그대로다 |
| 새 `skills/orch/scripts/core/feature-link.ts` | 다른 세션 PR 의 기능 폴더와 단계 판정 | 순수 함수. git 과 gh 를 부르지 않고, 받은 파일 목록과 본문만 본다 |
| 새 `skills/orch/scripts/board/board-follow.ts` | 기준 브랜치 머지 PR 찾기, 연결 기록, 연결 쓰기와 알림 | git 과 gh 조회, `feature-advance` 호출, `BOARD-AUTO`, `BOARD-LINK-HOLD` 알림 |
| 새 `skills/orch/scripts/lib/board-follow-state.ts` | `state/board-follow.json` 읽기와 쓰기 | 쓰기는 파일 옆 잠금. `lib/board-unmatched.ts` 와 같은 방식이다. 훅 경로의 읽기는 잠금 없이 읽는다. 쓰기가 rename 이라 반쯤 쓴 파일을 읽지 않는다 |
| `skills/orch/scripts/board/board-sync.ts`, `skills/orch/scripts/queue/finish-pr.ts` | worker PR 머지 반영 | 머지를 반영하는 틱의 그 항목 명령 묶음 전체에 `--auto merge:<PR>` 를 붙이고, 뒤 틱의 상태 맞추기에 `--auto-extend` 를 붙인다. "이미 반영한 PR" 판단(board-sync 의 `reflectedNow` 와 연결, `hasFeaturePr` 경로, finish-pr 의 `alreadyReflected`)에 `auto-undone` 을 더한다. 그 밖의 판정 규칙은 그대로다 |
| `skills/orch/scripts/board/board-edit.ts`, 새 `skills/orch/scripts/board/board-events.ts`, `skills/orch/scripts/lib/commands.ts` | `orch board` 진입점 | 동사 `undo`, `ignore`, `check`, `follow [--dry-run] [--since <커밋>]` 를 더한다. `events` 는 Run 문맥이 필요해 따로 둔 `board-events.ts` 가 맡는다 |
| 새 `skills/orch/scripts/core/step-check.ts` | 확인 명령 허용 판정과 통과 판정 | 순수 함수 |
| 새 `skills/orch/scripts/loop/steps/step-checks.ts`, 새 `skills/orch/scripts/lib/step-checks.ts` | 확인 실행, 재시도, 알림 | 사건 대기와 같은 "맡는 저장소" 규칙, `lib/proc.ts` 의 `runGroup` 을 쓴다 |
| `skills/orch/scripts/lib/followups.ts`, `skills/orch/scripts/core/followups.ts`, `skills/orch/scripts/followup/orch-followup.ts` | 배포 뒤 할 일 | 확인이 붙은 단계의 할 일을 알림에서 뺀다. `orch followup done` 의 끝내기(목록, 보드, 마무리 다시 띄우기)를 공용 함수로 빼서 확인 통과도 부른다 |
| `skills/implementation/references/step-finish.md` | 구현 PR 본문 | `기능: docs/features/<기능>/` 줄 규칙(스펙 DECISION26)을 가진다 |

의존 방향은 지금과 같다. core 는 파일과 프로세스를 읽지 않고, lib 와 스크립트가 core 를 부른다. 훅은 lib 만 부르고 보드를 쓰지 않는다.
새 서비스나 상주 프로세스는 만들지 않는다. 연결과 확인은 상주 루프의 기존 틱에 붙는다.

## 인터페이스와 데이터

### 압축 뒤 미반영 사건 (PR 1)

`unreflectedEvents(repo, { run, deadline })` 는 `{ item, kind: 'merge'|'report'|'deploy', pr?, dispatch?, at, text, fix }[]` 를 최근 순으로 돌려준다.

| 사건 | 판정 자료 | 고칠 명령 |
| --- | --- | --- |
| 머지(PR 칸) | 머지된 PR 을 가리키는 열린 단계가 남은 것. 가리키는 단계는 PR 번호가 적힌 단계(`prSteps`), 사건 꼬리표, worker 줄의 `feature-steps` 다. 다른 저장소 줄의 PR 은 board-sync 의 다른 저장소 규칙대로 조회하지 않고 뺀다. 상태와 머지 시각은 `gh pr list --state merged --limit 100 --json number,mergedAt,mergeCommit` 한 번(배포 판정이 머지 커밋을 받는다)(공유 캐시 60초)으로 읽고, 목록에 없는 번호만 PR 마다 `gh pr view` 로 읽는다 | `orch board step <id> <번호> done`. 단계를 끝내면 사건이 사라진다 |
| 머지(연결 기록, PR 2 부터) | `board-follow.json` 에서 그 항목의 `pending`(다음 틱을 기다림)과 `held`(알림) 기록 | `held` 면 `orch board ignore <id> <PR>` 와 단계 끝내기 명령, `pending` 이면 `orch board follow` |
| worker 보고 | 주 Run 의 성공한 `worker_done`(훅이 이미 읽는 `completionMessages`)과 보드 worker 줄. 머지 전의 PR 있는 일은 세지 않는다 | `orch board step <id> <번호> done` |
| 배포 | `followups.json` 에서 배포를 확인한 PR 의 보드 단계가 열린 것. 열린 `[deploy]` 단계는 `lib/deploy.ts` 의 판정(배포 실행 목록 한 번)으로 본다. 배포 시각 자료가 없어 정렬 시각은 머지 시각으로 대신한다. 확인(PR 3)이 붙은 단계는 뺀다 | `orch board step <id> <번호> done` |

훅은 `--collect` 와 `--collect-events` 두 자식을 동시에 띄운다. 전체 예산은 지금의 `READ_BUDGET_MS`(6초)이고 사건 쪽은 그 안의 4초다. 사건 쪽이 시간 안에 0 으로 끝났을 때만 그 출력을 맨 앞에 붙인다.
`orch board events [--json]` 은 같은 함수를 예산 없이 불러 전체를 보인다.

### 다른 세션 PR 연결 (PR 2)

**머지 PR 찾기.** `<base>` 는 `refs/remotes/origin/HEAD` 가 가리키는 기본 브랜치이고, 읽지 못하면 `main` 이다.
board-follow 는 틱마다 먼저 `git fetch -q origin <base>` 를 한다. 실패하면 그 틱은 건너뛰고 커서를 그대로 둔다. 루프의 다른 fetch 는 이 Run 의 머지나 배포 브랜치만 받아, 이 Run 밖의 머지를 보지 못하기 때문이다.
그다음 `origin/<base>` 의 first-parent 커밋을 커서(`board-follow.json` 의 `cursor`, 마지막으로 본 커밋)부터 읽는다. 처음 돌 때는 지금 끝을 커서로 두고 그 뒤부터 본다. `orch board follow --since <커밋>` 은 커서 대신 그 커밋부터 본다(verify 에서 지난 사례를 재현할 때 쓴다). 커서가 기준 브랜치의 조상이 아니면(기준 브랜치를 다시 썼다) 지금 끝으로 옮긴다.
새 커밋이 있으면 `gh pr list --state merged --base <base> --limit 50 --json number,mergedAt,mergeCommit,headRefName,body` 한 번으로 머지 커밋을 PR 번호와 본문에 짝짓는다. 목록에 `commits` 를 넣지 않는다. PR 마다 커밋 노드를 함께 요청하면 GitHub 조회 노드 상한(500,000)을 넘는다. 목록에 없는 커밋은 제목의 `Merge pull request #N` 이나 끝의 `(#N)` 으로 번호를 읽어 PR 마다 `gh pr view` 로 읽는다. 번호가 없는 커밋(봇의 직접 커밋)은 건너뛴다. gh 조회가 실패하면 커서를 옮기지 않는다.
머지 커밋은 부모 둘로, 부모가 하나인 커밋은 커밋 합치기나 rebase 머지로 본다. 부모가 하나이고 직전 커밋도 부모가 하나이며 그 커밋이 다른 PR 의 머지가 아니면, 그 PR 만 `gh pr view <번호> --json commits` 로 커밋 제목을 읽는다. PR 커밋이 둘 이상이고 기준 브랜치의 직전 커밋 제목들이 그 제목과 차례로 같으면 rebase 머지로 보고 그 커밋들 전체를 PR 범위로 읽는다.

**board-sync 가 맡는 PR 은 건너뛴다.** 이미 `merged-pr` 나 `auto-undone` 에 있는 PR, `hasFeaturePr` 가 참인 PR, 항목 worker 줄의 브랜치와 head 브랜치가 같은 PR, 마무리(`finish-<PR>.pid`)가 살아 있는 PR, 요청 항목이다. finish-pr 이 배포를 기다리는 동안 worker 줄의 PR 칸이 비어 있을 수 있어, 브랜치와 마무리로도 가린다.

| 판정 입력 | 얻는 법 |
| --- | --- |
| 최종 변경 파일 | `git diff --name-status <M>^1 <M>` |
| 커밋마다 바꾼 파일 | 부모가 둘인 머지 커밋만 `git log --format= --name-status <M>^1..<M>^2`. 커밋을 합친 머지는 비어 있다 |
| `spec.md` 의 확인 줄과 기술 설계 절 | `git diff -U0 <M>^1 <M> -- <spec.md>` 의 바뀐 줄 번호와 `git show <M>:<spec.md>` 의 제목 위치 |
| 본문 `기능:` 줄 | 위 목록의 `body` 에서 `^기능: docs/features/<기능>/$` 줄 |

**폴더 판정.** 기능 폴더 후보는 최종 변경 파일의 `docs/features/<기능>/` 와 커밋마다 바꾼 파일의 `docs/features/<기능>/tasks/<계획>/` 이다. 둘 다 없으면 본문 줄로 찾는다. 파일로 찾은 PR 이라도 본문 줄이 가리키는 폴더는 implementation 근거로 더한다. 커밋을 합쳐 머지한 구현 PR 이 설계 문서를 맞추면 계획 폴더 흔적이 사라져 본문 줄만 남기 때문이다(스펙 DECISION42). 후보 폴더마다 `feature` 칸이 그 폴더이고 `feature-repo` 가 이 저장소의 주 checkout 인 doing, wait 항목을 찾는다. `feature` 칸이 빈 항목은 대상이 아니다.

**단계 판정.** `core/feature-link.ts` 의 `linkVerdict(input)` 은 `{ kind: 'link', stage, plan } | { kind: 'hold', reason } | { kind: 'skip' }` 를 낸다.

| 바뀐 것 | 단계 |
| --- | --- |
| `spec.md` 를 새로 만들었거나 확인 줄이 바뀌었다 | spec |
| `design.md`, `technical-design.md`, 또는 `spec.md` 의 `## 기술 설계` 절 안의 줄 | technical-design |
| 커밋에서 계획 폴더를 만들었다가 지웠거나, 최종 변경에 계획 파일 삭제가 있거나, 본문 `기능:` 줄이 그 폴더를 가리키면 | implementation 한 차수. 파일로도 찾았어도 같다. 설계 문서나 스펙을 함께 고쳐도 이 단계 하나다(스펙 DECISION42) |

단계가 둘 이상이면 `hold: ambiguous`, 첫 미완료 기능 단계와 다르면 `hold: stage-mismatch`, 항목이 둘 이상이면 `hold: many-items`, 단계가 없으면 `skip` 이다. `many-items` 는 후보 항목마다 기록하고, 후보 가운데 하나의 첫 미완료 기능 단계가 바뀌거나 후보가 하나로 줄면 다시 판정한다. 알림은 PR 마다 한 번이다.
폴더를 옮기거나 문서 안의 경로만 고친 문서는 단계 근거에서 뺀다. 경로를 뺀 내용이 옛 문서와 같으면 옮기기만 한 것으로 본다. 옮기면서 내용도 바꾼 문서는 근거로 센다. 문서 폴더를 정리한 PR 이 그 안의 모든 기능에 스펙이나 설계 PR 로 연결되던 문제를 막는다(사용자 2026-12-23).
`link` 의 계획은 끝낼 기능 단계 줄 번호, 더할 다음 단계 줄(board-feature-items 설계의 "다음 단계 줄의 표시"), 상태다. `featureMergePlan` 과 같은 `nextFeatureStage` 와 줄 중복 확인을 쓴다. 이 계산을 `core/feature-stages.ts` 의 내부 함수로 빼서 두 계획이 함께 쓴다.

**연결 기록** `<orch 루트>/state/board-follow.json`:

```json
{
  "cursor": "<커밋 또는 null>",
  "since": { "<항목>": "<처음 본 시각>" },
  "prs": { "<항목>": { "<PR>": { "state": "pending|held|skipped|ignored|linked", "mergedAt": "...", "stages": ["implementation"], "reason": "stage-mismatch", "detail": "<거절 이유>", "stage": "<첫 미완료 단계 또는 null>", "notified": "<시각 또는 null>" } } }
}
```

`stages` 는 바꾼 파일로 정한 단계 목록이다. 건너뛴 기록은 빈 목록이다. `reason` 과 `stage` 는 보류일 때 두고, `detail` 은 보드 명령이 거절했을 때 둔다. `many-items` 보류의 `stage` 는 null 이다.

항목이 생긴 시각은 `createdAt`, 없으면 가장 이른 worker 줄 `at`, 없으면 `since` 에 남긴 처음 본 시각이다. 그보다 먼저 머지된 PR 은 기록하지 않는다.
한 틱에 항목마다 머지 시각이 가장 이른 `pending` 하나만 반영한다. 보드를 쓴 뒤에 `linked` 로 바꾸고, 그 사이에 죽으면 다음 틱이 `merged-pr` 를 보고 `linked` 로 고친다. 연결 알림은 아래 "반영 알림" 이 보드 기록에서 만든다. `held` 는 그 항목의 첫 미완료 기능 단계가 `stage` 와 달라지면 `pending` 으로 돌린다. 알림은 `notified` 가 빈 기록에만 보내고, 보낸 뒤에 시각을 적는다.
이미 `merged-pr` 에 있거나 `auto-undone` 에 있는 PR 은 기록하지 않는다.

### 되돌리기 (PR 2)

board.ts 의 쓰기에 `--auto <종류>:<PR>`(종류는 `merge`, `link`, `check`)가 붙으면 그 저장 안에서 항목에 기록을 남긴다. 같은 종류와 PR 의 기록이 이미 있으면 같은 반영의 다음 명령으로 본다. 이 명령이 기록에 없던 줄이나 칸을 처음 바꾸면 그 명령 직전 값을 `before` 에 더하고, 바뀐 값을 `after` 에 쓴다. 다른 종류나 PR 이면 앞 기록을 버리고 새로 쓴다.
반영하는 쪽은 그 틱의 그 항목 명령 묶음 전체(남은 일 줄을 다시 쓰는 `set` 포함)에 같은 표시를 붙인다. `guardedCommands` 가 `set` 을 맨 앞에 두어도 같은 기록에 들어간다. 같은 틱에 그 항목에서 함께 나가는 다른 쓰기(다른 열린 PR 의 `[pr]` 단계 끝내기)도 이 기록에 들어가 함께 되돌려진다. 한 번의 반영을 한 번에 되돌린다는 스펙 DECISION4 의 뜻대로다.
기록의 `at` 은 처음 기록할 때만 쓴다. 같은 반영의 다음 명령과 확장은 `at` 을 바꾸지 않아, 반영 알림이 다시 나가거나 확장 기간이 밀리지 않는다.
`auto-undone` 에 있는 PR 로 `--auto merge` 나 `--auto link` 가 오면 board.ts 가 거절한다. 위의 반영 판단을 뚫고 온 쓰기를 마지막에 막는다.

```json
"auto-undo": {
  "kind": "merge", "pr": "1277", "at": "<시각>",
  "before": { "lines": { "3": { "text": "...", "done": false } }, "fields": { "status": "doing", "pr": "1277", "merged-pr": null } },
  "after":  { "lines": { "3": { "text": "...", "done": true }, "4": { "text": "4. [auto] 기능 implementation 1/1 (앞 사건: #1277 merge)", "done": false } }, "fields": { "status": "doing", "pr": null, "merged-pr": "1277" } }
}
```

줄은 단계 번호로 비교하고, 단계가 아닌 줄(`남은 일:`)은 한 덩어리로 본다. 칸은 `status`, `pr`, `merged-pr`, `progress`, `worktree`, `feature`, `feature-repo`, `feature-final-pr`, `feature-final-report`, worker 줄의 `feature-report` 다.
`before` 와 `after` 에는 반영이 실제로 바꾼 줄과 칸만 남긴다.

`--auto-extend <종류>:<PR>` 는 반영 뒤 틱의 루프 쓰기가 같은 반영에 들어가게 한다. 기능 항목은 반영한 틱에 다른 쓰기를 멈추므로(`hold`), 사람 차례 상태 맞추기와 워크트리 칸 비우기는 다음 틱에 돈다.

- board-sync 는 항목의 `auto-undo` 를 읽고, 상태(`status`)나 `worktree` 칸만 바꾸는 쓰기에 그 기록의 종류와 PR 로 이 표시를 붙인다. 단계 줄을 바꾸는 쓰기에는 붙이지 않는다.
- board.ts 는 기록의 종류와 PR 이 같고, 기록 시각에서 1시간 안이고, 기록의 줄과 칸이 지금 `after` 와 모두 같을 때만 바꾼 값을 기록에 더한다(처음 바꾼 칸은 `before` 에도 더한다).
- 조건이 맞지 않으면 쓰기는 그대로 하고 기록만 늘리지 않는다. 그 칸이 기록에 있었다면 되돌리기는 이유와 함께 거절된다.
- 사람의 명령은 이 표시를 붙이지 않는다.

`undo <id>` 는 한 번의 저장으로 이렇게 한다.

1. 기록이 없으면 `되돌릴 자동 반영이 없다` 로 거절한다.
2. 기록의 줄과 칸마다 지금 값이 `after` 와 다르면 바뀐 줄과 칸을 적어 거절하고 기록은 남긴다. 기록에 없는 줄과 칸은 보지 않는다.
3. 줄과 칸을 `before` 로 돌린다. `before` 에 없던 줄은 뺀다. 상태 규칙(진행률 없는 doing 거절)은 돌리는 값에 적용하지 않는다. 반영 전 상태로 돌리는 것이기 때문이다.
4. 종류가 `merge`, `link` 면 PR 을 `auto-undone` 에 더하고 `pr` 칸에서 뺀다. 남겨 두면 board-sync 가 그 PR 을 이미 반영한 PR 로 보고 매 틱 그 항목의 다른 맞추기를 멈추기 때문이다. 종류가 `check` 면 PR 은 더하지 않고 그 단계의 `checks` 를 지운다. 코디네이터가 다시 붙일 때까지 돌지 않는다. 확인 통과를 되돌려도 같은 PR 의 머지와 배포 사건은 그대로 판정한다. 마지막으로 기록을 지운다.

`orch board undo <항목>` 의 출력은 `BOARD-UNDO <id> <종류> PR #<N>` 이나 `BOARD-UNDO-REFUSED <id>: <이유>` 이고 종료 코드는 0 과 1 이다.
`orch board ignore <항목> <PR>` 은 연결 기록을 `ignored` 로 바꾼다. 그 PR 이 이미 항목의 `merged-pr` 칸에 있으면 그 칸에서도 뺀다. 단계 표시는 바꾸지 않는다.
이어서 그 항목과 PR 의 못 맞춘 머지 기록(`state/board-unmatched.json`)을 지운다. `ignored` 인 PR 은 `recordUnmatched` 가 다시 기록하지 않고, 이미 남아 있던 기록은 다음 보드 동기화의 `pruneUnmatched` 가 지운다. 연결 기록을 읽지 못하면 못 맞춘 머지 기록은 그대로 둔다.
되돌리기는 항목이 보드에 있는 동안만 된다. 끝난 항목을 지우는 일은 사람의 `del`, `clear-done` 뿐이라 루프가 기록을 지우지 않는다.

**반영 알림.** 루프 보드 단계는 board-sync 와 board-follow 가 끝난 뒤 보드를 읽어, 맡는 저장소(사건 대기와 같은 규칙)인 항목 가운데 `auto-undo.at` 이 머신 폴더 `board-auto-notified.json` 의 `<보드 실경로>#<항목>` 시각보다 새로운 항목마다 `BOARD-AUTO` 한 번을 주 Run 에 보낸다. 보낸 뒤에 시각을 적는다.
finish-pr 이 루프 밖에서 쓴 반영도 다음 틱에 같은 알림을 받는다. 알림 줄의 끝낸 단계와 더한 단계는 기록의 `before`, `after` 줄에서 읽는다.

### 배포 뒤 확인 (PR 3)

**저장.** 확인 정의는 보드 항목의 `checks` 칸이다. 보드 파일을 고칠 수 있는 사람이 정의를 바꿀 수 있다는 점은 같으므로, 실행 제한을 정의 자리가 아니라 실행 자리(루프)에 둔다.

```json
"checks": [{ "step": 5, "run": "gh release view v1.2.0", "expect": "v1.2.0", "pr": "1283", "attachedAt": "<시각>", "body": "배포 확인" }]
```

`board.ts step-check <id> <번호> --run <명령> --expect <글> --pr <N>` 이 붙이고 같은 단계의 앞 정의를 바꾼다. `--clear` 로 뗀다. `body` 는 붙일 때 단계 글에서 번호를 뺀 값이고, 없으면 생략한다. 단계 글이 `body` 와 달라지면 루프가 거절한다. 끝난 단계와 사건 단계(꼬리표, 앞 표시, `stages` 가 가리키는 줄)에는 붙이지 않는다. 사건 단계는 board-sync 가 사건으로 먼저 끝내 확인이 돌지 못하기 때문이다.
붙일 때도 `checkCommand` 로 판정해, 루프가 돌리지 않을 명령이면 `CHECK-WARN <id> <번호>: <이유>` 를 내고 저장은 한다. 보드 파일을 직접 고친 경우에도 루프가 같은 판정으로 막는다.

**실행 상태** `<orch 루트>/state/board-checks.json` 의 최상위는 `checks` 객체다. 열쇠는 `<보드 실경로>#<항목>#<attachedAt>` 이고 값은 `{ deployedAt, lastRunAt, lastCode, lastOutput(끝 2000자), refused, notified, stopped, passed, followup }` 이다. 열쇠에 붙인 시각이 들어 있어 다시 붙이면 새 기록이 된다. 단계 번호는 열쇠에 넣지 않는다. `clear-done` 이 번호를 다시 매겨도 멈춘 확인이 다시 돌지 않게 하려는 것이다. `followup` 은 `pending`, `done`, null 이고, 통과한 미러 줄의 할 일 끝내기가 실패했을 때 다음 틱에 다시 부르기 위한 표시다. 보드에 없는 정의의 기록은 쓸 때 지운다.

**명령 허용.** `checkCommand(text, readonlyTools)` 는 아래 순서로 판정한다.

- 작은따옴표, 큰따옴표, 공백으로만 낱말을 나눈다. 백슬래시, 닫히지 않은 따옴표, 따옴표 밖의 `|`, `;`, `&`, `<`, `>`, 백틱, `$(`, `$`, 줄바꿈이 있으면 거절한다.
- 첫 낱말에 `/` 가 있으면 그 경로가 `worker.readonly_tools` 에 정확히 있을 때만 다음 판정으로 간다. 없으면 거절한다. 이름만 `gh` 인 임의 실행 파일을 막는다.
- 첫 낱말의 이름(경로면 마지막 조각)이 `gh` 가 아니면, 그 낱말이 등록 목록에 정확히 있을 때만 허용하고 인자는 보지 않는다(DECISION41).
- 이름이 `gh` 이면 등록 여부와 관계없이 둘째, 셋째 낱말이 `pr view|list|checks|diff`, `run view|list`, `release view|list`, `issue view|list`, `repo view` 일 때만 허용한다. `gh api` 와 그 밖의 하위 명령, `--web`, `-w`, 짧은 옵션에 `w` 가 묶인 것, `--watch` 는 거절한다. 등록한 `gh` 경로가 `gh api` 를 통과하지 않게, 등록 도구 허용보다 이 규칙을 먼저 본다(스펙 REQ13). 허용 목록은 이 함수 하나가 가진다.
- 허용하면 실행 인자 목록을 내고, 루프는 셸 없이 그 목록으로 주 checkout 에서 실행한다. 시간 상한은 명령 하나에 60초, 출력 한도는 사건 대기의 `WAIT_EVENT_MAX_OUTPUT` 이다.

**판정과 순서.** 루프 단계는 보통 틱의 다음 단계 알림(`step-ready`) 바로 앞에서 돈다. 통과로 끝난 단계의 다음 단계 알림이 같은 틱에 나가게 하려는 것이다. 느린 틱에서는 돌지 않는다.

1. 맡는 저장소의 doing, wait 항목에서 열린 단계의 정의를 모은다. 맡는 저장소 규칙은 `lib/wait-events.ts` 의 것을 함께 쓴다.
2. 기다릴 PR 의 머지 커밋과 머지 시각을 읽는다. 머지되지 않고 닫혔으면 `STEP-CHECK-FAIL` 을 한 번 보내고 `stopped` 로 멈춘다. 다른 PR 로 다시 붙인다. 배포 설정이 있으면 `deployedNow` 로 배포 성공을 보고, 처음 본 때를 `deployedAt` 에 적는다. 배포 설정이 없으면 머지 시각이 `deployedAt` 이다.
3. 거절된 명령은 한 번 알리고 다시 판정하지 않는다. 허용된 명령은 앞 실행에서 60초가 지났을 때만 돌린다.
4. 종료 코드 0 이고 출력에 `expect` 가 들어 있으면 `step <id> <번호> --auto check:<PR>` 로 끝낸다. 그 단계가 배포 뒤 할 일의 보드 줄(`mirrorStep` 이 만든 줄)이면 `orch followup done` 과 같은 공용 함수로 할 일을 끝내 미뤄 둔 마무리(지시서 정리, 업무 완료)까지 다시 띄운다. 통과 알림은 따로 보내지 않는다.
5. 실패면 `max(deployedAt, attachedAt)` 에서 30분이 지났는지 본다. 지났으면 `STEP-CHECK-FAIL <id> <번호> PR #<N>: <마지막 출력 요약>` 을 한 번 보내고 `stopped` 로 둔다.

배포 뒤 할 일과의 관계: `dueFollowups` 가 확인이 붙은 단계를 가리키는 할 일을 빼서 `FOLLOWUP-READY` 에 넣지 않는다. 할 일과 단계의 짝은 `mirrorStep` 이 만든 줄이다.

## 실패와 일관성

- **훅의 시간.** 사건 절은 따로 띄운 자식이 그룹으로 끊긴다. 사건 쪽이 늦거나 실패해도 기존 절은 지금처럼 나온다. 훅이 보드나 상태 파일을 쓰는 경로는 없다.
- **연결의 경쟁.** board-follow 는 연결 직전에 항목 줄 지문(`linesRev`)을 다시 읽어 `feature-advance --if-rev` 로 쓴다. 그 사이 board-sync, 사람, 다른 저장소의 루프가 줄을 바꾸면 저장하지 않고 다음 틱에 다시 판정한다. 같은 PR 을 두 번 붙이지 않는 것은 `feature-advance` 가 이미 `merged-pr` 에 있는 PR 을 무시하는 기존 동작이 지킨다.
- **연결 기록과 보드의 순서.** 보드를 쓴 뒤에 기록을 `linked` 로 바꾼다. 그 사이에 죽으면 다음 틱이 `merged-pr` 를 보고 `linked` 로 고친다. 반영 알림은 보드의 되돌리기 기록에서 만들어, 연결 기록을 고치기 전에 죽어도 빠지지 않는다. 알림은 보낸 뒤에 시각을 적는다. 알림을 잃는 것보다 한 번 더 받는 쪽을 택한다(배포 뒤 할 일과 같다).
- **되돌리기의 원자성.** 기록은 board.ts 의 잠금 안에서 반영과 같은 저장에 남는다. 한 반영이 여러 명령이면 첫 명령이 기록을 만들고, 다음 명령은 처음 바꾸는 줄과 칸의 직전 값을 `before` 에, 바뀐 값을 `after` 에 더한다. 중간 명령이 줄 지문 불일치로 멈추면 기록은 그때까지 바뀐 것만 담고, 되돌리기는 그만큼만 돌린다.
- **board-sync, finish-pr 과 board-follow 의 경계.** 같은 틱에서 board-sync 가 먼저 돈다. finish-pr 은 배포를 기다리는 동안(수십 분) 그 항목을 board-sync 에게서도 가져가므로 순서로는 막지 못한다. 그래서 board-follow 는 위 "board-sync 가 맡는 PR" 을 PR 과 브랜치와 마무리 표시로 건너뛴다.
- **되돌린 PR 의 재반영.** 되돌리기는 `pr` 칸과 `merged-pr` 칸을 반영 전으로 돌려 PR 이 다시 "머지됐지만 반영 안 됨" 으로 보인다. 그래서 반영하는 모든 경로가 `auto-undone` 을 `merged-pr` 와 같이 보고, board.ts 가 마지막으로 거절한다. 압축 뒤 사건 목록도 `auto-undone` 의 PR 을 머지 사건에서 뺀다.
- **확인 실행.** 셸 없이 인자 목록으로 실행하고, 그룹 종료로 남은 프로세스를 정리한다. 출력은 끝 2000자만 저장한다. 상태 파일을 읽지 못하면 그 틱에는 돌리지 않는다.
- **배포 순서.** PR 1 은 읽기만 해서 순서 제약이 없다. PR 2 에서 board.ts 의 새 표시와 호출하는 스크립트는 같은 PR 이라 함께 배포된다. 옛 board.ts 가 남은 설치에서 새 표시를 받으면 사용법 오류로 끝나므로, 플러그인 버전이 같이 올라가는 것을 전제로 한다. PR 3 의 `checks` 칸은 옛 board.ts 가 읽지 않고 보존만 한다.
- **gh 예산.** 연결은 기준 브랜치에 새 머지 커밋이 생긴 틱에만 `gh pr list` 한 번을 부른다. rebase 판정에 커밋 제목이 필요한 PR 만 `gh pr view --json commits` 를 더 부른다. 확인 명령의 gh 조회는 정의마다 60초에 한 번, 30분까지다. 사건 목록은 압축과 `orch board events` 때만 부른다. 루프와 훅의 조회는 `skills/orch/scripts/lib/github/gh-budget.ts` 의 공유 캐시를 거친다. 확인 명령은 코디네이터가 적은 명령을 그대로 실행하므로 캐시 밖이고, 횟수는 위 간격으로 묶는다.

## 검증 전략

| 요구사항 | 경계 | 확인 |
| --- | --- | --- |
| REQ1, REQ2, REQ3 | `lib/board-events.ts` | 보드 파일, 연결 기록, 배포 뒤 할 일 목록, 가짜 gh 와 가짜 완료 메시지로 사건 셋, 정렬, 남은 개수 줄, 빼는 PR(되돌림, 넘김, 무시)을 본다 |
| REQ4 | 훅 | `compact-board-context.spec.ts` 에서 사건 쪽 자식이 예산을 넘기는 가짜 gh 로 기존 절만 나오는지, 훅 뒤 보드 파일의 내용이 같은지 본다 |
| REQ5, REQ6, REQ7, REQ8 | `core/feature-link.ts` | 파일 목록과 본문만 넣는 표 테스트. 설계 PR, 계획을 지운 구현 PR, 커밋을 합친 구현 PR(본문 줄 있음, 없음), 스펙과 설계를 함께 바꾼 PR, 계획만 더한 PR, 기술 설계 절만 바꾼 PR |
| REQ5, REQ7 | `board/board-follow.ts` | 임시 git 저장소와 원격을 만들고 원격에 머지 커밋을 더한 뒤 가짜 gh 로 목록을 준다. fetch 뒤 다음 틱 안의 연결, 두 번 붙이지 않기, 항목 생성 전 머지, 머지 순서, `held` 의 다시 판정과 한 번 알림, board-sync 가 맡는 PR(worker 브랜치, 마무리 중) 건너뛰기, gh 실패 때 커서 유지 |
| REQ9, REQ10 | board.ts 와 진입점 | `extensions/work-board/tests` 에 `--auto`, `--auto-extend`, `undo` 의 경우를 더한다. 반영 직후 되돌리기, 여러 명령 반영의 `before` 누적, 다음 틱 상태 맞추기 뒤 되돌리기, 관련 없는 줄 변경 뒤 되돌리기, 바뀐 단계 줄로 거절, 기록 없음 거절. board-sync 와 finish-pr 테스트에 표시가 붙는지, 되돌린 worker PR 이 다음 틱에 다시 반영되지 않는지, 반영 알림이 한 번 나가는지 더한다 |
| REQ11, REQ13 | `core/step-check.ts`, board.ts | 허용과 거절의 표 테스트(`gh api`, `gh pr merge`, 파이프, 리다이렉트, 명령 치환, 등록하지 않은 도구, 따옴표 안의 기호). 붙인 확인이 `show` 와 `list` 에 보이는지 |
| REQ12, REQ14 | `lib/step-checks.ts` | 가짜 시계, 가짜 배포 판정, 가짜 명령으로 배포 전 실행 없음, 첫 통과, 30분 재시도와 한 번 알림, 다시 붙이면 처음부터, 배포 뒤 할 일의 알림 제외, 미러 줄의 통과로 마무리 다시 띄우기, 미러 줄이 아닌 단계의 통과로 할 일을 끝내지 않기 |
| 전체 | 실제 저장소 | 각 PR 의 verify 에서 이 저장소의 실제 보드 사본으로 `orch board events`, `orch board follow --dry-run --since <사례 직전 커밋>` 을 돌려 오늘 사례(다른 세션의 설계 PR, 구현 PR)가 판정되는지 본다 |

테스트 명령과 작업 순서는 plan 이 정한다.

## PR 경계와 순서

스펙 DECISION1 대로 셋으로 나눈다. 앞 PR 이 머지된 뒤 다음 PR 의 plan 을 쓴다.

| PR | 바꾸는 자리 | 겹치는 자리 |
| --- | --- | --- |
| 1. 압축 뒤 미반영 사건 목록 | `lib/board-events.ts`, 훅, `orch board events`, 보드 안내의 해당 절 | 훅이 쓰는 `boardWorkerRows` 는 #793 이 고쳤다. 그 뒤 동작을 그대로 쓴다 |
| 2. 다른 세션 PR 연결과 되돌리기 | board.ts 의 `--auto`, `undo`, 새 칸. `core/feature-link.ts`, `board/board-follow.ts`, 연결 기록, 루프 보드 단계, board-sync 와 finish-pr 의 표시와 `auto-undone` 판단, 반영 알림, `orch board undo`, `ignore`, `follow`, 사건 함수의 연결 기록 읽기, `step-finish.md` 의 `기능:` 줄 | board-sync 의 머지 반영 구간은 #791(사람 차례 상태), #793(끊김 줄)이 오늘 고쳤다. 판정은 건드리지 않고 표시만 붙인다. `step text` 가 자동 진행 표시를 지우면 거절하는 #786 의 규칙은 되돌리기에 적용하지 않는다. 되돌리기는 반영 전 글로 돌리는 것이기 때문이다 |
| 3. 배포 뒤 확인 명령 | board.ts 의 `checks` 칸과 `step-check`, 보드 창 표시, `core/step-check.ts`, `lib/step-checks.ts`, 루프 단계, 배포 뒤 할 일의 제외와 `orch followup done` 공용 함수, `orch board check`, 사건 함수가 확인 붙은 단계를 배포 사건에서 빼기 | 사건 대기(`lib/wait-events.ts`)의 맡는 저장소 함수를 공용으로 뺀다 |

## 문서 변경

| 문서 | 바뀌는 점 | PR |
| --- | --- | --- |
| 보드 안내 | "압축 뒤 복원" 에 사건 절, "기능 항목" 에 다른 세션 PR 연결과 되돌리기, "단계 표시" 에 배포 뒤 확인 | 1, 2, 3 |
| `skills/orch/hooks/compact-board-context.ts` 머리 주석 | 압축 훅의 두 자식과 시간 예산. `hooks.md` 는 orch 이벤트 핸들러 문서라 두지 않는다 | 1 |
| `extensions/work-board/references/behavior.md` | `--auto`, `undo`, `step-check`, 새 칸 | 2, 3 |
| `skills/implementation/references/step-finish.md` | 계획을 지우는 구현 PR 은 본문에 `기능: docs/features/<기능>/` 한 줄을 둔다. 커밋을 합쳐 머지하는 저장소에서는 이 줄이 다른 세션 PR 연결의 유일한 근거다 | 2 |
| 기능 루프 안내 | 위 줄의 규칙을 링크만 한다 | 2 |
| gh 호출 예산 안내 | 새 자동 조회 둘(연결의 `gh pr list`, 확인 명령) | 2, 3 |
| `docs/data-schema.md` | 보드 칸 `createdAt`, `auto-undo`, `auto-undone`, `checks` 와 상태 파일 `state/board-follow.json`, `state/board-checks.json`, 머신 파일 `board-auto-notified.json` | 2, 3 |
| `docs/flow.md` | 운영 공백 표에 다른 세션이 머지한 기능 PR 이 보드 단계에 안 붙는 공백. 이벤트 표는 그대로 둔다 | 2 |

## 결정

| 결정 | 종류 | ADR 또는 필요 없음의 이유 | 현재 규칙의 원본 |
| --- | --- | --- | --- |
| 되돌리기 기록을 보드 항목 안에 둔다 | architecture | 필요 없음. 보드 쓰기의 잠금과 저장이 이미 board.ts 한 곳이고, 기록을 그 안에 두는 것은 기존 경계를 넓히지 않는다 | board.ts 의 `undo` 머리 주석 |
| 확인 실행 제한을 실행 자리에 둔다 | architecture | 필요 없음. 스펙 DECISION5, DECISION23 을 코드 자리로 옮긴 것이다 | `core/step-check.ts` |

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION27 | 되돌리기 기록의 자리 | 보드 항목의 `auto-undo` 칸. board.ts 가 반영과 같은 저장 안에서 쓴다 | 작성자 | 머지 반영이 board-sync 와 finish-pr 두 경로이고 반영 하나가 보드 명령 여러 번이다. 따로 둔 상태 파일은 보드 저장과 어긋날 수 있고, 두 경로가 따로 기록해야 한다 |
| DECISION28 | 반영 뒤 루프의 상태 맞추기 | 상태와 워크트리 칸만 바꾸는 루프 쓰기를 기록 시각에서 1시간 안에만 같은 반영에 더한다(`--auto-extend <종류>:<PR>`) | 작성자 | #791 의 사람 차례 규칙이 반영 다음 틱에 doing 을 wait 로 바꾼다. 더하지 않으면 스펙 DECISION20 에 따라 거의 모든 되돌리기가 거절된다. 대상 반영과 기간을 묶지 않으면 며칠 뒤의 상태 변경까지 기록에 들어간다(독립 검토) |
| DECISION29 | 다른 세션 PR 을 찾는 법 | 틱마다 기준 브랜치를 fetch 하고 새 머지 커밋을 로컬 git 으로 찾는다. 새 커밋이 있을 때만 `gh pr list` 한 번 | 작성자 | 커밋마다 바꾼 파일은 GitHub 조회로 얻으면 PR 마다 여러 번이다. 로컬 git 은 커밋을 합치지 않은 머지에서 같은 값을 준다. 커밋을 합친 머지는 스펙이 본문 줄로만 붙인다 |
| DECISION30 | 연결 대상 항목 | `feature` 칸이 그 폴더이고 `feature-repo` 가 이 저장소인 항목만 | 작성자 | 스펙의 "그 기능 폴더를 가리키는 항목" 이다. 다른 저장소의 기능 폴더는 그 저장소의 루프가 맡는다 |
| DECISION31 | 항목이 생긴 시각 | 새 `createdAt`, 없으면 가장 이른 worker 줄 시각, 없으면 루프가 처음 본 시각 | 작성자 | 지금 항목에 생성 시각이 없다. 옛 항목을 옛 머지로 끝내지 않는 쪽으로 늦은 값을 고른다 |
| DECISION32 | 확인 명령의 도구 목록 | 기존 `worker.readonly_tools` 를 쓴다 | 작성자 | 스펙의 "저장소가 등록한 읽기 전용 도구" 가 이 설정이다. 같은 기준의 두 목록을 만들지 않는다 |
| DECISION33 | 셸 없이 실행 | 낱말로 나눈 인자 목록으로 실행한다. 사건 대기의 `sh -c` 와 다르다 | 작성자 | 셸 연결을 거절해도 셸로 돌리면 해석 차이가 남는다. 셸 없이 돌리면 거절 규칙이 실행과 일치한다 |
| DECISION34 | 확인 정의의 자리 | 보드 항목의 `checks` 칸. 실행 상태는 상태 파일 | 작성자 | 단계 줄은 80자 규칙이 있어 명령과 기대 출력이 들어가지 않는다. 실행 상태는 틱마다 바뀌어 보드의 단계 시각을 흔들면 안 된다 |
| DECISION35 | 확인 재시도 간격 | 정의마다 60초에 한 번 | 작성자 | 공유 캐시의 표시 조회 TTL 과 같다. 30분 동안 최대 30번이다 |
| DECISION36 | `기능:` 줄 규칙의 원본 | `skills/implementation/references/step-finish.md`. 기능 루프 안내는 링크만 한다 | 작성자 | 계획을 지우는 일과 그 PR 본문을 implementation 이 맡는다. 다른 세션도 이 스킬로 구현 PR 을 만들어, orch 문서에 두면 그 세션이 읽지 않는다 |
| DECISION37 | 사건 절의 시간 예산 | 훅 6초 가운데 4초, 따로 띄운 자식 | 작성자 | 한 자식으로 묶으면 사건 조회가 늦을 때 기존 절까지 사라진다(REQ4) |
| DECISION38 | 되돌린 PR 의 재반영 막기 | 반영하는 모든 경로가 `auto-undone` 을 `merged-pr` 와 같이 "이미 반영한 PR" 로 보고, board.ts 가 마지막으로 거절한다 | 작성자 | 되돌리기는 `merged-pr` 를 반영 전으로 돌리므로, board-sync 와 finish-pr 이 그 칸만 보면 다음 틱에 다시 반영한다(독립 검토 차단 발견) |
| DECISION39 | 기록하지 않는 루프 쓰기 | PR 없는 worker 보고 반영, 마일스톤 배포 반영, 시각과 사건 대기 끝내기, 끊김 줄 고치기는 되돌리기 기록을 남기지 않는다. 사건 꼬리표의 머지 반영은 머지 반영으로 기록한다 | 작성자 | 스펙 DECISION21 의 대상이 머지 반영, 다른 세션 PR 연결, 확인 통과 셋이다. 나머지를 기록하면 "마지막 반영" 이 사람이 되돌리려던 머지 반영을 덮는다 |
| DECISION40 | 반영 알림을 만드는 곳 | 루프 보드 단계가 보드의 되돌리기 기록에서 만든다 | 작성자 | 반영하는 쪽이 넷이고 finish-pr 은 루프 밖에서 돈다. 기록에서 만들면 알림 형식이 하나이고, 쓴 뒤 죽어도 다음 틱에 알림이 나간다 |
| DECISION41 | 등록 도구의 인자와 gh 이름 | 첫 낱말의 이름이 `gh` 가 아니고 `worker.readonly_tools` 에 정확히 있으면 인자를 보지 않는다. 이름이 `gh` 이면 등록 여부와 관계없이 조회 하위 명령만 허용한다. 경로로 적은 실행 파일은 그 경로가 등록 목록에 있을 때만 받는다 | 작성자 | 스펙 DECISION5 의 범위다. 등록 기준(`orch config show worker.readonly_tools`)이 쓰기가 가능한 범용 도구를 등록하지 않게 한다. 등록한 `gh` 경로가 `gh api` 를 통과하지 않게 이름 판정을 등록 허용보다 먼저 한다(PR #804). 쓰기 하위 명령이 있는 도구를 등록하면 막지 못한다는 점은 보드 안내에 적는다 |
