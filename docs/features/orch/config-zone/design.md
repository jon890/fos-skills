# 설정 타입 구역 기술 설계

스펙: [spec.md](spec.md). 장기 결정의 이유는 [ADR-045](../../../adr/045-config-key-table.md) 가 갖는다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | zod 없는 **설정 키 정의 표**(`core/config-keys.ts`)에 키마다 값 꼴, null 처리, 기본값, 설명을 둔다. 옮긴 절의 아는 키 목록과 검사표 항목은 이 표에서 만든다. 표와 검사표의 키 집합이 다르면 타입 검사와 테스트가 실패한다 |
| REQ2 | 명령은 **설정 타입 구역**(`core/config-zone.ts`)의 `readKeys` 로 자기가 읽는 키만 받는다. 생략한 키에는 표의 기본값이 채워진다. 기본값 상수는 표 한 곳에 두고 읽는 코드는 표에서 가져온다 |
| REQ3 | 표와 타입 구역은 zod 와 검사표를 불러오지 않는다. 검사표(`core/config-schema.ts`)는 표를 불러오지만 반대 방향은 없다. 루프와 worker 명령이 검사표에 이르지 않는지 정적 테스트로, zod 를 찾지 못하는 환경에서 루프가 도는지 실행 테스트로 본다 |
| REQ4 | 타입 구역은 부른 키의 값만 표의 값 꼴로 판정하고, 틀리면 한 꼴의 메시지로 `ConfigError` 를 던진다. 명령은 지금처럼 종료 코드 2 로 바꾼다 |
| REQ5 | `orch config show --all` 은 지금처럼 검사표의 `activeKeys` 를 읽는다. 옮긴 절의 설명, 기본값, null 설명은 표에서 온다. 읽는 코드가 표의 기본값을 쓰는지는 실제 읽는 함수를 빈 설정으로 불러 대조한다 |
| REQ6 | 절 묶음마다 PR 을 나누고, 옮기지 않은 절은 지금 코드(`section`, `*_KEYS`)로 계속 읽는다. 설정 파일 꼴과 키 이름은 그대로라 기존 파일이 고침 없이 읽힌다 |
| REQ7 | 타입 구역은 값을 캐시하지 않는다. 명령이 지금 `loadConfig` 를 부르던 때 그대로 부르고 그 결과를 넘긴다 |

## 책임과 경계

| 모듈 | 맡는 것 | 불러오는 것 |
| --- | --- | --- |
| `core/config-keys.ts` (새) | 설정 키 정의 표, 값 꼴 함수, 기본값 상수, `DefaultInfo`, `FieldDoc`, `KeyDoc` 타입 | `core/json.ts`, `core/regexp.ts` 처럼 아무것도 불러오지 않는 core 모듈만 |
| `core/config-zone.ts` (새) | `readKeys`, 오류 메시지 함수 `configError`. 절 꺼내기, 모르는 키 검사, 값 꼴 판정, 기본값 채우기 | `core/config.ts`, `core/config-keys.ts` |
| `core/config.ts` | `ConfigError`, 절 이름 목록, 옮기지 않은 절의 `*_KEYS` 와 `section`. 옮긴 절의 `*_KEYS` 는 표에서 만든다 | `core/config-keys.ts` 추가 |
| `core/config-schema.ts` | zod 검사. 옮긴 절은 표의 값 꼴을 먼저 돌리고 엄격한 검사만 더한다. `docOf`, `activeKeys` 와 표에서 옮긴 타입은 지금 이름으로 다시 내보낸다 | `core/config-keys.ts` 추가 |
| 읽는 명령(`loop/steps/context.ts`, `lib/advance/movement.ts`, `lib/github/gh.ts`, `core/refresh.ts`, `queue/steps/setup.ts`, `queue/notify-conflicts.ts`) | 자기가 읽는 키를 `readKeys` 로 받는다 | `core/config-zone.ts` |

의존 방향은 `config-keys` ← `config` ← `config-zone` ← 명령이고, `config-keys` ← `config-schema` 가 따로 있다.
`core-boundary.spec.ts` 는 `import type` 도 의존으로 센다. 표가 `config.ts` 의 `Section`, `Config` 를 타입으로만 불러와도 순환으로 실패하므로, 표는 절 이름을 글자로 직접 쓴다. 같은 이유로 표는 `ConfigError` 를 던지지 않고 이유 글을 돌려주며, 기본값 상수를 표가 갖는다.
지금 `core/loop.ts` 의 `DEFAULT_TICK_SEC`, `DEFAULT_STALL_TICKS`, `core/movement.ts` 의 `DEFAULT_IDLE_MIN`, `lib/coordinator/notice-digest.ts` 의 `DEFAULT_DIGEST_SEC`, `lib/worker/stall-retry.ts` 의 `DEFAULT_STALL_ERROR_RETRIES`, `loop/steps/context.ts` 의 `DEFAULT_REQUEST_ACK_SEC` 는 표의 값을 다시 내보내는 이름으로 바꾼다. `loop/steps/context.ts` 안에 따로 적은 `const DEFAULT_TICK_SEC = 300` 은 지운다.
`lib/setup/config-reference.ts` 처럼 검사표에서 `KeyDoc` 타입을 불러오는 곳은 검사표가 다시 내보내므로 바꾸지 않는다.

새 서비스나 새 파일 형식은 만들지 않는다. `loadConfig` 의 파일 단위 검사(깨진 JSON, 모르는 절, 지운 절과 키)는 지금 자리에 둔다.

## 인터페이스와 데이터

### 키 정의 표의 꼴

```ts
// 값 꼴. 던지지 않고 결과를 돌려준다. at 은 하위 키 경로(stall_ticks.error 같은 것)다
type Form<T> = (raw: unknown) => { ok: true; value: T } | { ok: false; reason: string; at?: string }

type KeyDef<T, R> = {
  form: Form<T>
  nullIsAbsent: boolean       // true 면 null 을 생략과 같게 보고 기본값을 채운다. false 면 null 도 form 이 판정한다
  default: DefaultInfo        // 지금 config-schema.ts 의 value | none | computed 를 옮긴다
  text: string
  nullNote?: string           // show --all 이 null 값 뒤에 붙이는 설명. 지금 orNull 이 하던 일이다
  status?: 'legacy'           // 읽지 않는 옛 키(DECISION8). form 은 무엇이든 받는다
  fields?: Record<string, FieldDoc>
  readers?: Record<string, Form<T>>  // 공통 꼴과 다르게 읽는 명령의 꼴. 이름은 읽는 명령이다
  fill: (raw: unknown) => R   // value 기본값이면 R = T, none·computed 면 R = T | undefined
}

export const PIPELINE = {
  tick_sec: valued(positiveNumber, DEFAULT_TICK_SEC, '상주 루프의 틱 간격(초)', { nullIsAbsent: true }),
  ...
} as const satisfies SectionKeys
export const CONFIG_KEYS = { pipeline: PIPELINE } // 옮긴 절만 더한다
```

`valued`, `optional`, `computedBy`, `legacy` 네 도우미가 `KeyDef` 를 만든다. 설명과 기본값 설명은 지금 검사표의 문구를 글자 그대로 옮긴다. 바꾸면 `show --all` 출력이 달라진다.
값 꼴 함수(`positiveNumber`, `nonNegativeInt`, `bool`, `listOfNonEmptyStrings`, `numberLike` 같은 것)도 같은 파일에 둔다.
값 꼴은 **그 키를 읽는 명령이 지금 거절하는 값만 거절한다**. 정규식 컴파일처럼 읽는 쪽이 지금 하는 거절도 값 꼴에 넣는다. 그래야 검사표가 같은 판정을 돌린다. 값 범위 상한처럼 읽는 쪽이 받지만 뜻대로 돌지 않는 값은 검사표만 막는다.
`Object.keys(PIPELINE)` 가 아는 키 목록이라, `PIPELINE_KEYS` 는 이 표에서 만든 값이 된다. 키 순서는 `show --all` 의 행 순서라 지금 검사표의 선언 순서를 지킨다.

### 명령이 받는 interface

```ts
// 절을 꺼내 모르는 키를 막고(DECISION7), keys 의 값만 값 꼴로 판정해 기본값을 채운다
readKeys<S extends ZoneSection, K extends keyof Keys<S>>(config: Config, section: S, keys: readonly K[], opts?: { reader?: string }): { [P in K]: Filled<S, P> }
```

`Filled` 는 표의 `fill` 반환 타입이라, `tick_sec` 은 `number`, `slow_sec` 은 `number | undefined` 로 받는다. 명령은 `as` 나 `unknown` 을 쓰지 않는다.
설정 객체는 부르는 쪽이 `loadConfig` 로 읽어 넘긴다. 타입 구역은 파일을 읽지 않고 모듈 안에 값을 두지 않는다. 다시 읽는 때는 지금 명령 코드가 정한다(REQ7, DECISION10).

### 명령마다 다른 너그러운 읽기

DECISION3 을 지키는 규칙은 넷이다.

1. **부른 키만 판정한다.** `readKeys` 는 `keys` 에 없는 키의 값을 보지 않는다. 같은 절의 다른 키가 틀려도 멈추지 않는다. 지금 `refreshSettings` 가 `refresh_slots` 가 0 이면 나머지 키를 읽지 않는 것처럼 조건부로 읽는 명령은 `readKeys` 를 두 번 나눠 부른다.
2. **null 은 키마다 지금 동작대로 둔다.** 지금 `??` 로 읽던 키는 `nullIsAbsent: true` 라 null 이면 기본값을 받는다. `!== undefined` 로 읽던 키는 `false` 라 null 이 값 꼴에서 거절된다.
3. **모르는 키 검사는 절 단위로 지금처럼 한다.** 아는 키 목록이 표에서 오므로 명령마다 넘기던 목록이 어긋날 일이 없다.
4. **값 꼴이 명령마다 다르면 표에 공통 꼴과 명령별 꼴을 함께 둔다.** 다른 명령은 `readKeys(..., { reader: '<명령>' })` 로 자기 꼴을 고른다. 호출 자리에서 꼴을 새로 만들지 않으므로 검사표가 모든 꼴을 알 수 있다.

설정 오류를 아예 내지 않는 읽기는 `readKeys` 로 옮기지 않는다. 지금 `pipeline.main_repos` 를 읽는 `lib/coordinator/main-coordinator.ts` 의 `coveredRepos` 는 설정 파일이 깨져도 빈 목록으로 넘어가고, 틀린 항목만 빼고 읽는다. 이 함수는 그대로 두고, 표의 `main_repos` 항목 설명에 이 읽기가 표 밖에 있다고 적는다.
지금 받아 주던 값은 값 꼴이 계속 받는다. finish 절의 시간 키처럼 글자로 적은 숫자를 받던 키는 `numberLike` 꼴로 옮긴다.

pipeline 절을 읽는 곳의 지금 기준(2026-12-13 코드 대조):

| 키 | 읽는 곳 | 지금 거절하는 값 | null | 옮긴 뒤 |
| --- | --- | --- | --- | --- |
| `tick_sec`, `digest_sec`, `request_ack_sec`, `slow_sec` | `loop/steps/context.ts` | 수가 아니거나 0 이하이거나 유한하지 않은 값 | 기본값 | `positiveNumber`. 상한은 검사표만 본다 |
| `stall_ticks` | `context.ts` 가 `core/loop.ts` 의 `stallTicks` 로 | 객체가 아니거나, 모르는 하위 키, 0 이상 정수가 아닌 하위 값 | 거절 | 판정을 표의 꼴로 옮기고 `stallTicks` 는 그 꼴을 부른다 |
| `stall_error_retries` | `context.ts` | 0 이상 정수가 아닌 값 | 기본값 | `nonNegativeInt` |
| `idle_min`, `idle_exited` | `lib/advance/movement.ts` | 0 미만이거나 수가 아닌 값, 참거짓이 아닌 값 | 기본값 | `nonNegativeNumber`, `bool` |
| `authors` | `lib/github/gh.ts` 의 `ownAuthors`, `queue/steps/setup.ts`, `queue/notify-conflicts.ts` | 목록이 아니거나 빈 글자, 글자가 아닌 항목. 빈 목록은 받는다 | 거절 | `listOfNonEmptyStrings`. setup 의 gh 호출 생략은 그대로 둔다 |
| `watch_authors` | `lib/github/gh.ts` 의 `watchAuthors` | 위와 같고, 공백만 있는 글자도 거절 | 거절 | `listOfTrimmedStrings`. 읽는 곳이 하나다 |
| `refresh_slots` | `core/refresh.ts` | 0 이상 정수가 아닌 값 | 기본값 | `nonNegativeInt` |
| `refresh_worker_paths` | `core/refresh.ts`. slots 가 0 이 아닐 때만 | 비지 않은 글자나 그 목록이 아니거나 정규식 컴파일이 실패한 값 | 거절 | 컴파일까지 값 꼴에 넣는다. slots 를 먼저 읽고 이 키는 따로 읽는다 |
| `main_repos` | `lib/coordinator/main-coordinator.ts` | 없음 | 빈 목록 | 옮기지 않는다(위 설명) |
| 옛 키(`enabled`, `ready_slots` 등) | 없음 | 없음 | 받음 | `legacy` 로 둔다(DECISION8) |

`queue/notify-conflicts.ts` 의 첫 `section` 호출은 모르는 키 검사만 한다. `readKeys(config, 'pipeline', [])` 로 바꾸고, 뒤의 `ownAuthors` 호출은 `authors` 를 읽는 위 행을 따른다.
null 열은 plan 이 구현 전에 코드로 한 번 더 확인한다. 이 열이 틀리면 지금 받던 설정 파일에서 루프가 멈춘다.

### 오류 메시지 한 꼴

타입 구역이 던지는 메시지는 하나다(DECISION9).

```text
설정 파일의 <절>.<키>[.<하위 키>] 는 <이유>: <적힌 값의 JSON>
```

예: `설정 파일의 pipeline.tick_sec 는 양수여야 한다: -1`, `설정 파일의 pipeline.foo 는 모르는 키다: 3`.
모르는 키도 같은 꼴이다. 지금은 모르는 키를 모두 늘어놓지만, 스펙 DECISION9 대로 첫 오류 하나(이름 순으로 첫 키)에서 멈춘다. 옮기지 않은 절은 지금 `section()` 의 문구를 그대로 쓴다.
이유 글은 값 꼴 함수가 갖는다. 표에 없는 판정을 하는 읽는 쪽이 남으면 `configError(경로, 이유, 값)` 로 같은 꼴을 만든다.
검사표가 값 꼴을 먼저 돌리므로 `orch doctor` 와 `orch config set` 의 거절 문구도 zod 문구에서 값 꼴 문구로 바뀐다. 문구를 그대로 확인하던 `readKeys`, doctor, config 테스트는 옮기는 PR 에서 함께 고친다. 종료 코드를 보는 호출자는 그대로다.

### 검사표와의 관계

검사표는 옮긴 절의 항목을 표에서 만든다(DECISION2).

```ts
pipeline: fromKeys(PIPELINE, {
  tick_sec: timer,             // 표의 꼴을 통과한 값에만 zod 를 더 건다
  idle_exited: null,           // 엄격한 검사가 따로 없다
  ...
})
```

`fromKeys` 가 만드는 항목은 이렇다.

- zod 검사가 있는 키는 지금처럼 `kind: 'zod'` 와 그 스키마를 두고, 항목에 표의 꼴 목록(`forms`)을 더한다. `problems` 는 표의 공통 꼴과 `readers` 의 꼴을 모두 먼저 돌리고, 모두 통과하면 지금처럼 `zodProblems` 를 돈다. 스키마를 감싸지 않으므로 `knownPath` 의 하위 경로 판정과 모르는 하위 키 처리가 지금과 같다.
- zod 검사가 없는(`null`) 키는 `kind: 'core'` 로 표의 꼴을 돌린다. `names` 는 표의 `fields` 에서 만든다.
- `nullIsAbsent` 이면서 `nullNote` 가 있는 키에 null 이 오면 값 꼴과 zod 를 돌리지 않고 통과시킨다. 나머지 키의 null 은 값 꼴이 판정한다. pipeline 처럼 읽는 쪽은 null 을 생략으로 보지만 지금 검사표가 null 을 거절하는 키가 있어, `nullIsAbsent` 만으로 통과시키면 doctor 와 `orch config set` 이 null 을 새로 받게 되기 때문이다. 지금 검사표가 null 을 받던 키만 그렇게 되는지 null 대조 테스트(`config-defaults.spec.ts`)로 본다. 이 테스트는 `core` 종류 항목도 `problems` 로 판정하게 고친다.

두 번째 인자의 타입은 `Record<keyof typeof PIPELINE, z.ZodType | null>` 이라 표에 키를 더하고 검사를 빠뜨리면 타입 검사가 실패한다. 검사에만 있는 키도 타입 검사가 막는다. 같은 대조를 테스트로도 한 번 더 본다.
엄격한 검사가 없는 키도 `null` 한 줄은 적는다. 스펙 REQ1 의 "정의 한 곳과 읽는 코드만 고친다" 에서 이 한 줄은 스펙 DECISION2 가 요구한 대조라 예외로 본다.
`docOf`, `activeKeys` 는 검사표에 그대로 두어 `show --all` 과 참고 파일 코드는 바꾸지 않는다.

**표본 테스트를 지우는 조건.** 검사표가 표의 모든 꼴을 먼저 돌리면, 검사표가 받는 값을 읽는 쪽이 거절하는 일은 읽는 쪽이 표 밖에서 따로 거절하는 곳에서만 생긴다. 그래서 절을 옮길 때 그 절의 표본 테스트(`config-schema-readers.spec.ts`) 행은 읽는 쪽에 표 밖 거절이 남지 않았을 때만 지운다. 머지 큐 절의 `queue/steps/options.ts` 처럼 명령 옵션과 설정을 합쳐 판정하는 곳이 남으면 그 행은 남긴다.

## 실패와 일관성

- **동작 보존.** 옮기는 PR 은 지금 거절하던 값만 거절하고 지금 쓰던 기본값과 null 처리를 쓴다. 메시지 문구만 바뀐다. 다른 실패(설정 파일 깨짐, 모르는 절, 지운 키)는 `loadConfig` 가 지금처럼 맡는다.
- **두 방식이 함께 있는 기간.** 옮긴 절은 `readKeys`, 옮기지 않은 절은 `section` 과 `*_KEYS` 로 읽는다. 한 명령이 두 방식을 함께 써도 서로의 절을 보지 않는다.
- **다른 도구가 읽는 키 목록.** `docs-refresh` 의 `check-drift.ts` 는 finish 와 cleanup 을 뺀 절마다 `<절>_KEYS` 를 읽고, 목록이 없으면 경고 없이 그 절을 건너뛴다. 그래서 절을 옮겨도 `<절>_KEYS` 는 표에서 만든 값으로 남긴다. 마지막 PR 에서 `check-drift.ts` 가 표(`CONFIG_KEYS`)를 읽게 바꾸고, finish 와 cleanup 을 뺀 모든 절을 돌려주는지 테스트를 더한 뒤에야 이름을 정리한다.
- **import 순환.** 표가 아무것도 불러오지 않는 core 모듈만 불러와 생기지 않는다. 기존 `core-boundary.spec.ts` 의 순환 검사가 계속 본다.
- **배포 순서.** 설정 파일은 바뀌지 않으므로 새 번들과 옛 번들이 같은 파일을 읽어도 같다. 상주 루프는 다음 갱신 때 새 번들로 바뀐다.

## 검증 전략

| ID | 확인 경계 | 확인 방법 |
| --- | --- | --- |
| REQ1 | 표와 검사표 | 옮긴 절마다 `Object.keys(표)` 와 검사표 키가 같은지, `PIPELINE_KEYS` 가 표에서 왔는지 본다. 타입 검사가 검사 누락을 막는다 |
| REQ2 | 읽는 함수 | 빈 설정으로 `context`, `movementSettings`, `refreshSettings`, `watchAuthors` 를 불러 표의 기본값과 같은지 본다. `stall_ticks` 처럼 하위 기본값이 있는 키도 본다(지금 `config-defaults.spec.ts` 의 방식) |
| REQ3 | import 그래프와 실행 | `loop/orch-loop.ts`, `worker/launch-worker.ts`, `lib/config.ts` 에서 따라간 import 가 `config-schema.ts` 에 이르지 않고, `import type` 이 아닌 정적 `zod` import 가 없는지 본다. `lib/spec/spec-frontmatter.ts` 의 `import type` 과 실행 중 불러오기는 지금 허용 목록대로 둔다. 실행 테스트는 zod 해석을 실패시키는 loader 를 걸고 `orch-loop --foreground --once` 를 돌려 설정을 읽고 끝나는지 본다 |
| REQ4 | `readKeys` 와 읽는 함수 | 읽는 키의 틀린 값은 한 꼴의 `ConfigError`, 같은 절의 읽지 않는 키의 틀린 값은 통과, 모르는 키는 한 꼴로 멈추는지 본다. 옮긴 키마다 null 을 넣어 옮기기 전과 같은 결과인지 본다. `orch-loop --foreground --once` 를 틀린 설정으로 돌려 종료 코드 2 를 본다 |
| REQ5 | `show --all` | REQ2 행의 실제 읽는 함수 대조가 기본값을 본다. 기존 `config-show-all.spec.ts` 출력 테스트가 설명, 기본값, null 설명이 그대로인지 본다. 옮긴 절에서 `knownPath` 결과가 옮기기 전과 같은지 본다 |
| REQ6 | 기존 테스트 | PR 마다 `node scripts/run-tests.ts --changed` 와 CI 전체 테스트가 통과한다. `orch doctor` 가 옮긴 절에 새 안내를 내지 않는지 기존 doctor 테스트가 본다 |
| REQ7 | 다시 읽기 | 같은 저장소에서 `context` 를 부르고 설정 파일의 `digest_sec` 를 고친 뒤 다시 부르면 새 값이 나오는지 본다 |

테스트 명령과 phase 순서는 plan 이 정한다.

## 결정

| 결정 | 종류 | ADR 또는 필요 없음의 이유 | 현재 규칙의 원본 |
| --- | --- | --- | --- |
| 설정 키는 zod 없는 표 하나가 원본이고 명령은 타입 구역으로 읽는다 | architecture | [ADR-045](../../../adr/045-config-key-table.md). 앞으로 모든 키 추가가 따를 경계와 의존 방향이다 | 이 설계, 구현 뒤 `core/config-keys.ts` 머리 주석 |
| 값 꼴 함수의 위치와 메시지 꼴 | architecture | 필요 없음. [ADR-045](../../../adr/045-config-key-table.md) 의 결정을 구현하는 내부 배치다 | 이 설계 |

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 표와 타입 구역의 자리 | `core/config-keys.ts` 와 `core/config-zone.ts` 둘로 나눈다 | 작성자 | 표가 `config.ts` 를 불러오면 `config.ts` 가 표에서 키 목록을 만들 때 순환이 생긴다. 표를 의존 없는 맨 아래에 둔다 |
| DECISION2 | 값 꼴이 오류를 알리는 방법 | 던지지 않고 결과(`ok`, `reason`, `at`)를 돌려준다. 던지는 일은 타입 구역이 한다 | 작성자 | 검사표는 문제를 모아 돌려주고, 타입 구역은 첫 오류에서 멈춘다. 둘이 같은 꼴 함수를 쓰려면 결과값이 맞다 |
| DECISION3 | 명령마다 다른 값 꼴 | 표에 공통 꼴과 명령별 꼴을 함께 두고, 명령은 이름으로 고른다. 설정 오류를 내지 않는 읽기는 옮기지 않는다 | 작성자 | 스펙 DECISION3 의 "각 명령의 지금 기준" 을 지키면서, 검사표가 모든 꼴을 알아 받는 값이 읽는 쪽과 어긋나지 않는다. 호출 자리에서 꼴을 넘기면 검사표가 그 꼴을 모른다(독립 검토 지적) |
| DECISION4 | 기본값 상수의 자리 | 표가 갖고, 지금 상수 이름은 표의 값을 다시 내보낸다 | 작성자 | core 밖(lib, loop)에 있던 기본값은 검사표가 불러오지 못해 값을 두 번 적었다. 표가 맨 아래라 어디서나 불러온다 |
| DECISION5 | `docOf`, `activeKeys` 의 자리 | 검사표에 그대로 둔다 | 작성자 | `show --all` 과 참고 파일 코드를 바꾸지 않아 출력이 같다는 것을 기존 테스트로 확인한다 |
| DECISION6 | 메시지 꼴 | `설정 파일의 <경로> 는 <이유>: <값>`. 옮긴 절은 모르는 키도 같은 꼴로 첫 키 하나만 알린다 | 작성자 | 지금 루프 설정 읽기가 가장 많이 쓰는 꼴이다. 스펙 DECISION9 의 순서(절과 키, 이유, 값)와 "첫 오류 하나에서 멈춘다" 를 그대로 따른다 |
| DECISION7 | null 처리 | 키마다 `nullIsAbsent` 로 지금 동작을 적는다 | 작성자 | 지금 읽는 코드가 `??` 와 `!== undefined` 를 섞어 써서, 꼴 하나로 정하면 받던 null 을 거절하거나 거절하던 null 을 받는다(독립 검토 지적) |
| DECISION8 | 검사표 항목의 종류 | zod 검사가 있는 키는 `kind: 'zod'` 를 지키고 표의 꼴 목록을 더한다 | 작성자 | 스키마를 감싸면 `knownPath` 의 하위 경로 판정과 모르는 하위 키 처리가 바뀐다(독립 검토 지적) |

## PR 나눔

| 번호 | 이름 | 맡는 요구사항 | 앞 PR |
| --- | --- | --- | --- |
| 1 | 틀과 루프 설정 절 | REQ1, REQ2, REQ3, REQ4, REQ5, REQ6, REQ7 | - |
| 2 | 읽는 곳이 하나인 작은 절 | REQ1, REQ2, REQ4, REQ5, REQ6 | 1 |
| 3 | 무거운 검사와 원격 절 | REQ1, REQ2, REQ4, REQ5, REQ6 | 1 |
| 4 | 마무리, 정리, 보드 절 | REQ1, REQ2, REQ4, REQ5, REQ6 | 1 |
| 5 | 머지 큐 절 | REQ1, REQ2, REQ4, REQ5, REQ6 | 1 |
| 6 | 옛 키 목록과 표본 테스트 지우기 | REQ1, REQ6 | 2, 3, 4, 5 |

첫 PR 의 범위는 스펙 DECISION1 이 정했다. 둘째 PR 부터의 묶음은 권장안이고, 경계는 plan 이 각 PR 을 계획할 때 정한다(스펙 DECISION4).

- 2 는 plugin, hooks, adr, contracts, migrations, review, routing, feedback, worker, issues, distribute, knowledge, docker, test_times 처럼 한두 곳에서만 읽는 절이다. 커지면 둘로 나눈다. `hooks.timeouts` 처럼 하위 경로를 `orch config set` 으로 고치는 키는 `knownPath` 결과를 옮기기 전과 대조한다.
- 3 은 `slot/` 이 읽는 heavy 와 remote 다. 값 판정(`compileHeavy`, `remoteSettings`)이 이미 core 에 있다.
- 4 는 finish 와 cleanup 의 명령 옵션 표(`FINISH_KEYS`, `cleanup/handoff-cleanup.ts` 의 `OPTIONS`)와 설정 키가 짝이라, 옵션 표를 키 정의 표에서 만들지 plan 이 정한다. 이 절들은 `nullNote` 를 많이 쓰므로 `show --all` 출력 대조가 핵심이다.
- 5 는 읽는 곳이 가장 많고 머지 동작에 관련된다. 명령 옵션(`queue/steps/options.ts`)과 설정 기본값(`lib/queue/queue-defaults.ts`)이 합쳐지는 판정을 값 꼴로 옮길 수 있는지 plan 이 먼저 확인한다. 옮기지 못하면 그 절의 표본 테스트 행은 남는다.
- 6 의 진입 조건은 위 "표본 테스트를 지우는 조건" 과 "다른 도구가 읽는 키 목록" 이다. `section` 을 타입 구역 안으로 숨기고, `check-drift.ts` 가 표를 읽게 바꾼 뒤 `*_KEYS` 를 정리하고, 표 밖 거절이 남지 않은 표본 테스트 행을 지운다. 이때 [설정 명령 설계](../orch-config-cli/design.md)의 "읽는 쪽과 어긋나지 않는지는 표본 테스트가 본다" 는 설명을 표에서 만든 검사로 고친다. 같은 문서의 "검사표는 orch-config 와 doctor 만 부른다" 는 지금 코드(`core/init.ts`, `lib/setup/config-reference.ts`, `lib/setup/init-apply.ts` 도 부른다)와 이미 다르므로 함께 바로잡는다.

각 PR 의 확인은 위 "검증 전략" 의 해당 행과 그 절을 읽는 기존 테스트다. 다른 기능의 규칙은 바뀌지 않는다. 사람이 읽는 문서 표 두 곳(`skills/orch/references/overlay.md`, `docs/data-schema.md`)은 스펙 DECISION11 대로 고치지 않는다.
