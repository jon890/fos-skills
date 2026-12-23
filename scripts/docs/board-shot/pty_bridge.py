"""명령을 가상 터미널(pty)에서 띄우고 표준 입출력을 그 터미널에 연결한다.
사용법: pty_bridge.py <칸> <줄> <명령> [인자...]

Python 으로 남긴 이유: Node 에는 pty 를 여는 내장 모듈이 없어 새 네이티브 의존성(node-pty)이 필요하다.
이 파일은 연결만 하고, 언제 무엇을 입력할지는 capture.ts 가 정한다. 표준 입력이 닫히면 명령을 끝낸다.
"""

import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios
import time

cols, rows, command = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3:]
pid, terminal = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    os.execvpe(command[0], command, os.environ)

try:
    while True:
        ready = select.select([terminal, 0], [], [])[0]
        if terminal in ready:
            try:
                chunk = os.read(terminal, 65536)
            except OSError:  # 명령이 끝나면 리눅스는 EIO 를 낸다
                break
            if not chunk:
                break
            os.write(1, chunk)
        if 0 in ready:
            typed = os.read(0, 65536)
            if not typed:
                break
            os.write(terminal, typed)
finally:
    for stop in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.kill(pid, stop)
        except ProcessLookupError:
            break
        time.sleep(1)
        if os.waitpid(pid, os.WNOHANG)[0]:
            break
