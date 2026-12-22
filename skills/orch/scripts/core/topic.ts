// 후보 주제의 같음 판정. 공부 후보(lib/records/study.ts)와 지식 후보(core/knowledge.ts)가 함께 쓴다.
// 주제를 NFC 로 맞추고 빈칸을 하나로 줄이고 앞뒤 빈칸을 떼고 소문자로 바꾼 값이 같으면 같은 주제다.

export function normTopic(topic: string): string {
  return topic.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase()
}

export function sameTopic(a: string, b: string): boolean {
  return normTopic(a) === normTopic(b)
}
