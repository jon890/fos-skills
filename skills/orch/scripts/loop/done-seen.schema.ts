// store/notices/done-seen/<Run>.json 의 형식. 읽고 쓰는 곳은 loop/completion-watch.ts 다. <Run> 은 core/loop.ts 의 runKey 로 바꾼 이름이다.
// 메시지를 본 것과 suspects 는 알림 전송이 성공한 뒤에만 적어, 실패하면 다음 틱이 다시 보낸다. 파일이 디스크에 있어 루프를 다시 띄워도 이어진다.

export const STORED = {
  path: "store/notices/done-seen/<Run>.json",
  summary: "상주 루프가 Run 마다 이미 처리한 완료 보고와, 그 보고로 알리거나 worker 에게 되돌린 dispatch 를 적는다.",
  cleanup:
    "정리 작업이 `cleanup.state_days` 가 지난 뒤, 루프에 등록되지 않았고 코디네이터 터미널과 끝나지 않은 worker 가 없는 Run 의 것만 휴지통으로 옮긴다. 파일이 없으면 처음 보는 Run 이라, 그때 있는 보고를 모두 본 것으로 적고 알리지 않는다.",
}

export type DoneSeen = {
  // 본 worker_done 메시지의 id
  ids: string[]
  // 본 worker_done 가운데 가장 늦은 시각. 보고가 하나도 없던 Run 은 파일을 만든 시각이다.
  // 한 번에 읽는 100건보다 많이 와 앞 보고가 밀렸는지 이 시각으로 안다
  last: string
  // DONE-SUSPECT 나 DONE-HANDOFF 로 알린 dispatch id. 되돌리는 지시가 갔는지 모른다고 알린 것도 든다. 같은 dispatch 의 worker_done 이 또 와도 다시 알리지 않는다.
  // 준비됨 뒤의 보고를 되돌릴 대상이 아니라며 건너뛰고 알렸으면 `skip:<dispatch>` 를 적는다. 다음 보고에서 되돌리기는 다시 해 보고, 또 건너뛰면 알리지 않는다
  suspects: string[]
  // worker-done 이벤트를 낸 worker_done 메시지의 id. 뒤 단계가 실패해 다시 볼 때 이벤트를 두 번 내지 않는다
  events: string[]
  // 같은 워크트리의 worker 에게 이미 되돌린 것. dispatch id 와 함께 `pr:<PR 번호>` 나, PR 을 열기 전이면 `branch:<브랜치>` 를 적는다. 같은 PR 과 같은 브랜치는 한 번만 되돌린다.
  // 되돌리는 지시가 갔는지 모르면 다시 보내지 않게 같은 값을 적고 `unsure:<dispatch>` 를 더한다. 보내지 못한 것이 분명하면 적지 않는다
  returned?: string[]
  // 되돌린 뒤 아직 보내지 못한 알림의 글. dispatch id 에서 글로 간다. DONE-RETURNED 로 보내고, returned 에 `unsure:<dispatch>` 가 있으면 확인할 일을 담은 DONE-SUSPECT 로 보낸다.
  // 지시를 보낸 직후에 적고 보낸 뒤 지워, 알림이 실패해도 다시 되돌리지 않고 알림만 다시 보낸다
  returnNotes?: Record<string, string>
}

// null 이면 처음 보는 Run 이다. 옛 기록에 없는 suspects 와 events 는 빈 목록으로 채운다. 다른 칸은 확인하지 않는다
export function parseDoneSeen(value: unknown): DoneSeen | null {
  if (value === null) return null
  const seen = value as DoneSeen
  seen.suspects ??= []
  seen.events ??= []
  return seen
}
