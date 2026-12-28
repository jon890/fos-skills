// work 묶음(출근 모드)의 도움말. 동작은 work/work-mode.ts 의 머리 주석이 설명한다.
import type { HelpDoc } from "./format.ts"

const REPO: [string, string] = ["--repo", "켠 곳으로 적을 저장소(기본 작업 폴더)"]

export const WORK_GUIDE = `사용자가 출근했다고 말하면 orch work on, 퇴근한다고 말하면 orch work off 를 부른다. 아무 세션에서나 한 번이면 된다. 요일이나 네트워크로 짐작해 켜지 않는다.
켜져 있는 동안 이 맥에서 달라지는 것
  개인 저장소: 새 worker 는 모두 합쳐 work.personal_max(기본 3)개까지만 뜬다. 차 있으면 대기 목록에서 기다린다.
    클라우드를 켠 저장소는 cloud 칸이 없는 지시서를 클라우드에서 먼저 시작한다. 맥에서만 되는 일의 지시서에는 cloud: false 를 적는다.
  회사 저장소: 맥 전체 상한만 보고, 앞에서 기다리는 개인 작업에 막히지 않는다.
  이미 도는 worker 는 끊지 않는다. 어디로 왜 보냈는지는 띄우기 출력의 WORK-PLACE 줄에 있다.
회사 저장소로 볼 곳은 머신 설정 work.hosts(git 원격의 호스트)와 work.paths(폴더)에 적는다. 둘 다 비면 켜도 달라지지 않는다.
클라우드로는 git 원격이 모두 github.com 인 저장소만 보낸다. 나머지는 맥에서 띄운다.
  적은 저장소는 출근 모드와 상관없이 클라우드로 보내지 않는다.
  orch config set work.hosts '["git.example.com"]' --json --machine
`

export const WORK_MODE_ON: HelpDoc = {
  command: "orch work on",
  purpose: "출근 모드를 켜고, 이 컴퓨터에서 상주 루프가 도는 저장소의 메인 세션에 알린다. 사용자가 출근했다고 말할 때 부른다. 이미 켜져 있으면 알리지 않는다.",
  args: "[--until HH:MM]",
  options: [["--until", "오늘 저절로 꺼질 시각(기본 머신 설정 work.off_at, 19:00). 그 시각이 지난 뒤에 켜려면 꼭 준다. 켜져 있을 때 주면 시각을 바꾼다"], REPO],
  exit: "0 켰거나 이미 켜져 있음(알리지 못한 세션은 WORK-NOTICE-FAIL 줄), 1 꺼질 시각이 지났거나 머신 설정이 틀림, 2 사용법 오류",
}

export const WORK_MODE_OFF: HelpDoc = {
  command: "orch work off",
  purpose: "출근 모드를 끄고 메인 세션에 알린다. 사용자가 퇴근한다고 말할 때 부른다. 잊어도 꺼질 시각이 지나면 저절로 꺼진다.",
  args: "",
  options: [REPO],
  exit: "0 껐거나 이미 꺼져 있음(알리지 못한 세션은 WORK-NOTICE-FAIL 줄), 2 사용법 오류",
}

export const WORK_MODE_STATUS: HelpDoc = {
  command: "orch work status",
  purpose: "출근 모드가 켜져 있는지, 꺼질 시각, 켠 저장소와 머신 설정을 보인다. 읽기만 한다.",
  args: "[--json]",
  options: [["--json", "on, mode, broken, settings 를 JSON 으로"], REPO],
  exit: "0 읽었다, 1 머신 설정이 틀림, 2 사용법 오류",
}

export const WORK_HELP: Record<string, HelpDoc> = { "work on": WORK_MODE_ON, "work off": WORK_MODE_OFF, "work status": WORK_MODE_STATUS }
