// Codex 캐시가 갱신된 홈만 다음 상주 틱에서 다시 확인한다. 신뢰하는 출처는 keepHookTrust가 정한다.
import { statSync, watch } from "node:fs"
import { join } from "node:path"
import { codexHomes, forgetHookTrust, keepHookTrust } from "../lib/accounts/codex-hook-trust.ts"
import { oneLine } from "./steps/shared.ts"

type Listen = (dir: string, changed: (file: string | null) => void, failed: (error: Error) => void) => () => void
type Cache = { identity: string | null; stop?: () => void }

const listen: Listen = (dir, changed, failed) => {
  const watcher = watch(dir, { recursive: true, persistent: false }, (_event, file) => changed(file))
  watcher.on("error", failed)
  return () => watcher.close()
}

export function watchPluginHookTrust(
  cwd: string,
  log: (line: string) => void,
  deps: { homes?: typeof codexHomes; keep?: typeof keepHookTrust; listen?: Listen } = {},
): { tick: () => void; close: () => void } {
  const caches = new Map<string, Cache>()
  const changed = new Set<string>()
  const failures = new Map<string, string>()
  const watchFailures = new Map<string, string>()

  function reportOnce(failed: Map<string, string>, home: string, line: string) {
    if (failed.get(home) !== line) log(line)
    failed.set(home, line)
  }

  function syncWatches(initial = false) {
    const homes = new Set((deps.homes ?? codexHomes)())
    for (const [home, entry] of caches) {
      if (homes.has(home)) continue
      entry.stop?.()
      caches.delete(home)
      changed.delete(home)
      failures.delete(home)
      watchFailures.delete(home)
    }
    for (const home of homes) {
      const dir = join(home, "plugins", "cache")
      const old = caches.get(home)
      const failed = (error: unknown) => reportOnce(watchFailures, home, `HOOK-TRUST-WATCH-FAIL ${home} ${oneLine(error)}`)
      try {
        const stat = statSync(dir, { throwIfNoEntry: false })
        const identity = stat ? `${stat.dev}:${stat.ino}` : null
        if (old?.identity === identity && (old.stop || identity === null)) continue
        old?.stop?.()
        const entry: Cache = { identity }
        caches.set(home, entry)
        if (identity === null) continue
        if (!initial && old?.identity !== identity) changed.add(home)
        entry.stop = (deps.listen ?? listen)(
          dir,
          (file) => {
            // 캐시 루트의 임시 설치·삭제 폴더는 Codex가 실행하는 설치본이 아니다.
            if (caches.get(home) !== entry || file?.startsWith(".")) return
            watchFailures.delete(home)
            changed.add(home)
          },
          (error) => {
            entry.stop?.()
            entry.stop = undefined
            failed(error)
          },
        )
      } catch (error) {
        failed(error)
      }
    }
  }

  syncWatches(true)
  return {
    tick() {
      syncWatches()
      if (!changed.size) return
      forgetHookTrust()
      for (const home of changed) {
        changed.delete(home)
        try {
          const result = (deps.keep ?? keepHookTrust)({ home, failure: null }, cwd)
          const failure = result.lines.find((line) => line.startsWith("HOOK-TRUST-FAIL "))
          if (failure) reportOnce(failures, home, failure)
          else if (result.after.failure) reportOnce(failures, home, `HOOK-TRUST-FAIL ${home} ${oneLine(result.after.failure)}`)
          else failures.delete(home)
          for (const line of result.lines) if (line !== failure) log(line)
        } catch (error) {
          reportOnce(failures, home, `HOOK-TRUST-FAIL ${home} ${oneLine(error)}`)
        }
      }
    },
    close() {
      for (const entry of caches.values()) entry.stop?.()
      caches.clear()
      changed.clear()
    },
  }
}
