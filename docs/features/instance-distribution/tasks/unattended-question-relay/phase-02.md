# Phase 02. 질문 기록, orch relay 명령, --sync 연결, 가져오기

**Execution profile**: standard

## 목표

원격의 `orch relay ask`/`close` 와 맥의 `orch relay answer` 로 질문과 답이 Orca 메시지로 오가고, `--sync` 와 상주 루프가 받기와 다시 보내기를 하며, 맥이 `--pull` 로 기능을 가져온다.

**범위 외**: 안내 문서(phase 03). 밤사이 기록 멈춤은 밤사이 기록 구현이 아직 머지되지 않아 넣지 않는다(설계 "PR4 경계와 바꿀 파일").

## 컨텍스트

**요구사항**: REQ12, REQ20, REQ21, REQ22, REQ23, REQ24

**근거 문서**: `docs/features/instance-distribution/design.md` 의 "질문 기록" "원격 쪽 흐름" "맥 쪽 흐름" "다시 보내기와 주소 변경" "루프에서 도는 자리" "비공개 낱말 검사에 걸린 질문과 답" "가져오기" "실패와 일관성".

- 송신은 `board/board-handoff.ts` 의 `sendText`(경계 래퍼를 지나는 `orchestration send --on`)와 같은 꼴, 상대 확인은 `peerOfSender`, 잠금은 `lib/handoff-records.ts` 의 `lockFile(repo)` 다.
- 승인 카드는 `lib/approvals.ts` 의 `updateApprovals` 와 `core/approvals.ts` 의 `applyAdd`/`applyCancel`, 미리보기 자리는 `pathOf('previews', repo)`.
- 닫은 질문 기록은 `lib/questions.ts` 의 `dismissQuestion(id, reason)`. worker 전달은 `orch worker send` 를 프로세스로 부르고 짧은 출력 `REPLIED`/`SENT`/`no-wake`/`ENDED` 로 판단한다.
- 비공개 낱말 검사는 `lib/private-words.ts` 의 `readPrivateWords`, `textFindings`, `findingsText`.
- 명령 진입점은 명령 묶음 폴더에 둔다(`tests/script-folders.spec.ts`). 새 묶음 `relay` 를 명령 표에 등록하면 `scripts/relay/` 가 허용 폴더가 된다.

## 의도 메모

- 받은 메시지 처리는 `syncHandoffs` 가 질문 전달 제목을 골라 `lib/relay.ts` 의 처리 함수로 넘긴다. 받은편지함 조회를 두 번 하지 않는다(설계 DECISION24).
- worker 전달은 잠금 밖에서 한다(DECISION27). `--sync` 는 전할 목록을 돌려주고 잠금을 푼 뒤 전한다.

## 작업 항목

### 1. `skills/orch/scripts/lib/relay-records.ts`

`state/relay/<번호>.json` 읽기, 쓰기(임시 파일 rename), 목록, 정리 후보. 기록 꼴은 설계 "질문 기록" 표.

### 2. `skills/orch/scripts/lib/relay.ts`

- 원격 `askRelay`: 받은 인계 기록이 없으면 거절. 결정 블록 형식과 4개 한도, `시안:` 줄과 이 머신 절대경로 거절, confirm 의 GitHub 주소 확인, 비공개 낱말 검사(`RELAY-PRIVATE`, `--fallback` 은 고정 문장 notice). 같은 항목에 같은 해시의 열린 질문이 있으면 `RELAY-SAME` 과 worker 교체. `--revise` 는 다음 버전. 보낸 뒤 `dismissQuestion(<질문 id>, 'relayed <번호>')`, 질문한 worker 에게 `orch worker send --no-reply` 안내, 그 항목의 첫 열린 질문이면 보드 첫 미완료 단계를 `wait "맥에 질문을 전하고 답을 기다린다"` 로 바꾸고 `stepMark` 에 남긴다. 마지막 열린 질문이 닫히면 순서와 관계없이 `stepMark` 로 되돌린다.
- 원격 `closeRelay`: 잠금 안에서 `open` 이면 `closed`(`session`/`worker`)와 `RELAY-CLOSED-HERE`, `[orch 질문 닫힘]` 송신. 이미 답했으면 `RELAY-ALREADY-CLOSED` 와 1.
- 맥 `answerRelay`: notice 종류 거절, `MISSING` 대조, 비공개 낱말 검사(두 번째 걸림은 `RELAY-ANSWER-BLOCKED`, 카드는 열어 둠), 송신 뒤 카드 닫기(`--via chat` 이유 `chat`, `card` 는 `done`), `RELAY-ANSWERED`.
- 받기(`handleRelayMessage`): 맥은 질문을 받으면 기록과 카드 `relay-<번호>`(종류 `spec`, 제목 `[원격 <환경>] <이슈 제목> 질문`, 미리보기 `previews/relay-<번호>/r<버전>.md`, `--keep-open`, `then` 은 `orch relay answer <번호>`, notice 면 원격 세션 안내)를 올리고 `RELAY-QUESTION` 과 받음 `open`. 카드를 못 올리면 받음을 보내지 않고 처리하지 않은 채 둔다. 새 버전이면 같은 카드의 미리보기를 바꾼다. 원격은 답을 `open` 일 때만 적용하고(`applied`, 같은 답 다시 오면 `applied`, 그 밖은 `already-closed`), 되물음은 `RELAY-FOLLOWUP`. 닫힘을 받은 맥은 카드를 닫고 `by` 에 맞춘 `RELAY-CLOSED`. 받음 `already-closed` 는 `RELAY-LATE`.
- worker 전달은 잠금을 푼 뒤 `orch worker send --dispatch <d> --reply-to <질문 id>` 로 하고 `REPLIED`/`SENT` 일 때만 `deliveredAt`. `no-wake`, `ENDED`, 실패면 `RELAY-ANSWER`. `showRelay --delivered` 로 표시.
- `relayTick`: 질문, 닫힘 알림, 맥 답, 가져오기의 30분 다시 보내기와 그 뒤 알림. 원격 질문 무응답은 보드 단계를 `wait "맥이 응답하지 않는다. 답을 기다린다"` 로, 늦게 온 받음은 단계 표시를 되돌린다. `resendDue` 는 지금 경계 설정 주소로 보낸다.
- `relaySyncTick`: 열린 질문 기록, 이 저장소의 끝나지 않은 장부 줄, 이슈가 열린 받은 기록 중 하나가 있거나 분배를 켠 저장소에서 `--sync`, `relayTick`, 주소 변경 알림, 장부 다시 만들기를 한다. 루프가 처음 돌 때와 주 Run 이 바뀐 것을 볼 때 답하지 않은 `relay` 기록의 카드 `run` 을 옮기고 `RELAY-QUESTION` 을, 전하지 않은 답이 있으면 `RELAY-ANSWER` 를 한 번 다시 낸다(기억은 `state/relay/.notice.json` 의 마지막 Run).

### 3. `skills/orch/scripts/relay/relay.ts` 와 `lib/commands.ts`

`orch relay ask|answer|close|show|status` 를 등록한다. 짧은 출력은 설계의 `RELAY-*` 줄.

### 4. `board/board-handoff.ts`, `lib/handoff-records.ts`

`--sync` 가 질문 전달 제목과 `[orch 가져오기]` 를 처리하고, `--relay-only` 는 그 제목만 본다. `--pull <인계 번호>` 송신(보낸 기록이 있고 장부 줄이 끝나지 않았고 환경으로 알아보는 상대일 때만), `--return` 은 처리하지 못한 가져오기 요청이 있을 때만 허용하고 `--question` 을 사용법과 머리 주석에서 지운다. 원격 `--sync` 는 가져오기를 받으면 열린 질문을 `closed`(`pull`)로 닫아 알린 뒤 잠금 밖에서 되돌림을 부른다. 같은 실패 이유는 `pullFailedReason` 으로 한 번만 알리고, 커밋과 push 실패만 다음 `--sync` 가 이어 간다. 맥 `--sync` 는 되돌아온 인계를 받으면 그 기능의 `relay` 기록과 카드를 닫는다. `adoptAddress` 는 그 상대의 끝나지 않은 질문 기록에 `resendDue` 를 적는다. 요약 고정 문장은 `사용자 요청으로 맥으로 가져온다.`. 기록 칸 `pullRequestedAt`, `pullRetriedAt`, `pullNoticedAt`, `pullFailedReason`.

### 5. 루프와 정리

`loop/steps/distribute.ts` 가 `relaySyncTick` 을 먼저 부르고 GitHub 에 닿지 않는 틱에도 그것만 부른다. `lib/distribute.ts` 의 `distributeTick` 에서 `--sync`, 주소 알림, 장부 다시 만들기를 뺀다. `cleanup/steps/state.ts` 가 `state/relay/` 를 정리한다.

### 6. 테스트

`tests/relay-flow.spec.ts`(두 상태 폴더와 가짜 orca 로 ask → 카드 → answer → 적용과 worker 전달, 되물음, 거절들), `tests/relay-race.spec.ts`(close 와 답의 엇갈림, 중복, stale), `tests/relay-tick.spec.ts`(시계를 바꾼 다시 보내기, 무응답 표시, 주소 변경 resendDue, 분배 꺼짐과 GitHub 없는 틱), `tests/handoff-pull.spec.ts`(가져오기), 기존 `handoff-return*.spec.ts` 와 `distribute-tick*.spec.ts`, `loop-distribute-step.spec.ts` 갱신.

## 검증

```bash
node --test skills/orch/tests/relay-flow.spec.ts skills/orch/tests/relay-race.spec.ts skills/orch/tests/relay-tick.spec.ts skills/orch/tests/handoff-pull.spec.ts skills/orch/tests/handoff-return.spec.ts skills/orch/tests/handoff-return-push.spec.ts skills/orch/tests/loop-distribute-step.spec.ts skills/orch/tests/script-folders.spec.ts
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/lib/relay-records.ts` | 신규 |
| `skills/orch/scripts/lib/relay.ts` | 신규 |
| `skills/orch/scripts/relay/relay.ts` | 신규 |
| `skills/orch/scripts/lib/commands.ts` | 수정 |
| `skills/orch/scripts/board/board-handoff.ts` | 수정 |
| `skills/orch/scripts/lib/handoff-records.ts` | 수정 |
| `skills/orch/scripts/lib/distribute.ts` | 수정 |
| `skills/orch/scripts/loop/steps/distribute.ts` | 수정 |
| `skills/orch/scripts/cleanup/steps/state.ts` | 수정 |
| `skills/orch/tests/relay-flow.spec.ts` | 신규 |
| `skills/orch/tests/relay-race.spec.ts` | 신규 |
| `skills/orch/tests/relay-tick.spec.ts` | 신규 |
| `skills/orch/tests/handoff-pull.spec.ts` | 신규 |
| `skills/orch/tests/handoff-return.spec.ts` | 수정 |
| `skills/orch/tests/handoff-return-push.spec.ts` | 수정 |
| `skills/orch/tests/loop-distribute-step.spec.ts` | 수정 |
| `skills/orch/scripts/core/relay.ts` | 수정 |
| `skills/orch/scripts/loop/orch-loop.ts` | 수정 |
| `skills/orch/tests/relay-world.ts` | 신규 |
| `skills/orch/tests/relay-fake-send.ts` | 신규 |
| `skills/orch/tests/handoff-world.ts` | 수정 |
| `skills/orch/tests/distribute-driver.ts` | 수정 |
