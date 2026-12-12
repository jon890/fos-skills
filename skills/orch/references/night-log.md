# 밤사이 기록

사용자가 자리에 없을 때 코디네이터가 대신 정한 일과 미룬 질문을 한 파일에 남기고, 다음 날 아침 코디네이터가 스스로 읽어 보고와 질문으로 바꾼다.
설계는 [`docs/features/orch-folder-roles/design.md`](../../../docs/features/orch-folder-roles/design.md) 의 "밤사이 기록 꼴" 과 "아침 처리와 진행 표시" 절이다. 날짜 경계와 파일 꼴은 `scripts/lib/night-log.ts`, 명령은 `scripts/night/night-log.ts` 머리 주석이 소유한다.

사람 없는 원격 인스턴스는 밤사이 기록을 쓰지 않는다. `orch night add` 는 거절하고, 아침 처리와 안내도 돌지 않는다. 물을 것은 [`unattended.md`](unattended.md) 대로 `orch relay ask` 로 맥에 전한다.

## 기록하는 때

시각과 상관없이 아래 일이 생길 때마다 그 자리에서 적는다. 사용자가 자리 비움을 미리 말하지 않아도 적는다.

| 절 | 적는 일 | 명령 |
| --- | --- | --- |
| 대신 정한 결정 | 사용자가 맡긴 결정을 코디네이터가 대신 정했다 | `orch night add --section decided --text "<무엇을 왜 정했는지>"` |
| 처리한 알림과 막힘 | 루프 알림이나 worker 의 막힘을 코디네이터가 처리했다 | `orch night add --section handled --text "<알림이나 막힘과 한 일>"` |
| 아침에 물을 것 | 사용자에게 물어야 하는데 답을 받을 수 없어 미뤘다 | `orch night add --section ask --text "<질문, 배경, 권장안>"` |

- 글은 한 줄이다. 줄바꿈이 들면 거절한다.
- 기록은 `<orch 루트>/night-log/<날짜>.md` 하나다. 날짜는 한국 시간 새벽 6시로 나눈다. 06시 전에 적은 것은 전날 기록이다.
- 파일을 직접 고치지 않는다. 꼴이 깨진 기록에는 `add` 가 쓰지 않고 `NIGHT-BROKEN <경로> <이유>` 로 1 로 끝난다. `orch night check` 로 꼴을 미리 본다.

## 아침 처리

처리할 기록은 그 날짜 다음 날 06시가 지난 기록이다. 아래 셋 가운데 하나가 오면 다른 일보다 먼저 처리한다.

- 세션 시작이나 06시 뒤 첫 입력에 훅이 넣은 "처리하지 않은 밤사이 기록이 있다" 안내
- 상주 루프의 `NIGHT-LOG` 알림. 사용자 없이 이어진 세션을 깨운다
- `orch doctor` 의 `NIGHT-LOG` 줄
- 처리할 기록이 없어도 지식 묶음 할 일이 있으면 훅과 루프, doctor 가 같은 명령을 안내한다

```bash
orch night morning
```

출력 줄마다 이렇게 한다.

| 줄 | 할 일 |
| --- | --- |
| `NIGHT-REPORT <미리보기 경로>` 와 들여 쓴 본문 | 대신 정한 결정과 처리한 알림을 날짜별로 줄여 채팅으로 보고한다. 같은 본문이 요약 카드로도 보드에 올라가 있다고 한 줄 덧붙인다 |
| `NIGHT-REPORTED <날짜>` | 앞 실행에서 이미 보고했다. 다시 보고하지 않는다 |
| `NIGHT-ASK <카드 id> <글>` | 항목마다 결정 블록으로 묻는다([`replying.md`](replying.md) 의 사용자 결정 절). 보드 카드는 이미 올라가 있다. 답을 받으면 미뤘던 일을 이어 가고 `orch board approval cancel <카드 id> --reason chat` 으로 닫는다 |
| `NIGHT-ASKED <카드 id>` | 이미 올린 질문이다. 사용자 답이 없으면 그 카드를 가리켜 다시 묻는다 |
| `NIGHT-DONE <날짜> <경로>` | 그 기록을 휴지통으로 옮겼다. 할 일 없음 |
| `NIGHT-BROKEN <경로> <이유>` | 그 기록은 옮기지 않았다. 경로와 이유를 사용자에게 알리고, 고칠지 물은 뒤 고쳤으면 `orch night morning` 을 다시 돌린다 |
| `NIGHT-NONE` | 처리할 기록이 없다 |
| `KNOWLEDGE-*` | 지식 묶음 단계의 줄이다. [`knowledge-candidates.md`](knowledge-candidates.md) 의 아침 묶음 절대로 처리한다 |

- 처리 도중 끊겨도 다시 돌리면 올리지 않은 항목부터 이어 간다. 이미 보낸 요약과 질문 카드는 두 번 올라가지 않는다.
- 요약 카드는 읽음 표시만 받는다. 사용자가 누르면 카드를 닫는 것 말고 할 일은 없다.
- 이 명령은 메인 코디네이터만 부른다. worker 는 부르지 않는다.
