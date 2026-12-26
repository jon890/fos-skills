# JSON은 경계에서 한 번 타입으로 바꾸기 (Map JSON to Types Once at the Boundary)

## 식별자

REFACTORING_004

## 출처

- Alexis King, [Parse, don't validate](https://lexi-lambda.github.io/blog/2019/11/05/parse-don-t-validate/), 2019-11-05. 데이터를 다루기 전에 시스템의 경계에서 필요한 만큼 정확한 표현으로 바꾸라고 한다. 검사와 해석이 처리 코드에 흩어지는 것을 문제로 든다.
- 마틴 파울러, 리팩터링 2판, 한빛미디어, 2020. 7장 "레코드 캡슐화하기"([Encapsulate Record](https://refactoring.com/catalog/encapsulateRecord.html)). [도서 정보](https://www.hanbit.co.kr/books/B6952616555). 제목과 장은 검색 결과로 확인했고 출판본과는 대조하지 않았다.

프레임워크의 동작을 확인한 문서는 "동작 보존과 테스트"에 링크한다. 원칙의 이름, 찾는 신호, 고치는 방향, 적용하지 않을 조건은 저자가 아니라 우리가 정했다.

## 핵심 원칙

JSON은 들어오는 자리에서 한 번 record나 DTO로 바꾸고, 안쪽 코드는 그 타입만 다룬다. 나갈 때도 경계에서 한 번 바꾼다.
바꾸는 일은 Hibernate, Spring MVC, Jackson 같은 프레임워크에 맡긴다.

## 적용 조건과 적용하지 않을 조건

JSON의 칸을 우리 코드가 알고 있고, 칸 이름이나 해석이 여러 곳에 흩어져 함께 바뀐다는 근거가 있을 때 적용한다.
신호가 있다는 것만으로 고치라고 하지 않는다. [REFACTORING_001](REFACTORING_001.md)의 "변경 비용 비교"를 따른다.

아래에는 적용하지 않는다.

- 키를 우리가 정하지 않는 열린 값. 사용자가 붙인 이름표나 그대로 넘기는 외부 응답이 예다. `Map`이나 `JsonNode`가 맞는 타입이다.
- 서명이나 해시로 대조해 글자가 바뀌면 안 되는 원문. 원문을 그대로 두고, 읽을 때만 타입으로 바꾼다.
- 암호문. 푼 뒤의 JSON에만 적용한다.

**자바와 스프링이 아닌 저장소**에는 핵심 원칙, 적용 조건, 찾는 신호의 뜻까지만 적용한다. 고치는 방향은 그 언어의 타입이나 스키마 도구로 바꿔 읽고, 프레임워크의 동작은 그 도구의 문서로 확인한다.

## 판단 기준

이 원칙은 JSON 변환의 기준을 갖는다. 그 밖에 스프링이 주는 방식을 두고 직접 만든 코드는 [REFACTORING_003](REFACTORING_003.md)으로 본다.

| 찾는 신호 | 고치는 방향 |
| --- | --- |
| 안쪽 메서드가 `Map<String, Object>`, `Map<?, ?>`, `JsonNode`를 주고받는다 | 경계에서 record로 바꾸고 안쪽 메서드는 record를 받는다 |
| `(String) map.get("…")`이나 `node.path("…").asLong()`을 칸 수만큼 되풀이한다 | HTTP 본문은 `@RequestBody` record로 받고, 그 밖의 글은 Jackson이 record로 읽는다 |
| 정해진 응답을 `Map.of("…", …)`나 문자열 이어 붙이기로 만든다 | 응답 record를 돌려준다 |
| 엔티티의 JSON 칸이 `String`이고 쓰는 곳마다 `readValue`를 부른다 | 칸의 타입을 record로 하고 `@JdbcTypeCode(SqlTypes.JSON)`을 붙인다 |
| 프레임워크가 해 주는 변환을 직접 만들었다. 칸마다 변환기 클래스가 는다 | 위와 같다 |
| 같은 JSON을 읽는 코드와 쓰는 코드가 다른 파일에 있다 | record 하나로 읽고 쓴다 |

- **종류마다 모양이 다르면** sealed interface와 `@JsonTypeInfo`를 쓴다. 종류의 이름은 [REFACTORING_002](REFACTORING_002.md)로도 본다.
- **외부 라이브러리가 타입을 주면** 새로 만들지 않고 그것을 쓴다.
- **변환기를 남길 근거**: 깨진 글을 기본값으로 읽는 것처럼 지금 동작을 프레임워크로 지킬 수 없으면, 그 칸의 변환기는 남기고 이유를 적는다. 변환기 하나가 record로 바꾸면 이것도 경계에서 한 번 바꾸는 것이다.

## 동작 보존과 테스트

저장된 글과 응답 JSON의 모양을 테스트로 고정한다. 칸 이름, 순서, `null`인 칸을 쓰는지 빼는지, 날짜와 enum의 값 형식까지 본다.
모르는 칸, 없는 칸, `null`, 깨진 글을 지금 어떻게 다루는지 먼저 적는다. 변환기를 바꾸면 아래처럼 달라진다.

2026-12-26에 Hibernate 7.4.18, Jackson 3.1.9, H2 2.4로 작은 예제를 돌려 확인했다. 다른 버전과 DB는 확인하지 않았다.
아래 링크 가운데 스프링과 PostgreSQL은 공식 저장소의 소스로, MySQL은 검색 결과로 확인했고 그 페이지는 열어 보지 못했다.

| 읽거나 쓰는 글 | `JsonMapper.builder().build()` | Hibernate의 `@JdbcTypeCode(SqlTypes.JSON)` |
| --- | --- | --- |
| 모르는 칸이 있다 | 넘긴다 | 예외 |
| 기본형(`int`) 칸이 없거나 `null`이다 | 예외 | 0 |
| 참조형 칸이 없다 | `null` | `null` |
| 깨진 글 | 예외 | 예외. 엔티티를 읽지 못한다 |
| JSON 뒤에 다른 글이 붙었다 | 예외 | 넘긴다 |
| `Instant` 칸을 쓴다 | `"2026-01-01T00:00:00Z"` | `1767225600.000000000` |
| `toString()`을 바꾼 enum | `toString()`의 글자로 읽고 쓴다 | 상수 이름으로 읽고 쓴다. 전에 저장한 글은 예외 |

- [Hibernate의 JSON 매핑](https://github.com/hibernate/hibernate-orm/blob/7.4.18/documentation/src/main/asciidoc/userguide/chapters/domain/basic_types.adoc#json-mapping): JSON 라이브러리를 스스로 찾고 `hibernate.type.json_format_mapper`로 바꾼다. 7.4.18의 소스를 보면 Jackson 2와 3이 함께 있으면 2를 먼저 쓰고, 3에서도 2의 기본값을 쓴다. 스프링 부트 4.2.1의 Hibernate 설정에서 부트의 mapper를 넘기는 코드는 찾지 못했다. `String` 칸에 붙이면 글을 그대로 넘기므로 칸의 타입도 바꿔야 한다.
- [Jackson 3의 기본값](https://github.com/FasterXML/jackson/blob/main/jackson3/MIGRATING_TO_JACKSON_3.md): 모르는 칸을 넘기고 기본형의 `null`을 거절한다. 날짜, enum, 뒤에 붙은 글의 기본값도 2와 반대다.
- [`@RequestBody`](https://docs.spring.io/spring-framework/reference/web/webmvc/mvc-controller/ann-methods/requestbody.html): `HttpMessageConverter`가 본문을 읽는다. 읽지 못하면 컨트롤러에 오기 전에 [기본으로 400](https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/web/servlet/mvc/support/DefaultHandlerExceptionResolver.html)이 나가므로, 전에 직접 돌려주던 오류 응답과 비교한다.
- [`@JsonTypeInfo`](https://github.com/FasterXML/jackson-annotations/blob/jackson-annotations-2.21/src/main/java/com/fasterxml/jackson/annotation/JsonTypeInfo.java): 모르는 종류는 예외다. `List<Pay>`를 타입 정보 없이 바로 쓰면 종류 칸이 빠졌다. 목록을 record의 칸으로 두거나 `writerFor`로 타입을 준다. sealed interface의 하위 타입을 스스로 찾는 것은 [Jackson 3](https://github.com/FasterXML/jackson-databind/blob/jackson-databind-3.1.9/release-notes/VERSION)부터라 2에서는 `@JsonSubTypes`를 쓴다.
- 칸의 DB 타입: JSON 타입 칸은 [MySQL](https://dev.mysql.com/doc/refman/8.4/en/json.html)에서 키 순서와 공백이 바뀐다. [PostgreSQL](https://www.postgresql.org/docs/current/datatype-json.html)의 `jsonb`도 같다. 원문이 필요한 칸은 옮기지 않는다. DB 타입이 `TEXT`인 곳에 `@JdbcTypeCode`를 붙이면 쓰는 DB에서 저장과 스키마 검사가 되는지 먼저 확인한다.

## 예시

### 일반 예시: 배송지에 칸 추가

배송지에 `floor`를 더하려 한다. 서비스와 메일이 각자 글을 읽고, 저장은 또 다른 곳이 한다.

```java
@Entity
class Shipment {
    @Id Long id;
    @Column(name = "address_json", columnDefinition = "JSON") String addressJson;
}

class FeeService {
    int fee(Shipment shipment) {
        Map<?, ?> address = JSON.readValue(shipment.addressJson, Map.class);
        return "제주".equals(address.get("city")) ? 3000 : 0;
    }
}

class MailService {
    String line(Shipment shipment) {
        JsonNode address = JSON.readTree(shipment.addressJson);
        return address.path("city").asString() + " " + address.path("street").asString();
    }
}
```

직접 구현하면 읽는 곳과 쓰는 곳에 `"floor"`를 따로 적고, 하나를 빠뜨려도 컴파일된다. 개선 후 구조의 가설은 아래와 같다.

```java
@JsonIgnoreProperties(ignoreUnknown = true)
record Address(String city, String street) {}

@Entity
class Shipment {
    @Id Long id;

    @JdbcTypeCode(SqlTypes.JSON)
    @Column(name = "address_json", columnDefinition = "JSON")
    Address address;
}
```

두 서비스는 `shipment.address.city()`를 쓴다. 전에는 모르는 칸을 넘겼으므로 그 동작을 타입에 적었다. 적지 않으면 되돌리거나 나눠 배포할 때 옛 코드가 `floor`가 든 새 글을 읽지 못한다.
이미 저장된 글을 그대로 읽는지, 새로 쓴 글이 전과 같은지 검증한다. `street`가 없으면 메일은 전에 빈 글자를 썼다. 그대로 이어 붙이면 `null`이라는 글자가 나가므로 이 출력도 고정한다.

### 실제 사례: fos-assistant의 JSON 칸 변환기

2026-12-26, [검토 기준 커밋 bfc26db](https://github.com/jon890/fos-assistant/tree/bfc26db5f9684d8a8c83222baf15e3345f7fcf17). 코드만 읽었고 바꾸거나 실행하지 않았다.

- 현재 구조: [JsonColumnConverter](https://github.com/jon890/fos-assistant/blob/bfc26db5f9684d8a8c83222baf15e3345f7fcf17/backend/shared/src/main/java/com/bifos/assistant/shared/domain/JsonColumnConverter.java)를 이은 변환기가 10개다. 같은 저장소의 [Memory.taskProposal](https://github.com/jon890/fos-assistant/blob/bfc26db5f9684d8a8c83222baf15e3345f7fcf17/backend/core/src/main/java/com/bifos/assistant/memory/domain/entity/Memory.java#L165-L167)은 record와 `@JdbcTypeCode`만 쓴다.
- 구조적 마찰 후보: [RoundTripSummaryConverter](https://github.com/jon890/fos-assistant/blob/bfc26db5f9684d8a8c83222baf15e3345f7fcf17/backend/core/src/main/java/com/bifos/assistant/usage/responsetime/domain/RoundTripSummaryConverter.java)는 record가 있는데도 아홉 칸을 하나씩 읽고, 쓰는 글은 [RoundTripSummary.json](https://github.com/jon890/fos-assistant/blob/bfc26db5f9684d8a8c83222baf15e3345f7fcf17/backend/core/src/main/java/com/bifos/assistant/usage/responsetime/domain/RoundTripSummary.java#L79-L86)이 이어 붙인다.
- 함께 고칠 곳: [rule-26](https://github.com/jon890/fos-assistant/blob/bfc26db5f9684d8a8c83222baf15e3345f7fcf17/docs/code-rules/rule-26.md)과 [EntityJsonColumnTest](https://github.com/jon890/fos-assistant/blob/bfc26db5f9684d8a8c83222baf15e3345f7fcf17/backend/app/src/test/java/com/bifos/assistant/architecture/EntityJsonColumnTest.java)의 안내가 이 변환기를 쓰라고 시킨다.
- 그대로 둘 것: [ServerSecretMetaConverter](https://github.com/jon890/fos-assistant/blob/bfc26db5f9684d8a8c83222baf15e3345f7fcf17/backend/shared/src/main/java/com/bifos/assistant/crypto/domain/ServerSecretMetaConverter.java)는 이름마다 칸이 다른 열린 값이고, 깨진 글을 빈 값으로 읽어야 한다.
- 확인할 것: 변환기를 쓰는 칸은 대부분 DB 타입이 `TEXT` 계열이나 길이를 정한 문자열이고 `quality_run.result_json`만 `JSON`이다. 읽지 못한 글을 `null`로 넘기는 변환기도 있다. 칸마다 동작을 따로 정한다.

## 반례와 트레이드오프

- 외부 응답에서 칸 하나만 읽고 끝나면 `node.path("id")` 한 줄이 record보다 읽기 쉽다.
- 외부가 칸을 자주 늘리면 모르는 칸을 거절하는 타입이 장애를 낸다. 넘길지를 타입에 적는다.
- API의 DTO와 저장하는 record를 하나로 쓰면 화면을 바꿀 때 저장된 글까지 바뀐다.

## 완료 판단

안쪽 메서드의 인자와 반환에 `Map`이나 `JsonNode`가 남지 않았는지 검색으로 확인한다. 열린 값과 이유를 적은 변환기는 뺀다.
저장된 글, 응답 JSON, 읽지 못하는 글의 테스트가 전후에 통과한다. 칸을 더할 때 고칠 곳을 전후로 비교해 적고, 구현 전이면 예상치라고 적는다.
