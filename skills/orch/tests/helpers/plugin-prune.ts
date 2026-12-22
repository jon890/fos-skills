import { pruneOldVersions } from "../../../machine-cleanup/scripts/delete_plugin_cache.ts"
import type { Prune } from "../../scripts/loop/plugin-auto-update.ts"

// 임시 플러그인 캐시를 실제 정리하되 실행 중인 Claude 세션은 빈 목록으로 본다.
export const pruneWithoutSessions: Prune = (dirs, retiredFile, installedBefore) =>
  pruneOldVersions(dirs, {
    marketplace: "fos-skills",
    plugin: "fos-skills",
    retiredFile,
    installedBefore,
    readPs: () => "",
    sessions: () => [],
  })
