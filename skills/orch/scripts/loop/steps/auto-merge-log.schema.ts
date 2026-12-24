// store/merge/auto-merge/<YYYYMMDDTHHMMSSZ>.log 의 형식. 여는 곳은 loop/steps/auto-merge.ts 고, 띄운 merge-with-finish 가 이어 쓴다.
// 필드가 없는 글 로그다. 이름은 띄운 시각(UTC)이고, 도는 큐에 PR 을 넘긴 것(`--join`)은 `<YYYYMMDDTHHMMSSZ>-join-<PR>.log` 다.
// 줄은 그 명령의 stdout 과 stderr 그대로다. 자동 머지 단계는 끝난 큐의 QUEUE-, STOP, API-WAIT, API-RESUME 줄과
// 끝난 넘김의 JOIN-, QUEUE-DUP, QUEUE-CLAIM-FAIL 줄을 읽고,
// 보드(lib/board-queries/board-merge-queue.ts)는 차례 기록이 없을 때 `HH:MM <PR> …` 줄에서 차례를 추정한다.
// 머지 큐는 끝 줄 뒤에 after-queue 와 정리의 출력을 이어 쓰므로 마지막 줄이 끝 줄이 아니다.
// 머지 큐 로그 폴더(`queue/`)에 두지 않는 것은 정리가 끝난 큐 로그를 휴지통으로 옮겨 루프가 끝 줄을 읽기 전에 사라지기 때문이다

export const STORED = {
  path: "store/merge/auto-merge/<YYYYMMDDTHHMMSSZ>.log",
  summary: "자동 머지 단계가 띄운 `merge-with-finish` 의 출력이다.",
  cleanup:
    "정기 정리가 마지막으로 바뀐 지 `cleanup.state_days` 가 지났고 로그에 나온 PR 이 모두 닫힌 로그를 휴지통으로 옮긴다. `auto-merge.json` 의 `queue` 가 가리키는 로그와 어느 프로세스가 연 로그는 남긴다. 넘김의 로그(`-join-<PR>.log`)는 명령이 지우지 않는다.",
}
