# ADR-040: orch 와 work-board 의 스크립트는 빌드 없이 타입 제거로 실행하는 TypeScript 로 둔다

- **status**: `accepted`
- **영역**: `orch`
- **decision-type**: `architecture`
- **areas**: `operations`
- **현재 규칙의 원본**: [저장소 실행 규칙](../code-architecture.md#저장소-실행-규칙), [스크립트를 쓸 때](../contributing.md#스크립트를-쓸-때), 루트 `package.json`
- **결정**: orch 와 work-board 의 스크립트, 훅, 테스트는 TypeScript 로 쓰고 Node 의 타입 제거로 `.ts` 를 바로 실행한다. 빌드 단계와 빌드 산출물은 두지 않는다.
  테스트는 `node:test` 의 `*.spec.ts` 다. 최소 Node 버전은 [ADR-011](011-node-24-minimum.md) 이, npm 의존을 두는 방법은 [ADR-030](030-plugin-npm-dependencies.md) 이 정한다.
  [ADR-010](superseded/010-orch-typescript.md) 의 결정을 그 뒤 두 ADR 이 바꾼 부분까지 합쳐 다시 적은 것이다. 처음 결정은 사용자 결정 2026-10-24 다.
  같은 날 사용자는 옛 `.py` 명령 경로를 `orch doctor` 가 저장소 설정과 문서에서 찾아 새 명령을 안내하게 정했다.
- **맥락**: [ADR-010](superseded/010-orch-typescript.md) 은 Python 과 sh 로 흩어진 orch 스크립트를 TypeScript 로 한 번에 옮기기로 했다. 그 뒤 Node 22.18 최소 버전은 [ADR-011](011-node-24-minimum.md) 이 Node 24 로, "npm 의존을 두지 않는다" 는 orch 에 한해 [ADR-030](030-plugin-npm-dependencies.md) 이 바꿨다.
  부분 대체가 둘 겹쳐 [ADR-010](superseded/010-orch-typescript.md) 만 읽어서는 지금 규칙을 알 수 없었다. 옮기는 방식(한 번에 옮기기, 옛 `.py` 경로의 shim)은 이행 절차라 이 ADR 에 다시 적지 않는다. 남은 shim 은 [ADR-010](superseded/010-orch-typescript.md) 의 결과대로 다음 major 에서 지운다.
  옮긴 이유는 [ADR-010](superseded/010-orch-typescript.md) 의 맥락 그대로다. 공통 helper(orca 호출, `run()` 래퍼, pid 생존 확인)가 파일마다 복사돼 반환 형태와 timeout 이 제각각이었고, 복사본 사이의 차이가 사고로 이어졌다.
- **대안 기각**:
  - `tsc` 나 번들러로 빌드한다. 플러그인은 저장소를 그대로 복사해 설치하므로 빌드 산출물을 커밋해야 하고, 원본과 산출물이 어긋날 수 있다.
  - Bun 이나 Deno 로 돌린다. 설치된 머신이 적고, Claude Code 와 CI 가 이미 Node 를 쓴다.
  - 테스트를 `*.test.ts` 로 둔다. `claude plugin test .` 가 저장소 아래 모든 `*.test.ts` 를 `claude-code/testing` 환경에서 돌리므로 `node:test` 파일과 섞인다.
  - Python 에 남기고 공통 모듈만 정리한다. 이벤트 핸들러([ADR-009](009-orch-event-handlers.md))와 work-board 가 쓰는 언어와 갈린다. 사용자가 기각했다.
- **결과**:
  - 얻는 것: 공통 모듈이 한 벌이다. 핸들러, 코어, work-board 가 같은 런타임을 쓴다. `node --test` 가 파일마다 프로세스를 나눠 격리 실행용 러너가 필요 없다.
  - 감당할 것: 타입 제거가 지우는 문법만 쓴다. `enum`, `namespace`, 생성자 매개변수 속성을 쓰지 않고, 상대 import 에 `.ts` 확장자를 적고, 타입만 가져올 때 `import type` 을 쓴다.
  - 감당할 것: 낮은 Node 는 `.ts` 를 읽지 못하므로 버전 판정은 `.ts` 밖의 실행기에서 한다.
- **적용 범위**: 저장소 전체로 넓힌 규칙은 [ADR-025](025-script-runtime-typescript.md) 가 소유한다.
