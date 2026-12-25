// Python fnmatch.fnmatchcase 의 glob 을 정규식으로 바꾸는 한 벌이다. 문서 glob(core/overlap.ts), --agent-glob(cleanup/steps/terminals.ts),
// 지시서 담당 경로(spec/spec-lint.ts)가 쓴다. `*` 와 `?` 는 `/` 와 줄바꿈에도 맞고 대소문자를 가린다. 만든 정규식을 기억하지 않는다.

// 대괄호 안의 글자(inner)를 `u` 정규식의 글자 묶음으로 바꾼다. Python fnmatch 처럼 거꾸로 된 범위는 양 끝까지 지우고, 범위를 만들지 않는 하이픈은 글자로 둔다.
// JavaScript 는 `[]` 를 아무 글자와도 맞지 않는 것으로, `[^]` 를 모든 글자와 맞는 것으로 읽으므로 묶음에 든 `]` 는 이스케이프한다
function bracketSource(inner: string): string {
  const chars = [...inner]
  const chunks: string[][] = []
  let start = 0
  // 범위를 만드는 하이픈에서 나눈다. 범위의 끝 글자는 다음 범위의 시작이 되지 못해 셋을 건너뛴다
  for (let at = chars.indexOf("-", chars[0] === "!" ? 2 : 1); at >= 0; at = chars.indexOf("-", at + 3)) {
    chunks.push(chars.slice(start, at))
    start = at + 1
  }
  if (start < chars.length || chunks.length === 0) chunks.push(chars.slice(start))
  else chunks.at(-1)!.push("-")
  for (let k = chunks.length - 1; k > 0; k--) {
    const [left, right] = [chunks[k - 1], chunks[k]]
    if (left.at(-1)!.codePointAt(0)! > right[0].codePointAt(0)!) chunks.splice(k - 1, 2, [...left.slice(0, -1), ...right.slice(1)])
  }
  const set = chunks.map((chunk) => chunk.join("").replace(/[\\\]^-]/g, "\\$&")).join("-")
  if (set === "") return "(?!)"
  if (set === "!") return "."
  return set.startsWith("!") ? `[^${set.slice(1)}]` : `[${set}]`
}

// Python fnmatch.translate 의 규칙으로 glob 을 정규식으로 바꾼다. 닫히지 않은 `[` 는 글자 그대로다.
export function fnmatchRegExp(pattern: string): RegExp {
  let out = ""
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === "*") {
      // 이어진 `*` 는 하나와 같다. 그대로 두면 `.*.*` 가 되어 맞지 않는 긴 경로에서 되짚는 횟수가 늘어난다
      if (pattern[i - 1] !== "*") out += ".*"
    } else if (ch === "?") out += "."
    else if (ch === "[") {
      let j = i + 1
      if (pattern[j] === "!") j++
      if (pattern[j] === "]") j++
      while (j < pattern.length && pattern[j] !== "]") j++
      if (j >= pattern.length) {
        out += "\\["
        continue
      }
      out += bracketSource(pattern.slice(i + 1, j))
      i = j
    } else out += ch.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")
  }
  return new RegExp(`^${out}$`, "su")
}
