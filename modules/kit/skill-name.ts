// SKILL.md 첫 YAML 블록의 한 줄짜리 name 을 읽는다. 없으면 호출자가 폴더 이름을 쓴다.
export function skillName(markdown: string): string | undefined {
  const frontmatter = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*\r?$/m.exec(markdown)
  if (frontmatter?.index !== 0) return undefined
  const name = /^name:[ \t]*(["']?)([a-zA-Z0-9_.-]+)\1(?:[ \t]+#.*|[ \t]*)\r?$/m.exec(frontmatter[1])
  return name?.[2]
}
