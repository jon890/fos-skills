# 준비를 위한 리팩터링 (Preparatory Refactoring)

## 식별자

REFACTORING_001

## 출처

- Martin Fowler, 리팩터링 2판 (Refactoring: Improving the Design of Existing Code, Second Edition), 1장, p.27 (사용자가 읽는 한국어 판본 기준).
- Martin Fowler, [An example of preparatory refactoring](https://www.martinfowler.com/articles/preparatory-refactoring-example.html), 2015-01-05.
- [리팩터링 공식 카탈로그](https://refactoring.com/catalog/).

저자는 새 기능에 맞지 않는 구조를 먼저 동작 보존 변경으로 개선한 다음 기능을 추가하는 방법을 설명한다. 공식 글의 예시는 코드 하이라이터에 범위 강조 기능을 추가하기 전에 현재 출력이 그대로인 변환 단계를 도입한다.

## 핵심 원칙

새로운 기능을 추가하기에 불편한 구조라면 기존 외부 동작을 유지하면서 먼저 구조를 바꿔 변경을 쉽게 만든다. 그다음 새 기능을 구현한다.

아래 기준은 이 개념을 코딩 에이전트의 작업에 적용하기 위해 우리가 정한 판단 기준이다. 저자의 별도 규칙 목록이 아니다.

## 적용 조건과 적용하지 않을 조건

실제 요구사항이 있고, 기존 구조 때문에 관련 없는 모듈까지 수정하거나 비즈니스 지식과 조건을 중복하거나 회귀 위험이 커지는 경우 적용한다.
기존 경계에서 변경을 수용할 수 있거나 선행 작업의 비용이 얻는 가치보다 크면 직접 구현한다. 미래에 필요할지도 모른다는 이유만으로 범용 레지스트리나 인터페이스를 만들지 않는다.

## 판단 기준

- **구체적인 변경 요구**: 다음 기능을 한 문장으로 정의하고 실제 호출자와 기존 변경 경로를 찾는다.
- **구조적 마찰의 근거**: 구현 세부사항 누출, 응집도가 낮은 책임, 중복 분기, 여러 곳의 동시 변경을 파일과 줄로 설명한다.
- **변경 비용 비교**: 직접 구현할 때의 수정 지점, 영향 범위, 테스트 비용과 선행 리팩터링을 포함한 전체 비용을 비교한다. 파일 수만 줄이는 것을 성공으로 보지 않는다.
- **동작 보존 안전망**: 기존 테스트의 assertion과 누락된 외부 동작을 확인하고 필요한 테스트를 먼저 추가한다.
- **두 작업의 분리**: 구조 변경과 기능 추가를 구분한다. 별도 커밋을 기본으로 하고 필요하면 별도 PR을 사용한다.
- **최소한의 추상화**: 실제 요구를 해결하는 만큼만 추출한다. 조건문이나 enum의 존재만으로 설계 결함을 판정하지 않는다.
- **변경 용이성 검증**: 새 기능의 실제 diff, 기존 모듈 수정과 회귀 여부를 비교한다. 아직 구현하지 않았다면 예상치로 표시한다.

## 동작 보존과 테스트

- 관찰 가능한 반환값, 상태 전이, 영속 데이터, 외부 호출 및 권한 불변 조건을 보존 대상으로 정한다.
- 현재 테스트가 실제로 검증하는 assertion을 읽는다. private 메서드, 내부 자료구조, 필요 없는 호출 순서에 결합하는 검사를 피한다.
- 부족한 동작 테스트는 리팩터링 전에 추가하고 기존 동작에서 통과하는지 확인한다. 알려진 결함은 정상 동작으로 승인하지 않는다.
- 작은 구조 변경마다 같은 동작 테스트를 실행한다. 새로운 기능의 테스트는 별도로 추가한다.
- Fake 기반 계약 테스트와 실제 외부 시스템 왕복 테스트의 보장을 구분하고 실행하지 못한 검사를 명시한다.

## 예시

### 일반 예시: 두 번째 결제 제공자 추가

기존 주문 서비스가 결제 제공자의 SDK 호출, 결과 변환, 주문 상태 갱신까지 수행한다고 가정한다.
직접 추가하면 제공자별 분기와 결과 변환이 주문 서비스에 늘어난다.

선행 리팩터링 가설은 현재 제공자의 결제 요청과 결과 변환을 어댑터로 옮기는 것이다. 기존 주문의 성공·실패·중복 결제 방지 테스트가 그대로 통과해야 한다. 그 뒤 두 번째 제공자를 어댑터로 추가한다.
이미 어댑터가 존재하면 별도 추상화 없이 새 구현을 추가하는 편이 낫다.

### 실제 사례: fos-assistant의 Agent Runtime 확장

2026-11-30, [검토 기준 커밋 24279db](https://github.com/jon890/fos-assistant/tree/24279db4341b880bc48af2367433abb0ef292d5e).
다음 변경은 DeepSeek Harness 또는 Deep Agents 연동이다. 기존 Hermes와 ZeroClaw 실행 경계를 재사용하는 것이 우선이다.

- 현재 구조: [AgentRuntime](https://github.com/jon890/fos-assistant/blob/24279db4341b880bc48af2367433abb0ef292d5e/backend/src/main/java/com/bifos/assistant/runtime/application/port/AgentRuntime.java)과 런타임별 구현이 이미 존재한다.
- 구조적 마찰 후보: [Agent.runtimeTarget](https://github.com/jon890/fos-assistant/blob/24279db4341b880bc48af2367433abb0ef292d5e/backend/src/main/java/com/bifos/assistant/agent/domain/Agent.java#L319-L340)의 런타임별 환경 구성, [RunCommand](https://github.com/jon890/fos-assistant/blob/24279db4341b880bc48af2367433abb0ef292d5e/backend/src/main/java/com/bifos/assistant/runtime/application/dto/RunCommand.java)의 ACP 접두사.
- 직접 구현 대안: 기존 ACP 구현에 새 종류와 설정만 추가하고 실제 프로토콜 차이를 측정한다.
- 리팩터링 대안: 실제 확장을 방해하는 환경 구성과 세션 식별 지식만 필요한 위치로 이동한다. 기존 오류 코드와 저장 세션 호환성을 보존한다. 미지원 기능의 의미를 바꾸는 작업은 별도 스펙에서 정한다.
- 테스트: [공통 계약 테스트](https://github.com/jon890/fos-assistant/blob/24279db4341b880bc48af2367433abb0ef292d5e/backend/src/test/java/com/bifos/assistant/runtime/application/port/AgentRuntimeContractTest.java)는 종료 이벤트, 도구 내용 가림, 모르는 실행 및 미지원 steer를 검증한다. 사용자 격리, 취소와 재개, 실제 런타임 호환성은 관련 테스트와 왕복으로 추가 확인한다.
- 후속 작업: [동작 보존 테스트 #976](https://github.com/jon890/fos-assistant/issues/976), [실행 경계 #974](https://github.com/jon890/fos-assistant/issues/974), [계약 의미 #975](https://github.com/jon890/fos-assistant/issues/975).

이 사례는 정적 코드 검토에서 도출한 가설이다. 개선이나 실제 런타임 실행을 완료한 사례가 아니다. 진행 중인 기능 스펙과 중복 작업하지 않는다.

## 반례와 트레이드오프

새 런타임 추가가 enum, 등록, 어댑터 설정만으로 끝난다면 동적 플러그인 로더는 추가 가치보다 복잡성이 클 수 있다.
API 오류의 이름이 외부 계약이라면 단순히 중립적인 이름으로 바꾸는 것도 호환성을 깨뜨릴 수 있다. 구조 개선이 동작 변경을 요구한다면 분리한다.

## 완료 판단

기존 외부 동작을 검증하는 테스트가 리팩터링 전후 통과한다. 실제 기능 추가가 더 국소적이고 명확해졌거나, 직접 구현이 더 낫다는 증거가 기록되어 있다. 예상 변경 범위와 실제 diff의 차이, 실행하지 못한 검사와 남은 위험을 기록한다.
