# 닫힌 종류는 enum으로 두기 (Enums for Closed Sets of Values)

## 식별자

REFACTORING_002

## 출처

- Joshua Bloch, Effective Java, Third Edition, Addison-Wesley, 2018. Item 34 "Use enums instead of int constants", Item 62 "Avoid strings where other types are more appropriate". [6장 공개 목차](https://www.oreilly.com/library/view/effective-java-3rd/9780134686097/ch6.xhtml).
- 마틴 파울러, 리팩터링 2판, 한빛미디어, 2020. 3.11 "기본형 집착", 7.3 "기본형을 객체로 바꾸기"([Replace Primitive with Object](https://refactoring.com/catalog/replacePrimitiveWithObject.html)). [도서 정보](https://www.hanbit.co.kr/books/B6952616555).

제목, 번호, 요지는 공개된 목차와 본문 사본, 검색 결과로 확인했다. 출판본과는 대조하지 않았다.

블로크는 구성원을 컴파일할 때 모두 아는 상수 집합에 enum을 쓰라고 한다. 집합이 영원히 고정될 필요는 없다. 글자 상수는 쓰는 쪽이 글자를 직접 적게 해 오타가 실행 중에야 드러난다고 한다.
파울러는 도메인의 값을 기본형으로만 다루는 것을 악취로 보고, 객체로 바꾸는 방법을 소개한다.

## 핵심 원칙

닫힌 종류의 값은 글자나 글자 상수가 아니라 enum으로 둔다. 도구 이름, 상태, 오류 코드, 이벤트 종류가 예다. 밖으로 나가는 글자는 enum의 칸 하나에만 둔다.
언어에 enum이 없거나 TypeScript의 글자 union처럼 더 자연스러운 방법이 있으면 같은 효과를 내는 타입을 쓴다.

원칙의 이름과 아래 기준은 우리가 정했다. 저자의 규칙이 아니다.

## 적용 조건과 적용하지 않을 조건

종류를 우리 코드가 정하고, 그 글자가 여러 곳에 흩어져 함께 바뀐다는 근거가 있을 때 적용한다.
사용자나 바깥 서비스가 정하는 열린 값, 한 곳에서만 쓰는 글, 로그 문구에는 적용하지 않는다.
[REFACTORING_001](REFACTORING_001.md)은 enum이 있다는 것만으로 설계 결함을 판정하지 않는다. 이 원칙도 글자 상수가 있다는 것만으로 고치라고 하지 않는다.

## 판단 기준

- **찾는 신호**: 하나라도 보이면 아래 기준으로 판정한다.
  - 같은 꼴의 `static final String`이 여러 클래스에 있다.
  - `"글자".equals(...)`나 글자 `switch`가 되풀이된다.
  - `Set<String>`이나 `Map<String, …>`의 키가 정해진 이름이다.
  - 종류를 하나 더할 때 여러 파일의 글자를 함께 고친다.
- **닫힌 종류인지**: 새 값이 우리 코드를 바꾸지 않아도 들어오면 열린 값이다.
- **함께 바뀌는 근거**: 종류를 더한 커밋에서 어느 파일의 글자를 함께 고쳤는가? 이력이 없으면 고칠 자리를 파일과 줄로 센다.
- **타입이 막는 실수**: 잘못된 글자를 넣은 자리가 enum에서는 컴파일 오류가 되는가?
- **이미 있는 타입**: 표준 규격의 공식 라이브러리가 같은 타입을 이미 주면 그것을 쓰는 안도 비교한다.

## 동작 보존과 테스트

- 저장된 값, API, 다른 언어의 코드가 쓰는 글자는 바꾸지 않는다. 나가는 글자는 실제 응답과 저장된 값을 보는 테스트로 고정한다.
- 모르는 글자를 읽을 때의 동작을 먼저 정한다. 자리마다 지금 예외, 기본값, 무시 가운데 무엇인지 테스트로 고정한다. 동작을 하나로 맞추는 일은 따로 한다.
- 값이 들어오는 경계에서 enum으로, 나가는 경계에서 글자로 바꾼다. enum을 그대로 내보내면 상수 이름이 나갈 수 있다.

## 예시

알림 채널에 `push`를 더하려 한다. 채널의 글자가 네 클래스에 있다.

```java
class EmailSender { static final String CHANNEL = "email"; }
class SmsSender { static final String CHANNEL = "sms"; }

class FeePolicy {
    int fee(String channel) {
        if ("email".equals(channel)) return 0;
        if ("sms".equals(channel)) return 20;
        throw new IllegalArgumentException(channel);
    }
}

class RetryPolicy {
    boolean retry(String channel) { return "sms".equals(channel); }
}
```

직접 구현하면 발송 클래스를 더하고 두 정책을 고친다. `RetryPolicy`를 빠뜨려도 컴파일된다.
개선 후 구조의 가설이다(Java 14 이상).

```java
import java.util.Optional;

enum Channel {
    EMAIL("email"), SMS("sms");

    private final String code;
    Channel(String code) { this.code = code; }
    String code() { return code; }

    static Optional<Channel> find(String code) {
        for (Channel channel : values()) {
            if (channel.code.equals(code)) return Optional.of(channel);
        }
        return Optional.empty();
    }
}

class EmailSender { Channel channel() { return Channel.EMAIL; } }
class SmsSender { Channel channel() { return Channel.SMS; } }

class FeePolicy {
    int fee(Channel channel) {
        return switch (channel) { case EMAIL -> 0; case SMS -> 20; };
    }
}

class RetryPolicy {
    boolean retry(Channel channel) {
        return switch (channel) { case EMAIL -> false; case SMS -> true; };
    }
}
```

`PUSH`를 더하면 두 `switch` 식이 컴파일되지 않아 고칠 곳이 드러난다.
모르는 글자에 요금은 예외를 던지고 재시도는 `false`를 돌려주던 차이는 경계에 남긴다. `Channel.find(code)`를 요금은 `orElseThrow(() -> new IllegalArgumentException(code))`로, 재시도는 `map(...).orElse(false)`로 받는다. 두 글자, 모르는 글자, `null`의 결과가 전후에 같은지 검증한다.

## 반례와 트레이드오프

- 바깥 서비스가 늘리는 이벤트 이름을 enum으로 두면, 새 값이 올 때마다 배포하거나 읽기에 실패한다.
- 여러 모듈이 따로 종류를 더하면 enum 하나를 모두가 고친다.

## 완료 판단

종류를 판정하는 코드의 글자가 enum에만 남았는지 검색으로 확인한다. 테스트는 뺀다. 밖으로 나가는 글자와 모르는 글자의 테스트가 전후에 통과한다.
종류를 더할 때 고칠 곳을 전후로 비교해 적는다. 구현 전이면 예상치라고 적는다.
