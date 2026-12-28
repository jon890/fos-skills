// 대시보드의 한도 카드에 보일 계정 이름. 한도 기록은 Orca 의 계정 id 만 갖고 있어 `orca account list` 의 이메일과 조직으로 바꾼다.
// 이름은 이메일의 @ 앞이고, 개인 조직이 아니면 조직 이름을 붙인다. 같은 이메일로 만든 계정 둘을 구분하려는 것이다.
// 그래도 같은 이름이 남으면 id 앞자리를 붙인다. 읽지 못하면 이름 없이 내고 화면이 id 앞자리를 보인다. 이름은 이 컴퓨터의 화면에만 내고 저장하지 않는다.
import { isObject } from "../../core/json.ts"
import { parseAccountList, type Provider } from "../accounts/worker-account.ts"
import { orcaBin } from "../orca.ts"
import { runAsync } from "../proc.ts"

const PROVIDERS: readonly Provider[] = ["claude", "codex"]
const TTL_MS = 10 * 60_000
const FAILED_TTL_MS = 60_000
const TIMEOUT_MS = 3_000

export type AccountNames = ReadonlyMap<string, string>
export const accountKey = (provider: string, account: string): string => `${provider}\t${account}`

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "")

function nameOf(email: string, group: string): string | null {
  const [user] = email.split("@")
  if (!user) return group || null
  return group && group !== email && group !== `${email}'s Organization` ? `${user} (${group})` : user
}

// `orca account list --agent <제공자>` 의 result 를 id 마다의 이름으로 바꾼다
export function namesOf(data: unknown, provider: Provider): Map<string, string> {
  const list = parseAccountList(data, provider)
  if (!list) return new Map()
  const rows = list.accounts.flatMap((account) => {
    const name = nameOf(text(account.email), text(account.organizationName) || text(account.workspaceLabel))
    return text(account.id) && name ? [{ id: text(account.id), name }] : []
  })
  const same = (name: string) => rows.filter((row) => row.name === name).length
  return new Map(rows.map(({ id, name }) => [accountKey(provider, id), same(name) > 1 ? `${name} · ${id.slice(0, 8)}` : name]))
}

async function readNames(provider: Provider): Promise<Map<string, string> | null> {
  const done = await runAsync([orcaBin(), "account", "list", "--agent", provider, "--json"], { timeoutMs: TIMEOUT_MS })
  if (done.code !== 0) return null
  try {
    const body: unknown = JSON.parse(done.stdout)
    return isObject(body) && body.ok !== false ? namesOf(body.result, provider) : null
  } catch {
    return null
  }
}

// 읽은 이름을 10분 동안 다시 쓴다. 동시에 온 요청은 같은 조회를 기다린다. 읽지 못한 제공자는 앞서 읽은 이름을 그대로 두고 1분 뒤 다시 읽는다
export function createAccountNameReader(read = readNames) {
  const states = new Map(PROVIDERS.map((provider) => [provider, { until: 0, names: new Map<string, string>(), pending: null as Promise<void> | null }]))
  return async (now: number): Promise<AccountNames> => {
    await Promise.all(
      [...states].map(([provider, state]) => {
        if (state.until > now) return
        state.pending ??= read(provider)
          .catch(() => null)
          .then((names) => {
            if (names) state.names = names
            state.until = now + (names ? TTL_MS : FAILED_TTL_MS)
          })
          .finally(() => {
            state.pending = null
          })
        return state.pending
      }),
    )
    return new Map([...states.values()].flatMap(({ names }) => [...names]))
  }
}
