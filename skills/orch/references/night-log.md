# 밤사이 기록

사용자가 자리에 없을 때 코디네이터가 대신 정한 일과 미룬 질문을 한 파일에 남기고, 다음 날 아침 코디네이터가 스스로 읽어 보고와 질문으로 바꾼다.
설계는 [`docs/features/orch-folder-roles/design.md`](../../../docs/features/orch-folder-roles/design.md) 의 "밤사이 기록 꼴" 과 "아침 처리와 진행 표시" 절이다. 날짜 경계와 파일 꼴은 `scripts/lib/records/night-log.ts`, 명령은 `scripts/night/night-log.ts` 머리 주석이 소유한다.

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
| `NIGHT-REPORT <보고서 경로>` 와 들여 쓴 본문 | 보고서 경로를 연다. 채팅에 무엇을 남길지는 [`user-report.md`](user-report.md) 의 「아침 요약」 이 정한다 |
| `NIGHT-REPORTED <날짜>` | 앞 실행에서 이미 보고했다. 다시 보고하지 않는다 |
| `NIGHT-ASK <보드 항목 id> <글>` | 보드의 결정 필요 항목에 새 질문이 들어갔다. 오늘 시작의 결정 목록에서 함께 묻고, 답을 받아 미뤄 둔 일을 이어 갈 때 해당 단계를 끝낸다 |
| `NIGHT-ASKED <id>` | 보드 항목을 이미 올렸다. `night-ask-`로 시작하는 옛 승인 카드의 경우 기존 카드의 미답 질문을 결정 목록에 함께 모은다. 채팅에서 답을 받으면 `orch board approval cancel <id> --reason chat`으로 닫는다 |
| `NIGHT-DONE <날짜> <경로>` | 그 기록을 휴지통으로 옮겼다. 할 일 없음 |
| `NIGHT-BROKEN <경로> <이유>` | 그 기록은 옮기지 않았다. 알림 형식은 [`user-report.md`](user-report.md) 를 따르고, 고칠지 물은 뒤 고쳤으면 `orch night morning` 을 다시 돌린다 |
| `NIGHT-NONE` | 처리할 기록이 없다 |
| `KNOWLEDGE-*` | 지식 묶음 단계의 줄이다. [`knowledge-candidates.md`](knowledge-candidates.md) 의 아침 묶음 절대로 처리한다 |

- 처리 도중 끊겨도 다시 돌리면 남은 항목부터 이어 간다. 같은 질문이 보드에 있으면 그 항목을 쓴다.
- 보고서 첫 줄에서 머지 완료 기록, 막힘 기록, 아침에 물을 것의 건수를 볼 수 있다. 머지와 막힘은 처리 기록에 적힌 표현을 기준으로 센다.
- 이 명령은 메인 코디네이터만 부른다. worker 는 부르지 않는다.
