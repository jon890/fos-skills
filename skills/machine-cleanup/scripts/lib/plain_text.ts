// 눈에 같아 보여도 글자가 다른 글을 가려낸다. 이름이 다르면 설정이 지키던 것이 말없이 정리 후보가 된다.

// 이상한 글자. UTF-8 이 아닌 파일을 읽으면 생기는 NUL 과 U+FFFD, 화면에 보이지 않는 글자, 제어 문자다.
// 파일 맨 앞의 BOM 과, 이모지에 쓰는 U+FE0F 와 U+200D(앞뒤가 이모지일 때)는 정상이다
export const ODD =
  /(?!^\uFEFF|\uFE0F|(?<=\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]*)\u200D\p{Extended_Pictographic})[\0-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\uFFFD\p{Default_Ignorable_Code_Point}]/gu

// 일반 공백과 다른 공백, 빈칸처럼 보이는 글자, 이모지 뒤가 아닌 U+FE0F. 설정 파일에서만 막는다.
// 이름에 끼면 어느 이미지나 폴더와도 맞지 않아 지키던 것이 후보가 된다. 다른 글에서는 흔히 쓰는 글자다
export const ODD_SPACE = /(?!^\uFEFF)[^\S \t\r\n]|[\u2800\uFFF9-\uFFFB]|(?<![\p{Extended_Pictographic}\p{Emoji_Modifier}0-9#*])\uFE0F/u

// 자모로 풀린 한글(NFD)을 모은다. 이름을 비교할 때만 쓴다. 서버에는 적힌 그대로 보낸다
export const nfc = (text: string): string => text.normalize("NFC")

export const codeOf = (char: string): string => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`
export const lineAt = (text: string, index: number): number => text.slice(0, index).split("\n").length

// 이상한 글자가 처음 나온 줄과 고칠 방법. 없으면 null
export function oddAt(text: string, odd = ODD): string | null {
  const at = text.search(odd)
  return at < 0 ? null : `${lineAt(text, at)}번째 줄에 깨졌거나 보이지 않는 글자(${codeOf(text.slice(at))})가 있다. 다른 인코딩이면 UTF-8 로 다시 저장하고, 이미 UTF-8 이면 그 글자를 지운다`
}
