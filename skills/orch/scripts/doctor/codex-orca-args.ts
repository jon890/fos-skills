// orch doctor 의 「Codex 기본 인자 판정」. Orca 가 Codex 를 띄울 때 붙이는 기본 인자에 hook 신뢰 건너뛰기가 없으면 알린다.
// 이 인자가 없으면 플러그인을 갱신해 hook 명령이 바뀔 때마다 Codex worker 가 「Hooks need review」 화면에서 멈춘다(references/launch.md 「첫 화면에서 멈춤」).
// Codex 의 설정 키 bypass_hook_trust 는 듣지 않고, 같은 기능은 CLI 플래그 --dangerously-bypass-hook-trust 로만 있다.
//
// 대상: `codex` 명령이 있는 머신만이다(codex-version.ts 의 findCodex). 없으면 아무 줄도 내지 않는다.
// Orca 데이터 폴더: ORCA_USER_DATA_PATH(Orca 터미널이 넣는다), 없으면 ~/Library/Application Support/orca 다.
// 프로필: 데이터 폴더의 orca-profile-index.json 의 activeProfileId 다. 그 파일이 없거나 값이 없으면 profiles/ 아래 폴더가 하나일 때만 그 폴더를 쓴다.
//     여럿인데 어느 것인지 모르면 판정하지 않는다.
// 값: profiles/<프로필>/profile-state.db 의 settings 문서를 WAL 을 포함해 읽기 전용으로 읽는다.
//     DB 파일이 없으면 orca-data.json 의 settings 를 읽는다. agentDefaultArgs.codex 의 값이 없으면 빈 인자로 본다.
// 파일을 읽지 못하거나 JSON 이 깨졌으면 줄을 내지 않는다. 파일은 고치지 않는다. 켜진 Orca 가 직접 고친 파일을 덮어쓸 수 있어 설정 화면에서 고치게 안내한다.
// 종료 코드에 영향이 없는 경고다.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { findCodex } from './codex-version.ts'

export const HOOK_TRUST_FLAG = '--dangerously-bypass-hook-trust'

export function orcaDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.ORCA_USER_DATA_PATH || join(homedir(), 'Library', 'Application Support', 'orca')
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

// 지금 쓰는 프로필 id. 모르면 null
export function activeProfile(dataDir: string): string | null {
  const index = readJson(join(dataDir, 'orca-profile-index.json')) as { activeProfileId?: unknown } | null
  if (typeof index?.activeProfileId === 'string' && index.activeProfileId) return index.activeProfileId
  try {
    const dirs = readdirSync(join(dataDir, 'profiles')).filter((name) => statSync(join(dataDir, 'profiles', name)).isDirectory())
    return dirs.length === 1 ? dirs[0] : null
  } catch {
    return null
  }
}

function readSqliteSettings(file: string): unknown {
  // undefined 는 DB 파일이 없다는 뜻이다. 기존 DB 를 읽지 못하면 옛 설정으로 판정하지 않는다.
  try {
    statSync(file)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null
  }
  try {
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      const row = db.prepare('SELECT payload FROM profile_state_documents WHERE domain = ?').get('settings')
      return typeof row?.payload === 'string' ? JSON.parse(row.payload) : null
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

export function codexArgsLines(env: NodeJS.ProcessEnv = process.env): string[] {
  if (!findCodex(env)) return []
  const dataDir = orcaDataDir(env)
  const profile = activeProfile(dataDir)
  if (!profile) return []
  const dir = join(dataDir, 'profiles', profile)
  const dbFile = join(dir, 'profile-state.db')
  const dbSettings = readSqliteSettings(dbFile)
  let file = dbFile
  let settings = dbSettings
  if (dbSettings === undefined) {
    file = join(dir, 'orca-data.json')
    const legacy = readJson(file) as { settings?: unknown } | null
    if (!legacy || typeof legacy !== 'object') return []
    settings = legacy.settings
  } else if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return []
  }
  const args = (settings as { agentDefaultArgs?: { codex?: unknown } } | null)?.agentDefaultArgs?.codex
  const words = typeof args === 'string' ? args.split(/\s+/) : []
  if (words.includes(HOOK_TRUST_FLAG)) return []
  return [
    `CODEX-HOOK-TRUST-ARG-MISSING ${file}`,
    `  고칠 것: Orca 설정 화면의 Codex 기본 인자에 ${HOOK_TRUST_FLAG} 를 더한다. 켜진 Orca 가 파일을 덮어쓰므로 파일을 직접 고치지 않는다`,
  ]
}
