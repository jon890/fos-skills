// 설정의 owned_paths 가 이 경로를 소유하는지 본다. 소유한 자리는 정리하지 않는다.

import { posix } from "node:path"
import { nfc } from "./plain_text.ts"
import type { Json } from "./server_config.ts"

export const under = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}/`)

// `~/`, 겹친 `/`, 끝의 `/`, 풀어 쓴 한글(NFD)을 맞춰 같은 자리를 같은 글자로 만든다. 비교할 때만 쓴다
export const plainPath = (path: string, home: string): string => nfc(posix.normalize(path === "~" || path.startsWith("~/") ? `${home}${path.slice(1)}` : path).replace(/(.)\/+$/, "$1"))

// 지킬 경로마다 거치는 자리. 지난 링크와 되돌아 나온 폴더, 마지막 자리다. 링크를 거치지 않으면 빈 목록이다.
// 알아내지 못했으면 null 이고, 옛 조사 파일이나 실패한 조사에는 그 경로가 아예 없다. 둘 다 모르는 것이다
export type OwnedLinks = Record<string, string[] | null>

// 소유한 것의 이름. 그 안이거나 같으면 소유한 것이다.
// whole 이면 경로를 통째로 비우는 정리라, 안쪽에 소유한 경로가 있어도 소유한 것으로 본다.
// reals 는 적은 경로에서 링크를 따라간 실제 경로다. 어느 한쪽이라도 겹치면 소유한 것이다.
// links 의 자리가 이 경로이거나 안쪽에 있으면 whole 이 아니어도 소유한 것이다. 치우면 지킬 경로가 끊긴다
export function pathOwner(path: string, owned: Json[], home: string, whole = false, reals: Record<string, string> = {}, links: OwnedLinks = {}): string | null {
  const forms = (p: string): string[] => [plainPath(p, home), ...(reals["~"] ? [plainPath(p, reals["~"])] : []), ...(reals[p] ? [plainPath(reals[p], home)] : [])]
  const at = forms(path)
  const crosses = (o: Json): boolean => (links[o.path] ?? []).some((place) => at.some((p) => under(plainPath(place, home), p)))
  return owned.find((o) => forms(o.path).some((dir) => at.some((p) => under(p, dir) || (whole && under(dir, p)))) || crosses(o))?.owner ?? null
}

// 어디를 거치는지 모르는 지킬 경로. 하나라도 있으면 어느 자리를 치워야 안전한지 알 수 없다
export const unsurePaths = (owned: Json[], links: OwnedLinks = {}): string[] => owned.map((o) => o.path).filter((path) => !Array.isArray(links[path]))

// 모르는 경로가 있을 때 통째로 지우는 자리를 모두 남기는 이유. 없으면 null
export function unsureReason(owned: Json[], links: OwnedLinks = {}): string | null {
  const paths = unsurePaths(owned, links)
  return paths.length ? `지킬 경로가 어디를 거치는지 확인하지 못했다: ${paths.join(", ")}` : null
}
