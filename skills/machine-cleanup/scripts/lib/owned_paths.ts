// 설정의 owned_paths 가 이 경로를 소유하는지 본다. 소유한 자리는 정리하지 않는다.

import { posix } from "node:path"
import { nfc } from "./plain_text.ts"
import type { Json } from "./server_config.ts"

export const under = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}/`)

// `~/`, 겹친 `/`, 끝의 `/`, 풀어 쓴 한글(NFD)을 맞춰 같은 자리를 같은 글자로 만든다. 비교할 때만 쓴다
export const plainPath = (path: string, home: string): string => nfc(posix.normalize(path === "~" || path.startsWith("~/") ? `${home}${path.slice(1)}` : path).replace(/(.)\/+$/, "$1"))

// 소유한 것의 이름. 그 안이거나 같으면 소유한 것이다.
// whole 이면 경로를 통째로 비우는 정리라, 안쪽에 소유한 경로가 있어도 소유한 것으로 본다.
// reals 는 적은 경로에서 링크를 따라간 실제 경로다. 어느 한쪽이라도 겹치면 소유한 것이다
export function pathOwner(path: string, owned: Json[], home: string, whole = false, reals: Record<string, string> = {}): string | null {
  const forms = (p: string): string[] => [plainPath(p, home), ...(reals["~"] ? [plainPath(p, reals["~"])] : []), ...(reals[p] ? [plainPath(reals[p], home)] : [])]
  const at = forms(path)
  return owned.find((o) => forms(o.path).some((dir) => at.some((p) => under(p, dir) || (whole && under(dir, p)))))?.owner ?? null
}
