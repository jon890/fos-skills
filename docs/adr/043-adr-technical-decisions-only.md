# ADR-043: 새 ADR 은 기술 결정만 담는다

- **status**: `accepted`
- **영역**: `repo`
- **decision-type**: `engineering-process`
- **areas**: `documentation`
- **현재 규칙의 원본**: [ADR 작성 규칙](../../skills/technical-design/references/adr-rules.md#결정-종류와-관심-영역), [문서 소유권](../../skills/spec/references/document-ownership.md#adr-과-도메인-문서)
- **대체**: [ADR-024](024-decision-record-classification.md) 의 결정 중 "기본 ADR 이 도메인 정책의 선택 이유도 담는다" 는 부분
- **결정**: 새 ADR 의 `decision-type` 은 `architecture` 와 `engineering-process` 만 쓴다. 제품, 화면, 운영 정책 결정의 원본은 spec 결정 표이고, 여러 기능에 걸리는 정책은 도메인 문서가 갖는다. 기존 `domain-policy` ADR 은 결정 기록으로 두고 새 결정의 선례로 삼지 않는다. `adr-docs.ts check --changed-since` 는 새로 더한 `domain-policy` ADR 을 경고한다.
  사용자 결정 2026-12-10.
- **맥락**: [ADR-024](024-decision-record-classification.md) 는 정책 선택의 이유도 ADR 에 남기게 했다. 그런데 이 하네스를 쓰는 저장소들은 지침에 "ADR 은 기술 결정만, 정책은 spec 결정 표와 도메인 문서" 를 따로 적어야 했다. 정책을 ADR 과 결정 표 두 곳에 적으면 현재 규칙을 어디서 읽을지 갈리고, 정책 ADR 이 선례로 다시 쓰였다.
- **대안 기각**:
  - 저장소 지침이 덮어쓰게 둔다. 저장소마다 같은 규칙을 반복해 적어야 하고, 빠뜨린 저장소에서는 정책 ADR 이 계속 생긴다.
  - 새 `domain-policy` ADR 을 검사 실패로 막는다. 기존 정책 ADR 을 대체하는 이력 기록까지 막을 수 있어 경고로 둔다.
  - 기존 `domain-policy` ADR 을 모두 옮기거나 지운다. ADR 은 지우지 않는다는 규칙과 어긋나고, 당시 판단 근거가 사라진다.
- **결과**:
  - 얻는 것: 정책의 현재 규칙과 선택 이유를 spec 결정 표와 도메인 문서 한곳에서 읽는다. 저장소 지침에 같은 규칙을 반복하지 않는다.
  - 감당할 것: 정책의 선택 이유와 기각한 대안을 결정 표에 충분히 적어야 한다. 기존 정책 ADR 을 읽는 사람은 그것이 당시 기록임을 알아야 한다.
- **확인 방법**: 새 `domain-policy` ADR 을 더한 브랜치에서 `adr-docs.ts check --changed-since` 가 `ADR_POLICY_TYPE` 경고를 내고, 기존 ADR 에는 내지 않는지 테스트로 확인한다.
