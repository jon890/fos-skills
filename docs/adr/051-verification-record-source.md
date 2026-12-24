# ADR-051: 독립 검증 기록의 원본은 orch 상태 파일의 사건 목록이다

- **status**: `accepted`
- **영역**: `merge`
- **decision-type**: `architecture`
- **areas**: `data, operations`
- **현재 규칙의 원본**: [독립 검증 기술 설계](../features/merge/verify-before-merge/design.md#검증-기록), [상태 파일 형식](../data-schema.md), 상태 계산은 `skills/orch/scripts/core/verification.ts`, 읽기와 쓰기는 `skills/orch/scripts/lib/verification/store.ts`.
- **결정**: 독립 검증 기록의 원본은 이 머신의 orch 상태 파일이다. HEAD 브랜치마다 파일 하나에 사건을 끝에만 추가하고, 검증 상태는 저장하지 않고 사건에서 계산한다. 보드, PR 본문, 라벨에는 복사하지 않는다.
- **맥락**: 위험한 변경은 구현하지 않은 담당자가 검증한 뒤에만 머지해야 한다. 검증은 PR 을 열기 전에도 요청할 수 있고, 담당자가 바뀌거나 결과 없이 끝날 수 있다. 머지 판단은 큐의 차례마다 여러 번 돌고, 마지막 판정과 머지 호출 사이에 등록한 검증도 놓치면 안 된다.
- **대안 기각**:
  - GitHub 커밋 상태나 라벨에 두면 PR 을 열기 전의 요청과 담당자 이력을 담지 못한다. 판정할 때마다 조회가 들고, 머지 호출과 등록을 한 잠금으로 묶을 수도 없다.
  - 마지막 상태만 저장하면 교체된 담당자가 늦게 보낸 통과를 가려내지 못하고, 막는 지적이 있었는데 취소하려는 것도 막지 못한다.
  - PR 번호를 파일 이름으로 쓰면 PR 을 열기 전에 등록할 곳이 없다.
- **결과**:
  - 얻는 것: 등록과 머지가 같은 파일 잠금을 써서, 등록에 성공했다고 답한 뒤 그 검증 없이 머지되는 일이 없다. 기록이 없는 PR 은 파일이 없다는 것만 확인하므로 GitHub 호출이 늘지 않는다.
  - 감당할 것: 기록은 한 머신에만 있다. 기능을 다른 머신에 넘길 때는 인계 메시지에 기록을 넣어야 한다. 기록을 읽지 못하면 머지를 막으므로, 깨진 파일은 사람이 고쳐야 한다. GitHub 화면에서 직접 머지하는 것은 막지 못한다.
- **확인 방법**: `skills/orch/scripts/queue/merge-queue-verification.spec.ts` 가 판정 뒤에 등록한 검증이 머지를 막는지, 기록이 없는 PR 이 지금처럼 머지되는지 본다. `skills/orch/scripts/lib/verification/store.spec.ts` 가 깨진 기록을 빈 기록으로 바꾸지 않는지 본다.
- **관련**: [머지 판단](../features/merge/merge-readiness/technical-design.md#장기-결정)의 조건 표에 조건 하나로 들어간다. [ADR-028](028-orch-core-layer.md)에 따라 상태 계산은 core, 파일과 git 은 lib 가 맡는다.
