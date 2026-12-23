// 파일이 직접 실행된 진입인지 판정한다. 진입 파일의 마지막 줄에서 `if (isMain(import.meta.url, import.meta.main))` 로 부른다.
// import.meta.main 은 Node 24.2 부터 있다. 24.0, 24.1 에서 아무것도 하지 않고 0 으로 끝나지 않게 경로로도 본다.
// argv[1] 은 부른 그대로의 경로다. 심볼릭 링크나 /var(실체는 /private/var) 경로로 불리면 링크 경로다.
// import.meta.url 은 보통 실체 경로지만 --preserve-symlinks-main 으로 부르면 링크 경로다. 그래서 둘 다 실체 경로로 바꿔 비교한다.
// 한쪽만 바꾸거나 resolve 로만 비교하면 main 을 건너뛰고 0 으로 끝나 실패가 통과로 보인다.

import { realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"

export function isMain(url: string, flag: boolean | undefined): boolean {
  if (flag) return true
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url))
  } catch {
    return false
  }
}
