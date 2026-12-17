// 첫 묶음의 키는 날짜이며, 이후 순번은 2부터 시작한다.
export function parseBundleKey(value: string): { date: string; sequence: number } | null {
  const match = /^(\d{4}-\d{2}-\d{2})(?:-([1-9]\d*))?$/.exec(value)
  if (!match || match[0] !== value) return null
  const sequence = match[2] === undefined ? 1 : Number(match[2])
  if (match[2] !== undefined && (sequence < 2 || !Number.isSafeInteger(sequence))) return null
  return { date: match[1], sequence }
}

export function bundleKeyFromCard(id: string): string | null {
  const key = id.slice('knowledge-'.length)
  return id.startsWith('knowledge-') && parseBundleKey(key) ? key : null
}

export function deliveryBundleKey(id: string | null | undefined, prefix: string): string | null {
  if (!id?.startsWith(prefix)) return null
  const tail = id.lastIndexOf('-')
  const key = id.slice(prefix.length, tail)
  return /^(?:\d+|chat)$/.test(id.slice(tail + 1)) && parseBundleKey(key) ? key : null
}
