// 보낸 알림 본문에서 `다음:` 으로 붙은 할 일을 뗀다. 알림이 무엇을 알리는지만 보는 테스트가 쓴다.
// 할 일 글은 scripts/lib/help/notices.spec.ts 가 따로 본다.
import { splitNext } from "../../scripts/lib/help/next.ts"

export function noticeHead(body: string): string {
  return body
    .split("\n")
    .filter((line) => !line.startsWith("다음: "))
    .map((line) => splitNext(line).head)
    .join("\n")
}
