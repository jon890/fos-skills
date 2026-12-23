# Draft PR로 머지 보류 기술 설계

[스펙](spec.md)의 요구사항을 orch 의 머지 판단, 루프, 지시서, 수정 요청 경로에 배치한다.
코드 경로는 `skills/orch/scripts/` 기준이다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | 조건 표(`core/merge-readiness.ts`)의 `draft` 조건을 `merge` 단계로 옮긴다. 머지 전 검사는 `HOLD` 줄을 내고 통과하고, 머지 큐와 루프는 지금처럼 멈춘다 |
| REQ2 | 지시서, PR 본문, 보드의 `머지 보류:` 판독기와 조건 셋(`hold-spec`, `hold-body`, `hold-board`)을 지운다. 수정 요청의 보드 자동 보류는 Draft 전환으로 바꾼다 |
| REQ3 | 루프의 CI 감시와 봇 리뷰 요청이 Draft PR 도 대상으로 삼는다. Draft 에서 끝나지 않은 리뷰는 머지 전 검사가 보류로 알린다. CI 워크플로는 바꾸지 않는다 |
| REQ4 | 지시서 프론트매터에 `merge.draft`(보류 이유), `merge.ready_when`(풀 조건), 허락 `pr-ready` 를 더한다. 셋이 모두 있는 worker 만 Ready 로 바꾼다 |
| REQ5 | 루프 최신화(`loop/steps/refresh.ts`)는 이미 Draft 를 건너뛴다. 옛 판독기를 지울 때 본문 보류 줄 확인만 지운다 |
| REQ6 | 옛 판독기를 지우는 PR 을 머지하기 전에 fos-assistant 에 요청을 보내고, 계속 보류할 PR 의 Draft 전환을 확인한다 |
| REQ7 | `queue.hold_check` 를 읽지 않는 폐기 키로 바꾸고, 남아 있으면 `orch doctor` 가 지우라고 알린다 |

## 지금 구조

보류는 세 자리에서 읽고, Draft 는 조건 표의 `ready` 단계 조건이다.

| 자리 | 지금 하는 일 |
| --- | --- |
| `core/auto-merge.ts` | `HOLD_LINE`, `specHold`, `prHold`, `BOARD_HOLD`, `boardHold`, `FIX_HOLD` 로 줄을 읽는다 |
| `core/merge-readiness.ts` | `draft`(ready 단계), `hold-spec`, `hold-board`, `hold-body`(merge 단계) 조건 |
| `lib/pr/merge-readiness.ts` | `holdBody`, `specHold` 값을 읽는다. `specHold` 는 `lib/pr/spec-targets.ts` 로 지시서를 찾는다 |
| `loop/steps/auto-merge.ts` | 본문과 지시서 보류를 미리 읽어 `known` 으로 넘긴다 |
| `loop/steps/ci.ts` | Draft PR 은 감시하지 않는다. `queue.hold_check` 실패를 본문 보류 줄과 대조해 알림에서 뺀다(`failuresForNotice`, `holdOnly`) |
| `loop/steps/review-request.ts`, `lib/review/review-request.ts`, `lib/github/review-pages.ts` | Draft PR 은 시각만 적는다. 요청 함수도 Ready 가 아니면 건너뛴다(`review-pages.ts` 의 `ready`) |
| `loop/steps/pr-rows.ts`, `loop/steps/movement.ts` | PR 표는 Draft 를 `draft` 종류 이유로 표시한다. 움직임 확인은 Draft PR 을 머지 대기로 세지 않는다 |
| `loop/steps/refresh.ts` | Draft 를 건너뛰고, 본문 보류 줄이 있으면 `REFRESH-WAIT` 을 낸다 |
| `lib/board/fix-hold.ts` | `orch worker send --fix-pr` 가 보드에 `머지 보류: 수정 요청 ...` 줄을 걸고, `orch worker report --ready` 가 새 head 에서 그 줄을 끝낸다 |
| `lib/spec/spec-frontmatter.ts`, `lib/spec/spec.ts` | 프론트매터 `merge.hold` 와 옛 형식 `머지 보류:` 줄을 읽는다 |
| `spec/spec-lint.ts`, `spec/spec-migrate.ts` | 머지 조건 문장에 보류 줄이 없으면 경고하고, 옛 줄을 `merge.hold` 로 옮긴다 |
| `doctor/orch-doctor.ts`, `lib/commands.ts` | `gh pr create --draft` 를 은퇴 문구로 잡고 "PR 은 처음부터 Ready 로 연다" 고 안내한다 |

## 책임과 경계

경계는 [머지 판단 기술 설계](../merge-readiness/technical-design.md)를 그대로 쓴다. 조건의 뜻은 `core/merge-readiness.ts` 조건 표 하나가 갖고, 호출부는 범위만 고른다.
Draft 여부의 원본은 GitHub PR 의 `isDraft` 하나다. orch 는 보류 이유를 따로 저장하지 않는다. 수정 요청이 만든 Draft 만 누가 풀지 알아야 하므로 그 기록만 orch 상태 파일에 둔다.
아래 표의 PR 칸은 PR 나눔의 번호다.

| 모듈 | 바꾸는 것 | PR |
| --- | --- | --- |
| `core/merge-readiness.ts` | `draft` 조건의 단계를 `merge` 로 바꾼다. 조건과 이유의 종류는 `draft` 로 둔다. Draft 이면 `review` 조건의 리뷰 미완료 이유도 `merge` 단계로 낸다 | 1 |
| `queue/steps/gate.ts` | `holdWith` 가 `draft` 종류도 `GATE-HOLD` 로 낸다 | 1 |
| `queue/gate.ts`, `queue/merge_queue.ts` | 머리 주석의 Draft 와 보류 설명을 새 출력에 맞춘다 | 1, 4 |
| `loop/steps/ci.ts` | Draft PR 도 감시한다 | 1 |
| `loop/steps/review-request.ts` | Draft 분기를 지워 Ready PR 과 같은 순서(필수 CI 가 끝나면 요청)로 요청한다 | 1 |
| `lib/github/review-pages.ts`, `lib/review/review-request.ts` | 요청 가능 판정을 "열린 PR 이고 HEAD 가 같다" 로 넓힌다. Draft 여부는 보지 않는다 | 1 |
| `loop/steps/pr-rows.ts` | "CI 감시가 Draft 를 판정하지 않는다" 를 전제한 주석과 분기를 고친다 | 1 |
| `loop/steps/movement.ts` | 지금 HEAD 로 CI 를 통과한 Draft PR 도 머지 대기로 센다 | 1 |
| `lib/guard/guard.ts` | 핸들러 가드가 막는 명령에 `gh pr ready` 를 더한다 | 1 |
| `lib/board/fix-hold.ts` | 보드 줄 대신 Draft 전환과 상태 파일 기록으로 바꾼다(아래 "수정 요청의 Draft"). 이미 걸린 옛 보드 줄을 끝내는 코드는 4번 PR 까지 남긴다 | 2 |
| `worker/send-to-worker.ts`, `worker/worker-report.ts` | 새 `fix-hold.ts` 함수를 부른다. `send-to-worker.ts` 에 `--take-over` 옵션과 사용법 문구를 더한다. 안내 문구의 "보드 머지 보류" 를 "Draft 전환" 으로 바꾼다 | 2 |
| `loop/steps/cleanup.ts` 또는 같은 주기의 정리 단계 | 열린 PR 이 아닌 수정 요청 Draft 기록을 지운다 | 2 |
| `lib/spec/spec-frontmatter.ts`, `lib/spec/spec.ts` | `merge.draft`, `merge.ready_when`, 허락 `pr-ready` 와 그 허락 문구(`permissionsOf`)를 더한다. 3번 PR 에서는 `specHold` 가 `merge.draft ?? merge.hold` 와 옛 줄을 함께 읽는다 | 3 |
| `spec/spec-lint.ts` | 프론트매터 조합 오류를 낸다(아래 "지시서 칸") | 3 |
| `doctor/orch-doctor.ts`, `lib/commands.ts` | 은퇴 문구 검사를 `orch queue ready` 만 잡게 줄이고, 두 안내 문구를 "보류가 없으면 Ready 로 연다" 로 고친다 | 3 |
| `core/auto-merge.ts` | `HOLD_LINE`, `specHold`, `prHold`, `BOARD_HOLD`, `boardHold`, `FIX_HOLD` 를 지운다 | 4 |
| `core/merge-readiness.ts`, `lib/pr/merge-readiness.ts` | `hold-spec`, `hold-board`, `hold-body` 조건과 `specHold`, `holdBody` 값을 지운다. 지시서를 읽지 못해도 머지를 막지 않는다 | 4 |
| `lib/pr/spec-targets.ts`, `lib/pr/auto-merge.ts` | `hold` 칸과 `specHold` 다시 내보내기를 지운다. `lib/review/review-once.ts` 가 계속 쓰므로 `spec-targets.ts` 는 남긴다 | 4 |
| `loop/steps/auto-merge.ts` | 지시서와 본문 보류를 미리 읽는 코드를 지운다 | 4 |
| `loop/steps/ci.ts`, `loop/steps/shared.ts` | `failuresForNotice` 의 보류 검사 대조, `holdOnly`, `CI-HOLD` 를 지운다. `loop.json` 에 `holdOnly` 가 남은 항목은 같은 HEAD 여도 한 번 다시 판정해 알린다 | 4 |
| `loop/steps/context.ts`, `core/queue-settings.ts`, `core/config.ts` | `holdCheck` 값과 `holdCheckOf` 를 지우고 `QUEUE_LOOP_KEYS` 에서 `hold_check` 를 뺀다 | 4 |
| `loop/steps/refresh.ts` | 본문 보류 줄 확인과 `머지 보류 중` 대기를 지운다. Draft 건너뛰기는 남긴다 | 4 |
| `core/config-keys.ts`, `core/config-schema.ts` | `queue.hold_check` 를 `legacy` 키로 바꾼다. 값이 있어도 설정 오류가 아니다 | 4 |
| `doctor/orch-doctor.ts` | `HOLD-CHECK-RETIRED queue.hold_check` 줄과 지우는 명령을 낸다. 종료 코드에 넣지 않는다 | 4 |
| `lib/spec/spec.ts`, `spec/spec-lint.ts`, `spec/spec-migrate.ts` | `specHold` 를 지운다. 옛 칸 `merge.hold` 와 옛 줄은 읽지 않고 경고한다. 옛 줄은 `merge.draft` 로 옮긴다 | 4 |
| `lib/board/fix-hold.ts` | 옛 보드 줄을 끝내는 코드를 지운다 | 4 |

문서는 같은 PR 에서 고친다.
- 1번 PR: `skills/orch/references/cleanup.md`, `waiting.md`, [머지 판단 스펙](../merge-readiness/spec.md)과 [기술 설계](../merge-readiness/technical-design.md)의 Draft 조건 칸
- 2번 PR: `skills/orch/references/board.md` 의 수정 요청 절
- 3번 PR: `skills/orch/references/spec-writing.md`, 공통 지시서 틀(`skills/orch/templates/`), `docs/features/orch/spec-frontmatter/` 의 `merge` 칸
- 4번 PR: `skills/orch/references/overlay.md`, `docs/data-schema.md`, `docs/code-architecture.md`, `docs/adr/016-orch-auto-merge.md` 의 보류 설명, `docs/features/orch/orch-cli/` 의 보류 언급, 머지 판단 문서의 보류 조건 칸, 테스트 자료(`tests/golden/gate/hold-timeout`, `tests/fixtures/config-zone-pr5-docs.json`, `tests/fixtures/golden-gate-cases.ts`)

## 인터페이스와 데이터

### 머지 전 검사의 Draft

Draft PR 에서 `orch queue gate` 는 다른 `ready` 단계 이유가 없으면 `GATE-OK <PR>` 와 `HOLD draft PR 이다. Ready 로 바꾸기 전에는 머지하지 않는다` 를 내고 종료 코드 0 으로 끝난다.
Draft 에서 봇 리뷰가 아직 끝나지 않았으면 그 이유도 `HOLD` 줄로 낸다. 스펙 DECISION4 가 "끝나지 않으면 Ready 뒤 기존 절차로 받는다" 고 정했기 때문이다. Ready 뒤에는 리뷰 조건이 지금처럼 `ready` 단계로 돌아가 머지 큐와 루프를 막는다.
worker 는 지금 보류와 같이 `orch worker report --ready <PR> --body` 에 그 줄을 적어 준비됨을 보낸다.
`orch queue gate --wait` 는 Draft 에서 봇 리뷰를 기다리거나 요청하지 않는다. 리뷰 미완료가 `merge` 단계라 기다릴 `ready` 이유가 없기 때문이다. Draft 의 리뷰 요청은 루프가 맡는다.
머지 큐는 차례 시작과 머지 직전에 `only: ['hold', 'draft']` 로 다시 묻는다(`queue/steps/gate.ts`). `holdWith` 가 `draft` 종류를 `GATE-HOLD` 로 내므로 머지 큐는 `GATE-HOLD draft PR 이다 ...` 로 멈춘다.
루프 자동 머지의 첫 대기 이유는 지금처럼 `draft` 다. 이유 종류를 `draft` 로 두므로 PR 표의 `#<PR> draft` 표시(`core/pr-row-facts.ts`)와 `only: ['draft', ...]` 조회(`loop/steps/pr-rows.ts`)는 그대로 동작한다.

### 지시서 칸

```yaml
permissions: [push, pr-create, pr-ready]
merge:
  draft: "fos-assistant 배포 뒤 머지한다"
  ready_when: "verify worker 의 통과 보고와 배포 완료 댓글"
```

| 칸 | 뜻 | 검사 |
| --- | --- | --- |
| `merge.draft` | PR 을 Draft 로 연다. 값은 보류 이유다 | `permissions` 에 `pr-create` 가 없으면 경고한다. 코디네이터가 대신 열 때 Draft 로 열어야 한다는 뜻이다 |
| `merge.ready_when` | worker 가 Ready 로 바꾸기 전에 확인할 조건 | `merge.draft` 없이 쓰면 오류다 |
| 허락 `pr-ready` | worker 가 `gh pr ready` 를 부를 수 있다 | `merge.ready_when` 없이 쓰면 오류다 |
| `merge.hold`(옛 칸) | 4번 PR 부터 읽지 않는다 | 4번 PR 부터 `merge.draft` 로 옮기라고 경고한다. 오류로 막지 않아 옛 지시서를 그대로 띄울 수 있다 |

3번 PR 은 새 칸을 더하고 `specHold` 가 `merge.draft` 도 보류로 읽게 한다. 그래야 4번 PR 전에 지시서를 새 칸으로 옮겨도 이미 Ready 로 열린 PR 의 보류가 풀리지 않는다. 옛 칸 경고와 `spec-migrate` 의 옮기기는 4번 PR 에서 켠다.
옛 형식 지시서의 `머지 보류:` 줄도 4번 PR 부터 읽지 않고 같은 경고를 낸다. 머지 조건 문장이 있는데 `merge.draft` 가 없으면 내던 경고는 남기고 문구만 `merge.draft` 로 바꾼다.
공통 지시서 틀에는 이 규칙을 둔다. "지시서가 `merge.draft` 를 적었으면 PR 을 Draft 로 열고, `pr-ready` 와 `merge.ready_when` 이 함께 있을 때만 조건의 근거를 확인해 Ready 로 바꾼다. 그 밖에는 준비됨 본문에 근거를 적고 코디네이터에게 맡긴다."

### 수정 요청의 Draft

`fix-drafts.json` 은 상태 폴더(`pathOf('state', repo)`)에 두고 owner lock 아래 읽고 쓴다. 항목은 `{ "<host>/<slug>#<PR>": { dispatch, head, nonce, at } }` 이다.

`orch worker send --fix-pr <PR>` 흐름(사용자 결정, 아래 DECISION2):

1. PR 이 열려 있고 worker 워크트리의 브랜치와 같은지 지금처럼 확인한다.
2. 그 PR 의 기록을 먼저 본다. 다른 dispatch 의 기록이 있으면 지금처럼 거절한다. 같은 dispatch 의 기록이 있으면 새 nonce 와 head 로 바꾸고, PR 이 Ready 면 `gh pr ready --undo` 로 다시 Draft 로 바꾼다. 준비됨 보고가 Ready 로 되돌린 직후 기록을 지우기 전에 새 요청이 와도 PR 이 Draft 로 돌아간다.
3. 기록이 없고 PR 이 이미 Draft 면 전환하지 않고 기록도 남기지 않는다. 다른 이유로 걸린 Draft 를 수정 요청이 풀지 않게 하려는 것이다.
4. 기록이 없고 Ready 면 `gh pr ready --undo` 로 Draft 로 바꾸고 기록을 쓴다. 전환이나 기록이 실패하면 메일을 보내지 않는다.

`orch worker report --ready <PR>` 는 메일을 보낸 뒤 `fix-drafts.json` 잠금을 잡는다. 잠금 아래에서 기록을 다시 읽어 dispatch 가 같고, nonce 가 메일 전에 본 값과 같고, 원격 head 가 기록의 head 와 다를 때만 `gh pr ready` 로 Ready 로 되돌리고 기록을 지운다. 조건이 하나라도 다르면 전환하지 않고 기록도 그대로 둔다.
`--fix-pr` 도 같은 잠금 아래에서 기록 확인, Draft 전환, 기록 쓰기를 한다. 확인부터 GitHub 상태 전환과 기록 갱신까지가 두 명령 사이에서 직렬화되므로, 보고가 기록을 읽은 뒤 새 요청이 들어와도 보고는 바뀐 nonce 를 보고 Ready 로 바꾸지 않는다. 2단계의 Ready 확인은 잠금 밖에서 사람이 Ready 로 바꾼 경우를 위한 것이다.
worker 가 push 없이 준비됨을 보내면(원격 head 가 기록과 같으면) PR 은 Draft 로 남는다. 이때 `--ready` 는 Draft 가 남았다는 줄을 출력하고, 코디네이터가 직접 Ready 로 바꾸거나 새 커밋을 기다린다.
worker 를 바꿔 띄우면 새 dispatch 의 수정 요청은 2단계에서 거절된다. 코디네이터가 `orch worker send --fix-pr <PR> --take-over` 로 기록의 dispatch 를 새 것으로 바꾼다. 이 옵션은 기록이 있을 때만 받는다.
루프의 정리 단계는 열린 PR 이 아닌 기록을 지운다. `review-requests.json` 이 닫힌 PR 의 기록을 지우는 방식과 같다.
원격 인스턴스의 worker 에게는 지금처럼 `--fix-pr` 를 쓸 수 없다. 워크트리 브랜치를 로컬 git 으로 확인하기 때문이고, 이 기능은 그 제약을 바꾸지 않는다.

### 루프의 Draft

| 단계 | Draft PR 에서 |
| --- | --- |
| CI 감시 | Ready PR 과 같이 필수 체크를 판정하고 `CI-PASSED`, `CI-FAILED` 를 낸다. `ci-passed`, `ci-failed` 이벤트도 같이 나간다 |
| 봇 리뷰 요청 | 필수 CI 가 끝나면 요청한다. 요청한 리뷰가 Ready 전환 전에 끝나지 않으면 Ready 뒤 같은 HEAD 의 재확인 주기로 이어서 받는다 |
| 움직임 확인 | 지금 HEAD 로 CI 를 통과한 Draft PR 의 worker 는 머지 대기로 보고 재촉하지 않는다 |
| 자동 머지 | 조건 표의 `draft` 이유로 걸지 않는다 |
| 최신화 | 건너뛴다 |
| 충돌 처리 | 지금처럼 worker 에게 기준 브랜치 합치기를 보낸다. 스펙 REQ5 는 루프가 스스로 하는 최신화만 다룬다 |

Ready 로 바뀌어도 CI 는 다시 돌지 않는다. 두 저장소의 CI 는 `ready_for_review` 이벤트에 반응하지 않고, Draft 에서 같은 HEAD 로 이미 돌았기 때문이다(스펙 DECISION5).

## 실패와 일관성

- 옛 판독기를 지우면 옛 줄에만 기대던 Ready PR 이 바로 머지 후보가 된다. 그래서 4번 PR 은 1번부터 3번까지 머지된 뒤, 아래 전환 순서를 마친 다음 머지한다.
  - 1번부터 3번까지는 옛 판독기를 지우지 않는다. 3번 PR 의 `specHold` 는 새 칸도 보류로 읽고, 2번 PR 은 이미 걸린 옛 보드 줄도 지금처럼 끝낸다. 그래서 그 사이에 보류가 풀리는 시점이 없다.
  - 본문 보류 줄이 있는 Ready PR 은 4번 PR 전까지 최신화되지 않는다. 전환 전에 HEAD 가 바뀌어 리뷰를 다시 받는 일을 막는다.
- 전환 순서(REQ6):
  1. 코디네이터가 orch 를 쓰는 저장소(코디네이터 설정의 저장소 목록)의 열린 PR 본문, 지시서, 보드에서 끝나지 않은 `머지 보류:` 줄을 다시 조회한다. 스펙 단계 조사(2026-12-16)는 fos-skills 와 fos-assistant 만 대상이었고 fos-assistant 의 7개 PR 이 나왔다.
  2. 대상이 있는 저장소의 메인 세션에 `orch request send` 로 대상 PR 번호와 새 흐름(Draft 가 보류, Ready 전환 권한)을 보낸다. 그 저장소의 `ci-passed`, `ci-failed` 핸들러가 Ready PR 만 온다고 가정하는지도 함께 확인하게 한다.
  3. 회신을 받으면 계속 보류할 PR 이 모두 Draft 인지, 나머지는 보류 줄을 지웠는지 다시 조회한다. 남은 Ready PR 에 옛 줄이 있으면 4번 PR 을 머지하지 않는다.
  4. 끝나지 않은 수정 요청 보드 줄(`머지 보류: 수정 요청 ...`)이 있으면 그 PR 을 Draft 로 바꾸고 줄을 끝낸다. 2번 PR 이 머지된 뒤의 새 수정 요청은 처음부터 Draft 를 쓴다.
  5. 4번 PR 을 머지하고 새 버전을 적용한다.
- `queue.hold_check` 는 폐기 키라 남아 있어도 설정 검사가 실패하지 않는다. 루프는 읽지 않으므로 그 검사의 실패도 다른 실패와 같이 알린다.
- 수정 요청에서 Draft 전환은 되었는데 기록 쓰기가 실패하면, Ready 로 되돌린 뒤 실패로 끝낸다. 되돌리기도 실패하면 PR 번호와 함께 "Draft 로 남았다" 를 오류로 알려 코디네이터가 직접 Ready 로 바꾸게 한다.
- 준비됨 보고 뒤 `gh pr ready` 가 실패하면 기록을 남기고 실패를 출력한다. 다음 `--ready` 보고나 코디네이터의 직접 전환으로 풀린다. 이미 Ready 면 기록만 지운다.
- 핸들러 가드에 `gh pr ready` 를 더하는 것은 실수 방지다. 보안 경계가 아니다.
- 저장소 오버레이의 "PR 은 draft 없이 연다" 문구는 코디네이터가 3번 PR 머지 뒤 "보류가 없으면 Ready 로 연다" 로 고친다. 오버레이는 저장소 밖 orch 루트에 있어 이 기능의 PR 이 고치지 않는다.

## 검증 전략

| 요구사항 | 경계 | 확인 |
| --- | --- | --- |
| REQ1 | `core/merge-readiness.spec.ts`, `queue/queue-gate.spec.ts`, `queue/merge-queue.spec.ts`, 골든 사례 | Draft 이면 머지 전 검사는 `GATE-OK` 와 `HOLD` 줄, 머지 큐는 `GATE-HOLD`, 루프는 걸지 않는다. PR 표는 `#<PR> draft` 를 낸다 |
| REQ2 | 같은 테스트와 `loop/orch-loop-auto-merge.spec.ts`, `worker` 테스트 | 4번 PR 뒤 Ready PR 의 본문, 지시서, 보드에 옛 줄만 있으면 머지를 막지 않는다. `--fix-pr` 는 Draft 로 바꾸고 새 head 의 준비됨에서 Ready 로 되돌린다. 이미 Draft 인 PR 은 건드리지 않는다. 보고와 새 요청이 겹치면 새 기록을 지우지 않는다 |
| REQ3 | `loop/orch-loop-ci.spec.ts`, `loop/steps/review-request.spec.ts`, `lib/review` 테스트 | Draft PR 의 실패를 알리고, 필수 CI 가 끝나면 `requestBotReview` 가 요청 댓글을 단다. 리뷰가 안 끝난 Draft 는 머지 전 검사가 `HOLD` 로 통과한다 |
| REQ4 | `spec/spec-lint.spec.ts`, `lib/spec/spec-frontmatter.spec.ts`, `spec/spec-migrate.spec.ts` | 칸 조합 오류, 3번 PR 의 `merge.draft` 보류 읽기, 4번 PR 의 옛 칸 경고와 옮기기 |
| REQ5 | `loop/orch-loop-refresh.spec.ts` | Draft 는 최신화하지 않고, 4번 PR 뒤 Ready PR 은 본문 줄과 관계없이 기존 조건으로 최신화한다 |
| REQ6 | 4번 PR 머지 전 실측 | 전환 순서 3단계의 조회 결과를 4번 PR 본문에 적는다 |
| REQ7 | `core/config-zone-queue-readers.spec.ts`, doctor 테스트 | 옛 값이 있어도 설정을 읽고, doctor 가 `HOLD-CHECK-RETIRED` 를 낸다. `holdOnly` 가 남은 같은 HEAD 실패를 한 번 알린다 |

- PR 1 시작 전 실측: fos-skills 의 Draft PR 에 봇 리뷰 요청 댓글을 달았을 때 Ready 전환 없이 Codex 리뷰 영수증이 오는지
- PR 4 시작 전 실측: orch 를 쓰는 저장소에서 끝나지 않은 `머지 보류:` 줄이 남은 Ready PR 이 0개이고, 계속 보류할 PR 이 모두 Draft 인지

PR 1 의 실측에서 영수증이 오지 않아도 설계는 바뀌지 않는다. Draft 의 리뷰 미완료가 `HOLD` 라서 준비됨은 막히지 않고, Ready 뒤 기존 절차로 받는다.

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 머지 전 검사의 Draft | Draft 를 보류처럼 알리고 통과시킨다. 머지 큐와 루프는 Draft 인 동안 머지하지 않는다 | 사용자 2026-12-16 | 옛 보류와 같이 worker 가 준비됨을 보내고 코디네이터가 기다린다. [머지 판단 스펙](../merge-readiness/spec.md)의 REQ3 과 DECISION4(Draft 는 준비 단계부터 막는다)를 대신하고, DECISION3(보류는 알리고 통과)과 같은 흐름이다 |
| DECISION2 | 수정 요청의 자동 보류 | `--fix-pr` 가 PR 을 Draft 로 바꾸고, 새 커밋 뒤 준비됨을 보내면 orch 가 Ready 로 되돌린다 | 사용자 2026-12-16 | 지금 자동 해제와 같은 조건을 쓰면서 보류 수단을 Draft 하나로 모은다 |
| DECISION3 | 수정 요청 Draft 의 기록 자리 | orch 상태 폴더의 `fix-drafts.json`. nonce 로 자기 기록만 지운다 | 작성자 | 보드 줄은 더 이상 보류가 아니고, PR 본문에 쓰면 다른 판독기가 다시 생긴다. 리뷰 요청 기록(`review-requests.json`)과 같은 자리와 잠금을 쓴다. 지금 보드 줄의 무작위 접미사와 같은 역할을 nonce 가 맡는다 |
| DECISION4 | 지시서의 Ready 전환 권한 꼴 | 허락 `pr-ready` 와 `merge.ready_when` 을 함께 요구한다 | 작성자 | 스펙 REQ4 가 권한과 조건을 모두 요구한다. 허락 목록은 이미 `permissions` 가 소유한다 |
| DECISION5 | Draft PR 의 CI 감시 | 루프가 Draft PR 의 CI 실패도 알린다 | 작성자 | 스펙 REQ7 이 Draft 여부와 관계없이 기존 실패 알림을 요구하고, 봇 리뷰 요청이 같은 틱의 CI 판정을 읽는다 |
| DECISION6 | Draft 의 리뷰 미완료 | 머지 전 검사가 `HOLD` 로 알리고 통과한다 | 작성자 | 스펙 DECISION4 가 끝나지 않은 리뷰는 Ready 뒤 기존 절차로 받는다고 정했다. 실패로 두면 `pr-ready` 가 없는 worker 와 코디네이터가 서로 기다린다 |
| DECISION7 | 옛 `merge.hold` 칸 | 4번 PR 부터 오류가 아니라 경고로 둔다 | 작성자 | 옛 지시서로 띄운 worker 가 칸 하나 때문에 멈추지 않게 한다. 머지 판단은 이 칸을 읽지 않는다 |

## PR 나눔

| 번호 | 이름 | 맡는 요구사항 | 앞 PR |
| --- | --- | --- | --- |
| 1 | Draft 를 보류 단계로 옮기고 루프가 Draft 를 감시 | REQ1, REQ3 | - |
| 2 | 수정 요청을 Draft 전환으로 바꾸기 | REQ2 | 1 |
| 3 | 지시서의 Draft 칸과 Ready 전환 권한 | REQ4 | 1 |
| 4 | 옛 보류 판독기와 보류 검사 설정 폐기 | REQ2, REQ5, REQ6, REQ7 | 2, 3 |
