// 눈에 같아 보여도 글자가 다른 글을 가려낸다. 이름이 다르면 설정이 지키던 것이 말없이 정리 후보가 된다.

// 화면에 보이지 않는 글자. 이모지에 붙는 U+FE0F 는 흔해 뺀다
export const HIDDEN = /(?!\uFE0F)\p{Default_Ignorable_Code_Point}/gu

// 자모로 풀린 한글(NFD)을 모은다. 이름을 비교할 때만 쓴다. 서버에는 적힌 그대로 보낸다
export const nfc = (text: string): string => text.normalize("NFC")

export const lineAt = (text: string, index: number): number => text.slice(0, index).split("\n").length
export const codeOf = (char: string): string => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`

// UTF-16 은 글자 사이에 NUL 이 끼고, 다른 인코딩은 읽지 못한 글자가 U+FFFD 가 된다. 그런 글자가 있으면 자리와 고칠 방법을 낸다
export function brokenAt(text: string): string | null {
  const broken = /[\0\uFFFD]/.exec(text)
  if (!broken) return null
  return `${lineAt(text, broken.index)}번째 줄에 읽지 못한 글자(${codeOf(broken[0])})가 있다. 다른 인코딩이면 UTF-8 로 다시 저장하고, 이미 UTF-8 이면 그 글자를 고치거나 지운다`
}

// 보이지 않는 글자가 있으면 자리와 고칠 방법을 낸다. 파일 맨 앞의 BOM 은 보지 않는다
export function hiddenAt(text: string): string | null {
  const hidden = [...text.matchAll(HIDDEN)].find((m) => !(m.index === 0 && m[0] === "\uFEFF"))
  return hidden ? `${lineAt(text, hidden.index)}번째 줄에 보이지 않는 글자(${codeOf(hidden[0])})가 있다. 그 글자를 지운다. 서버의 이름에 정말 있는 글자면 JSON 값 안에 \\u200b 처럼 적는다` : null
}
