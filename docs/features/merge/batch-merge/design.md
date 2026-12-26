# 여러 PR 을 한 번의 CI 로 머지하기 기술 설계

[스펙](spec.md)의 설계다. 코드 경로는 `skills/orch/scripts/` 기준이다.

**묶음 PR 하나를 기존 머지 큐의 차례 PR 하나로 다룬다.** 묶음에 든 원래 PR(**구성 PR**)을 임시 브랜치에 합쳐 PR(**묶음 PR**)을 하나 열고, 그 CI 만 기다렸다가 머지한다. 구성 PR 의 커밋이 기본 브랜치에 들어가므로 GitHub 가 구성 PR 도 머지됨으로 바꾼다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | `orch queue merge --batch <PR>...` 이 앞에서부터 네 개까지 묶는다 |
| REQ2 | 구성 PR 마다 머지 조건을 맡길 때, 합치기 전, 머지 직전에 묻는다. 체크는 실패만 막고, 없거나 건너뛰었거나 도는 중이면 넘긴다 |
| REQ3 | `queue.batch` 의 위험 경로와 PR 의 바뀐 파일을 대조한다. 경로 없이 켜면 설정 오류다 |
| REQ4 | [CI 가 실패할 때](#ci-가-실패할-때) |
| REQ5 | 구성 PR 마다 `--no-ff` 머지 커밋을 만들고, 묶음 PR 도 머지 커밋으로 머지한다 |
| REQ6 | [묶음을 기다리는 Draft](#묶음을-기다리는-draft) |
| REQ7 | 맡길 때는 명령 출력으로, 그 뒤에는 큐가 뺀 PR 의 기존 알림(`QUEUE-DROPPED`)으로 알린다. 큐가 꺼져 보내지 못한 이유는 상주 루프가 같은 알림으로 보낸다 |
| REQ8 | 설정이 없으면 `--batch` 를 거절한다. 상주 루프는 부르지 않는다 |

## 책임과 경계

| 맡는 곳 | 맡는 일 |
| --- | --- |
| `core/batch.ts`(새로) | 묶을 PR 고르기, 다음에 검사할 묶음, 원인 판단. 순수 함수다 |
| `lib/queue/batch-store.ts`(새로) | 묶음 기록과 그 잠금. 칸과 뜻은 `core/batches.schema.ts` 가 갖는다 |
| `lib/queue/batch-state.ts`(새로) | 기록 하나만 보고 정하는 판정. 주인이 살아 있는지, 이어 갈 일이 남았는지, 끝난 기록인지 |
| `lib/queue/batch-guard.ts`(새로) | 묶음에 든 HEAD 를 상주 루프가 건드리지 않게 하고, 수정 요청을 받은 PR 을 묶음에서 빼기 |
| `lib/queue/batch-rules.ts`(새로) | 저장소가 머지 커밋을 막거나 사람의 승인을 요구하는지 읽기 |
| `queue/steps/batch*.ts`(새로) | 임시 브랜치 만들기, 실패 처리, 머지와 뒤처리, 꺼진 묶음 이어 가기 |
| `loop/steps/batch-notices.ts`(새로) | 꺼진 묶음과 큐가 보내지 못한 이유를 한 번씩 알리고, 끝난 기록을 지우기 |
| `core/merge-readiness.ts` | 구성 PR 과 묶음 PR 에 물을 조건의 범위 |

겹침 판정(`core/overlap.ts`), 최신화, 큐 잠금, PR 실행권, 도는 큐에 PR 넘기기, PR 마다 도는 마무리(`finish-pr.ts`)는 그대로 쓴다.

묶음 PR 에는 CI, 충돌, 합친 사본 검사(`verify-merged`)만 묻고, 나머지 조건은 구성 PR 에서 본다. 합친 사본 검사가 실패하면 CI 실패처럼 묶음을 나눈다. 이벤트와 큐 끝의 `after-queue` 에도 구성 PR 번호만 쓴다. 차례 기록에는 묶음 전용 단계를 두어, 다시 검사하느라 길어져도 `QUEUE-STUCK` 을 내지 않는다.

`--batch` 는 worker 워크트리에서 거절한다.

## 인터페이스와 데이터

### 맡길 때 거절하는 PR

- 다른 구성 PR 과 겹치거나, 마이그레이션이나 위험 경로를 고쳤다.
- 머지 조건에 걸렸다. Draft 에서 끝나지 않은 리뷰와 실패한 체크도 여기 든다.
- CI 를 이미 통과했고 최신화도 필요 없다. Draft 의 건너뛴 체크는 통과로 세지 않는다.
- 수정 요청이 끝나지 않았다(`fix-drafts.json` 에 기록이 있다).
- 기준 브랜치가 기본 브랜치가 아니거나 fork 의 PR 이다. fork 코드를 저장소 브랜치에 올리면 CI 의 비밀값을 읽을 수 있다.

저장소가 머지 커밋을 막거나 사람의 승인을 요구하면 시작하지 않는다. 규칙을 읽지 못해도 같다. 브랜치를 보호한 저장소에서는 그 설정을 읽을 관리자 권한이 필요하다. 머지 방식이 squash 나 rebase 인 저장소도 묶음 PR 만은 머지 커밋으로 머지한다.

### 묶음 기록

`store/merge/batches/<묶음 id>.json` 하나가 한 번 맡긴 PR 전체를 맡는다. 구성 PR 의 HEAD 와 Draft 여부, 남은 검사 순서, 뺀 PR 의 이유와 알림 여부, PR 마다 넘길 마무리 인자, `before-merge` 를 마친 HEAD, `after-merge` 의 시작과 끝, 브랜치 정리 여부, 닫아야 할 옛 묶음 PR 과 지금 묶음의 단계를 적는다.

| 단계 | 적는 때 | 큐가 꺼졌을 때 이어 가는 자리 |
| --- | --- | --- |
| 기다림 | 맡김을 받은 때 | 조건부터 다시 본다 |
| 검사 중 | 임시 브랜치를 push 하기 전 | 적어 둔 커밋의 묶음 PR 이 열려 있으면 그 CI 를 기다리고, 아니면 다시 만든다 |
| 머지 요청 | 묶음 PR 의 머지를 부르기 전 | 머지됐으면 뒤처리로, 열려 있으면 검사 중으로 간다 |
| 머지됨 | 머지를 확인한 때 | 남은 뒤처리를 한다. 검사할 PR 이 남았으면 기다림으로 돌아간다 |

기다림과 검사 중은 코디네이터가 `orch queue merge --batch-resume <묶음 id>` 로 이어서 한다. 상주 루프는 주인 프로세스가 죽은 기록을 보면 그 명령을 `BATCH-LOST` 로 한 번 알린다. 받는 쪽은 묶음을 맡긴 Run 이고, 등록이 풀렸으면 주 Run 이다. 이어받은 큐도 꺼지면 다시 한 번 알린다.

`--batch-resume` 은 PR 을 받지 않고 기록에서 읽는다. 주인이 살아 있거나, 기록이 없거나 깨졌거나, 이어 갈 일이 없는 묶음은 이유를 알리고 2 로 끝난다. 머지 요청이나 머지됨에서 꺼진 묶음도 받는다. 뒤처리를 먼저 마치고 남은 PR 을 이어서 검사한다. 묶기를 끈 저장소에서는 위험 경로를 알 수 없어 `--batch` 처럼 거절한다.

머지 요청과 머지됨은 다음에 도는 아무 머지 큐나 마저 한다. 앞 큐의 `after-queue` 를 이어받기(`queue/steps/pending.ts`) 전에 하고, 묶음 PR 이 머지됐는지로 판단한다.

PR 마다 띄운 마무리는 머지를 180분까지만 기다린다. 묶음을 바꿀 때마다 그 기한을 다시 재게 하고, 이어받은 쪽은 마무리가 돌지 않으면 기록의 인자로 다시 띄운다.

### 묶음을 기다리는 Draft

조건 표의 `draft` 는 묶음 기록에 있고 HEAD 가 같은 PR 만 넘긴다. 자동 머지와 직접 머지에서는 지금처럼 막는다.

`orch worker send --fix-pr` 는 PR 을 먼저 묶음에서 빼고, 이미 Draft 인 PR 에도 "원래 Draft" 라는 표시와 함께 기록을 남긴다. 고치는 중에 다시 묶이지 않게 한다. 준비됨 보고가 오면 HEAD 가 같아도 기록을 지우고 Draft 는 그대로 둔다. 머지 요청 단계면 요청을 거절한다.

묶기를 켠 저장소의 Draft 에 체크가 없거나, 필수 체크가 빠졌거나 건너뛰었으면, 머지 전 검사는 `HOLD` 로 알려 worker 가 준비됨을 보고할 수 있게 한다.

## 실패와 일관성

### 구성 PR 이나 기준 브랜치가 바뀔 때

| 묶은 뒤 생긴 일 | 처리 |
| --- | --- |
| 새 커밋, 닫힘, 혼자 머지됨, 기준 브랜치 변경, 자체 CI 실패, 검증 실패, 새 리뷰 지적, 수정 요청, Ready 에서 Draft 로 바뀜 | 그 PR 을 빼고 다시 묶는다. 앞 CI 결과는 쓰지 않는다 |
| 합치거나 최신화할 때 충돌 | 지금 기본 브랜치에서 다시 합치고, 충돌한 PR 만 뺀다 |
| 기본 브랜치에 변경이 들어옴 | 묶음 PR 에 지금 큐의 최신화 규칙을 적용한다 |

쓰지 않을 묶음 PR 은 CI 를 취소하고 닫은 뒤 임시 브랜치를 지운다. 상주 루프는 기록에 있는 HEAD 를 최신화하거나 스스로 머지 큐에 걸지 않는다. 큐가 꺼졌거나 묶음에서 빠진 뒤에도 같다. 기록은 뒤처리, 알림, 옛 묶음 PR 정리가 끝나고, 거기 적힌 PR 이 모두 닫히거나 HEAD 가 바뀐 뒤 지운다. 머지 큐가 묶음을 마치거나 이어받을 때 지우고, 그 뒤에 조건이 채워진 기록은 상주 루프가 지운다. 상주 루프는 이미 읽은 열린 PR 목록으로만 판단한다.

### CI 가 실패할 때

1. 실행이 끝나기를 기다려 실패한 잡만 한 번 다시 돌리고, 새 시도의 결과를 읽는다. 다시 돌릴 수 없는 외부 체크면 바로 2 로 간다.
2. 같은 체크가 묶음의 기준 커밋에서도 실패했으면 묶기를 멈추고 기본 브랜치가 깨졌다고 알린다.
3. 앞 절반을 검사한다. 통과하면 바로 머지하고, 실패하면 다시 반으로 나눈다.
4. 뒤 절반은 그때의 기본 브랜치 위에서 검사한다.

혼자 남아 실패한 PR 은 뺀다. **기본 브랜치가 정상이라는 증거가 있을 때만 그 PR 때문이라고 적는다.** 증거는 기준 커밋에서 같은 체크가 성공한 기록, 그 위에 만든 다른 묶음의 통과, 내용이 같은 묶음의 통과다. 건너뛴 체크는 증거가 아니다.

증거 없이 PR 두 개가 혼자서도 실패하면 멈추고, 기본 브랜치가 깨졌을 수 있다고 알린다. CI 때문에 빠진 이유는 증거를 기다려 묶음이 끝날 때 보내고, 다른 이유는 바로 보낸다. 큐가 꺼지면 상주 루프가 기록을 보고 `QUEUE-DROPPED` 로 한 번 보낸다.

따로는 통과하는데 함께면 실패하는 두 PR 은 앞 PR 이 먼저 머지되고 뒤 PR 이 빠진다. 이유에 앞 PR 번호를 함께 적는다.

### 머지 직전과 직후

1. `before-merge` 를 구성 PR 마다 낸다. 입력에 묶음 PR 의 HEAD 를 더한다. 거부하거나 기준 브랜치 합치기를 요청하면 그 PR 을 뺀다. 합치기를 요청하는 훅은 이 값을 보게 고친 뒤 묶기를 켠다.
2. 구성 PR 의 상태, HEAD, 기준 브랜치, Draft, 머지 조건을 캐시 없이 다시 읽는다.
3. 묶음 기록과 구성 PR 의 독립 검증 기록을 정한 순서로 잠근다. 2 에서 쓴 기록과 다르면 2 로 돌아간다.
4. 검사한 커밋을 지정해 묶음 PR 을 머지한다. 검증 기록마다 앞에 시도를, 뒤에 결과를 적고 잠금을 푼다.
5. 구성 PR 이 머지됨이 되면 PR 마다 `after-merge` 와 원격 브랜치 정리를 한다.
6. 임시 브랜치를 지운다.

머지됨이 되기 전에 브랜치를 지우면 그 PR 은 머지되지 않고 닫힌다. 10분이 지나도 열려 있으면 `BATCH-OPEN <PR>` 과 할 일을 코디네이터에게 알리고 브랜치를 남긴다. 커밋은 이미 들어갔으므로 다시 묶지 않는다. 다음 큐는 한 번씩만 확인하고, PR 이 머지되거나 닫히면 끝낸다.

### GitHub 에서 확인한 동작

2026-12-26 에 비공개 저장소에서 Draft PR 둘과 Ready PR 하나를 임시 브랜치에 `--no-ff` 로 합치고, 그 브랜치의 PR 을 머지 커밋으로 머지했다.

- **Draft 인 구성 PR 도 머지됨이 된다.** 15초 뒤 읽었을 때 셋 모두 머지됨이었다. Draft 였던 둘은 `draft` 값이 참인 채로 남았다. 그래서 머지됐는지는 `draft` 가 아니라 상태로 본다.
- **구성 PR 의 머지 커밋은 임시 브랜치에서 그 PR 을 합친 커밋이다.** `merge_commit_sha` 가 묶음 PR 의 머지 커밋이 아니었다. PR 하나를 되돌릴 때 이 커밋을 쓴다.

머지됨으로 바뀌지 않는 PR 이 있으면 `BATCH-OPEN` 으로 알린다.

### 확인하지 못한 가정

| 가정 | 지금까지의 근거 | 어긋나면 |
| --- | --- | --- |
| 묶음 PR 하나에 전체 CI 가 한 번만 돈다 | 없음. 브랜치 push 에도 CI 를 거는 저장소는 두 번 돈다 | 그 저장소의 CI 조건에서 `orch/batch/` 브랜치를 뺀다 |

## 검증 전략

고르기, 나누는 순서, 원인 판단은 순수 함수 테스트로, 임시 브랜치와 충돌은 임시 git 저장소로, 단계마다 꺼졌다 이어지는 것은 가짜 GitHub 응답으로 확인한다.

GitHub 가 구성 PR 을 머지됨으로 바꾸는 동작은 가짜 응답으로 확인할 수 없어, PR 3 을 시작하기 전에 비공개 저장소에서 확인했다([결과](#github-에서-확인한-동작)).

확인할 예외:

- REQ1: 다섯째부터는 앞 묶음이 끝난 뒤 검사한다. 새 묶음을 시작할 때 하나뿐이면 묶지 않고 알린다.
- REQ1: 라벨로 필수 체크가 늘어나는 저장소에서는 구성 PR 의 라벨을 모두 묶음 PR 에 붙인다.
- REQ2: 둘을 묶은 뒤 하나가 빠지면 남은 하나를 다시 검사한다.
- REQ2: 구성 PR 에는 앞 독립 검증을 이어 쓰는 설정을 적용하지 않는다.
- REQ2: 이어 갈 때 구성 PR 과 묶음 PR 의 HEAD 가 모두 같으면 `before-merge` 를 두 번 내지 않는다.
- REQ3: 옮기거나 지운 파일은 옛 경로도 위험 경로와 대조한다.
- REQ4: 앞 절반을 머지한 직후 큐가 꺼져도 뒤 절반을 잃지 않는다.
- REQ5: squash 저장소에서도 `git revert -m 1` 로 PR 하나만 되돌린다.
- REQ6: `queue.block_skipped_required` 를 켠 저장소에서도 CI 를 건너뛴 Draft 를 묶는다. 묶음 PR 의 건너뛴 체크는 지금 규칙대로 막는다.
- REQ6: 리뷰가 CI 잡이고 Draft 에서 돌지 않는 저장소는 리뷰 없음으로 거절한다.
- REQ6: 루프는 임시 브랜치의 PR 에 봇 리뷰, 보드 연결, 멈춤 알림, 최신화, 충돌 알림을 하지 않는다.
- REQ2: `after-merge` 도중 꺼진 PR 은 다시 돌리지 않는다. 한 번 알린 뒤 끝난 것으로 적고 브랜치 정리로 넘어간다.
- REQ7: 이어 가도 빠진 이유를 두 번 보내지 않는다.
- REQ8: 설정을 끄면 도는 묶음은 끝까지 하고 새 묶음은 받지 않는다.

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 기본 브랜치에 넣는 방법 | 바로 push 하지 않고 묶음 PR 을 머지한다 | 작성자 | 브랜치 보호의 필수 체크가 그대로 걸린다 |
| DECISION2 | 묶음을 기다리는 표시 | GitHub 라벨이 아니라 묶음 기록에 둔다 | 작성자 | 라벨은 worker 도 붙일 수 있고 HEAD 를 적을 수 없다 |
| DECISION3 | HEAD 가 바뀐 구성 PR | 기준 브랜치만 합친 것이어도 뺀다 | 작성자 | 확인한 커밋만 머지한다 |
| DECISION4 | 이어 가는 쪽 | 머지 전은 코디네이터가, 머지 뒤는 다음 큐가 이어서 한다 | 작성자 | 스펙 DECISION7. 뒤처리는 새 머지를 시작하지 않는다 |

## PR 나눔

| 번호 | 이름 | 맡는 요구사항 | 앞 PR |
| --- | --- | --- | --- |
| 1 | 묶을 수 있는지 보여 주기 | REQ3, REQ7, REQ8 | - |
| 2 | 묶음에 든 PR 지키기 | REQ6 | 1 |
| 3 | 통과한 묶음 머지하기 | REQ1, REQ2, REQ5 | 1, 2 |
| 4 | 실패한 묶음 나누기 | REQ4 | 3 |
| 5 | 꺼진 묶음 이어 가기 | REQ2, REQ7 | 3 |

- **PR 1 뒤**: `orch queue batch-check <PR>...` 이 거절 이유를 보여 준다.
- **PR 3 뒤**: 묶어서 머지할 수 있다. CI 가 실패하면 나누지 않고 모두 원래 상태로 남긴다. 머지 요청 뒤의 이어받기도 이 PR 에 넣는다.
- **함께 맡길 PR**: 1 뒤에 2 와 3, 3 뒤에 4 와 5. 수정 중인 PR 이 머지되지 않게 2 를 3 보다 먼저 머지한다.

고칠 파일:

- PR 1
  - `core/batch.ts`, `core/batches.schema.ts`, `lib/queue/batch-store.ts`, `lib/queue/batch-rules.ts`, `lib/state-folders.ts`, `docs/data-schema.md`
  - `core/config-keys.ts`, `core/queue-settings.ts`, `core/merge-readiness.ts`, `lib/pr/merge-readiness.ts`
  - `queue/batch-check.ts`, `lib/commands.ts`, `lib/help/queue.ts`, `lib/github/gh-port.ts`
- PR 2
  - `lib/queue/batch-guard.ts`, `lib/board/fix-hold.ts`, `lib/board/fix-drafts.schema.ts`, [Draft 보류 설계](../merge-hold-draft/design.md)
  - `loop/steps/` 의 `prs.ts`, `refresh.ts`, `auto-merge.ts`, `bot-prs.ts`, 그리고 `lib/pr/conflicts.ts`, `queue/gate.ts`
- PR 3
  - `queue/merge_queue.ts`, `queue/merge-with-finish.ts`, `core/queue-options.ts`, `lib/queue/queue-turn.ts`, `lib/queue/batch-entry.ts`, `lib/queue/finish-launch.ts`
  - `queue/steps/` 의 `options.ts`, `select.ts`, `merge.ts`, `pending.ts`, `verify.ts`, `batch.ts`, `batch-pick.ts`, `batch-make.ts`, `batch-record.ts`, `batch-tell.ts`, `batch-after.ts`, `batch-clean.ts`, `batch-failure.ts`, `batch-resume.ts`
  - `lib/coordinator/events.ts`, `lib/help/queue.ts`, `lib/help/notices.ts`, [머지 큐 흐름](../merge-readiness/flow.md), orch 스킬 문서
- PR 4: `core/batch-split.ts`, `queue/steps/batch-failure.ts`, `queue/steps/checks.ts`
- PR 5
  - `queue/merge_queue.ts`, `lib/queue/batch-state.ts`, `queue/steps/` 의 `batch-resume.ts`, `batch.ts`, `batch-after.ts`
  - `loop/steps/batch-notices.ts`, `loop/orch-loop.ts`, `lib/help/notices.ts`, `lib/help/queue.ts`, [머지 큐 흐름](../merge-readiness/flow.md)

함께 맡기는 PR 끼리는 되도록 같은 파일을 고치지 않게, PR 1 이 묶음 기록의 모든 칸과 GitHub 호출을, PR 3 이 PR 4 와 5 가 채울 파일과 `--batch-resume` 옵션을 만들어 둔다. `queue/steps/batch.ts` 는 PR 4 와 5 가 모두 고친다. PR 4 는 실패 처리를, PR 5 는 이어 가기를 시작하는 부분을 맡는다.
