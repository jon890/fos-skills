# ADR-041: 충돌한 PR 은 머지 큐에서 빼고 뒤 PR 을 이어 머지한다

- **status**: `accepted`
- **영역**: `merge`
- **decision-type**: `engineering-process`
- **현재 규칙의 원본**: `skills/orch/scripts/merge_queue.ts` 머리 주석, [`../../skills/orch/references/cleanup.md`](../../skills/orch/references/cleanup.md) 의 "머지" 절
- **결정**: 머지 큐는 update-branch 가 충돌로 실패하거나 mergeable 이 `CONFLICTING` 인 PR 을 `CONFLICT` 로 빼고 뒤 PR 을 이어 머지한다. 상주 루프의 알림 파일에 `QUEUE-CONFLICT` 를 쓴다.
  앞 PR 이 먼저 들어가야 하는 PR 은 `--chain` 으로 묶고, 묶음 안 앞 PR 이 빠지면 뒤 PR 도 `SKIP` 한다.
  사용자 결정 2026-10-26: 머지 큐에서 머지, 정리, 업무 완료, 보드 갱신이 코디네이터의 추가 지시 없이 이어진다.
  이 결정은 처음에 [ADR-014](014-orch-auto-last-pr.md) 에 함께 있었고, 한 ADR 에 관심사 하나만 두려고 2026-12-03 에 옮겼다. 내용은 바꾸지 않았다.
- **맥락**: 머지 큐는 update-branch 충돌에서 멈춰, 충돌한 PR 하나 때문에 머지할 수 있는 PR 셋이 함께 멈췄다.
- **대안 기각**:
  - 충돌한 PR 을 `--continue-on-hold` 일 때만 건너뛴다. 코디네이터가 옵션을 빠뜨리면 같은 멈춤이 생긴다. 충돌은 worker 가 풀어야 하는 일이라 큐가 기다려도 풀리지 않는다.
  - 충돌한 PR 의 worker 에게 머지 큐가 직접 보낸다. 상주 루프와 `notify-conflicts.ts` 가 같은 기록으로 이미 보낸다. 두 곳에서 보내면 같은 충돌을 두 번 보낸다.
- **결과**:
  - 얻는 것: 충돌한 PR 이 큐에서 빠져도 나머지는 머지된다.
  - 감당할 것: 머지 큐와 상주 루프가 같은 알림 파일에 잠금 없이 쓴다. 같은 순간에 쓰면 두 줄이 같은 seq 를 받을 수 있다.
- **적용 범위**: 충돌 밖의 이유로 보류한 PR 을 건너뛰는 기본 동작은 [ADR-020](020-orch-loop-refresh.md) 의 2026-11-04 보탬이 정한다.
