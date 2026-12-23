// 독립 검증을 등록하는 지시서의 글. 칸의 뜻은 scripts/lib/spec/spec-frontmatter.ts 가 갖는다.
const head = (kind: string, lines: string[]): string =>
  ["---", "version: 1", `kind: ${kind}`, 'common: "spec-common.md"', "worker: {agent: claude, model: opus, effort: high, row: review, reason: 테스트}", ...lines, "permissions: []", "---", ""].join("\n")

// line 은 `pr: 7` 이나 `target: feat/x` 다
export const verifySpec = (line: string, name = "x"): string => `${head("verify", [line, `branch: verify/${name}`, "board: {none: 테스트}", "loop: {none: 테스트}"])}# 인수 검증\n\n## 할 일\n\n1. 확인한다.\n`

// kind 가 work 면 line 은 비우고, pr 이면 `pr: 7` 이다. reason 이 null 이면 merge.verification 칸이 없다
export const workSpec = (branch: string, reason: string | null, line = ""): string =>
  `${head(line ? "pr" : "work", [...(line ? [line, 'paths: ["src/"]'] : []), `branch: ${branch}`, "board: {none: 테스트}", "loop: {none: 테스트}", ...(reason === null ? [] : [`merge: {verification: ${reason}}`])])}# 구현\n\n## 할 일\n\n1. 만든다.\n`
