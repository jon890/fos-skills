// 한 창에서 발급한 클릭 번호는 전환이나 만료 뒤에도 다시 사용할 수 없다.
export function confirmation() {
  const seen = new Set<string>()
  let pending: { card: string; at: number } | undefined

  function reset() {
    pending = undefined
  }

  function claim(click: string) {
    if (seen.has(click)) return false
    seen.add(click)
    return true
  }

  function press(card: string, at: number, twice: boolean) {
    const first = pending
    reset()
    if (!twice || (first?.card === card && at >= first.at && at - first.at < 10_000)) return "ready"
    pending = { card, at }
    return "confirm"
  }

  return { claim, press, reset }
}
