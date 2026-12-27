# orch: 끊긴 worker 의 워크트리를 남기는 기술 설계

스펙: [spec.md](spec.md)

정리 도구가 워크트리를 지우기 직전에 그 경로의 가장 최근 dispatch 를 본다. 끊긴 것이거나 끊김인지 모르면 터미널도 닫지 않고 남긴다. 예외는 PR 이 MERGED 인 `process_exited` 하나이고, 브랜치가 있는 워크트리에만 적용한다.

판단은 `lib/worker/worker-state.ts` 의 두 함수가 맡는다.

- `failedKind` 는 실패로 닫힌 dispatch 하나를 `lost`(끊김), `error`(오류), `unknown`(모름)으로 나눈다.
- `heldDispatch` 는 한 경로에서 Run 마다 가장 최근 dispatch 를 보고, 남겨야 할 것이 있으면 돌려준다.

worker, dispatch, Orca 같은 말은 [스펙](spec.md#이-문서에서-쓰는-말)에서 설명한다. 반납은 끝난 dispatch 의 터미널을 Orca 에 돌려주는 일이다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | `cleanup/steps/worktrees.ts` 가 `heldDispatch` 를 보고, 터미널 닫기와 dispatch 반납보다 먼저 `남김` 줄을 낸다. 브랜치가 남으므로 지시서 단계도 그 지시서를 지우지 않는다. |
| REQ2 | `heldDispatch` 는 Run 마다 가장 최근 행만 본다. 같은 Run 에 새 dispatch 가 뜨면 그 행이 가장 앞에 와서 보통 규칙을 따른다 |
| REQ3 | 2026-11-24 에 없앴다. 처음에는 PR 본문의 완료 근거를 읽어 문제가 있으면 워크트리째 남겼다 |
| REQ4 | `failedKind` 가 `error` 면 `heldDispatch` 가 비어 보통 규칙으로 정리한다 |
| REQ5 | `orch cleanup sweep --remove-kept <경로>` 가 그 경로만 REQ1 의 남김을 넘는다. 지시서도 함께 지운다 |
| REQ6 | `orch doctor` 가 `KEPT-LOST <경로> <dispatch> <끊긴 시각>` 과 고칠 명령을 낸다. REQ5 의 명령이고, PR 이 열려 있으면 `orch worker resume` 이다 |
| REQ7 | `failedKind` 가 `unknown` 이면 `heldDispatch` 가 `lost` 처럼 남긴다 |

REQ1 로 남긴 것 가운데 남은 작업이 없는 것은 `cleanup/steps/orphan-delete.ts` 가 유예 뒤 지운다([주인 없는 것의 정리 설계](../orphan-cleanup/design.md)).

`--remove-kept` 는 끊겼거나 끊김인지 몰라서 남긴 것만 넘어선다. 다음은 그대로 막는다.

- 커밋 안 된 변경, 원격에 없는 커밋, 살아 있는 worker, 남의 터미널
- 이 세션이 열려 있는 기준 폴더와 `orch cleanup keep` 으로 남김 표시를 한 워크트리
- 다시 띄우는 중이거나 띄우기를 기다리는 워크트리
- 아직 정리 대상이 아닌 워크트리. PR 이 열려 있는 것이 그렇다

`orch doctor` 는 이 가운데 열린 PR 과 남김 표시만 미리 본다. PR 이 열려 있으면 REQ5 의 명령을 PR 을 머지하거나 닫은 뒤에 쓰라고 안내에 적고, 남김 표시를 한 워크트리는 알리지 않는다. PR 이 MERGED 인 `process_exited` 도 정리가 지우므로 알리지 않는다.

나머지 조건은 미리 보지 않아, 알린 명령이 거기에 막힐 수 있다. PR 을 조회하지 못하면 PR 이 없는 것처럼 알린다.

## 끊김을 알아내는 기록 (DECISION4)

**worker 목록(`worker-list --full`)의 한 행에서 `dispatchStatus` 가 `failed` 이고 `projection.stage.detail` 이 `terminal_missing` 이나 `process_exited` 면 끊김이다.** 정리 도구가 이미 읽는 행이라 조회가 늘지 않는다.

2026-11-20 에 모든 Run 80개의 행을 모아 확인했다. 상태 칸은 `dispatchStatus`, worker 상태, `detail` 순서다.

| 행의 상태 | 표본 | 닫힌 이유 | 분류 |
| --- | --- | --- | --- |
| `failed`, `abandoned`, `terminal_missing` | 48 | 모두 복구 뒤 터미널이 사라졌다 | lost |
| `failed`, `failed`, `process_exited` | 74 | 사람이 터미널을 닫은 것 68건, 까닭을 모르는 프로세스 종료 6건 | 처음에는 error, 2026-12-06 부터 lost |
| `failed`, `failed`, `settled` | 22 | worker 가 실패(`--outcome failed`)로 보고했다 | error |
| `failed`, `stopped`, `process_stopped` | 43 | 멈추게 했다 | error |
| `failed`, `abandoned`, `abandoned` | 31 | 버렸다 | error |
| `failed`, `failed`, `agent_readiness` 와 `dispatch_input` | 38 | 띄우지 못했다 | error |

닫힌 이유는 `worker-show` 의 `lastFailure` 문구로 확인했다. 앞의 세 문구는 이렇다.

- `terminal_missing`: `The assigned worker terminal is no longer live after orchestration recovery.`
- `process_exited` 68건: `Terminal closed by operator request`
- `process_exited` 6건: `Agent process ended; this host cannot report why`

`process_exited` 는 사람이 닫은 것과 에이전트가 스스로 죽은 것이 섞여 있다. 2026-12-06 에 스스로 죽은 worker 의 워크트리가 지워져 끊김으로 옮겼다([machine-load 스펙](../machine-load/spec.md) DECISION9). 다만 PR 이 MERGED 면 이 값만으로는 남기지 않는다. 표본의 대부분처럼 사람이 닫은 것일 수 있다.

### 쓰지 않은 기록

사내 저장소 A 의 재부팅 표본은 `terminal_missing` 19건이다. worker 가 아니라 dispatch 행을 센 수다. 반납 시각이 모두 재부팅 1분여 뒤의 같은 초였다. 같은 때 Run 에는 제목이 `Worker lost without reporting` 이고 payload 가 `stopReason: lost` 인 멈춤 보고 10건이 왔다.

- 멈춤 보고: 메시지함을 따로 읽어야 하고, 오래된 메시지는 목록에서 밀려난다.
- `lastFailure` 문구: `worker-show` 를 dispatch 마다 불러야 한다.

### 끊긴 시각

행의 `resource.releaseCompletedAt` 을 쓰고, 없으면 `releaseRequestedAt` 을 쓴다. Orca 가 복구하며 dispatch 를 닫을 때 같은 시각에 반납하기 때문이다.

둘 다 없으면 doctor 만 `worker-show` 의 `dispatch.completedAt` 을 읽는다. 그것도 없으면 알리지 않는다.

## 가장 최근 dispatch

worker 목록은 최신 dispatch 를 먼저 낸다. 같은 Task 를 다시 띄워 재 보니 성공한 새 dispatch 가 버린 옛 dispatch 앞에 왔다. resume 도 같은 Run 에 연결한다.

Run 사이의 순서는 확인하지 못했다. 그래서 Run 마다 첫 행을 보고 하나라도 끊겼으면 남긴다. 틀리더라도 지우는 쪽이 아니라 남기는 쪽으로 틀린다.

첫 행이 살아 있지도 끝나지도 않은 상태일 때도 있다. dispatched 인데 worker 상태가 abandoned 인 것이 그렇다. 끊김인지 모르므로 남긴다(REQ7).

## 바뀌는 규칙

**"failed 는 끝남" 은 그대로 둔다.** 2026-10-30 의 이 규칙은 worker 상태를 정하는 `judge` 에 있다. `judge` 는 경로의 모든 행을 함께 본다. 끊긴 행을 끝난 것이 아니라고 바꾸면, 다시 띄워 일을 마친 경로도 옛 행 때문에 끝난 것으로 보지 못해 REQ2 를 지키지 못한다. 그래서 `heldDispatch` 를 따로 두고 정리 도구와 doctor 만 쓴다.

**머지 뒤 정리를 되풀이하지 않는다.** 마무리 명령(`finish-pr.ts`)은 워크트리가 남아 있으면 정리를 다섯 번까지 되풀이한다. 그 PR 의 워크트리를 끊긴 worker 나 이 세션의 기준 폴더라서 남긴 것이면 되풀이하지 않는다. 다른 워크트리의 `남김` 줄로는 멈추지 않는다.

그때 마무리의 결과는 worker 의 산출물이 있는지에 달려 있다. 산출물은 worker 가 보고서처럼 코디네이터에게 넘긴 파일이고 `from-workers/pr-<번호>` 에 있다.

- **산출물이 없다**: `정리 남음` 으로 넘어간다.
- **산출물이 있고 끊긴 worker 라서 남겼다**: 실패(FINISH-FAIL)로 끝난다. 산출물을 치우는 일이 워크트리 정리를 기다리기 때문이다.
- **산출물이 있고 기준 폴더라서 남겼다**: 실패로 두지 않는다. 다시 돌려도 결과가 같다. worker 가 끝난 것을 확인했으면 산출물을 휴지통으로 옮기고, 확인하지 못했으면 그대로 둔다.

**브랜치가 없는 워크트리도 남긴다.** 리뷰와 검증 워크트리, 저장소 밖의 detached 워크트리가 그렇다. 처음에는 다시 만들기 쉽다는 이유로 끊김을 확인하지 않고 지웠다. 그러자 끊긴 검증 worker 의 워크트리를 다시 띄우기 전에 지웠다(2026-12-06 테스트 감사).

**후속 검증 대기의 규칙은 두 번 바뀌었다.** 2026-11-04 에는 대기여도 워크트리와 브랜치를 지웠다. DECISION1 로 남기게 했다가 2026-11-24 에 다시 지우게 했다([스펙](spec.md#후속-검증-대기)).

## 검증

- `skills/orch/scripts/cleanup/cleanup-keep-lost.spec.ts`: 가짜 orca, 메모리 GitHub 와 임시 저장소로 요구사항을 본다. REQ3 자리에는 대기여도 지우는지 보는 테스트가 있다.
- `skills/orch/scripts/cleanup/cleanup-sweep-merge.spec.ts`: 머지 뒤 정리를 본다.
- 저장소 검증 명령 `claude plugin test .` 와 `node scripts/run-tests.ts`.
