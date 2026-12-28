// 상주 루프의 부모(loop/lifecycle.ts 의 foreground)가 다음에 할 일을 정한다. 상태와 지난 시간은 인자로 받고, 실행과 기다림은 부모가 한다.
// 부모는 할 일 하나를 마치면 바뀐 상태로 다시 묻는다. 그래서 기다리는 사이 바뀐 것(끝난 느린 틱, 새 등록, 쓰지 못한 결과)이 다음 답에 들어간다.
// 새 버전으로 다시 뜰지는 loop/self-update.ts 의 decide 가 정한다. 여기서는 그 답을 저장과 느린 틱 사이의 어느 차례에 실행할지만 정한다.

// 마지막 Run 이 빠진 루프는 끝난다. 도는 느린 틱이 있으면 먼저 기다린다. 그사이 등록된 Run 이 있으면 끝내지 않는다.
// hadRuns 가 거짓이면(처음부터 Run 이 없던 루프) 등록이 없어도 계속 돈다
export function runsStep(s: { hadRuns: boolean; runs: number; slowRunning: boolean }): "go" | "wait-slow" | "end" {
  if (!s.hadRuns || s.runs > 0) return "go"
  return s.slowRunning ? "wait-slow" : "end"
}

// 느린 틱을 띄울지. periodMs 는 slow_sec 이고 느린 틱을 나눠 돌지 않으면 null, elapsedMs 는 앞 느린 틱을 띄운 뒤 지난 시간이고 처음이면 무한대다.
// factor 는 남은 GitHub 한도로 정한 간격 배수다. 읽지 않았으면 null 로 묻고, read-budget 이면 읽어서 다시 묻는다. 한도 조회를 slow_sec 이 지난 뒤로 미루려는 것이다
export function slowTickStep(s: { periodMs: number | null; running: boolean; elapsedMs: number; factor: number | null }): "skip" | "read-budget" | "start" {
  if (s.periodMs === null || s.running || s.elapsedMs < s.periodMs) return "skip"
  if (!Number.isFinite(s.elapsedMs)) return "start"
  if (s.factor === null) return "read-budget"
  return s.elapsedMs >= s.periodMs * s.factor ? "start" : "skip"
}

export type UpdateAnswer = "none" | "wait" | "go"

// 빠른 틱의 결과를 다룬 뒤 할 일. move-state 와 rest 는 이번 틱의 마지막 일이고, 부모는 그 뒤 쉬었다가 다음 틱을 돈다.
// 쓰지 못한 결과(unsaved)가 있으면 무엇보다 먼저 다시 쓰기를 기다린다. 새 루프도 loop.json 을 읽어 이어받으므로 느린 틱을 기다린 뒤에도 다시 본다.
// update 는 decide 의 답이고 아직 묻지 않았으면 null 이다.
// 기다리는 사이 끝내는 중이 됐으면(stopping) 넘기지 않는다. 넘기면 사용자가 멈춘 루프가 새 버전으로 다시 뜬다.
// 기다리는 사이 runsStep 이 끝낼 루프가 됐어도 넘기지 않는다. 이번 틱을 쉰 것으로 마치면 다음 틱 전에 끝난다
export function afterTickStep(s: {
  once: boolean
  stopping: boolean
  unsaved: boolean
  slowRunning: boolean
  update: UpdateAnswer | null
  hadRuns: boolean
  runs: number
}): "end" | "stop" | "wait-save" | "judge-update" | "wait-slow" | "hand-over" | "move-state" | "rest" {
  if (s.once) return "end"
  if (s.stopping) return "stop"
  if (s.unsaved) return "wait-save"
  if (s.update === null) return "judge-update"
  if (s.update === "go") {
    if (s.slowRunning) return "wait-slow"
    return runsStep(s) === "end" ? "rest" : "hand-over"
  }
  // 상태 옮기기는 도는 틱도, 스스로 다시 뜰 일도 없을 때만 한다
  return s.update === "none" && !s.slowRunning ? "move-state" : "rest"
}

// 실패 이유를 견줄 때 쓰는 꼴. 시각이나 pid 만 다른 이유를 같은 원인으로 본다
export function causeKey(reason: string): string {
  return reason.replace(/\d+/g, "#")
}

// 틱이 끝난 이유를 앞에 적어 둔 이유와 견준다. tell 이면 알리고, 알린 때만 적는다. 적지 않으면 다음 틱의 같은 실패가 다시 tell 이다.
// record 면 알리지 않고 적는다(성공이면 null, 같은 원인이면 새 글)
export function failureStep(previous: string | null | undefined, reason: string | null): "tell" | "record" {
  return reason === null || causeKey(previous ?? "") === causeKey(reason) ? "record" : "tell"
}
