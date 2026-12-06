# Phase 02. orch init 이 저장소를 읽어 제안과 정리 후보를 보여 준다

**Execution profile**: standard

## 목표

`orch init [--json] [--out <확인 파일 초안>]` 이 기준 브랜치, 필수 CI 체크, 검증 명령, 무거운 검사, 리뷰 봇, 보드 단계의 근거와 제안, 정리 후보, 설정 오류를 보여 준다. 설정과 지시서를 쓰지 않고 후보 명령을 실행하지 않는다.

**범위 외**: 적용(phase 3).

## 컨텍스트

**요구사항**: REQ4, REQ6, REQ7

**근거 문서**: `docs/features/orch-onboarding/design.md` "저장소 조사와 적용" 표, "실패와 일관성"

- 판정은 `scripts/core/init.ts`(순수 함수, core 경계 준수)가, 근거 수집은 `scripts/lib/init-evidence.ts` 가 맡는다. 명령은 `scripts/init/orch-init.ts`, 명령 표(`lib/commands.ts`)에 `init` 묶음을 더한다.
- 근거: 설정(`readConfigFile`), origin 기본 브랜치(`lib/git.ts` 의 `defaultBase`), 필수 체크(`lib/gh.ts` 의 `ruleChecks`, 테스트는 `GH` 환경 변수의 대역 gh), Git 이 추적하는 파일만(`git ls-files`): `package.json` 스크립트와 잠금 파일, `gradlew`/`build.gradle*`, `pom.xml`/`mvnw`, `Makefile`, `.github/workflows/*.yml` 의 `run:` 줄과 job 이름, 기여 안내(`CONTRIBUTING.md`, `docs/contributing.md`)의 코드 블록. 환경 파일과 비밀은 읽지 않는다.
- 필수 체크는 `ruleChecks(..., { reportDetails: true })` 로 읽는다. 요금제 제한(`planLimited`)과 조회 실패는 `hold` 다. `none`(CI 없음)은 추적하는 워크플로가 없고 규칙의 필수 체크도 없을 때만이다. 워크플로는 있는데 규칙이 비었으면 job 이름을 후보로 보이는 `choose` 다. 호스트와 slug 는 origin 주소에서 읽는다.
- 필수 확인 세 가지(기준 브랜치, 필수 체크, 검증 명령)는 `ready`(제안 하나), `choose`(후보 여럿, 고를 때까지 적용 안 함), `hold`(조회 실패, 직접 입력이나 유지 전까지 보류), `none`(CI 없음 확인 대기) 가운데 하나다.
- 정리 후보: 리터럴 기본값과 같은 명시 값, 생략과 같은 명시 null, 읽지 않는 옛 키. 짝 규칙이 있는 키와 계산되는 기본값은 후보로 내지 않는다. 지운 키(`REMOVED_CONFIG_KEYS`)는 `orch doctor migrate-hooks` 조치만 안내한다.
- 설정 문제(`problems`)는 위치와 조치를 보이고, 오류가 든 설정 파일에는 오류 수정만 받는다고 알린다.
- 확인 파일 초안(`--out`)은 코디네이터가 준 경로(보통 `orch paths tmp`)에만 쓴다. 초안은 대상 저장소, orch 루트, 제안 시점의 설정과 공통 지시서 지문(sha256 또는 없음), 필수 확인값마다 `choice`(`proposed`, `input`, `keep`, `none`)와 값, 빈 `changes` 목록을 담는다.

## 작업 항목

### 1. `scripts/core/init.ts`

후보 판정, 정리 후보, 제안 출력, 확인 파일 검사.
### 2. `scripts/lib/init-evidence.ts`

근거 수집과 지문.
### 3. `scripts/init/orch-init.ts`, `scripts/lib/commands.ts`.
### 4. `tests/init-propose.spec.ts`

대역 gh 로 필수 체크 있음, CI 없음, 조회 실패. 제안이 설정과 지시서를 쓰지 않고 후보 명령을 실행하지 않음(표지 파일로 확인). 모노레포 후보 여럿, 기준 브랜치 충돌, 정리 후보, 모르는 키와 잘못된 타입.

## 검증

```bash
node --test skills/orch/tests/init-propose.spec.ts skills/orch/tests/script-folders.spec.ts skills/orch/tests/core-config-schema.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/core/init.ts` | 신규 |
| `skills/orch/scripts/lib/init-evidence.ts` | 신규 |
| `skills/orch/scripts/init/orch-init.ts` | 신규 |
| `skills/orch/scripts/lib/commands.ts` | 수정 |
| `skills/orch/tests/init-propose.spec.ts` | 신규 |
