// store/loop/loop-runs/<Run>.json 의 형식. 읽고 쓰는 곳은 lib/coordinator/loop.ts 의 「Run 등록」 이고, lib/terminal-rebind.ts 가 안의 Run 을 확인한다.
// <Run> 은 core/loop.ts 의 runKey 로 바꾼 이름이다(영문, 숫자, _, ., - 밖의 글자를 _ 로). 이름이 겹칠 수 있어, 안의 run 이 다르면 등록이 아니다.
// core/main-coordinator.ts 의 메인 판정이 이 타입을 쓰는데 core 는 core 밖을 import 하지 못해 여기에 둔다.

export const STORED = {
  path: "store/loop/loop-runs/<Run>.json",
  summary: "상주 루프에 등록된 Run 하나를 적는다.",
  cleanup:
    "`orch loop stop` 과 메인 넘겨받기가 지운다. 새로 뜬 루프는 앞 루프가 마지막으로 살아 있던 때까지 등록된 다른 Run 을 지운다. 넘겨받을 때 남기기로 한 Run 은 두고, 번들이 바뀌어 넘겨받은 루프는 지우지 않는다.",
}

export type RunEntry = {
  run: string
  // 지시서 폴더. 준 적이 없으면 null 이다. 다시 등록할 때 주지 않으면 앞 값을 둔다
  specs_dir: string | null
  // 등록한 시각(ISO 8601 UTC). 가장 이른 Run 이 주 Run 이고, 같으면 Run id 순이다. 다시 등록해도 그대로 둔다. 살아 있는 루프 없이 --start 하거나 막 뜨는 루프에 합류하면 새로 쓴다.
  // 넘겨받은 Run 은 남긴 Run 보다 앞서게 더 이른 시각을 적는다
  registered_at: string
  // 이 Run 을 등록한 코디네이터의 터미널 핸들. 모르면 null
  coordinator_terminal: string | null
}

// run 이 없으면 등록이 아니라 null 이다. 비었거나 문자열이 아닌 specs_dir, coordinator_terminal 은 null, registered_at 은 빈 문자열로 읽는다
export function parseRunEntry(value: unknown): RunEntry | null {
  const entry = value as Partial<RunEntry> | null
  if (!entry || typeof entry.run !== "string" || !entry.run) return null
  return {
    run: entry.run,
    specs_dir: typeof entry.specs_dir === "string" && entry.specs_dir ? entry.specs_dir : null,
    registered_at: typeof entry.registered_at === "string" ? entry.registered_at : "",
    coordinator_terminal: typeof entry.coordinator_terminal === "string" && entry.coordinator_terminal ? entry.coordinator_terminal : null,
  }
}
