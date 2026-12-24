# ADR-025: 저장소의 스크립트와 테스트를 TypeScript(Node 24) 하나로 둔다

- **status**: `accepted`
- **영역**: `repo`
- **decision-type**: `architecture`
- **areas**: `quality, operations`
- **현재 규칙의 원본**: [저장소 실행 규칙](../code-architecture.md#저장소-실행-규칙), [스크립트를 쓸 때](../contributing.md#스크립트를-쓸-때), [`scripts/repo-checks/runtime-policy.json`](../../scripts/repo-checks/runtime-policy.json), 이행 순서는 [node-runtime 스펙](../features/repo/node-runtime/spec.md)
- **결정**: 저장소의 스크립트, 검사기, git 훅, 테스트는 TypeScript 로 쓰고 Node 24 의 타입 제거로 바로 실행한다. Python 과 셸 파일을 두지 않는다.
  JS 는 타입 제거가 미치지 않는 진입에만 쓴다. 확장자 없는 git 훅과 실행기, 옛 이름 진입, 이미 있는 work-board hooks 모듈이 여기 해당한다.
  스킬과 도구는 자기 폴더와 Node 내장 모듈만 import 한다. 사용자 결정 2026-11-04, 2026-11-05.
  빌드 단계와 빌드 산출물은 두지 않는다. 테스트는 `node:test` 의 `*.spec.ts` 다. CI 는 최소 버전인 Node 24 로 돌고 `NODE_COMPILE_CACHE` 를 켠다.
  처음에는 orch 와 work-board 에만 정했다가 저장소 전체로 넓혔다. 언어는 사용자 결정 2026-10-24, 최소 Node 24 는 사용자 결정 2026-10-25 다.
  같은 2026-10-24 에 사용자는 옛 `.py` 명령 경로를 `orch doctor` 가 저장소 설정과 문서에서 찾아 새 명령을 안내하게 정했다.
- **합침(2026-12-24)**: orch 와 work-board 의 언어(040번)와 최소 Node 버전(011번) 기록을 이 문서로 모았다. 원문은 `git show 330dbf4:docs/adr/040-orch-typescript-runtime.md` 와 `git show 330dbf4:docs/adr/011-node-24-minimum.md` 다.
- **대체된 부분**: 「Node 내장 모듈만 import 한다」 와 「npm 의존을 두지 않는다」 는 orch 에 한해 [ADR-030](030-plugin-npm-dependencies.md) 이 바꿨다.
  「자기 폴더만 import 한다」 는 팀 저장소로 내보내는 스킬과 `machine-cleanup` 에만 남는다. 그 밖의 플러그인 스킬은 `modules/` 를 바로 import 한다([node-runtime 설계](../features/repo/node-runtime/design.md) DECISION14).
- **맥락**: orch, work-board, inbox 를 옮긴 뒤에도 다른 스킬과 저장소 관리 명령에 Python 124개 파일(약 2만 3천 줄)과 셸 16개가 남았다(2026-11-05 실측).
  두 언어가 같은 꼴의 helper(옵션 줄임 처리, JSON 출력 꼴, 셸 인용)를 따로 두었고, 테스트도 `node --test` 와 `unittest` 두 벌로 돌았다.
  사용자는 한 언어로 유지보수, 테스트와 실행 속도, python3 가 없는 환경 지원을 얻으려 했다(스펙 DECISION1).
  orch 에서는 공통 helper(orca 호출, `run()` 래퍼, pid 생존 확인)가 파일마다 복사돼 반환 형태와 timeout 이 달랐고, 복사본의 차이가 사고로 이어졌다. 지시서 삭제 경로 셋 가운데 하나만 살아 있는 dispatch 를 확인하지 않았고, pid 확인 하나는 EPERM 을 죽음으로 읽었다.
  Node 22 는 2027-04-30, Node 24 는 2028-04-30 에 지원이 끝난다. 컴파일 캐시는 Node 24 에서만 타입을 제거한 `.ts` 에 듣는다(실측: 기동이 `merge_queue.ts` 161ms 에서 108ms, `cleanup-sweep.ts` 84ms 에서 38ms). Node 22.23 에서는 차이가 없었다.
  팀 저장소는 스킬 폴더만 복사해 가고, 플러그인 캐시도 스킬 폴더 밖 배치를 보장하지 않는다. 그래서 스킬 밖의 공용 코드를 import 하면 팀 사본에서 경로가 깨진다(설계 「따로 놓이는 스킬은 자기 폴더 안만 import 한다」).
- **대안 기각**:
  - Python 을 유지하고 공통 모듈만 정리한다: 두 언어가 공통 helper 와 테스트 도구를 두 벌 두고, 이벤트 핸들러([ADR-009](009-orch-event-handlers.md))와 보드가 쓰는 언어와 갈린다. 사용자가 기각했다.
  - orch 의 모듈을 하나씩 단계로 옮긴다: 두 언어의 공통 모듈이 오래 함께 있어 같은 버그를 두 번 고친다. 사용자가 기각했다.
  - 셸 한 줄 진입을 허용한다: 사용자가 예외 없이 옮기기로 했다. 확장자 없는 진입도 node shebang 으로 돈다.
  - `tsc` 나 번들러로 빌드한다: 플러그인은 저장소를 그대로 복사해 설치하므로 산출물을 커밋해야 하고, 원본과 산출물이 어긋날 수 있다.
  - Bun 이나 Deno 로 돌린다: 설치된 머신이 적고, Claude Code 와 CI 가 이미 Node 를 쓴다.
  - 테스트를 `*.test.ts` 로 둔다: `claude plugin test .` 가 저장소의 모든 `*.test.ts` 를 `claude-code/testing` 환경에서 돌려 `node:test` 파일과 섞인다.
  - Node 22 에 남는다: 컴파일 캐시를 쓰지 못하고 지원이 먼저 끝난다.
  - CI 를 Node 22 와 24 두 벌로 돌린다: 작업이 두 배이고 시간은 느린 Node 22 쪽이 정한다.
  - Node 26 으로 올린다: 결정 당시 2026-10-28 의 LTS 전환 직후라 깔린 머신이 적었다.
  - 저장소 공용 helper 를 import 한다: 팀 플러그인 안 스킬에서 경로가 깨진다. 원본을 한 곳에 두고 복사본을 테스트로 대조한다.
- **결과**:
  - 얻는 것: 스크립트와 테스트가 한 언어로 돌고, python3 가 없는 환경에서도 스킬이 돈다.
  - 얻는 것: 저장소 검사가 허용 목록 밖의 새 Python·셸 파일과 JS 진입을 파일 이름과 함께 막는다. 옮기는 동안 남은 일이 정책 파일 하나에 보인다.
  - 감당할 것: Python `re` 와 JS RegExp 의 뜻이 다른 글자(`\w`, `\d`, `\b`)를 옮길 때마다 명시 문자 클래스로 바꿔야 한다.
  - 감당할 것: 공용 helper 의 복사본을 원본과 맞춰 두어야 한다.
  - 감당할 것: 이행하는 동안 팀 저장소의 사본은 옛 Python 에 머물러 원본과 어긋난다.
  - 감당할 것: 타입 제거가 지우는 문법만 쓴다. `enum`, `namespace`, 생성자 매개변수 속성을 쓰지 않고, 상대 import 에 `.ts` 확장자를 적고, 타입만 가져올 때 `import type` 을 쓴다.
  - 감당할 것: 낮은 Node 는 `.ts` 를 읽지 못한다. orch 는 `.ts` 밖의 실행기 `bin/orch` 가 버전을 보고 `NODE-TOO-OLD` 로 멈춘다. 그 밖의 명령은 안내 없이 실패한다.
- **적용 범위**: 규칙은 [`../code-architecture.md`](../code-architecture.md) 「저장소 실행 규칙」, 남은 파일과 허용 진입은 `scripts/repo-checks/runtime-policy.json`, 이행 순서는 `docs/features/repo/node-runtime/spec.md` 가 소유한다.
