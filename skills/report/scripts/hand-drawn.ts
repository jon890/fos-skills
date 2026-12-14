// 손그림(handDrawn) Mermaid 그림의 classDef 색이 노드 글자를 가리지 않게 SVG 스타일을 고친다.
//
// 손그림 노드는 path 두 개로 그린다. 첫 path 는 칸을 채우는 빗금이고 stroke 속성이 classDef 의 fill 색이다.
// 둘째 path 는 테두리이고 stroke 속성이 classDef 의 stroke 색이다.
// mermaid-cli 는 classDef 를 `#<svgId> .<이름> path{fill:..!important;stroke:..!important}` 규칙으로도 내보낸다.
// 이 규칙의 stroke 가 빗금 path 까지 진한 테두리 색으로 칠해 칸이 진해지고 글자가 안 보인다.
// 두 path 의 속성에 이미 맞는 색이 있으므로, classDef 이름의 path 규칙에서 stroke 선언만 뺀다.

// `classDef a,b fill:...` 줄에서 이름을 모은다. `default` 도 classDef 로 정의하면 같은 규칙이 생긴다
export function classDefNames(source: string): Set<string> {
  const names = new Set<string>()
  for (const match of source.matchAll(/^\s*classDef\s+([^\s]+)/gm)) {
    for (const name of match[1].split(',')) if (name) names.add(name)
  }
  return names
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function dropClassPathStroke(svg: string, names: ReadonlySet<string>): string {
  if (names.size === 0) return svg
  const alternatives = [...names].map(escapeRegExp).join('|')
  const rule = new RegExp(`(#[\\w-]+ \\.(?:${alternatives}) path\\{)([^}]*)\\}`, 'g')
  return svg.replace(/(<style[^>]*>)([\s\S]*?)(<\/style>)/g, (_all, open: string, css: string, close: string) => {
    const fixed = css.replace(rule, (_rule, selector: string, body: string) => {
      const kept = body
        .split(';')
        .filter((declaration) => !/^\s*stroke\s*:/i.test(declaration))
        .join(';')
      return `${selector}${kept}}`
    })
    return open + fixed + close
  })
}
