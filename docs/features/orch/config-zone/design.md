# 설정 타입 구역 기술 설계

스펙: [spec.md](spec.md). 장기 결정의 이유는 [ADR-045](../../../adr/045-config-key-table.md) 가 갖는다.

설정 키마다 이름, 형식, 기본값, 설명을 `core/config-keys.ts` 의 표 하나에 적는다. 명령은 `core/config-zone.ts` 의 `readKeys` 로 자기가 쓰는 키만 읽고, 기본값이 채워진 타입 값을 받는다. 설정을 저장하거나 점검할 때 쓰는 검사표 `core/config-schema.ts` 도 이 표에서 만든다.

예를 들어 상주 루프는 이렇게 읽는다. `tick_sec` 을 적지 않은 설정이면 표의 기본값이 온다.

```ts
const { tick_sec } = readKeys(loadConfig(repo), "pipeline", ["tick_sec"])
```

이 문서에서 쓰는 말은 [스펙](spec.md#이-문서에서-쓰는-말)의 것에 하나를 더한다. **값 꼴**은 값 하나가 형식에 맞는지 판정하는 함수다. 맞으면 값을, 틀리면 이유를 돌려준다.

경로는 `skills/orch/scripts/` 기준이다. 스펙이 말하는 "전" 은 이 표가 생기기 전(2026-12-13)이다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | 표의 키마다 값 꼴, null 처리, 기본값, 설명을 둔다. 아는 키 목록과 검사표 항목은 표에서 만든다. 표와 검사표의 키 집합이 다르면 타입 검사와 테스트가 실패한다 |
| REQ2 | 명령은 `readKeys` 로 자기가 읽는 키만 받는다. 생략한 키에는 표의 기본값이 채워진다 |
| REQ3 | 표와 타입 구역은 zod 와 검사표를 불러오지 않는다. 루프와 worker 명령에서 따라간 import 가 검사표에 이르지 않는지 테스트가 본다 |
| REQ4 | 타입 구역은 부른 키의 값만 판정하고, 틀리면 `ConfigError` 를 던진다. 명령이 종료 코드 2 로 바꾼다 |
| REQ5 | `orch config show --all` 의 짧은 설명, 기본값, null 설명이 표에서 온다. 테스트가 실제 읽는 함수를 빈 설정으로 불러 대조한다 |
| REQ6 | 설정 파일 꼴과 키 이름은 그대로라 기존 파일이 고침 없이 읽힌다. 절 묶음마다 PR 을 나눠 옮겼다 |
| REQ7 | 타입 구역은 값을 캐시하지 않는다. 명령이 `loadConfig` 를 부르던 때 그대로 부르고 그 결과를 넘긴다 |

## 책임과 경계

| 모듈 | 맡는 것 |
| --- | --- |
| `core/config-keys.ts` | 키 정의 표(`CONFIG_KEYS`), 값 꼴 함수, 기본값 상수 |
| `core/config-zone.ts` | 절 꺼내기, 모르는 키 검사, 값 꼴 판정, 기본값 채우기, 오류 메시지 |
| `core/config.ts` | `ConfigError`, 절 이름 목록, 지운 절과 키의 목록 |
| `lib/config.ts` | 설정 파일 읽기(`loadConfig`). 깨진 JSON, 모르는 절, 지운 절과 키를 막는다 |
| `core/config-details.ts` | `show --all <절>` 에 덧붙는 긴 설명 |
| `core/config-schema.ts` | zod 검사. 표의 값 꼴을 먼저 돌리고 엄격한 검사만 더한다 |

불러오는 방향은 `config-keys` ← `config` ← `config-zone` ← 명령이다. 검사표는 표를 불러오지만 반대 방향은 없다.

**표는 맨 아래에 있다.** JSON, 정규식, 보드 단계 읽기처럼 설정을 모르는 core 모듈만 불러온다. 순환 검사 `core-boundary.spec.ts` 가 `import type` 도 의존으로 세므로, 표가 `config.ts` 의 타입만 불러와도 순환이 된다. 이 제약에서 세 가지가 따라온다.

- 절 이름을 글자로 직접 쓴다.
- `ConfigError` 를 던지지 않고 이유 글을 돌려준다.
- 기본값 상수를 표가 갖는다. 루프나 lib 에 있던 상수 이름은 표의 값을 다시 내보낸다.

새 서비스나 새 파일 형식은 만들지 않는다.

## 인터페이스와 데이터

### 키 정의 표의 꼴

```ts
// 값 꼴. at 은 하위 키 경로(stall_ticks.error 같은 것)다
type Form<T> = (raw: unknown) => { ok: true; value: T } | { ok: false; reason: string; at?: string }

type KeyDef<T, R> = {
  form: Form<T>
  nullIsAbsent: boolean       // true 면 null 을 생략과 같게 보고 기본값을 채운다. false 면 null 도 form 이 판정한다
  default: DefaultInfo        // show --all 이 보이는 기본값. 고정된 값, 없음, 실행 환경으로 정해짐 가운데 하나
  text: string
  nullNote?: string           // null 을 적어도 되는 키에만 둔다. show --all 이 null 뒤에 붙이는 설명
  status?: "legacy"           // 읽지 않는 옛 키(스펙 DECISION8). form 은 무엇이든 받는다
  fields?: Record<string, FieldDoc>  // 값이 객체인 키의 하위 키 설명
  readers?: Record<string, Form<T>>  // 공통 꼴과 다르게 읽는 명령의 꼴. 이름은 읽는 명령이다
  fill: (value: T | undefined) => R  // 실제로 기본값을 채운다. 생략하면 undefined 를 받는다
}

export const PIPELINE = {
  tick_sec: valued(positiveNumber, DEFAULT_TICK_SEC, "상주 루프의 틱 간격(초)", { nullIsAbsent: true }),
  // ...
}
```

도우미 넷이 항목을 만든다.

- `valued`: 생략하면 정해진 기본값을 쓴다.
- `optional`: 생략하면 그 동작 자체가 없다.
- `computedBy`: 생략하면 저장소 정보나 실행 환경으로 정해진다.
- `legacy`: 읽지 않는 옛 키다.

설명 글과 키 순서는 `show --all` 의 출력이다. 바꾸면 출력이 달라진다.

**값 꼴은 그 키를 읽는 명령이 거절하는 값만 거절한다.** 정규식 컴파일처럼 읽는 쪽이 하는 거절도 넣는다. 값 범위 상한처럼 읽는 쪽은 받지만 뜻대로 돌지 않는 값은 검사표만 막는다.

### 명령이 받는 interface

```ts
readKeys(config, section, keys, { reader? })  // 부른 키만 판정해 기본값을 채운 객체
rawSection(config, section)                   // 절이 객체인지와 모르는 키만 보고 원본을 돌려준다
```

`rawSection` 은 키의 값을 판정하지 않는다. 틀린 값을 설정 오류로 막지 않기로 한 읽기나, 명령 옵션과 합쳐 스스로 판정하는 읽기가 쓴다.

돌려주는 타입은 표에서 나온다. `tick_sec` 은 `number`, `slow_sec` 은 `number | undefined` 다. 명령은 `as` 나 `unknown` 을 쓰지 않는다.

설정 객체는 부르는 쪽이 `loadConfig` 로 읽어 넘긴다. 타입 구역은 파일을 읽지 않고 모듈 안에 값을 두지 않는다(REQ7, 스펙 DECISION10).

### 명령마다 다른 너그러운 읽기

스펙 DECISION3 을 지키는 규칙은 넷이다.

1. **부른 키만 판정한다.** 같은 절의 다른 키가 틀려도 멈추지 않는다. 조건부로 읽는 명령은 `readKeys` 를 두 번 나눠 부른다. `refresh_slots` 가 0 이면 나머지 키를 읽지 않는 `refreshSettings` 가 그렇다.
2. **null 은 키마다 전의 동작대로 둔다.** `??` 로 읽던 키는 `nullIsAbsent: true` 라 null 이면 기본값을 받는다. `!== undefined` 로 읽던 키는 `false` 라 null 이 거절된다.
3. **모르는 키는 절 단위로 막는다.** 아는 키 목록이 표에서 나온다.
4. **값 꼴이 명령마다 다르면 표에 함께 둔다.** 다르게 읽는 명령은 `readKeys(..., { reader: "<명령>" })` 로 자기 꼴을 고른다. 호출 자리에서 꼴을 새로 만들지 않으므로 검사표가 모든 꼴을 안다.

**설정 오류를 내지 않는 읽기는 `readKeys` 를 쓰지 않는다.** `pipeline.main_repos` 를 읽는 `coveredRepos` 가 그렇다. 설정 파일이 깨져도 빈 목록으로 넘어가고, 틀린 항목만 빼고 읽는다. 이 키는 표에서 무엇이든 받게 두었다.

pipeline 절을 표 밖에서 읽는 곳은 하나 더 있다. `cleanup/steps/orphans.ts` 는 `slow_sec` 를 바로 읽어 글자로 적은 수도 받고, 틀린 값은 0 으로 본다. 다른 절의 표 밖 읽기는 `config-keys.ts` 의 주석에 있다.

글자로 적은 숫자를 받던 키는 그런 값도 받는 꼴을 쓴다. finish 절의 시간 키가 그렇다.

### pipeline 절을 읽는 곳의 지금 기준

상주 루프 설정인 pipeline 절의 키마다 읽는 곳과 거절하는 값, null 의 뜻이다. 가장 먼저 옮긴 절이라 2026-12-13 에 코드와 하나씩 대조했다.

표의 `nullIsAbsent` 를 null 열과 다르게 적으면, 전에 받던 설정 파일에서 루프가 멈춘다. null 열의 "생략과 같음" 은 기본값이 있으면 기본값을 쓴다는 뜻이다.

| 키 | 읽는 곳 | 거절하는 값 | null |
| --- | --- | --- | --- |
| `tick_sec`, `digest_sec`, `request_ack_sec` | `loop/steps/context.ts` | 양수가 아닌 값. 상한은 검사표만 본다 | 생략과 같음 |
| `slow_sec` | `loop/steps/context.ts` | 위와 같다 | 생략과 같음. 기본값이 없어 느린 단계도 틱마다 돈다 |
| `stall_ticks` | `loop/steps/context.ts` | 객체가 아니거나, 모르는 하위 키, 0 이상 정수가 아닌 하위 값 | 거절 |
| `stall_error_retries` | `loop/steps/context.ts` | 0 이상 정수가 아닌 값 | 생략과 같음 |
| `fragment_prs` | `loop/steps/context.ts`, `doctor/orch-doctor.ts` | 참거짓이 아닌 값 | 생략과 같음 |
| `idle_min`, `idle_exited` | `lib/advance/movement.ts` | 0 이상의 수가 아닌 값, 참거짓이 아닌 값 | 생략과 같음 |
| `authors` | `lib/github/gh.ts`, `queue/steps/setup.ts`, `queue/notify-conflicts.ts` | 목록이 아니거나, 빈 글자나 글자가 아닌 항목 | 거절 |
| `watch_authors` | `lib/github/gh.ts` | 위와 같고, 공백만 있는 글자도 거절 | 거절 |
| `refresh_slots` | `core/refresh.ts` | 0 이상 정수가 아닌 값 | 생략과 같음 |
| `refresh_worker_paths` | `core/refresh.ts` | 비지 않은 글자나 그 목록이 아니거나, 정규식 컴파일이 실패한 값 | 거절 |
| `max_open_prs` | `core/open-pr-limit.ts` | 0 이상 정수가 아닌 값 | 생략과 같음 |
| `main_repos` | `lib/coordinator/main-coordinator.ts` | 없음. 표 밖에서 읽는다 | 빈 목록 |
| 옛 키(`enabled`, `ready_slots` 등) | 없음 | 없음 | 받음 |

- `authors` 의 빈 목록은 받는다.
- `fragment_prs` 의 틀린 값에 멈추는 것은 루프뿐이다. doctor 는 꺼진 것으로 본다.
- `refresh_worker_paths` 는 `refresh_slots` 가 0 이 아닐 때만 읽는다.
- `queue/notify-conflicts.ts` 는 먼저 `readKeys(config, "pipeline", [])` 로 모르는 키만 본다.

### 오류 메시지 한 꼴

타입 구역이 값과 키 이름에 대해 던지는 메시지는 하나다(스펙 DECISION9).

```text
설정 파일의 <절>.<키>[.<하위 키>] 는 <이유>: <적힌 값의 JSON>
```

예: `설정 파일의 pipeline.tick_sec 는 양수여야 한다: -1`, `설정 파일의 pipeline.foo 는 모르는 키다: 3`.

모르는 키가 여럿이면 이름 순으로 첫 키 하나만 알린다. 절이 객체가 아니면 `설정 파일의 "<절>" 절은 객체여야 한다` 다. 표에 없는 판정을 하는 읽는 쪽은 `configError(경로, 이유, 값)` 로 같은 꼴을 만든다.

검사표도 값 꼴을 먼저 돌리므로 `orch doctor` 와 `orch config set` 의 거절 문구가 같은 이유 글을 쓴다.

### 검사표와의 관계

검사표는 항목을 표에서 만든다(스펙 DECISION2).

```ts
pipeline: fromKeys("pipeline", PIPELINE, {
  tick_sec: timer,             // 표의 꼴을 통과한 값에만 zod 를 더 건다
  idle_exited: null,           // 엄격한 검사가 따로 없다
  // ...
})
```

표에 키를 더하고 검사를 빠뜨리거나 검사에만 키가 있으면 타입 검사가 실패한다. 엄격한 검사가 없는 키도 `null` 한 줄은 적는다. 스펙 REQ1 은 정의 한 곳만 고친다고 하지만, 이 한 줄은 스펙 DECISION2 가 요구한 대조라 예외로 본다.

**검사 순서.** 표의 공통 꼴과 명령별 꼴을 모두 먼저 돌리고, 모두 통과하면 zod 를 돌린다. 표의 꼴을 zod 스키마 안에 넣어 하나로 만들지 않는다. `orch config set pipeline.stall_ticks.error` 처럼 하위 키를 쓸 때 그 경로가 있는지를 스키마의 구조를 보고 판정하는데, 다른 스키마로 감싸면 이 판정과 모르는 하위 키 처리가 달라진다.

**null.** `nullIsAbsent` 이면서 `nullNote` 가 있는 키의 null 만 검사 없이 통과시킨다. `nullNote` 는 null 을 일부러 적어도 되는 키라는 표시이기도 하다.

`nullIsAbsent` 만 보고 통과시키지 않는다. pipeline 절처럼 읽는 쪽은 null 을 생략으로 보지만 검사표는 거절하는 키가 있다. 그대로 통과시키면 doctor 와 `orch config set` 이 거절하던 null 을 새로 받게 된다.

키 하나의 설명을 돌려주는 `docOf` 와, 옛 키를 뺀 모든 키를 돌려주는 `activeKeys` 는 검사표에 둔다. `show --all` 과, 설정 키의 설명을 모은 참고 파일을 만드는 코드가 이 둘을 읽는다.

### 표본 테스트를 지우는 조건

표본 테스트(`lib/config-schema-readers.spec.ts`)는 검사표가 받는 값을 읽는 쪽도 받는지 값 몇 개로 확인한다. 키 정의 표가 없을 때 둘을 맞추던 방법이다.

지금은 검사표가 표의 모든 꼴을 먼저 돌린다. 그래서 둘이 어긋나는 일은 읽는 쪽이 표 밖에서 따로 거절할 때만 생긴다. 절의 표본은 그런 거절이 남지 않았을 때만 지운다.

지금 남은 것은 머지 큐 절이다. `queue/steps/options.ts` 가 명령 옵션과 설정을 합쳐 판정한다. 값 하나씩은 표를 통과하지만, 함께 적어야 하는 짝이 빠졌거나 따옴표가 든 값은 여기서 설정 오류가 아니라 옵션 오류로 멈춘다.

## 실패와 일관성

- **동작 보존.** 거절하던 값만 거절하고 쓰던 기본값과 null 처리를 쓴다. 메시지 문구만 바뀌었다. 깨진 파일, 모르는 절, 지운 키는 `loadConfig` 가 맡는다.
- **import 순환.** 표가 설정을 모르는 core 모듈만 불러와 생기지 않는다. `core-boundary.spec.ts` 가 계속 본다.
- **배포 순서.** 설정 파일은 바뀌지 않으므로 새 버전과 옛 버전의 orch 가 같은 파일을 읽는다. 상주 루프는 다음 갱신 때 새 버전으로 바뀐다.

## 검증 전략

| ID | 확인하는 것 |
| --- | --- |
| REQ1 | 절마다 표와 검사표의 키가 같다. 타입 검사가 검사 누락을 막는다 |
| REQ2 | 읽는 함수를 빈 설정으로 부르면 표의 기본값과 같다. `stall_ticks` 처럼 하위 기본값이 있는 키도 본다 |
| REQ3 | 루프, worker 띄우기, 설정 읽기의 정적 import 가 검사표와 zod 에 이르지 않는다. 루프의 설정 읽기는 실행 중에 불러오는 것까지 본다 |
| REQ4 | 읽는 키의 틀린 값은 한 꼴의 `ConfigError`, 읽지 않는 키의 틀린 값은 통과, 모르는 키는 멈춘다. 틀린 설정으로 돌린 `orch-loop --foreground --once` 는 종료 코드 2 다 |
| REQ5 | `show --all` 의 설명, 기본값, null 설명이 그대로다. 스펙 DECISION11 에서 받아들인 8개 키는 뺀다. 하위 경로를 아는지의 판정도 옮기기 전과 같다 |
| REQ6 | PR 마다 기존 테스트가 통과하고 `orch doctor` 가 새 안내를 내지 않는다 |
| REQ7 | 같은 저장소에서 `digest_sec` 를 고친 뒤 다시 읽으면 새 값이 나온다 |

REQ3 에서 지시서를 읽는 `lib/spec/spec-frontmatter.ts` 는 예외다. 설정이 아니라 새 형식 지시서를 검사하려고 실행 중에 zod 를 불러온다. zod 가 없으면 새 형식 지시서는 읽지 못하고, 옛 형식만 읽는 루프와 상태 명령은 돈다.

REQ4 는 옮긴 키마다 null 을 넣어 옮기기 전과 같은 결과인지도 본다.

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 표와 타입 구역의 자리 | `core/config-keys.ts` 와 `core/config-zone.ts` 둘로 나눈다 | 작성자 | 표가 `config.ts` 를 불러오면, `config.ts` 가 표에서 키 목록을 만들 때 순환이 생긴다 |
| DECISION2 | 값 꼴이 오류를 알리는 방법 | 던지지 않고 결과를 돌려준다. 던지는 일은 타입 구역이 한다 | 작성자 | 검사표는 문제를 모두 모으고 타입 구역은 첫 오류에서 멈춘다. 둘이 같은 함수를 쓰려면 결과값이 맞다 |
| DECISION3 | 명령마다 다른 값 꼴 | 표에 공통 꼴과 명령별 꼴을 함께 두고 이름으로 고른다 | 작성자 | 호출 자리에서 꼴을 넘기면 검사표가 그 꼴을 모른다(독립 검토 지적) |
| DECISION4 | 기본값 상수의 자리 | 표가 갖는다 | 작성자 | core 밖에 있던 기본값은 검사표가 불러오지 못해 값을 두 번 적었다. 표는 맨 아래라 어디서나 불러온다 |
| DECISION5 | `docOf`, `activeKeys` 의 자리 | 검사표에 그대로 둔다 | 작성자 | `show --all` 코드를 바꾸지 않아 출력이 같다는 것을 기존 테스트로 확인한다 |
| DECISION6 | 메시지 꼴 | `설정 파일의 <경로> 는 <이유>: <값>` | 작성자 | 루프 설정 읽기가 가장 많이 쓰던 꼴이고 스펙 DECISION9 의 순서와 같다 |
| DECISION7 | null 처리 | 키마다 `nullIsAbsent` 로 적는다 | 작성자 | 읽는 코드가 두 방식을 섞어 썼다. 하나로 정하면 받던 null 을 거절하거나 거절하던 null 을 받는다(독립 검토 지적) |
| DECISION8 | 검사표 항목의 종류 | zod 검사가 있는 키는 스키마를 그대로 두고 표의 꼴 목록을 더한다 | 작성자 | 스키마를 감싸면 하위 경로 판정과 모르는 하위 키 처리가 바뀐다(독립 검토 지적) |

키 정의 표 하나를 원본으로 두는 결정은 앞으로 모든 키 추가가 따를 경계라 [ADR-045](../../../adr/045-config-key-table.md) 에 남겼다. 값 꼴의 위치와 메시지 꼴은 그 결정을 구현하는 내부 배치라 ADR 을 따로 두지 않는다.
