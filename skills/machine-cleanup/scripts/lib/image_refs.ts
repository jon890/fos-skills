// Docker 이미지 이름과, 이미지를 언제 받았는지 읽는 방법. 조사와 삭제 직전 확인이 함께 쓴다.

import type { Session } from "./session.ts"

// `이름[:태그][@digest]` 를 [이름, 태그, digest] 로 나눈다. 레지스트리 포트의 콜론은 태그로 읽지 않는다
export function parseRef(ref: string): [string, string | null, string | null] {
  const at = ref.indexOf("@")
  let name = at < 0 ? ref : ref.slice(0, at)
  const digest = at < 0 ? null : ref.slice(at + 1) || null
  let tag: string | null = null
  const last = name.split("/").pop()!
  if (last.includes(":")) {
    const colon = name.lastIndexOf(":")
    tag = name.slice(colon + 1)
    name = name.slice(0, colon)
  }
  return [name, tag, digest]
}

// 도커 허브의 이미지는 `docker.io/library/nginx` 와 `nginx` 가 같은 이름이다. 짧은 쪽으로 맞춘다
export const canonical = (ref: string): string => ref.replace(/^(?:(?:registry-1\.|index\.)?docker\.io\/)?(?:library\/)?/, "")

export function isConfigured(allTags: string[], allDigests: string[], refs: Iterable<string>): boolean {
  const [tags, digests] = [allTags.map(canonical), allDigests.map(canonical)]
  for (const ref of refs) {
    const [name, tag, digest] = parseRef(canonical(ref))
    if (digest && digests.includes(`${name}@${digest}`)) return true
    if (!digest && tags.includes(`${name}:${tag ?? "latest"}`)) return true
  }
  return false
}

// 다른 곳에 있는 레지스트리에서 다시 받을 수 있는 digest 인지 본다. 그 서버나 사설망 안의 레지스트리는 함께 사라질 수 있어 아니라고 본다.
// own 은 그 서버의 이름과 주소다
export function fromRemoteRegistry(digest: string, own: string[] = []): boolean {
  const first = digest.split("/")[0]
  if (!digest.includes("/") || !/[.:]/.test(first)) return first !== "localhost"
  const host = first.replace(/:\d+$/, "").toLowerCase()
  return host.includes(".") && !/^[\d.]+$/.test(host) && !/\.(?:local|lan|home|internal|localdomain|corp|intranet|private)$/.test(host) && !host.startsWith("[") && !own.includes(host)
}

export const RECENT_SEC = 86400

// 최근 하루 안에 받거나 태그를 붙인 이미지의 ID 와 이름, 그 시각(초).
// 받은 이미지에는 LastTagTime 이 없을 수 있어 엔진의 이벤트를 함께 본다. 이벤트도 오래되면 버려지므로 모두 알 수는 없다.
// digest 로 받은 이미지의 이벤트에는 태그 대신 `이름@digest` 가 있다. 이벤트를 읽지 못하면 null 이다
export async function recentPulls(session: Session, now: number): Promise<Map<string, number> | null> {
  const out = new Map<string, number>()
  const text = await session.text(["docker", "events", "--since", String(now - RECENT_SEC), "--until", String(now), "--filter", "type=image", "--format", "{{json .}}"])
  if (text === null) return null
  for (const line of text.split("\n").filter(Boolean)) {
    let e: any
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (!["pull", "tag", "load", "import"].includes(e.Action ?? e.status) || typeof e.time !== "number") continue
    for (const key of [e.Actor?.ID ?? e.id, e.Actor?.Attributes?.name]) if (key) out.set(canonical(key), Math.max(out.get(canonical(key)) ?? 0, e.time))
  }
  return out
}

// 이미지를 받거나 태그를 붙인 시각(초). names 는 태그와 `이름@digest` 다. 모르면 null
export function taggedAt(lastTagTime: string | undefined, id: string, names: string[], pulls: Map<string, number>): number | null {
  const parsed = Date.parse(lastTagTime ?? "") / 1000
  const times = [parsed > 0 ? parsed : 0, ...[id, ...names].map((key) => pulls.get(canonical(key)) ?? 0)]
  return Math.max(...times) || null
}

// docker 명령이 이 서버의 엔진을 가리키는지 본다. 다른 서버의 엔진이면 그 접속 방식을 돌려준다
export async function foreignEngine(session: Session): Promise<string | null> {
  const context = await session.run(["docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"])
  const endpoint = !context.failure && context.code === 0 ? context.stdout.trim() : ((await session.text(["sh", "-c", 'printf %s "$DOCKER_HOST"'])) ?? "")
  return endpoint && !endpoint.startsWith("unix://") ? endpoint.split("://")[0] : null
}
