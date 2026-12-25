// 셸 연결로 어느 컴퓨터인지 읽는다. 대상 파일을 쓸 때와 삭제 직전에 같은 방법으로 읽어 비교한다.

import type { Session } from "./session.ts"
import { digest } from "./server_state.ts"

export type Probe = { os: string; hostname: string; home: string; uid: number; hostKeys: string; user: string; stamp: string; identity: string }

const HOME = 'printf %s "$HOME"'
// 같은 연결 안에서 셸만으로 다시 비교할 수 있는 값. 서버로 보내는 스크립트가 시작하기 전에 확인한다(remote.ts)
export const STAMP = `{ uname -n; id -u; printf '%s\\n' "$HOME"; cat /etc/machine-id /etc/ssh/ssh_host_*_key.pub 2>/dev/null; } | cksum`
const HOST_KEYS = "cat /etc/ssh/ssh_host_*_key.pub 2>/dev/null"

// 설치 때 정해지는 값(machine-id)과 SSH 호스트 키를 함께 쓴다. 이미지를 복제한 서버는 둘 가운데 하나가 같을 수 있다
export async function probe(session: Session): Promise<Probe | null> {
  const [os, hostname, uid, home, machine, keys, user, stamp] = await Promise.all([
    session.text(["uname", "-s"]),
    session.text(["uname", "-n"]),
    session.text(["id", "-u"]),
    session.text(["sh", "-c", HOME]),
    session.text(["cat", "/etc/machine-id"]),
    session.run(["sh", "-c", HOST_KEYS]),
    session.text(["id", "-un"]),
    session.text(["sh", "-c", STAMP]),
  ])
  if (os === null || uid === null || !home?.startsWith("/") || !/^\d+$/.test(uid.trim()) || !stamp?.trim()) return null
  // 주석 칸은 서버마다 다르지 않을 수 있어 빼고, 읽은 순서와 관계없게 세운다
  const hostKeys = keys.failure ? "" : keys.stdout
  const bare = hostKeys
    .split("\n")
    .map((l) => l.split(/\s+/).slice(0, 2).join(" "))
    .filter((l) => l.trim())
    .sort()
  return {
    os: os.trim(),
    hostname: (hostname ?? "").trim(),
    home,
    uid: Number(uid),
    hostKeys,
    user: (user ?? "").trim(),
    stamp: stamp.trim(),
    identity: digest([(machine ?? "").trim(), (hostname ?? "").trim(), ...bare].join("\n")),
  }
}
