// 첫 묶음의 키는 날짜이며, 이후 순번은 2부터 시작한다.
export function parseBundleKey(value: string): { date: string; sequence: number } | null {
  const match = /^(\d{4}-\d{2}-\d{2})(?:-([1-9]\d*))?$/.exec(value)
  if (!match || match[0] !== value) return null
  const sequence = match[2] === undefined ? 1 : Number(match[2])
  if (match[2] !== undefined && (sequence < 2 || !Number.isSafeInteger(sequence))) return null
  return { date: match[1], sequence }
}

// 카드 id 는 두 꼴이다. knowledge-<묶음 키>(승인 파일이 저장소 자신의 루트에 있다)와
// knowledge-<저장소 구분 8자>-<묶음 키>(승인 파일이 다른 루트에 있어 저장소끼리 겹칠 수 있다). 묶음 키는 두 꼴 모두 같다.
// 구분을 만드는 쪽은 lib/records/knowledge-card.ts 다.
const CARD_ID = /^knowledge-(?:([0-9a-f]{8})-)?(\d{4}-\d{2}-\d{2}(?:-[1-9]\d*)?)$/

export function bundleKeyFromCard(id: string): string | null {
  const match = CARD_ID.exec(id)
  return match && parseBundleKey(match[2]) ? match[2] : null
}

export function deliveryBundleKey(id: string | null | undefined, prefix: string): string | null {
  if (!id?.startsWith(prefix)) return null
  const tail = id.lastIndexOf("-")
  const key = id.slice(prefix.length, tail)
  return /^(?:\d+|chat)$/.test(id.slice(tail + 1)) && parseBundleKey(key) ? key : null
}
