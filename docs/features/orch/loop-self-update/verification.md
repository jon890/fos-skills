# 상주 루프 자동 재시작 검증 기록

- 상태: PR 전 인수 조건 REQ1-REQ8 통과. 실제 플러그인 업데이트로 다시 뜨는 것은 두 번 확인했다. 60분 상한을 실제 시간으로 기다리는 확인은 남아 있다.
- 원본: [스펙](spec.md), [설계](design.md), 당시 결정 기록(`git show 330dbf4:docs/adr/032-loop-bundle-handover.md`).
- 이 기록은 끝난 계획 폴더(`tasks/self-update/`)의 검증 계획과 결과를 옮긴 것이다. 계획 폴더는 이 PR 에서 지웠다.

## 요구사항별 인수 검증

실행 환경은 로컬 node, 임시 저장소·임시 설정 폴더·가짜 Orca CLI 다. 명령은 저장소 루트에서 실행한다.
검증 커밋은 PR #488 의 head `2dbbfccda15a838dcfea5bc7c1280104b6c1fd2b` 다. 구현자 테스트(`node scripts/run-tests.ts` 로 바뀐 orch 테스트 10개 파일)는 통과 10, 실패 0 이었고 CI `Tests` 도 통과했다.
독립 검증은 임시 저장소와 임시 `ORCH_DIR`·`CLAUDE_CONFIG_DIR`, 설치 캐시에 둔 PR head 사본 두 벌(1.0.0, 2.0.0)로 `bin/orch loop start --run r1` 경로를 지나게 했다. 이 저장소의 상주 루프는 건드리지 않았다.

| 요구사항 | 절차 | 기대 결과 | 관측 결과 |
| --- | --- | --- | --- |
| REQ1 | `skills/orch/tests/orch-loop-self-update.spec.ts` 의 「기다림」 사례. 설치 기록을 2.0.0 으로 바꾼다 | loop.log 에 `LOOP-STALE 1.0.0 2.0.0 <경로>` 한 줄. 기다리는 틱에 `LOOP-STALE`·`STALE-BUNDLE` 이 더 없음 | 통과. 마무리를 기다린 4틱 동안 `LOOP-STALE` 은 1줄, `STALE-BUNDLE` 은 0줄 |
| REQ2 | 같은 파일의 「넘기기」 사례. Run 두 개 등록 | `bundle=2.0.0`, 등록 목록이 같음, `--foreground` 루프 하나, 넘기는 동안 죽음으로 판정되지 않음, 다음 틱에 `STALE-BUNDLE` 없음 | 통과. 넘기기 전 `bundle=1.0.0 runs=["r1","r2"]`, 뒤 `bundle=2.0.0 runs=["r1","r2"]`. `LOOP-DEAD` 0건 |
| REQ3 | 「기다림」·「설정 오류」 사례, `loop-self-update.spec.ts` 의 `decide`·`busyReason` 사례 | 마무리가 사는 동안 기다리고 끝난 뒤 넘김. 60분 지남과 종료 코드 2 에서는 기다리지 않음. 다른 저장소의 큐는 세지 않음. 마무리 프로세스는 신호를 받지 않음 | 통과. 60분 상한은 실제로 기다리지 않고 `decide` 사례(59분 기다림, 60분 넘김)로만 확인 |
| REQ4 | 가짜 Orca CLI 의 전송 기록, `updatedText` 사례 | `LOOP-UPDATED` 가 Run 마다 하나. 본문에 저장소 이름과 두 버전. 버전이 같으면 두 경로 | 통과. `run:r1`, `run:r2` 에 한 건씩 바로 갔다 |
| REQ5 | 2.0.0 사본의 진입점이 곧바로 1 로 끝나게 한 「실패 되돌리기」 사례 | 옛 루프가 계속 돌고 잠금이 옛 pid. `LOOP-UPDATE-FAIL` 이 Run 마다 하나. 이후 세 틱 동안 다시 시도하지 않음 | 통과. 사람이 stop 뒤 start 로 다시 띄우면 다시 시도해 넘겼다 |
| REQ6 | `loop-tick-failure.spec.ts`, `notice-digest.spec.ts`, 설정 오류로 세 번 실패하는 사례 | 3번째 실패 틱에 원인 줄이 든 `WATCH-ERROR` 하나. 4·5번째는 없음. 성공 뒤 다시 세 번이면 하나 더 | 통과. 6번째 틱까지 추가 알림 없음, 성공 뒤 다시 실패시키자 한 건 더 |
| REQ7 | `orch-loop.spec.ts`, `orch-status.spec.ts` | `LOOP-ALIVE … bundle=<버전>`. 키가 없으면 `bundle=-`. 앞 칸 그대로 | 통과 |
| REQ8 | `waiting.md`, `SKILL.md`, 변경 조각을 읽고 korean-check 를 돌린다 | 다시 뜨는 조건, `LOOP-UPDATED`·`LOOP-UPDATE-FAIL`, 「이 버전 전에 띄운 루프는 한 번 `orch loop stop` 뒤 `orch loop start` 로 다시 띄운다」 문장 | 통과 |

## 실제 플러그인 업데이트 확인

검증 계획의 「PR 뒤」 REQ2 행(이 기능이 든 버전을 수동으로 한 번 다시 띄운 뒤, 다음 플러그인 갱신에서 사람 손 없이 다시 뜨는지 본다)은 2026-11-13 에 두 번 확인했다.
근거는 이 저장소 루프의 `.orch/state/loop.log` 와 코디네이터 Run 알림이다.

| 갱신 | 시각(UTC) | loop.log | Run 알림 |
| --- | --- | --- | --- |
| 18.14.0 → 18.15.0 | 14:08:21 틱 11 뒤 14:08:46 새 루프의 틱 1 | `LOOP-STALE 18.14.0 18.15.0 <18.15.0 진입점>`, `LOOP-HANDOVER 22943 18.14.0 18.15.0` | 「fos-skills 루프: 18.14.0 → 18.15.0 으로 다시 떴다」 |
| 18.15.0 → 18.16.0 | 15:29:17 틱 15 뒤 15:29:48 새 루프의 틱 1 | `LOOP-STALE 18.15.0 18.16.0 <18.16.0 진입점>`, `LOOP-HANDOVER 1963 18.15.0 18.16.0` | 「fos-skills 루프: 18.15.0 → 18.16.0 으로 다시 떴다」 |

두 번 모두 틱 번호가 이어지다 새 pid 의 틱 1 로 바뀌었고, 사람이 `orch loop stop`·`start` 를 부르지 않았다.

## 확인하지 못한 것

- 60분 상한을 실제 시간으로 기다리는 확인. 함수 판정 사례(`decide` 의 59분 기다림, 60분 넘김)로만 확인했다. 실제 환경에서 마무리나 머지 큐가 60분 넘게 도는 일이 생기기 전에는 확인할 수 없다.
- 위 두 번의 확인에서는 마무리나 머지 큐를 기다리는 `LOOP-STALE-WAIT` 경로를 지나지 않았다(두 번 모두 loop.log 에 `LOOP-STALE-WAIT` 없이 곧바로 넘겼다). 기다림 경로는 임시 설치본 시나리오로만 확인했다.

## 참고

새 설치본의 진입점이 망가진 채로 `LOOP-UPDATE-FAIL` 이 오면, 설치본의 실행기가 설치 기록을 따라 망가진 새 번들로 가므로 `orch loop stop` 이 듣지 않는다. 옛 번들의 루프 진입점 스크립트에 멈춤 옵션을 직접 줘서 멈췄다. 이 기능이 만든 문제가 아니라 범위 밖으로 남겼다.

## 문서 대조와 공통화 후보

| 문서 | 바뀐 사실 또는 영향 없음의 근거 | 처리 |
| --- | --- | --- |
| 기능 design.md | 머지 뒤 고친 두 가지(`--repo` 없는 머지 큐는 기다림에서 뺌, 연속 실패 알림 본문에 저장소 이름)가 이미 설계와 스펙에 반영돼 있다 | 정합 |
| 기능 spec.md | 인수 조건과 결정이 구현·검증과 어긋나지 않는다 | 정합 |
| 당시 결정 기록(`git show 330dbf4:docs/adr/032-loop-bundle-handover.md`) | 결정·대안 기각·결과가 설계 「다시 뜨는 차례」와 실제 두 번의 넘기기와 맞는다 | 정합 |

공통화 후보 없음: 이 기능이 다룬 규칙(번들 사이 넘기기 계약, 재시작 기다림 조건)은 당시 결정 기록(`git show 330dbf4:docs/adr/032-loop-bundle-handover.md`) 와 이 설계가 소유하고 다른 기능 스펙에 복제돼 있지 않다.
