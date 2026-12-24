// store/notices/address-notice.json 의 형식. 읽고 쓰는 곳은 lib/distribution/address-notice.ts 다.

export const STORED = {
  path: "store/notices/address-notice.json",
  summary: "코디네이터 터미널이 바뀐 것을 어느 상대 인스턴스에 알렸는지 적어 같은 터미널을 두 번 알리지 않게 한다.",
  cleanup: "명령이 지우지 않는다. 지워도 된다. 지우면 진행 중인 기능이 걸린 상대에게 지금 터미널을 한 번 더 알린다.",
}

export type AddressNotice = {
  // 상대 인스턴스 id 마다 마지막으로 알린 이 저장소의 코디네이터 터미널(`term_...`)
  told: Record<string, string>
  // 닫힌 것을 본 이슈 주소. 다시 GitHub 에 조회하지 않는다
  closed: string[]
}

// 없거나 형식이 다른 칸은 빈 값이고, 문자열이 아닌 항목은 뺀다
export function parseAddressNotice(value: unknown): AddressNotice {
  const data = value as Partial<AddressNotice> | null
  const told = data && typeof data.told === "object" && data.told !== null ? data.told : {}
  return {
    told: Object.fromEntries(Object.entries(told).filter(([, terminal]) => typeof terminal === "string")),
    closed: Array.isArray(data?.closed) ? data.closed.filter((url) => typeof url === "string") : [],
  }
}
