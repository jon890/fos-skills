// config.reference.jsonc 의 형식. 만드는 곳은 lib/setup/config-reference.ts, 표지를 읽어 낡았는지 보는 곳은 lib/config-reference-stamp.ts 다.
// 생성기를 띄우지 않고 끝난 기록은 config-reference.schema.ts 가 따로 정의한다.
//
// 첫 줄이 표지 `// orch-config-reference stamp=<지문> version=<번들 버전>` 이고 줄 주석이 든 JSON(JSONC)이 이어진다. 지문은 lib/config-reference-stamp.ts 의 referenceStamp 다.
// 표지로 어느 번들이 만들었는지 구분한다. 표지가 없는 같은 이름의 파일은 사용자 파일로 보고 보존하고, Git 이 추적하는 파일도 보존한다.
// 본문은 절 이름 아래에 활성 설정 키의 기본값을 두고, 키마다 앞줄에 설명을 주석으로 적는다. 기본값이 없거나 계산되는 키는 키도 주석으로 둔다. 저장소의 실제 값은 쓰지 않는다.
// 새 번들로 저장소에서 orch 를 처음 부를 때 갱신한다. 쓰는 동안 설정 파일 잠금(config.json.lock)을 쥐고, 임시 파일을 다 쓴 뒤 이름을 바꾼다

export const STORED = {
  path: "config.reference.jsonc",
  summary: "활성 설정 키의 기본값과 설명을 주석과 함께 적은 참고 파일이다.",
  cleanup: "지우지 않는다. 지우면 다음 orch 실행이 다시 만든다.",
}

export const REFERENCE_MARK = "orch-config-reference"
const MARK_LINE = new RegExp(`^// ${REFERENCE_MARK} stamp=(\\S+)`)

// 파일 앞부분의 첫 줄에서 읽은 지문. 표지가 없으면 null 이다
export function parseMark(head: string): string | null {
  return MARK_LINE.exec(head.split("\n")[0])?.[1] ?? null
}

// JSONC 의 줄 주석을 지우고 JSON 으로 읽는다. 문자열 안의 // 는 남긴다. 깨진 JSON 은 던진다. 제품 코드는 표지만 읽고, 본문은 테스트가 읽는다
export function parseReference(text: string): unknown {
  const stripped = text.split("\n").map((line) => {
    let quoted = false
    for (let i = 0; i < line.length; i++) {
      const c = line[i]
      if (c === "\\" && quoted) i++
      else if (c === '"') quoted = !quoted
      else if (!quoted && c === "/" && line[i + 1] === "/") return line.slice(0, i)
    }
    return line
  })
  return JSON.parse(stripped.join("\n"))
}
