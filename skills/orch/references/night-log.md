# 밤사이 기록

사용자가 자리에 없을 때 대신 정한 일과 미룬 질문을 남기고, 다음 날 아침 보고와 질문으로 바꾸는 절차다.
설계는 [`docs/features/orch/orch-folder-roles/design.md`](../../../docs/features/orch/orch-folder-roles/design.md) 의 "밤사이 기록 꼴" 과 "아침 처리와 진행 표시" 절이다.
명령의 사용법은 동작마다의 `--help`(`orch night add --help`), 할 일은 출력 줄의 `다음:` 이 알린다. 사람 없는 원격 인스턴스는 쓰지 않는다([`unattended.md`](unattended.md)).

## 기록하는 때

시각과 상관없이, 사용자가 자리 비움을 말하지 않아도 그 자리에서 `orch night add` 로 적는다.

- `decided`: 사용자가 맡긴 결정을 대신 정했다.
- `handled`: 루프 알림이나 worker 의 막힘을 처리했다.
- `ask`: 물어야 하는데 답을 받을 수 없어 미뤘다. 질문, 배경, 권장안을 적는다.

## 아침 처리

처리하지 않은 기록 안내(훅, `NIGHT-LOG` 알림, doctor 줄)가 오면 다른 일보다 먼저 `orch night morning` 을 돌린다.

- `NIGHT-REPORT` 의 보고서를 연다. 채팅에 남길 말은 [`user-report.md`](user-report.md) 의 "아침 요약" 이 정한다. `NIGHT-REPORTED` 는 다시 보고하지 않는다.
- `NIGHT-ASK` 는 보드의 결정 필요 항목이 된 질문이다. 오늘 시작의 결정 목록에서 함께 묻는다.
- `NIGHT-BROKEN` 은 고칠지 사용자에게 묻는다.
- `KNOWLEDGE-*` 는 [`knowledge-candidates.md`](knowledge-candidates.md) 의 아침 묶음을 따른다.
