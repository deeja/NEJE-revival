"""Run the original, unmodified Python software against the emulator.

Usage: old_software.py SOURCE_DIR [--serve]

A stand-in for pyserial forwards bytes to the emulator in the parent process,
as JSON lines on stdout and stdin. Time is virtual: sleeping only moves a clock,
so a seven-second upload takes milliseconds and results are repeatable.
"""
import http.server  # noqa: F401  Load users of time before it is patched.
import json
import sys
import threading
import time
import types

source, serve = sys.argv[1], "--serve" in sys.argv
channel, sys.stdout = sys.stdout, sys.stderr  # keep stray prints off the channel


class Clock:
    now = 0.0  # milliseconds
    lock = threading.RLock()

    def sleep(self, seconds):
        with self.lock:
            self.now += max(0.0, seconds) * 1000


clock = Clock()
time.sleep = clock.sleep
time.monotonic = lambda: clock.now / 1000

channel_lock = threading.RLock()
pending = []  # writes are sent only when an answer is needed


def ask(kind, **fields):
    with channel_lock:
        message = {"kind": kind, "t": clock.now, "writes": pending[:], **fields}
        pending.clear()
        channel.write(json.dumps(message) + "\n")
        channel.flush()
        return json.loads(sys.stdin.readline())


class Interruption:
    """Presses Stop, or pulls the plug, at a chosen point in a step."""

    def __init__(self):
        self.arm(None)

    def arm(self, rule):
        self.rule, self.sent = rule, 0

    def check(self, data):
        self.sent += len(data)
        rule = self.rule
        if not rule:
            return
        if self.sent >= rule.get("afterBytes", 1 << 60) or data.hex() == rule.get("onCommand"):
            self.rule = None
            if rule["do"] == "unplug":
                raise OSError("device disconnected")
            service.action("stop", {}, False)


interruption = Interruption()


class Serial:
    def __init__(self, port, baudrate, bytesize, parity, stopbits, **_):
        self.port, self._baud, self.is_open = port, baudrate, True
        self._rts, self._free, self._buffer = False, 0.0, b""
        ask("open", baud=baudrate, dataBits=bytesize, parity=parity, stopBits=stopbits)

    rts = property(lambda self: self._rts, lambda self, value: setattr(self, "_rts", value))

    @property
    def dtr(self):
        raise NotImplementedError

    @dtr.setter
    def dtr(self, value):
        ask("signals", dtr=value, rts=self._rts)

    @property
    def baudrate(self):
        return self._baud

    @baudrate.setter
    def baudrate(self, value):
        self._baud = value
        ask("baud", baud=value)

    def write(self, data):
        with channel_lock:
            pending.append([clock.now, data.hex()])
        self._free = max(self._free, clock.now) + len(data) * 10000 / self._baud
        interruption.check(data)

    def flush(self):
        with clock.lock:
            clock.now = max(clock.now, self._free)

    @property
    def in_waiting(self):
        self._buffer += bytes.fromhex(ask("read")["data"])
        return len(self._buffer)

    def read(self, count):
        data, self._buffer = self._buffer[:count], self._buffer[count:]
        return data

    def close(self):
        self.is_open = False
        ask("close")


port = types.SimpleNamespace(device="EMULATOR", description="Virtual NEJE", vid=0x1A86, pid=0x7523)
serial = types.ModuleType("serial")
serial.Serial = Serial
serial.EIGHTBITS, serial.PARITY_NONE, serial.STOPBITS_ONE = 8, "none", 1
serial.tools = types.ModuleType("serial.tools")
serial.tools.list_ports = types.ModuleType("serial.tools.list_ports")
serial.tools.list_ports.comports = lambda: [port]
sys.modules.update({
    "serial": serial,
    "serial.tools": serial.tools,
    "serial.tools.list_ports": serial.tools.list_ports,
})

sys.path.insert(0, source)
from neje_control.server import AppHandler, build_server  # noqa: E402
from neje_control.service import ControllerService  # noqa: E402


def perform(step):
    kind = step["do"]
    if kind == "connect":
        service.connect("EMULATOR", step["protocol"])
    elif kind == "disconnect":
        service.disconnect()
    elif kind == "action":
        service.action(step["name"], step.get("parameters", {}), step.get("acknowledged", False))
    elif kind == "prepare":
        service.prepare_job(step["job"])
    elif kind == "start":
        service.start_job(step["job"], safety_acknowledged=step.get("acknowledged", True))
    elif kind == "wait":
        clock.now += step["ms"]
    if service._worker:
        service._worker.join()


if serve:
    AppHandler.log_message = lambda *_: None
    service = ControllerService()
    server = build_server("127.0.0.1", 0, service)
    ask("listening", port=server.server_port)
    server.serve_forever()
else:
    for line in sys.stdin:
        clock.now = 0.0
        service = ControllerService()
        for step in json.loads(line):
            error = None
            interruption.arm(step.get("interrupt"))
            try:
                perform(step)
            except Exception as exc:
                error = str(exc)
            interruption.arm(None)
            ask("step", error=error, status=service.status())
        ask("done")
