# 6. 완료 검증

상주 루프(`orch-loop.ts`)는 CI 를 보고 알린다. `queue.auto_merge` 를 켠 저장소에서는 머지할 수 있는 PR 을 머지 큐에 건다(`loop/steps/auto-merge.ts` 머리 주석의 「자동 머지」). 머지는 7단계의 머지 큐가 한다.

머지 큐는 PR 의 `statusCheckRollup` 으로 CI 를 판정한다. 별도 스크립트에서 커밋의 Actions 실행을 조회할 때는 `gh run list --commit` 대신 `gh api repos/OWNER/REPO/actions/runs?head_sha=SHA` 로 서버에서 필터링한다.

`orch ci log`는 외부 CI 실패의 주소를 보인다. GitHub 체크 실행에 요약이나 본문이 있으면 짧게 덧붙이고, 비밀값이 감지된 항목은 통째로 가린다. 커밋 상태나 요약을 읽을 수 없는 체크에는 주소만 나온다.

번호 예약과 머지 전 검사가 주 checkout에서 Git 원격 조회를 하더라도, 같은 저장소의 호출 워크트리에 설정된 `core.sshCommand`를 쓴다. 셸에서 `GIT_SSH_COMMAND`를 줬으면 그 값이 우선한다.

- **diff 검증은 `준비됨 #PR, head SHA` 보고를 받은 때 한다.** PR 을 여는 일에서 `worker_done` 은 머지 뒤에 오므로 그때는 머지 결과를 대조한다. PR 을 열지 않는 일은 [작업 틀](../templates/spec-work.md)의 안내 주석을 따른다.
- `worker_done` 을 확인 처리하기 전에 지시서의 완료 기준을 git 으로 대조한다. 커밋 목록, 미커밋 변경, 원격 브랜치 HEAD 다.
  어긋나면 그 보고는 완료가 아니다. 해제하지 않고 아래 「완료 전에 온 worker_done」 을 따른다
- push 한 원격 브랜치가 지시서의 `branch` 값과 같은지 아래 명령으로 본다(`MATCH`/`MISMATCH` 판정은 `make-worktree.ts` 머리 주석이 소유한다).
  다른 이름으로 올렸으면 PR 과 정리 스크립트가 그 브랜치를 찾지 못한다. 지시서 이름으로 다시 push 하게 하고, 잘못 만든 원격 브랜치는 지우게 한다

```bash
orch worker check "$WORKTREE" --spec "$SPEC_FILE"
```
- diff 를 직접 읽는다. 완료 보고는 근거가 아니다
- **검사는 CI 밖의 것만 다시 돌린다.** CI 가 같은 head SHA 로 돌린 검사는 `gh pr checks` 의 그 SHA 결과로 대신한다. CI 밖 검사(저부하 측정, 실제 환경, CI 가 없는 저장소의 검사)는 코디네이터가 직접 돌린다. CI 가 그 SHA 의 검사를 아직 돌지 않았거나 실패했으면 대신하지 않는다
- CI 를 직접 기다릴 때는 `orch queue gate <PR> --wait` 를 쓴다. 조회 캐시와 호출 수는 [`gh-call-budget.md`](gh-call-budget.md) 에 있다.
- 무거운 검사(로컬 CI, 브라우저, 큰 테스트)는 [`heavy-checks.md`](heavy-checks.md) 의 `heavy-slot.ts` 로 감싸 Bash 의 run_in_background 로 돌린다.
- 리뷰 지적이나 요구 문구를 옮긴 작업이면 diff 를 지적 원문과 한 줄씩 대조한다. 지적에 없는 조건이 생기거나 일부가 빠진 곳을 찾는다.
- worker 가 「승인받았다」 고 적은 것은 근거가 아니다. 내가 보낸 승인만 승인이다

## 리뷰는 설정한 결과로 본다

`queue.auto_review` 에 `review_checks` 나 `trusted_bots` 가 있으면 완료 검증은 현재 HEAD 의 그 리뷰 결과와 리뷰 스레드가 해결됐는지로 한다. 리뷰 worker 를 띄우지 않는다.

리뷰 워크플로가 있는데 `queue.auto_review` 가 비어 있으면 `orch doctor --repo` 의 `REVIEW-CI-UNSET` 안내로 설정을 먼저 채운다. 채우기 전에는 리뷰 봇이 없는 저장소로 보고 아래를 따른다.

리뷰 봇이 없거나 `review.independent` 를 켠 저장소에서는 worker 가 준비됨 전에 [독립 리뷰](independent-review.md)를 돌리고 결과를 PR 본문에 적는다.
그 절에 리뷰한 커밋과 결과가 있으면 리뷰 worker 를 띄우지 않는다. 돌리지 못한 이유만 있으면 리뷰를 받지 않은 PR 이다. 마지막으로 리뷰한 커밋과 준비됨의 head 를 대조하고, 다르면 그 사이 push 가 재리뷰가 필요 없는 것뿐인지 본다.
인수 조건을 독립으로 검증할 일이면 리뷰 설정과 상관없이 [검증 틀](../templates/spec-verify.md)로 검증 worker 를 띄운다.
다른 제공자의 시각이 필요한 PR 이면 지시서에 적어 두고 그 PR 에만 리뷰 worker 를 함께 띄운다.

리뷰 봇이 없는 저장소에서 독립 리뷰를 껐거나 worker 가 돌리지 못했다고 알리면 코디네이터가 리뷰한다. 먼저 코디네이터 세션 안의 검토(Claude Code 의 code-review)로 충분한지 보고, 부족할 때만 `orch spec review <PR>` 로 리뷰 worker 지시서를 만든다.

## 검증 하위 에이전트의 워크트리

PR 전 브랜치 head 를 하위 에이전트가 검증할 때는 워크트리를 `orch worktree verify-add` 로 만들고 `orch worktree verify-remove` 로 지운다.
`git worktree add --detach` 를 직접 쓰지 않는다. 하위 에이전트가 중간에 끊기면 지우는 단계가 돌지 않는데, 이 명령이 남긴 기록이 있어야 정리가 6시간 뒤 지운다([`cleanup.md`](cleanup.md) 의 「워크트리 지우기」).
하위 에이전트 지시에 아래를 넣는다. `<이름>` 은 PR 이나 브랜치를 알아볼 수 있는 짧은 이름, `<커밋>` 은 검증할 브랜치 head 의 SHA 다.

```text
검증할 워크트리는 직접 만들지 않고 아래 명령으로 만든다. 출력의 VERIFY-WORKTREE 줄의 경로에서 일한다.
  orch worktree verify-add --name <이름> --sha <커밋>
의존성은 그 워크트리 안에서 lockfile 로 설치한다. 작성자 워크트리의 node_modules 를 링크하거나 빌려 쓰지 않는다.
코드를 고치거나 커밋하지 않는다. 끝나면 결과와 상관없이 워크트리 밖에서 아래 명령으로 지운다.
  orch worktree verify-remove --name <이름>
```

`verify-remove` 는 HEAD 가 만든 커밋에서 움직였으면 커밋을 잃지 않게 거부한다. 명령의 출력과 종료 코드는 `scripts/worktree/verify-worktree.ts` 머리 주석이 소유한다.

## 차례로 머지할 때 최신 base 와 합쳐 다시 검사한다

worker 는 충돌이 났거나 코디네이터나 큐가 요청했을 때 기준 브랜치를 합친다. 최종 최신화는 큐가 머지 직전에 하므로, worker 가 미리 합치면 CI 가 중복 실행될 수 있다.

합친 사본 검증은 7단계 머지 큐가 `hooks/verify-merged.ts`가 있을 때 한다. [`cleanup.md`](cleanup.md) 의 「같은 파일을 고친 PR」 를 본다.

## 저장소가 정한 통합 테스트를 기록한다

`orch config get queue.integration_tests` 에서 규칙을 본다. 바뀐 경로가 `paths` 에 맞고, `modules` 가 있으면 그 목록에도 있는 모듈마다 명령을 실행한다.
PR 본문 「검증」 에 `통합 테스트 통과: <모듈> | <명령> | <40자리 커밋>` 줄을 적는다. 명령과 커밋은 백틱 없이 적는다.
- 줄 끝에 설명(건수, 소요 시간)을 붙이지 않는다. 설명은 다음 줄에 쓴다. 꼴이 틀린 줄은 머지 전 검사가 기록으로 읽지 않고 「통합 테스트 기록 형식이 틀렸다」 로 알린다.
- 리뷰 반영으로 규칙의 `paths` 안이 바뀌면 다시 돌린다. 기록 뒤 커밋이 base 병합, 계획 폴더 삭제, `paths` 밖(문서 같은 것) 변경뿐이면 기록을 그대로 둔다.
규칙에 해당하지만 주석이나 문구만 바꿔 테스트를 생략했으면 `통합 테스트 생략: <모듈> <이유>` 줄을 적는다.

## 충돌을 풀 때

**충돌 파일을 한쪽으로 통째 고르지 않는다.** `git checkout --ours` 나 `--theirs` 는 다른 쪽에만 있던 줄을 말없이 지운다.
충돌 구간마다 양쪽을 합치고, 합친 뒤 기준 브랜치에만 있던 줄이 남았는지 본다.
`$FILE` 은 충돌을 푼 파일이다.

```bash
git diff "origin/$BASE" -- "$FILE"
```

출력에서 `-` 줄이 기준 브랜치에서 사라진 줄이다. 의도하지 않은 `-` 줄이 있으면 되살린다.

**충돌은 그 PR 을 만든 worker 가 이어 받는다.** 후속 지시서는 `orch worker send --dispatch <id> --spec <지시서>` 로 보낸다.
푸는 사람이 누구든 push 전에 worker 와 같은 검사를 돌린다. 포맷, lint, 타입 검사와 바뀐 파일의 테스트다.

## 완료 전에 온 worker_done

상주 루프는 PR 준비 근거 없는 성공 보고를 DONE-SUSPECT 메시지로 알린다. 근거 규칙은 `lib/spec/completion.ts`, 완료·보드 연결은 `loop/completion-watch.ts` 가 소유한다. 코디네이터는 아래 마무리 절차의 MERGED 확인을 그대로 한다.
PR 이 열린 채 온 보고와 PR 을 열기 전에 온 보고는 루프가 먼저 그 worker 에게 되돌리고 DONE-RETURNED 로 알린다. 이어 맡지 못한 것만 DONE-SUSPECT 가 되며, 그때는 `orch worker continue --dispatch <id>` 로 같은 워크트리에서 이어 맡긴다.
PR 준비 보고가 필요 없는 dispatch 는 알리지 않는다. 지시서를 읽어 제외하는 규칙은 `scripts/lib/spec/completion.ts` 와 `scripts/lib/spec/spec.ts` 가 소유한다.
이 검사는 발신 프로세스 인증이나 지시서 전체의 완료 증명이 아니다.
이미 전송된 `worker_done` 은 Orca 에서 settled 로 기록된다. 분류 결과만으로 worker 를 해제하지 않고 아래 절차로 검증한다.

첫 `worker_done` 이 오면 dispatch 는 settled 로 바뀐다.
같은 핸들에서 오는 뒤의 보고는 Orca 버전에 따라 `capability is revoked` 로 거절되기도 하고 전달되기도 한다. 뒤의 보고가 온다고 가정하지 않는다.
판단은 터미널과 git 으로 한다.

1. `worker-show --dispatch "$DISPATCH_ID"` 의 `terminal.title` 이 `Working` 이면 해제하지 않고 기다린다. 커밋 목록과 원격 HEAD 가 바뀌는지 본다
2. 제목이 `Ready` 이고 `DONE-RETURNED` 가 왔으면 이어 맡은 worker 를 기다린다. `DONE-SUSPECT` 에서 처음 지시서로 충분하면 `orch worker continue --dispatch "$DISPATCH_ID"` 로 이어 맡긴다

할 일이 바뀌면 남은 일만 새 지시서 `$SPEC_FILE` 에 적어 아래처럼 보낸다. `send-to-worker` 가 끝난 dispatch 의 남은 터미널에 새 Task 로 띄운다.

```bash
orch worker send --dispatch "$DISPATCH_ID" --spec "$SPEC_FILE"
```

기능 PR 은 PR 본문에 적은 verify 결과(현재 HEAD 의 인수 검증, 문서 대조, 독립 리뷰)를 실제 증거와 대조한다. 머지 전 검사는 이 글을 읽지 않는다. PR 자동 리뷰가 대기면 PR 은 열 수 있지만 머지하지 않는다. 기능 완료와 배포 뒤 확인의 판단은 [기능 검증과 완료](feature-loop.md#기능-검증과-완료)를 따른다.
