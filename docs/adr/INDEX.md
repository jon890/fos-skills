# ADR 목록

결정이 필요하면 이 목록을 먼저 읽고 필요한 파일만 연다. 이 파일은 plan 스킬의 `adr-docs.ts write-index` 가 만든다. 직접 고치지 않는다.

## 현행

| 번호 | 영역 | 결정 | 상태 | 대체 관계 |
| --- | --- | --- | --- | --- |
| [ADR-006](006-work-board-in-plugin.md) | board | 작업 현황 창(work-board)을 이 플러그인의 구성 요소로 넣는다 | accepted | - |
| [ADR-007](007-codex-manifest-without-hooks.md) | repo | Codex 매니페스트에 worker 진행 검사 훅만 등록한다 | accepted | - |
| [ADR-008](008-orch-own-dir.md) | orch | orch 는 자기 작업 폴더 `.orch/` 를 갖고 `.omc` 에 기대지 않는다 | accepted | - |
| [ADR-009](009-orch-event-handlers.md) | orch | orch 는 저장소 고유 일을 단계 이벤트의 저장소 핸들러에 맡긴다 | accepted | - |
| [ADR-017](017-orch-migration-reserve.md) | merge | 마이그레이션 번호는 worker 가 만들기 전에 잠금을 걸고 예약한다 | accepted | - |
| [ADR-019](019-plugin-version-auto-bump.md) | repo | 플러그인 version 을 두고 main 에 머지될 때마다 GitHub Actions 가 올린다 | accepted | [ADR-038](038-pre-release-versions.md) |
| [ADR-023](023-version-at-merge.md) | repo | 스킬 버전과 CHANGELOG 절은 PR 이 아니라 머지 때 정한다 | accepted | [ADR-038](038-pre-release-versions.md) |
| [ADR-025](025-script-runtime-typescript.md) | repo | 저장소의 스크립트와 테스트를 TypeScript(Node 24) 하나로 둔다 | accepted | [ADR-030](030-plugin-npm-dependencies.md) |
| [ADR-026](026-docs-checks-at-authoring-time.md) | repo | 문서 링크와 ADR 검사는 plan 번들 검사기 하나가 작성 단계에서 맡는다 | accepted | - |
| [ADR-027](027-orca-message-wake.md) | orch | 코디네이터 깨우기는 Orca 메시지를 쓴다 | accepted | - |
| [ADR-028](028-orch-core-layer.md) | orch | 값 판정과 외부 실행을 폴더로 나눈다 | accepted | - |
| [ADR-029](029-board-write-lock.md) | board | 동시에 도는 보드 쓰기가 서로의 변경을 지우지 않게 `board.ts` 한 곳에서 막는다 | accepted | - |
| [ADR-030](030-plugin-npm-dependencies.md) | repo | 플러그인 루트의 package.json 으로 npm 의존을 두고 설치는 Claude Code 에 맡긴다 | accepted | - |
| [ADR-035](035-orch-main-coordinator.md) | orch | 저장소의 루프는 메인 코디네이터 Run 하나만 맡는다 | accepted | - |
| [ADR-036](036-worker-commit-korean-check.md) | orch | worker 의 한국어 표기 검사는 워크트리에 건 git 커밋 훅으로 한다 | accepted | - |
| [ADR-038](038-pre-release-versions.md) | repo | 외부 공개 전 플러그인과 스킬의 버전을 0.x로 관리한다 | accepted | - |
| [ADR-043](043-adr-technical-decisions-only.md) | repo | 새 ADR 은 기술 결정만 담는다 | accepted | - |
| [ADR-044](044-board-store-transaction.md) | board | 보드 쓰기는 잠금 안에서 계획 함수를 부르는 트랜잭션으로 하고 지문은 CLI 에만 둔다 | accepted | - |
| [ADR-045](045-config-key-table.md) | orch | 설정 키는 zod 없는 키 정의 표 하나를 원본으로 두고 명령은 타입 구역으로 읽는다 | accepted | - |
| [ADR-046](046-github-port-boundary.md) | orch | orch 의 PR 과 이슈 읽기와 쓰기는 gh 호출 한 벌 위에 얹은 GitHub 포트로 한다 | accepted | - |
| [ADR-051](051-verification-record-source.md) | merge | 독립 검증 기록의 원본은 orch 상태 파일의 사건 목록이다 | accepted | - |

## 대체됨

| 번호 | 영역 | 결정 | 상태 | 대체 관계 |
| --- | --- | --- | --- | --- |
| [ADR-002](superseded/002-plugin-version-is-commit-sha.md) | repo | 플러그인 버전을 쓰지 않고 커밋 SHA 를 버전으로 삼는다 | superseded | [ADR-019](019-plugin-version-auto-bump.md) |
| [ADR-012](superseded/012-orch-loop-multi-run.md) | orch | 상주 루프는 저장소마다 하나로 두고 여러 Run 을 맡는다 | superseded | [ADR-035](035-orch-main-coordinator.md), [ADR-027](027-orca-message-wake.md) |
