// 셸을 부른 인자에서 `-c` 의 글을 찾는다. 대기열(slot/heavy-slot.ts)과 Bash 훅(hooks/block-unqueued-heavy.ts)이 같은 글을 보게 한다.

const SHELLS = new Set(["sh", "bash", "zsh", "dash"])

// args 가 셸 호출이 아니면 null 이다. at 은 옵션을 뺀 첫 인자의 자리이고, inline 이면 그 인자가 실행할 글, 아니면 스크립트 파일이다
export function shellCall(args: readonly string[]): { inline: boolean; at: number } | null {
  if (!SHELLS.has((args[0] ?? "").replace(/^.*\//, ""))) return null
  let at = 1
  let inline = false
  while (at < args.length && /^[-+]/.test(args[at])) {
    const option = args[at]
    if (/^-[a-zA-Z]*c/.test(option)) inline = true
    // `-o pipefail`, `-euo pipefail`, `-O extglob` 의 값은 옵션도 글도 아니다
    at += /^[-+][a-zA-Z]*[oO][a-zA-Z]*$/.test(option) || option === "--rcfile" || option === "--init-file" ? 2 : 1
  }
  return { inline, at }
}
