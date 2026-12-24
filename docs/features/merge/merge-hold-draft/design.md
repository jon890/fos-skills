# Draft PR로 머지 보류 기술 설계

[스펙](spec.md)의 요구사항을 orch 에서 어떻게 지키는지 정한다. 머지 전 검사, 루프, 지시서 같은 말은 [스펙의 "이 문서에서 쓰는 말"](spec.md#이-문서에서-쓰는-말)에서 풀이한다.

사람이 거는 머지 보류는 Draft 하나다. Draft PR 에서도 CI, 리뷰, 준비 보고는 그대로 진행되고 머지만 막힌다.

이 기능은 PR 네 개로 나눠 구현을 마쳤다. 옛 `머지 보류:` 줄은 이제 어디서도 보류로 보지 않는다. 옮긴 순서와 그 이유만 [전환 기록](#전환-기록)에 남긴다.

코드 경로는 `skills/orch/scripts/` 기준이다.

## 어디서 무엇을 정하나

- **Draft 여부의 원본은 GitHub PR 의 `isDraft` 하나다.** orch 는 보류 이유를 따로 저장하지 않는다.
- **Draft 를 어떻게 다룰지는 머지 조건 표가 정한다.** 경계는 [머지 판단 기술 설계](../merge-readiness/technical-design.md)를 그대로 쓴다. 조건의 뜻은 `core/merge-readiness.ts` 하나가 갖고, 부르는 쪽은 범위만 고른다.
- **수정 요청이 만든 Draft 만 상태 파일에 적는다.** 누가 풀지 알아야 하기 때문이다([수정 요청의 Draft](#수정-요청의-draft)).

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | 조건 표의 `draft` 를 머지만 막는 `merge` 단계로 둔다. 머지 전 검사는 `HOLD` 를 내고 통과하고, 머지 큐와 루프는 멈춘다 |
| REQ2 | 지시서, PR 본문, 보드의 `머지 보류:` 를 읽던 코드와 조건 셋을 지웠다. 수정 요청의 자동 보류는 Draft 전환으로 바꿨다 |
| REQ3 | 루프의 CI 감시와 봇 리뷰 요청이 Draft PR 도 대상으로 삼는다. CI 워크플로는 바꾸지 않았다 |
| REQ4 | 지시서에 `merge.draft`, `merge.ready_when`, 허락 `pr-ready` 를 두고, 셋이 모두 있는 worker 만 Ready 로 바꾼다 |
| REQ5 | 루프의 최신화는 Draft 를 건너뛴다 |
| REQ6 | 옛 판독기를 지우기 전에 대상 저장소에 요청을 보내고 Draft 전환을 확인한다([전환 기록](#전환-기록)) |
| REQ7 | `queue.hold_check` 를 읽지 않는 폐기 키로 둔다. 남아 있으면 설정을 점검하는 `orch doctor` 가 지우라고 알린다 |

## 머지 전 검사와 머지 큐

Draft PR 에서 `orch queue gate` 는 다른 준비 조건을 채웠으면 아래처럼 내고 종료 코드 0 으로 끝난다.

```text
GATE-OK <PR>
HOLD draft PR 이다. Ready 로 바꾸기 전에는 머지하지 않는다
```

worker 는 이 `HOLD` 줄을 보고 글(`--body`)에 적어 준비됨(다 됐다는 보고)을 보낸다. `--verification` 에는 독립 인수 검증이 필요한지 고른다. 명령은 `orch worker report --ready <PR> --verification <needed 또는 not-needed> --body` 다.

**Draft 에서 봇 리뷰가 끝나지 않았으면 그것도 `HOLD` 로 낸다.** 끝나지 않은 리뷰는 Ready 뒤 기존 절차로 받기로 했기 때문이다(스펙 DECISION4). Ready 가 되면 리뷰는 다시 준비 조건이 되어 머지 전 검사, 머지 큐, 루프를 모두 막는다.

**`orch queue gate --wait` 는 Draft 에서 봇 리뷰를 기다리거나 요청하지 않는다.** Draft 에서는 끝나지 않은 리뷰가 준비됨을 막지 않으므로 기다릴 이유가 없다. Draft 의 리뷰 요청은 루프가 맡는다.

**머지 큐는 차례를 시작할 때와 머지 직전에 Draft 인지 다시 묻는다.** Draft 면 `GATE-HOLD draft PR 이다 ...` 를 내고 멈춘다.

전에는 Draft 가 준비 단계부터 막았고, 지금은 머지 단계에서만 막는다. 이유의 종류는 그대로 `draft` 라서, 루프의 대기 로그와 진행 상황 창의 `#<PR> draft` 표시는 바뀌지 않았다.

## 지시서 칸

```yaml
permissions: [push, pr-create, pr-ready]
merge:
  draft: "다른 저장소 배포 뒤 머지한다"
  ready_when: "verify worker 의 통과 보고와 배포 완료 댓글"
```

| 칸 | 뜻 | 검사 |
| --- | --- | --- |
| `merge.draft` | PR 을 Draft 로 연다. 값은 보류 이유다 | `permissions` 에 `pr-create` 가 없으면 경고한다 |
| `merge.ready_when` | worker 가 Ready 로 바꾸기 전에 확인할 조건 | `merge.draft` 없이 쓰면 오류다 |
| 허락 `pr-ready` | worker 가 `gh pr ready` 를 부를 수 있다 | `merge.ready_when` 없이 쓰면 오류다 |
| `merge.hold`(옛 칸) | 읽지 않는다 | `merge.draft` 로 옮기라고 경고한다. 오류로 막지 않는다 |

- `pr-create` 가 없을 때의 경고는, 코디네이터가 PR 을 대신 열 때 Draft 로 열어야 한다는 뜻이다.
- 옛 형식 지시서의 `머지 보류:` 줄도 보류로 보지 않고 같은 경고를 낸다. `orch spec migrate` 는 이 줄을 `merge.draft` 로 옮긴다.
- 머지 조건 문장이 있는데 `merge.draft` 가 없으면 경고한다. "머지는 배포 뒤에 한다" 고만 쓰면 자동 머지를 막지 못하기 때문이다.

worker 가 지킬 규칙은 공통 지시서 틀(`skills/orch/templates/spec-common.md` 의 `draft-ready` 표지)에 있다.

## 수정 요청의 Draft

머지를 기다리던 PR 을 worker 에게 고치게 할 때, 고치는 사이 머지되지 않도록 orch 가 PR 을 Draft 로 바꾼다. worker 가 새 커밋을 올리고 준비됨을 보내면 다시 Ready 로 되돌린다(이 문서의 [DECISION2](#결정)).

Draft 로 바꾼 PR 은 상태 파일 `fix-drafts.json` 에 적는다. 수정을 맡은 worker 의 작업 번호(dispatch), 요청할 때의 head 커밋, 요청마다 새로 만드는 값(nonce), 시각이 들어간다. 정확한 칸은 `lib/board/fix-drafts.schema.ts` 에 있다.

### 요청할 때: `orch worker send --fix-pr <PR>`

먼저 PR 이 열려 있고 worker 워크트리의 브랜치와 같은지 확인한다. 그다음 그 PR 의 기록을 보고 아래처럼 한다.

| 기록 | PR | 동작 |
| --- | --- | --- |
| 다른 worker 의 것 | 관계없음 | 거절한다 |
| 같은 worker 의 것 | Ready | 다시 Draft 로 바꾸고, 기록의 head 와 nonce 를 새로 쓴다 |
| 같은 worker 의 것 | Draft | 기록의 head 와 nonce 만 새로 쓴다 |
| 없음 | Ready | Draft 로 바꾸고 기록을 쓴다 |
| 없음 | Draft | 전환하지 않고 기록도 남기지 않는다 |

- 기록이 없는 Draft 를 그대로 두는 이유는, 다른 이유로 걸린 Draft 를 수정 요청이 풀지 않게 하려는 것이다.
- 전환이나 기록이 실패하면 worker 에게 수정 요청 메일을 보내지 않는다. 여기서 메일은 에이전트끼리 주고받는 orch 메시지다.
- worker 를 바꿔 띄웠으면 새 worker 의 요청은 거절된다. 코디네이터가 `--take-over` 를 붙여 기록의 담당을 바꾼다. 이 옵션은 기록이 있을 때만 받는다.
- 원격 인스턴스의 worker 에게는 `--fix-pr` 를 쓸 수 없다. 워크트리 브랜치를 로컬 git 으로 확인하기 때문이다.

### 보고할 때: `orch worker report --ready <PR>`

코디네이터에게 준비됨 메일을 보낸 뒤 기록을 다시 읽고, 아래가 모두 맞을 때만 Ready 로 되돌리고 기록을 지운다.

- 기록의 담당이 이 worker 다.
- nonce 가 메일을 보내기 전에 본 값과 같다.
- 원격 head 가 보고한 head 와 같다. 다르면 push 뒤 다시 보고하라는 오류를 내고 PR 은 Draft 로 남는다. 이미 보낸 메일은 거두지 않는다.
- 원격 head 가 요청할 때의 head 와 다르다. 곧 새 커밋이 올라왔다.

새 커밋 없이 준비됨을 보내면 PR 은 Draft 로 남고, `--ready` 가 그 사실을 한 줄로 알린다. 코디네이터가 직접 Ready 로 바꾸거나 새 커밋을 기다린다.

### 요청과 보고가 겹칠 때

두 명령은 같은 잠금 안에서 기록 확인, GitHub 상태 전환, 기록 갱신을 한다. 보고가 기록을 읽은 뒤 새 요청이 들어와도, 보고는 바뀐 nonce 를 보고 Ready 로 되돌리지 않는다.

같은 worker 의 기록이 있는데 PR 이 Ready 일 수 있다. 사람이 잠금 밖에서 Ready 로 바꿨거나, 보고가 Ready 로 되돌린 뒤 기록을 지우지 못한 때다. 그때 새 요청이 오면 PR 을 다시 Draft 로 돌린다.

루프의 정리 단계는 GitHub 가 닫힘이나 머지를 확인해 준 PR 의 기록을 지운다. 열린 PR 목록에 없다는 것만으로는 지우지 않는다. 조회 한도 때문에 목록에서 빠졌을 수 있다.

## 루프의 Draft

| 단계 | Draft PR 에서 |
| --- | --- |
| CI 감시 | Ready PR 과 같이 필수 체크를 판정하고 `CI-PASSED`, `CI-FAILED` 알림을 보내고, 저장소의 핸들러 스크립트가 받는 같은 이름의 이벤트를 낸다 |
| 봇 리뷰 요청 | 필수 CI 가 끝나면 요청한다. Ready 전에 끝나지 않은 리뷰는 Ready 뒤에도 같은 HEAD 를 주기적으로 다시 확인해 이어서 받는다 |
| 멈춘 worker 찾기 | 지금 HEAD 로 CI 를 통과했으면 worker 가 머지를 기다리는 것으로 보고 재촉하지 않는다 |
| 자동 머지 | `draft` 이유로 걸지 않는다 |
| 최신화 | 건너뛴다 |
| 충돌 처리 | Ready PR 과 같이 worker 에게 기준 브랜치를 합치라고 보낸다 |

- 충돌 처리는 스펙 REQ5 와 부딪치지 않는다. REQ5 는 루프가 스스로 하는 최신화만 다룬다.
- Ready 로 바뀌어도 CI 는 다시 돌지 않는다. 두 저장소의 CI 는 `ready_for_review` 이벤트에 반응하지 않고, Draft 에서 같은 HEAD 로 이미 돌았기 때문이다(스펙 DECISION5).

## 실패와 일관성

- **Draft 로 바꿨는데 기록 쓰기가 실패했다:** Ready 로 되돌린 뒤 실패로 끝낸다.
  - 되돌리기도 실패하면 PR 번호와 함께 "Draft 로 남았다" 를 오류로 알려, 코디네이터가 직접 Ready 로 바꾸게 한다.
- **준비됨 보고 뒤 Ready 전환이 실패했다:** 기록을 남기고 실패를 출력한다. 다음 `--ready` 보고나 코디네이터의 직접 전환으로 풀린다. 이미 Ready 면 기록만 지운다.
- **`queue.hold_check` 가 설정에 남아 있다:** 폐기 키라 설정 검사가 실패하지 않는다. `orch doctor` 가 `HOLD-CHECK-RETIRED` 와 지우는 명령을 내고, 종료 코드에는 넣지 않는다.
  - 루프는 이 키를 읽지 않으므로 그 검사의 실패도 다른 실패와 같이 알린다.
  - 옛 버전이 이 키 때문에 알리지 않은 실패는, 새 버전이 같은 HEAD 여도 한 번 다시 판정해 알린다.
- **이벤트 핸들러(저장소가 `.orch/hooks/` 에 두는 스크립트)가 `gh pr ready` 를 부른다:** orch 가 막는다. 보류를 실수로 푸는 일을 막는 장치이고 보안 경계가 아니다.

## 전환 기록

옛 판독기를 지우면 `머지 보류:` 줄에만 기대던 Ready PR 이 바로 머지 후보가 된다. 그래서 새 방식을 먼저 모두 넣고, 옛 줄이 남지 않은 것을 확인한 뒤 마지막 PR 에서 판독기를 지우기로 했다. 아래는 그때 정한 전환 절차이고, 구현은 끝났다.

- 전환하는 동안에는 옛 줄과 새 칸을 모두 보류로 읽는다. 보류가 풀리는 시점이 없게 하려는 것이다.
- 본문에 옛 줄이 있는 Ready PR 은 마지막 PR 전까지 최신화하지 않는다. 전환 전에 HEAD 가 바뀌어 리뷰를 다시 받는 일을 막는다.
- 스펙 단계 조사(2026-12-16)는 fos-skills 와 개인 저장소 B 만 보았고, 개인 저장소 B 에서 PR 7개가 나왔다.
- 마지막 PR 을 머지하기 전에 orch 를 쓰는 저장소를 모두 다시 조회한다.
  - 대상 저장소에는 PR 번호와 새 흐름을 보내고, 그쪽 CI 이벤트 핸들러가 Ready PR 만 온다고 가정하는지도 확인하게 한다.
  - Ready PR 에 옛 줄이 남아 있으면 머지하지 않는다.
  - 수정 요청이 보드에 걸어 둔 옛 보류 줄이 남아 있으면 그 PR 을 Draft 로 바꾸고 줄을 끝낸다.
- 저장소마다 따로 두는 추가 지시 파일(오버레이)의 "PR 은 draft 없이 연다" 문구는 코디네이터가 "보류가 없으면 Ready 로 연다" 로 고친다. 오버레이는 저장소 밖에 있어 구현 PR 이 고칠 수 없다.

## 검증 전략

| 요구사항 | 확인 |
| --- | --- |
| REQ1 | Draft 이면 머지 전 검사는 `GATE-OK` 와 `HOLD`, 머지 큐는 `GATE-HOLD`, 루프는 걸지 않는다. PR 표는 `#<PR> draft` 를 낸다 |
| REQ2 | Ready PR 의 본문, 지시서, 보드에 옛 줄만 있으면 머지를 막지 않는다 |
| REQ2 의 수정 요청 | `--fix-pr` 는 Draft 로 바꾸고 새 head 의 준비됨에서 되돌린다. 이미 Draft 인 PR 은 건드리지 않는다. 요청과 보고가 겹치면 새 기록을 지우지 않는다 |
| REQ3 | Draft PR 의 CI 실패를 알리고, 필수 CI 가 끝나면 리뷰를 요청한다. 리뷰가 안 끝난 Draft 는 머지 전 검사가 `HOLD` 로 통과한다 |
| REQ4 | 지시서 칸의 조합 오류, 옛 칸의 경고와 옮기기 |
| REQ5 | Draft 는 최신화하지 않는다. Ready PR 은 본문 줄과 관계없이 기존 조건으로 최신화한다 |
| REQ6 | 마지막 PR 을 머지하기 전의 조회 결과를 그 PR 본문에 적는다 |
| REQ7 | 옛 값이 있어도 설정을 읽고, doctor 가 `HOLD-CHECK-RETIRED` 를 낸다. 옛 버전이 숨긴 같은 HEAD 의 실패를 한 번 알린다 |

실제로 확인해 보기로 한 것은 둘이다. 결과는 이 문서에 적혀 있지 않다.

- **첫 PR 을 시작하기 전**: fos-skills 의 Draft PR 에 봇 리뷰를 요청했을 때 Ready 전환 없이 Codex 의 리뷰 완료 기록(영수증)이 오는지. 오지 않아도 설계는 같다. 리뷰 미완료가 `HOLD` 라 준비됨은 막히지 않고 Ready 뒤에 받는다.
- **마지막 PR 을 시작하기 전**: orch 를 쓰는 저장소에서 끝나지 않은 옛 `머지 보류:` 줄이 남은 Ready PR 이 0개이고, 계속 보류할 PR 이 모두 Draft 인지.

## 결정

| ID | 결정 | 답 | 누가 |
| --- | --- | --- | --- |
| DECISION1 | 머지 전 검사의 Draft | 보류로 알리고 통과시킨다. 머지 큐와 루프는 Draft 인 동안 머지하지 않는다 | 사용자 2026-12-16 |
| DECISION2 | 수정 요청의 자동 보류 | `--fix-pr` 가 PR 을 Draft 로 바꾸고, 새 커밋 뒤 준비됨을 보내면 orch 가 Ready 로 되돌린다 | 사용자 2026-12-16 |
| DECISION3 | 수정 요청 Draft 의 기록 자리 | orch 상태 폴더의 `fix-drafts.json`. nonce 로 자기 기록만 지운다 | 작성자 |
| DECISION4 | 지시서의 Ready 전환 권한 꼴 | 허락 `pr-ready` 와 `merge.ready_when` 을 함께 요구한다 | 작성자 |
| DECISION5 | Draft PR 의 CI 감시 | 루프가 Draft PR 의 CI 실패도 알린다 | 작성자 |
| DECISION6 | Draft 의 리뷰 미완료 | 머지 전 검사가 `HOLD` 로 알리고 통과한다 | 작성자 |
| DECISION7 | 옛 `merge.hold` 칸 | 오류가 아니라 경고로 둔다 | 작성자 |

- **DECISION1**: 옛 보류와 같이 worker 가 준비됨을 보내고 코디네이터가 기다린다.
  - [머지 판단 스펙](../merge-readiness/spec.md)이 처음에 정한 REQ3 과 DECISION4(Draft 는 준비 단계부터 막는다)를 대신한다. 그 스펙의 REQ3 은 이 결정에 맞춰 고쳤다. 그 스펙 DECISION3(보류는 알리고 통과)과 같은 흐름이다.
- **DECISION2**: 전에 보드 줄로 하던 자동 해제와 같은 조건을 쓰면서 보류 수단을 Draft 하나로 모은다.
- **DECISION3**: 보드 줄은 더 이상 보류가 아니고, PR 본문에 쓰면 다른 판독기가 다시 생긴다. 리뷰 요청 기록(`review-requests.json`)과 같은 방식으로 상태 폴더에 두고 잠금 안에서 고친다.
- **DECISION4**: 스펙 REQ4 가 권한과 조건을 모두 요구한다. 허락 목록은 이미 `permissions` 가 소유한다.
- **DECISION5**: 스펙 REQ7 이 Draft 여부와 관계없이 기존 실패 알림을 요구한다. 봇 리뷰 요청도 같은 틱(루프가 한 번 도는 것)의 CI 판정을 읽는다.
- **DECISION6**: 스펙 DECISION4 가 끝나지 않은 리뷰는 Ready 뒤 기존 절차로 받는다고 정했다. 실패로 두면 `pr-ready` 가 없는 worker 는 준비됨을 보내지 못하고, 코디네이터는 그 준비됨을 기다리느라 Ready 로 바꾸지 않아 둘 다 멈춘다.
- **DECISION7**: 옛 지시서로 띄운 worker 가 칸 하나 때문에 멈추지 않게 한다. 머지 판단은 이 칸을 읽지 않는다.
