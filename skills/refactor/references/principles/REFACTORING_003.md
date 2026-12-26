# 스프링이 주는 방식 먼저 쓰기 (Prefer Spring's Built-in Patterns)

## 식별자

REFACTORING_003

## 출처

- 스프링 프레임워크 공식 문서의 [의존성 주입](https://docs.spring.io/spring-framework/reference/core/beans/dependencies/factory-collaborators.html)과 스프링 부트 공식 문서의 [외부 설정](https://docs.spring.io/spring-boot/reference/features/external-config.html). 기능마다의 문서는 "동작 보존과 테스트"에 링크한다.
- Jakarta Persistence 3.2 API, [AttributeConverter](https://jakarta.ee/specifications/persistence/3.2/apidocs/jakarta.persistence/jakarta/persistence/AttributeConverter.html). 스프링이 아니라 JPA의 것이다.

2026-12-26에 프레임워크 7.1.1, 부트 4.2.1, Persistence 3.2.0의 공식 소스에 든 API 설명과 문서의 검색 결과로 확인했다. 검토할 저장소의 버전이 다르면 그 버전의 문서를 본다.

공식 문서는 기능의 동작을 설명하고, 필수 의존성에 생성자 주입을 권한다. 원칙의 이름과 핵심 원칙, 찾는 신호, 쓰지 않는 때는 우리가 정했다.

## 핵심 원칙

스프링이 이미 주는 방식을 두고 직접 만든 코드가 있으면 둘을 비교한다. 아래 적용 조건의 근거가 있고 같은 동작을 더 단순하게 낼 수 있을 때만 바꾼다.

## 적용 조건과 적용하지 않을 조건

**스프링 저장소를 검토할 때만 읽는다.** 직접 만든 코드 때문에 변경이 여러 곳으로 퍼지거나 테스트가 어렵다는 근거가 있을 때 적용한다.
신호가 있다는 것만으로 고치라고 하지 않는다. [REFACTORING_001](REFACTORING_001.md)의 "변경 비용 비교"를 따른다.
구현이 하나뿐이면 인터페이스를 만들지 않고 그 클래스를 생성자로 받는다.

## 판단 기준

| 찾는 신호 | 먼저 비교할 스프링 방식 | 쓰지 않는 때 |
| --- | --- | --- |
| `getBean`, `getBeansOfType`, `getBeansWithAnnotation`, 시작할 때 직접 훑어 등록 | 인터페이스와 `List<T>` 생성자 주입. 키는 구현이 enum으로 돌려준다. 키가 닫힌 종류인지는 [REFACTORING_002](REFACTORING_002.md)로 본다 | 구현마다 메서드의 인자와 반환이 달라야 할 때. 부를 때마다 새 bean이 필요하면(prototype) `ObjectProvider<T>` 주입과 비교한다 |
| 종류마다 갈라지는 긴 `if`나 `switch`가 여러 서비스에 되풀이 | 전략 인터페이스의 구현 bean | 분기가 한 곳뿐이거나 값만 다를 때 |
| 컨트롤러마다 같은 호출자, 헤더, 권한을 꺼내는 코드 | `HandlerMethodArgumentResolver`, `HandlerInterceptor`, 필터 | 한 컨트롤러만 쓸 때. 권한을 인터셉터로만 막으려 할 때 |
| 컨트롤러마다 같은 `try/catch`와 오류 응답 | `@RestControllerAdvice` | 그 API만 오류 응답이 다를 때 |
| `@Value`가 흩어지고 기본값이 코드에 있음 | 검증을 붙인 `@ConfigurationProperties` record | 한 곳에서 쓰는 값 하나, SpEL이 필요한 값 |
| 저장 뒤에 할 일을 서비스끼리 직접 불러 순환이 생김 | `ApplicationEventPublisher`, `@TransactionalEventListener` | 결과나 순서가 필요할 때. 함께 커밋되거나 되돌아가야 하면 커밋 뒤 리스너는 쓰지 않는다 |
| 엔티티 칸의 글자를 서비스마다 해석 | JPA의 `AttributeConverter` | 한 곳에서만 해석하거나 id, version 칸일 때. JSON 칸과 직접 만든 JSON 변환은 [REFACTORING_004](REFACTORING_004.md)로 본다 |
| 필드 주입, 순환을 피하려는 `@Lazy`, 자기 자신을 주입 | 생성자 주입과 책임 나누기. 자기 주입이 프록시를 거치려는 것이면 메서드를 다른 bean으로 옮긴다 | `@Lazy`로 비싼 초기화를 일부러 미룰 때 |
| 직접 만든 스레드, 재시도, 캐시 | `TaskExecutor`, `TaskScheduler`, 스프링의 재시도와 캐시 | 이미 쓰는 라이브러리가 그 일을 맡을 때 |

## 동작 보존과 테스트

바꾸면 동작이 달라질 수 있는 곳이다. 공식 문서에서 확인한 것만 적는다.

- [목록 주입](https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/beans/factory/annotation/Autowired.html): 순서는 `Ordered`와 `@Order`를 따르고, 없으면 등록 순서다.
- [인터셉터](https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/web/servlet/HandlerInterceptor.html): 컨트롤러의 경로 해석과 어긋날 수 있어 보안 계층으로 알맞지 않다. Spring Security나 필터 체인을 권한다.
- [`@RestControllerAdvice`](https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/web/bind/annotation/RestControllerAdvice.html): 기본으로 모든 컨트롤러에 적용된다.
- `AttributeConverter`: id, version, 연관관계, `@Enumerated` 칸에는 적용되지 않는다. `autoApply`의 기본값은 `false`다.
- [`@ConfigurationProperties`](https://docs.spring.io/spring-boot/reference/features/external-config.html): SpEL을 계산하지 않는다. 검증하려면 `@Validated`를 붙인다.
- [이벤트](https://docs.spring.io/spring-framework/reference/core/beans/context-introduction.html): 기본은 동기 실행이라 `publishEvent`가 모든 리스너를 기다린다.
- [`@TransactionalEventListener`](https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/transaction/event/TransactionalEventListener.html): 기본은 커밋 뒤에 불리고, 트랜잭션이 없으면 불리지 않는다. [커밋 뒤](https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/transaction/support/TransactionSynchronization.html)의 DB 변경은 새 트랜잭션(`REQUIRES_NEW`)을 열지 않으면 커밋되지 않는다. 커밋 뒤 리스너의 예외는 로그만 남고 호출자에게 가지 않는다.
- [순환 참조](https://docs.spring.io/spring-boot/api/java/org/springframework/boot/SpringApplication.html): 부트는 2.6부터 기본으로 허용하지 않는다.
- [`@Lazy`](https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/context/annotation/Lazy.html): 주입 지점에 붙이면 대상 bean이 없어도 호출할 때에야 예외가 난다.
- 프록시: [캐시](https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/cache/annotation/EnableCaching.html)와 [트랜잭션](https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/transaction/annotation/EnableTransactionManagement.html)은 기본인 프록시 방식에서 같은 클래스 안의 호출에 적용되지 않는다. [`@Retryable`](https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/resilience/annotation/Retryable.html)도 프록시를 거친 호출에만 적용된다.
- [재시도](https://docs.spring.io/spring-framework/reference/core/resilience.html): `@Retryable`은 프레임워크 7.0부터 들어 있고 `@EnableResilientMethods`로 켠다.

## 예시

내보내기 형식을 더하려 한다. 지금은 등록부가 bean의 메서드를 리플렉션으로 훑는다.

```java
@Component
class ExporterRegistry {
    private final Map<String, Method> methods = new HashMap<>();

    ExporterRegistry(ApplicationContext context) {
        for (Object bean : context.getBeansWithAnnotation(Exports.class).values()) {
            for (Method method : bean.getClass().getDeclaredMethods()) {
                methods.put(method.getName(), method);
            }
        }
    }
}
```

직접 구현하면 메서드 이름으로 형식을 더하고, 이름이 틀려도 컴파일된다. 개선 후 구조의 가설은 아래와 같다.

```java
enum Format { CSV, JSON }

interface Exporter {
    Format format();
    String export(List<String> rows);
}

@Component
class Exporters {
    private final Map<Format, Exporter> byFormat = new EnumMap<>(Format.class);

    Exporters(List<Exporter> exporters) {
        for (Exporter exporter : exporters) {
            if (byFormat.putIfAbsent(exporter.format(), exporter) != null) {
                throw new IllegalStateException("겹친 형식: " + exporter.format());
            }
        }
    }
}
```

테스트는 스프링을 띄우지 않고 `new Exporters(List.of(...))`로 한다.
전에는 이름이 겹치면 나중 것이 덮어썼다. 겹치는 이름이 없는지 먼저 확인하고, 등록되는 형식이 전후에 같은지 검증한다.

## 반례와 트레이드오프

- 이벤트로 바꾸면 누가 이어서 처리하는지 호출 코드에 보이지 않아 흐름을 따라가기 어렵다. 책임을 옮겨 순환을 없애는 안을 먼저 비교한다.
- 분기가 두 개이고 늘어날 계획이 없으면 전략 bean보다 `switch` 하나가 읽기 쉽다.

## 완료 판단

직접 만든 코드가 사라졌고, 해당하는 동작의 테스트가 전후에 통과한다.
다음 변경에서 고칠 곳을 전후로 비교해 적는다. 구현하지 않았으면 예상치라고 적는다.
