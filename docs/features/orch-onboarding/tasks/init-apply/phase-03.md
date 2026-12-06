# Phase 03. orch init --apply 로 확인받은 변경만 반영하고 안내를 쓴다

**Execution profile**: standard

## 목표

`orch init --apply <확인 파일>` 이 제안 시점과 파일 상태가 같을 때만 확인받은 설정 재정의와 검증 명령을 반영한다. 상태가 다르면 쓰지 않고 새 제안을 낸다. orch SKILL.md 에 처음 쓰기 절차를 둔다.

**범위 외**: 배포 뒤 실저장소 적용(REQ8, 머지 뒤 코디네이터).

## 컨텍스트

**요구사항**: REQ5, REQ6, REQ7

**근거 문서**: `docs/features/orch-onboarding/design.md` "저장소 조사와 적용", "실패와 일관성"

- 적용은 `scripts/lib/init-apply.ts` 가 맡는다. `updateConfig` 의 콜백 안에서 지시서 잠금을 잡아 설정, 지시서 순서를 지키고 두 지문을 다시 비교한다. 잠금은 재진입하지 않으므로 참고 파일 갱신은 잠금을 놓은 뒤 부른다. 설정 JSON 이 깨졌으면 설정 잠금만 직접 잡고 지시서만 다룬다.
- 기준 브랜치: worker 워크트리는 `origin/HEAD` 를 쓴다. 확인한 값이 `origin/HEAD` 와 같으면 쓰지 않고, 다르면 `finish.base_branch` 에 쓰고 `git remote set-head origin <브랜치>` 로 맞추라고 안내한다.
- 새 공통 지시서의 나머지 칸: 확인 파일의 `spec_values` 가 앞선다. 없으면 `READ_FIRST` 는 추적 중인 안내 문서 이름, `COMMIT_FORMAT`, `PR_FORMAT`, `DESIGN_DIR`, `REMOTE_ACCESS_RULE` 은 고정 문구(원격 접속 권한을 주지 않는다)로 채운다. `FORMAT_CMD` 는 명령이라 확인받은 값만 쓰고, 없으면 그 줄을 뺀다.
- 지운 키(`REMOVED_CONFIG_KEYS`)를 지우거나 바꾸는 변경은 거절하고 `orch doctor migrate-hooks` 를 안내한다.
- 설정: 필수 확인값의 선택을 재정의로 바꾼다(기준 브랜치는 `finish.base_branch`, 필수 체크는 `queue.required`, CI 없음은 `queue.allow_no_checks: true`). 제안 채택이 기본 동작과 같으면 쓰지 않는다. `changes` 의 `set`, `unset` 을 더한다. 검사표 `problems` 로 새 문제를 거절한다. 기존 문제가 있으면 그 경로를 고치는 변경만 받는다.
- 공통 지시서: 없으면 틀을 채워 만든다(자리표시자가 남으면 쓰지 않는다. 원격 접속 정책은 권한을 주지 않는 문장). 있으면 `verify` 표지 항목(없으면 phase 1 의 `findVerifyLine` 후보 하나)의 백틱 명령만 바꾼다. 후보가 없거나 여럿이면 쓰지 않고 위치를 안내한다.
- 파일마다 `atomicWrite` 로 바꾼다. 다른 파일의 변경을 되돌리지 않고, 재실행은 현재 상태로 남은 변경만 제안한다. 적용 뒤 참고 파일을 갱신한다(`refreshReference`, `create: true`).
- 문서: `skills/orch/SKILL.md` 처음 쓰기 안내, `skills/orch/references/onboarding.md`(신규, 확인 파일 형식과 재검토 절차), `docs/data-schema.md` 확인 파일, `skills/orch/changes/orch-init.minor.md`.

## 작업 항목

### 1. `scripts/lib/init-apply.ts`, `scripts/init/orch-init.ts` 의 `--apply`.
### 2. `tests/init-apply.spec.ts`

새 사본 생성, 기존 사본의 검증 줄만 변경, sync-common 왕복, 부분 적용, 정리 후보 적용, 상태 변경 시 거절과 새 제안, 오류 설정에서 다른 키 거절과 오류 수정 허용, 지시서 후보 여럿이면 지시서 보존.
### 3. 문서와 변경 조각.

## 검증

```bash
node --test skills/orch/tests/init-apply.spec.ts skills/orch/tests/init-propose.spec.ts
node scripts/run-tests.ts --changed
```

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ4 | 테스트 스크립트와 CI 워크플로가 있는 임시 저장소, 필수 체크를 돌려주는 대역 gh, 후보 명령이 실행되면 표지 파일을 만드는 스크립트 | CLI 진입점으로 `orch init` 을 실행한다 | 기준 브랜치, 필수 체크, 검증 명령 후보와 근거가 보이고 표지 파일, 설정, 지시서가 생기지 않는다 | 임시 저장소와 대역 gh | worker | 없음 | PR 전 |
| REQ5 | 공통 지시서가 없는 저장소와 검증 줄이 있는 저장소 | 제안의 확인 파일에 검증 명령을 넣어 `orch init --apply` 를 실행한다 | 새 사본은 틀을 채워 만들어지고, 기존 사본은 검증 줄의 명령만 바뀐다. 확인 전에는 두 파일이 그대로다 | 임시 저장소 | worker | 없음 | PR 전 |
| REQ6 | 기본값과 같은 명시 값과 옛 키가 있는 설정 | `orch init` 뒤 정리 후보 하나만 확인 파일에 넣어 적용한다 | 고른 키만 지워지고 다른 값은 그대로다. 지운 키는 조치 방법만 보인다 | 임시 저장소 | worker | 없음 | PR 전 |
| REQ7 | CI 없음, 조회 실패와 요금제 제한, 모듈 둘, 기준 브랜치 충돌, 모르는 키가 든 설정, 감지한 명령을 고친 입력 | 각각 `orch init` 과 `--apply` 를 실행한다 | 보류와 선택 대기 항목은 적용되지 않고, 오류가 든 설정에서는 오류 수정만 적용되고 공통 지시서의 검증 줄은 따로 적용된다. 고친 명령은 input 으로 적용된다. 확인 파일 뒤 설정이 바뀌면 쓰지 않고 새 제안이 나온다 | 임시 저장소와 대역 gh | worker | 없음 | PR 전 |
| REQ4 | 리뷰 워크플로와 Gradle 래퍼가 있는 저장소, 보드 설정이 없는 저장소 | `orch init` 을 실행한다 | 리뷰 봇, 무거운 검사, 보드 단계의 근거와 제안이 보이고 신뢰할 봇은 확인 전 설정에 들어가지 않는다 | 임시 저장소 | worker | 없음 | PR 전 |
| REQ7 | 이미 적용한 검증 명령의 실패 보고 | 코디네이터가 `skills/orch/references/onboarding.md` 의 재검토 절차대로 고친 명령을 사용자에게 확인받아 `--apply` 한다 | 후보 탐색 없이 검증 줄만 바뀐다 | 문서 대조 | worker | 없음 | PR 전 |

위 사례는 `skills/orch/tests/init-propose.spec.ts`, `skills/orch/tests/init-apply.spec.ts` 가 표현한다.

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/init-apply.ts` | 신규 |
| `skills/orch/scripts/init/orch-init.ts` | 수정 |
| `skills/orch/tests/init-apply.spec.ts` | 신규 |
| `skills/orch/SKILL.md` | 수정 |
| `skills/orch/references/onboarding.md` | 신규 |
| `docs/data-schema.md` | 수정 |
| `skills/orch/changes/orch-init.minor.md` | 신규 |
