// 명령 도움말의 꼴. `orch <묶음> <동작> --help` 와 스크립트를 직접 부른 `--help` 가 같은 글을 낸다.
// 담는 것은 용도 한 줄, 사용법, 옵션의 뜻과 기본값, 종료 코드뿐이다. 내부 동작은 스크립트 머리 주석에 둔다.
// 한 명령의 길이 상한과 옵션 누락은 tests/structure/help-limits.spec.ts 가 본다.
export type HelpDoc = {
  // `orch cleanup sweep`
  command: string
  purpose: string
  // 위치 인자와 옵션. `사용법: <command>` 뒤에 붙는다
  args: string
  // [옵션 이름, 뜻과 기본값]
  options: [string, string][]
  exit: string
}

export function usageLine(doc: HelpDoc): string {
  return `사용법: ${doc.command} ${doc.args}`
}

export function renderHelp(doc: HelpDoc): string {
  return [doc.purpose, usageLine(doc), ...doc.options.map(([name, text]) => `  ${name}  ${text}`), `종료 코드: ${doc.exit}`].join("\n")
}

// 잘못 불렀을 때 stderr 에 낼 글. 고치는 방법으로 도움말 명령을 알린다
export function usageError(doc: HelpDoc, problem: string): string {
  return `${usageLine(doc)}\n${problem}\n다음: ${doc.command} --help 로 옵션을 확인한다`
}
