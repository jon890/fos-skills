# 0. 시작 점검의 doctor 출력 줄

`orch doctor` 는 스킬을 열 때 설치본, 실행 환경, 저장소 설정, 상주 루프를 점검한다.
**줄마다 할 일은 그 줄의 `다음:` 과 바로 아래 들여 쓴 명령을 따른다.** 줄의 뜻은 `scripts/doctor/orch-doctor.ts` 머리 주석이 설명한다.

## 세션을 열 때의 순서

- 저장소에서 처음 쓰거나 설정을 다시 볼 때는 `orch init` 으로 시작한다([`onboarding.md`](onboarding.md)).
- 압축 뒤에는 훅이 넣은 목록부터 본다. 항목마다 지금 상태를 확인해 이어 가거나 사용자에게 묻는다.
- `NIGHT-LOG` 줄이나 밤사이 기록 안내가 있으면 다른 일보다 먼저 [`night-log.md`](night-log.md) 대로 한다.
- `orch status` 에서 꺼진 상주 루프만 다시 시작한다.
- `orch worker adopt` 의 목록을 검토하고 이어받을 것에만 `--apply` 를 준다.
- 저장소의 `.orch/overlay.md` 는 worker 를 띄우기 전에 읽고, 스킬의 규칙과 다르면 오버레이를 따른다.

## 출력만으로 정할 수 없는 판단


| 줄 | 판단 |
| --- | --- |
| `SKIP-VERSION` | 원본과 비교하지 못했다는 알림이다. 그대로 진행한다 |
| `UNATTENDED` | [사람 없는 인스턴스의 코디네이터](unattended.md)를 먼저 읽는다 |
| `CLI-CONFLICT`, `CLI-NOT-ON-PATH` | 사용자에게 알린다 |
| `CLI-DEPS-MISSING <이유>` | 설정 검사만 건너뛰었다. `claude plugin update fos-skills@fos-skills` 나 플러그인 폴더의 `npm ci --ignore-scripts` 로 고친다 |
| `REVIEW-CI-UNSET` | 설정을 두면 [완료 검증](verification.md) 의 "리뷰는 설정한 결과로 본다" 를 따른다 |
| `BOARD-FEATURE-MISSING` | 후보가 하나면 안내된 `orch board set` 명령으로 경로를 바꾼다. 여럿이면 맞는 후보를 골라 그 경로를 준다 |
| `OLD-BOARD` | 다른 저장소나 홈의 공유 보드를 가리키는 `finish.board` 를 지우면 이 저장소의 보드를 읽게 된다 |
| `RUN-UNBOUND <Run>` | 앞 Run 을 이어받을 세션일 때만 안내된 명령으로 묶는다. Run 이 사라졌으면 `run-create` 뒤 루프를 시작한다 |
| 다른 Run 의 `LOOP-STALE` | 직접 멈추지 않고 `request send` 로 그 Run 에 알린다 |
| `LOOP-UPDATE-FAIL`(받은 알림) | 안내된 stop, start 명령으로 다시 시작한다 |
