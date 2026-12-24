# ADR 목록

결정이 필요하면 이 목록을 먼저 읽고 필요한 파일만 연다. 이 파일은 plan 스킬의 `adr-docs.ts write-index` 가 만든다. 직접 고치지 않는다.

## 현행

| 번호 | 영역 | 결정 | 상태 | 대체 관계 |
| --- | --- | --- | --- | --- |
| [ADR-006](006-work-board-in-plugin.md) | board | 작업 현황 창은 따로 배포하지 않고 이 플러그인 안에 넣는다 | accepted | - |
| [ADR-009](009-orch-event-handlers.md) | orch | 저장소마다 다른 일은 orch 가 단계마다 부르는 TypeScript 파일에 맡긴다 | accepted | - |
| [ADR-019](019-plugin-version-auto-bump.md) | repo | 플러그인 버전은 main 에 머지될 때마다 GitHub Actions 가 올린다 | accepted | - |
| [ADR-023](023-version-at-merge.md) | repo | 스킬 버전은 PR 이 아니라 머지된 뒤에 변경 이력 조각을 모아 올린다 | accepted | - |
| [ADR-025](025-script-runtime-typescript.md) | repo | 스크립트와 테스트는 모두 TypeScript 로 쓰고 빌드 없이 Node 24 로 실행한다 | accepted | [ADR-030](030-plugin-npm-dependencies.md) |
| [ADR-026](026-docs-checks-at-authoring-time.md) | repo | 문서 링크와 ADR 검사는 CI 가 아니라 문서를 쓰는 단계에서 검사기 하나로 한다 | accepted | - |
| [ADR-027](027-orca-message-wake.md) | orch | 쉬고 있는 코디네이터 세션은 직접 만든 대기 프로세스가 아니라 Orca 메시지로 깨운다 | accepted | - |
| [ADR-028](028-orch-core-layer.md) | orch | 판단하는 코드와 명령을 실행하는 코드를 나눈다 | accepted | - |
| [ADR-029](029-board-write-lock.md) | board | 보드 파일은 파일 잠금을 잡고 써서 동시에 도는 프로세스가 서로의 변경을 지우지 않게 한다 | accepted | - |
| [ADR-030](030-plugin-npm-dependencies.md) | repo | npm 패키지는 package.json 에 적고 설치는 Claude Code 의 플러그인 설치 기능에 맡긴다 | accepted | - |
| [ADR-036](036-worker-commit-korean-check.md) | orch | worker 가 쓴 한국어 문서의 금지 표현은 에이전트의 훅이 아니라 git 커밋 훅으로 검사한다 | accepted | - |
| [ADR-043](043-adr-technical-decisions-only.md) | repo | ADR 에는 다른 선택지를 두고 고른, 되돌리기 어려운 기술과 구조만 남긴다 | accepted | - |
| [ADR-044](044-board-store-transaction.md) | board | 보드 변경은 잠금 안에서 계산해 전부 저장하거나 전부 취소한다 | accepted | - |
| [ADR-045](045-config-key-table.md) | orch | 설정 키의 이름, 값 형식, 기본값은 코드의 표 하나에만 적는다 | accepted | - |
| [ADR-046](046-github-port-boundary.md) | orch | orch 는 GitHub 을 인터페이스 하나로만 부르고 테스트에서는 메모리 구현으로 바꾼다 | accepted | - |

## 대체됨

| 번호 | 영역 | 결정 | 상태 | 대체 관계 |
| --- | --- | --- | --- | --- |
| [ADR-002](superseded/002-plugin-version-is-commit-sha.md) | repo | 플러그인 버전을 적지 않고 커밋 번호를 버전으로 쓴다 | superseded | [ADR-019](019-plugin-version-auto-bump.md) |
| [ADR-012](superseded/012-orch-loop-multi-run.md) | orch | 상주 루프는 저장소마다 하나만 두고 여러 세션이 함께 쓴다 | superseded | [ADR-027](027-orca-message-wake.md) |
