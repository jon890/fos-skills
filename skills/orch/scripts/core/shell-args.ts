// 셸을 부른 인자에서 `-c` 의 글을 찾고, 명령에서 nohup, timeout 같은 실행 도구를 벗긴다.
// 대기열(slot/heavy-slot.ts)과 Bash 훅(hooks/block-unqueued-heavy.ts)이 같은 글과 같은 안쪽 명령을 보게 한다.
// 보드 창도 설정 표(core/config-keys.ts)를 거쳐 이 파일을 불러온다. 창은 node: 모듈을 불러오지 못하므로 여기에 넣지 않는다.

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

// 다른 명령을 띄우는 도구. 옵션과 시간 값 뒤가 안쪽 명령이다
const RUNNERS = new Set(["nohup", "nice", "ionice", "timeout", "gtimeout", "caffeinate", "time", "sudo", "env", "setsid", "stdbuf"])
// 다음 낱말을 값으로 받는 옵션. `timeout -vk 5`, `time -vo a.txt` 처럼 묶어 쓴 것도 본다
const RUNNER_VALUE_FLAGS: Record<string, RegExp> = {
  env: /^(?:-[uC]|--unset|--chdir)$/,
  nice: /^(?:-n|--adjustment)$/,
  timeout: /^(?:-[fpv]*[sk]|--signal|--kill-after)$/,
  gtimeout: /^(?:-[fpv]*[sk]|--signal|--kill-after)$/,
  sudo: /^(?:-[ug]|--user|--group)$/,
  time: /^(?:-[ahlpqv]*[fo]|--format|--output)$/,
  stdbuf: /^(?:-[ioe]|--input|--output|--error)$/,
  ionice: /^(?:-t?[cn]|--class|--classdata)$/,
}
const DURATION = /^\d+(?:\.\d+)?[smhd]?$/
export const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/

// 파일 경로의 최대 길이(hooks/shell-text.ts 의 MAX_PATH 와 같은 값). 이보다 긴 낱말은 실행 파일의 이름이 아니다
const MAX_PATH = 4_096

// 실행 파일의 이름. 경로가 될 수 없는 긴 글은 그대로 둔다
export const programName = (text: string) => (text.length > MAX_PATH ? text : (/([^/]+)\/*$/.exec(text)?.[1] ?? ""))

// 실행 도구를 한 겹씩 벗긴 명령마다 첫 낱말의 자리. 첫 칸이 적힌 그대로다. script 는 `sh -c` 의 글이다.
// 겹마다 낱말 목록을 만들지 않는다. `nohup nohup ...` 에서 메모리와 시간이 제곱으로 는다
export function layers<Word extends { text: string }>(words: readonly Word[], from = 0): { starts: number[]; script: Word | null } {
  const starts: number[] = []
  let at = from
  while (at < words.length) {
    starts.push(at)
    const program = programName(words[at].text)
    // 셸의 옵션과 그 값까지만 본다. 옵션이 아닌 낱말이 이어지면 그 뒤는 셸 호출을 읽는 데 쓰지 않는다
    let end = at + 1
    while (program.endsWith("sh") && end < words.length && (/^[-+]/.test(words[end].text) || /^[-+]/.test(words[end - 1].text))) end++
    const shell = words[at].text.length > MAX_PATH || !program.endsWith("sh") ? null : shellCall(words.slice(at, end + 1).map((word) => word.text))
    if (shell?.inline) return { starts, script: words[at + shell.at] ?? null }
    if (shell) at += shell.at
    else if (RUNNERS.has(program)) {
      // `timeout "$T" 명령` 의 `$T` 는 시간 값이다. 시간 값이 이미 있으면 변수에 든 명령이라 건너뛰지 않는다
      let timed = !/^g?timeout$/.test(program)
      for (at++; at < words.length; at++) {
        const { text } = words[at]
        if (RUNNER_VALUE_FLAGS[program]?.test(text)) at++
        else if (DURATION.test(text) || (!timed && text.startsWith("$"))) timed = true
        else if (!text.startsWith("-") && !(program === "env" && ASSIGNMENT.test(text))) break
      }
    } else break
  }
  return { starts, script: null }
}
