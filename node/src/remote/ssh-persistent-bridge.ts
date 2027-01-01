/**
 * Resilient detached remote stdio bridge over pure `ssh -T` (zero port forwarding, zero remote install).
 *
 * Why this exists:
 *  - Long-lived remote agent runtimes (`agy acp`, `claude`, `codex app-server`) often run for hours while
 *    waiting on background tasks (`run_command` async watches, `schedule` timers, subagents).
 *  - When launched directly over a raw `ssh -T` pipe, any transient Wi-Fi switch, laptop dock unplug,
 *    VPN/NAT TCP reset, or OS sleep/wake kills the local `ssh` process (exit 255) and causes remote `sshd`
 *    to close the agent's stdin -> the agent cancels every active cascade/background task and exits.
 *
 * How this bridge solves it:
 *  - Launches a tiny, self-contained Python 3 detached daemon on the remote host (`start_new_session=True`,
 *    `SIGHUP` ignored, private `0o700` dir + `0o600` Unix domain socket, 128-bit per-bridge secret token
 *    passed only via stdin + private `os.pipe()` — never in `ps` argv or on disk).
 *  - The remote daemon owns the target process group's `stdin`/`stdout`/`stderr` pipes, continuously drains
 *    `stdout` (16 MiB line-aligned ring buffer) and `stderr` (1 MiB line-aligned ring buffer) indexed by
 *    monotonic 64-bit byte offsets, and NEVER closes the target's `stdin` when an SSH attach drops.
 *  - When SSH disconnects, the local `PersistentSshProcess` keeps its virtual `stdin`/`stdout`/`stderr` open,
 *    buffers any outgoing stdin chunks with monotonic `stdin_seq` (idempotent acked delivery), and
 *    automatically reconnects over a dedicated non-mux SSH connection (immediately woken on OS resume /
 *    Hub link reconnect).
 *  - On reattach, the daemon kicks any stale half-open previous attach socket, replays every missed
 *    `stdout`/`stderr` byte from the client's exact offset, and resumes live bidirectional streaming so
 *    every running session seamlessly catches up to its latest state with zero dropped events.
 */
import { execFile, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import {
  PROVIDER_SPAWN_FAILURE_MARKER,
  spawnSupervisedProcess,
  type SupervisedProcess,
} from '../runtime/supervisor.ts'

const BRIDGE_MAGIC = Buffer.from('\n__AA_BR1__\n', 'utf8')
const HEADER_BYTES = 13
const MAX_FRAME_BYTES = 16 * 1024 * 1024
const MAX_PRE_MAGIC_BYTES = 64 * 1024
const MAX_PENDING_STDIN_BYTES = 8 * 1024 * 1024
const STDIN_BACKPRESSURE_BYTES = 4 * 1024 * 1024

// Server -> Client frame types
const F_READY = 0x01
const F_ATTACH_OK = 0x02
const F_STDOUT = 0x03
const F_STDERR = 0x04
const F_EXIT = 0x05
const F_PING = 0x06
const F_GONE = 0x07
const F_ERROR = 0x08
const F_STDIN_ACK = 0x09

// Client -> Server frame types
const F_STDIN = 0x11
const F_STDIN_EOF = 0x12
const F_STOP = 0x13
const F_CLIENT_PING = 0x14
const F_PONG = 0x15
const F_ACK_EXIT = 0x16

const DEFAULT_HEARTBEAT_INTERVAL_SEC = 10
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 35_000
const DEFAULT_WAKE_PROBE_TIMEOUT_MS = 5_000
const DEFAULT_RECONNECT_INITIAL_MS = 1_000
const DEFAULT_RECONNECT_MAX_MS = 15_000
const DEFAULT_MAX_RECONNECT_MS = 24 * 60 * 60 * 1_000
const DEFAULT_ORPHAN_TTL_SEC = 24 * 60 * 60
const DEFAULT_POST_EXIT_TTL_SEC = 300

export interface PersistentBridgeTuning {
  /** Remote daemon heartbeat interval in seconds (default 10s). */
  heartbeatIntervalSec?: number | undefined
  /** Local silence timeout before recycling a stalled attach SSH process (default 35s). */
  heartbeatTimeoutMs?: number | undefined
  /** Liveness probe timeout after `wake()` while attached (default 5s). */
  wakeProbeTimeoutMs?: number | undefined
  /** Initial reconnect backoff delay in ms (default 1000ms). */
  reconnectInitialMs?: number | undefined
  /** Maximum reconnect backoff delay in ms (default 15000ms). */
  reconnectMaxMs?: number | undefined
  /** Maximum continuous disconnected duration before giving up (default 24h). */
  maxReconnectMs?: number | undefined
  /** Remote daemon orphan TTL (seconds detached while child still alive; default 24h). */
  orphanTtlSec?: number | undefined
  /** Remote daemon post-exit retention TTL (seconds detached after child exited; default 300s). */
  postExitTtlSec?: number | undefined
  /** Remote stdout ring buffer capacity in bytes (default 16 MiB). */
  maxStdoutBufBytes?: number | undefined
  /** Remote stderr ring buffer capacity in bytes (default 1 MiB). */
  maxStderrBufBytes?: number | undefined
  /** Optional explicit remote bridge socket directory (mainly for tests). */
  remoteBridgeDir?: string | undefined
}

export interface PersistentSshSpawnSpec {
  /** Human-readable host label for error diagnostics. */
  label: string
  /** Local `ssh` executable path. */
  sshBin: string
  /** Hardened `ssh` arguments (excluding the remote shell command). */
  sshBaseArgs: readonly string[]
  /** SSH destination (`user@host` or `host`). */
  destination: string
  /** Sanitized local env for spawning `ssh`. */
  localEnv: NodeJS.ProcessEnv
  /** True when using a custom/synthetic `sshBinary` (direct local spawn). */
  directSsh: boolean
  /** Remote PATH preamble + optional extraDirs preamble executed before `exec python3`. */
  remotePathPrefix: string
  /** Target command to run inside the remote detached bridge. */
  command: string
  args: readonly string[]
  cwd?: string | undefined
  env?: Record<string, string> | undefined
  /** Optional timing/buffer overrides (defaults are production-safe). */
  tuning?: PersistentBridgeTuning | undefined
  /** Optional diagnostic logger. */
  log?: ((level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void) | undefined
  /** Invoked once the persistent process reaches terminal exit/stop. */
  onTerminated?: (() => void) | undefined
}

function packFrame(ftype: number, seq: number, payload?: Buffer): Buffer {
  const body = payload ?? Buffer.alloc(0)
  const buf = Buffer.allocUnsafe(HEADER_BYTES + body.length)
  buf.writeUInt8(ftype, 0)
  buf.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(seq))), 1)
  buf.writeUInt32BE(body.length, 9)
  if (body.length > 0) body.copy(buf, HEADER_BYTES)
  return buf
}

/**
 * Self-contained Python 3.8+ POSIX detached stdio daemon + attach proxy.
 * Runs cleanly on Linux and macOS with zero third-party packages.
 */
const REMOTE_BRIDGE_PY = String.raw`
import errno, hmac, json, os, selectors, signal, socket, stat, struct, subprocess, sys, tempfile, time

MAGIC = b"\n__AA_BR1__\n"
HDR = struct.Struct(">BQI")
F_READY, F_ATTACH_OK, F_STDOUT, F_STDERR, F_EXIT, F_PING, F_GONE, F_ERROR, F_STDIN_ACK = 1, 2, 3, 4, 5, 6, 7, 8, 9
F_STDIN, F_STDIN_EOF, F_STOP, F_CLIENT_PING, F_PONG, F_ACK_EXIT = 17, 18, 19, 20, 21, 22
MAX_FRAME = 16 * 1024 * 1024
CHUNK = 65536
CLIENT_OUT_HIGH = 256 * 1024
CLIENT_OUT_CAP = 4 * 1024 * 1024

def pack(ft, seq=0, data=b""):
    return HDR.pack(ft, seq, len(data)) + data

def safe_unlink(p):
    try:
        os.unlink(p)
    except OSError:
        pass

def resolve_dir(override=None):
    uid = os.getuid() if hasattr(os, "getuid") else 0
    cands = []
    if override and isinstance(override, str):
        cands.append(override)
    cands.append(f"/tmp/aa-br-{uid}")
    home = os.path.expanduser("~")
    if home and home != "~":
        cands.append(os.path.join(home, ".cache", "anywhereai", "br"))
    cands.append(os.path.join(tempfile.gettempdir(), f"aa-br-{uid}"))
    for d in cands:
        if not d or len(d.encode("utf-8")) > 72:
            continue
        try:
            os.makedirs(d, mode=0o700, exist_ok=True)
            st = os.lstat(d)
            if not stat.S_ISDIR(st.st_mode) or stat.S_ISLNK(st.st_mode):
                continue
            if hasattr(os, "getuid") and st.st_uid != os.getuid():
                continue
            try:
                os.chmod(d, 0o700)
            except OSError:
                pass
            return d
        except OSError:
            continue
    raise RuntimeError("unable to create private bridge socket directory")

def sweep_stale(bdir):
    now = time.time()
    try:
        names = os.listdir(bdir)
    except OSError:
        return
    for name in names:
        if not (name.endswith(".pid") or name.endswith(".exit.json") or name.endswith(".err") or name.endswith(".sock")):
            continue
        p = os.path.join(bdir, name)
        try:
            st = os.lstat(p)
            if now - st.st_mtime < 3600:
                continue
            if name.endswith(".pid"):
                try:
                    pid = int(open(p, "r", encoding="utf-8").read().strip())
                    os.kill(pid, 0)
                    continue
                except Exception:
                    pass
                base = p[:-4]
                for ext in (".pid", ".sock", ".exit.json", ".err"):
                    safe_unlink(base + ext)
            elif not os.path.exists(os.path.join(bdir, name.split(".")[0] + ".pid")):
                safe_unlink(p)
        except OSError:
            pass

def sig_name(signum):
    try:
        return signal.Signals(signum).name
    except Exception:
        return f"SIG{signum}"

class RingBuf:
    def __init__(self, limit):
        self.limit = max(65536, int(limit))
        self.base = 0
        self.head = 0
        self.buf = bytearray()

    def append(self, data):
        if not data:
            return
        self.buf.extend(data)
        self.head += len(data)
        if len(self.buf) > self.limit:
            excess = len(self.buf) - self.limit
            nl = self.buf.find(b"\n", excess)
            cut = (nl + 1) if (nl != -1 and nl + 1 <= len(self.buf)) else excess
            del self.buf[:cut]
            self.base += cut

    def next_chunk(self, off):
        if off < self.base:
            off = self.base
        if off >= self.head:
            return off, b""
        start = off - self.base
        end = min(len(self.buf), start + CHUNK)
        chunk = bytes(memoryview(self.buf)[start:end])
        return off + len(chunk), chunk

def write_all_fd(fd, data):
    mv = memoryview(data)
    sent = 0
    while sent < len(mv):
        try:
            n = os.write(fd, mv[sent:])
            if n <= 0:
                return False
            sent += n
        except BlockingIOError:
            time.sleep(0.005)
        except OSError:
            return False
    return True

def read_handshake_line(fd):
    buf = bytearray()
    while len(buf) < 512 * 1024:
        chunk = os.read(fd, 4096)
        if not chunk:
            break
        nl = chunk.find(b"\n")
        if nl != -1:
            buf.extend(chunk[:nl])
            return bytes(buf), chunk[nl + 1:]
        buf.extend(chunk)
    return bytes(buf), b""

def run_daemon(spec):
    bdir = spec["bridgeDir"]
    bid = spec["bridgeId"]
    token = spec["token"]
    sock_path = os.path.join(bdir, f"{bid}.sock")
    pid_path = os.path.join(bdir, f"{bid}.pid")
    err_path = os.path.join(bdir, f"{bid}.err")
    exit_path = os.path.join(bdir, f"{bid}.exit.json")

    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    if hasattr(signal, "SIGPIPE"):
        signal.signal(signal.SIGPIPE, signal.SIG_IGN)
    os.umask(0o077)
    safe_unlink(sock_path)

    env = dict(os.environ)
    env.pop("ELECTRON_RUN_AS_NODE", None)
    env.pop("AA_BR_SRC", None)
    for k, v in (spec.get("env") or {}).items():
        if isinstance(k, str) and isinstance(v, str):
            env[k] = v

    try:
        child = subprocess.Popen(
            [spec["command"], *(spec.get("args") or [])],
            cwd=spec.get("cwd") or None,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
            close_fds=True,
        )
    except OSError as e:
        code = errno.errorcode.get(e.errno, "SPAWN_ERROR") if e.errno else "SPAWN_ERROR"
        tmp = err_path + ".tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"code": code, "message": str(e)}, f)
            os.replace(tmp, err_path)
        except OSError:
            pass
        sys.exit(1)

    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        srv.bind(sock_path)
        os.chmod(sock_path, 0o600)
        srv.listen(8)
        srv.setblocking(False)
        with open(pid_path, "w", encoding="utf-8") as f:
            f.write(str(os.getpid()))
    except OSError as e:
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except OSError:
            pass
        tmp = err_path + ".tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"code": "BRIDGE_BIND_ERROR", "message": str(e)}, f)
            os.replace(tmp, err_path)
        except OSError:
            pass
        sys.exit(1)

    in_fd = child.stdin.fileno()
    out_fd = child.stdout.fileno()
    err_fd = child.stderr.fileno()
    os.set_blocking(in_fd, False)
    os.set_blocking(out_fd, False)
    os.set_blocking(err_fd, False)

    sel = selectors.DefaultSelector()
    sel.register(srv, selectors.EVENT_READ, ("srv", None))
    sel.register(out_fd, selectors.EVENT_READ, ("out", None))
    sel.register(err_fd, selectors.EVENT_READ, ("err", None))

    stdout_ring = RingBuf(spec.get("maxStdoutBufBytes", 16 * 1024 * 1024))
    stderr_ring = RingBuf(spec.get("maxStderrBufBytes", 1024 * 1024))
    hb_interval = max(0.2, float(spec.get("heartbeatIntervalSec", 10)))
    orphan_ttl = max(1.0, float(spec.get("orphanTtlSec", 86400)))
    post_exit_ttl = max(1.0, float(spec.get("postExitTtlSec", 300)))

    pending = {}  # sock -> {"buf": bytearray, "at": float}
    client = None
    client_inbuf = bytearray()
    client_outbuf = bytearray()
    client_out_cursor = 0
    client_err_cursor = 0
    client_exit_sent = False
    client_no_replay = False
    last_client_send = time.monotonic()
    detached_since = time.monotonic()

    stdin_chunks = []
    stdin_registered = False
    stdin_eof_req = False
    last_stdin_seq = 0

    child_rc = None
    child_exited = False
    child_exited_at = None
    exit_code = None
    exit_signal = None
    exit_acked = False

    stop_requested = False
    stop_deadline = None
    last_sigkill_at = 0.0

    def close_in_fd():
        nonlocal in_fd, stdin_registered
        if in_fd is None:
            return
        if stdin_registered:
            try:
                sel.unregister(in_fd)
            except Exception:
                pass
            stdin_registered = False
        try:
            child.stdin.close()
        except Exception:
            pass
        in_fd = None

    def ensure_stdin_write():
        nonlocal stdin_registered
        if in_fd is not None and stdin_chunks and not stdin_registered:
            sel.register(in_fd, selectors.EVENT_WRITE, ("in", None))
            stdin_registered = True

    def drop_client():
        nonlocal client, detached_since
        if client is None:
            return
        try:
            sel.unregister(client)
        except Exception:
            pass
        try:
            client.close()
        except OSError:
            pass
        client = None
        client_inbuf.clear()
        client_outbuf.clear()
        detached_since = time.monotonic()

    def update_client_events():
        if client is None:
            return
        ev = selectors.EVENT_READ | (selectors.EVENT_WRITE if client_outbuf else 0)
        try:
            sel.modify(client, ev, ("client", None))
        except Exception:
            pass

    def queue_client(frame):
        nonlocal last_client_send
        if client is None:
            return
        if len(client_outbuf) + len(frame) > CLIENT_OUT_CAP:
            drop_client()
            return
        client_outbuf.extend(frame)
        last_client_send = time.monotonic()
        update_client_events()

    def pump_client_replay():
        nonlocal client_out_cursor, client_err_cursor, client_exit_sent, last_client_send
        if client is None or client_no_replay:
            return
        added = False
        while client is not None and len(client_outbuf) < CLIENT_OUT_HIGH:
            if client_out_cursor < stdout_ring.head:
                next_off, chunk = stdout_ring.next_chunk(client_out_cursor)
                client_out_cursor = next_off
                if chunk:
                    client_outbuf.extend(pack(F_STDOUT, next_off, chunk))
                    added = True
                continue
            if client_err_cursor < stderr_ring.head:
                next_off, chunk = stderr_ring.next_chunk(client_err_cursor)
                client_err_cursor = next_off
                if chunk:
                    client_outbuf.extend(pack(F_STDERR, next_off, chunk))
                    added = True
                continue
            if child_exited and not client_exit_sent:
                client_exit_sent = True
                client_outbuf.extend(pack(F_EXIT, 0, json.dumps({"code": exit_code, "signal": exit_signal}).encode("utf-8")))
                added = True
            break
        if added and client is not None:
            last_client_send = time.monotonic()
            update_client_events()

    def initiate_stop(immediate):
        nonlocal stop_requested, stop_deadline, last_sigkill_at
        if stop_requested and not immediate:
            return
        stop_requested = True
        close_in_fd()
        now = time.monotonic()
        if child_rc is None:
            if immediate:
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except OSError:
                    pass
                last_sigkill_at = now
                stop_deadline = now
            else:
                try:
                    os.killpg(child.pid, signal.SIGTERM)
                except OSError:
                    pass
                stop_deadline = now + 2.5

    def promote_client(sock, hs, leftover):
        nonlocal client, detached_since, last_client_send
        nonlocal client_out_cursor, client_err_cursor, client_exit_sent, client_no_replay
        if client is not None:
            drop_client()
        client = sock
        detached_since = None
        client_inbuf.clear()
        client_outbuf.clear()
        if leftover:
            client_inbuf.extend(leftover)
        last_client_send = time.monotonic()
        sel.register(client, selectors.EVENT_READ, ("client", None))

        if hs.get("wantReady"):
            queue_client(pack(F_READY, 0, json.dumps({"pid": child.pid, "pgid": child.pid}).encode("utf-8")))
        ack_payload = {
            "stdoutBase": stdout_ring.base,
            "stdoutHead": stdout_ring.head,
            "stderrBase": stderr_ring.base,
            "stderrHead": stderr_ring.head,
            "exited": child_exited,
            "lastStdinSeq": last_stdin_seq,
        }
        queue_client(pack(F_ATTACH_OK, 0, json.dumps(ack_payload).encode("utf-8")))

        client_no_replay = bool(hs.get("noReplay"))
        if client_no_replay:
            client_out_cursor = stdout_ring.head
            client_err_cursor = stderr_ring.head
            client_exit_sent = True
        else:
            client_out_cursor = int(hs.get("stdoutOff") or 0)
            client_err_cursor = int(hs.get("stderrOff") or 0)
            client_exit_sent = False
        pump_client_replay()

    def process_client_frames():
        nonlocal last_stdin_seq, stdin_eof_req, exit_acked
        while len(client_inbuf) >= HDR.size:
            ft, seq, flen = HDR.unpack_from(client_inbuf, 0)
            if flen > MAX_FRAME:
                drop_client()
                return
            if len(client_inbuf) < HDR.size + flen:
                return
            payload = bytes(client_inbuf[HDR.size:HDR.size + flen])
            del client_inbuf[:HDR.size + flen]
            if ft == F_STDIN:
                if seq > last_stdin_seq:
                    last_stdin_seq = seq
                    if in_fd is not None and not stdin_eof_req and payload:
                        stdin_chunks.append(payload)
                        ensure_stdin_write()
                queue_client(pack(F_STDIN_ACK, seq))
            elif ft == F_STDIN_EOF:
                stdin_eof_req = True
                if not stdin_chunks:
                    close_in_fd()
            elif ft == F_STOP:
                imm = False
                try:
                    imm = bool(json.loads(payload.decode("utf-8")).get("immediate")) if payload else False
                except Exception:
                    imm = False
                initiate_stop(imm)
            elif ft == F_CLIENT_PING:
                queue_client(pack(F_PING, seq))
            elif ft == F_PONG:
                pass
            elif ft == F_ACK_EXIT:
                exit_acked = True

    try:
        while True:
            events = sel.select(timeout=0.15)
            for key, mask in events:
                kind, obj = key.data
                if kind == "srv":
                    while True:
                        try:
                            cs, _ = srv.accept()
                        except BlockingIOError:
                            break
                        except OSError:
                            break
                        cs.setblocking(False)
                        pending[cs] = {"buf": bytearray(), "at": time.monotonic()}
                        sel.register(cs, selectors.EVENT_READ, ("pending", cs))
                elif kind == "pending":
                    cs = obj
                    info = pending.get(cs)
                    if info is None:
                        continue
                    try:
                        chunk = cs.recv(4096)
                    except BlockingIOError:
                        continue
                    except OSError:
                        chunk = b""
                    if not chunk:
                        try:
                            sel.unregister(cs)
                        except Exception:
                            pass
                        pending.pop(cs, None)
                        try:
                            cs.close()
                        except OSError:
                            pass
                        continue
                    info["buf"].extend(chunk)
                    if len(info["buf"]) > 256 * 1024:
                        try:
                            sel.unregister(cs)
                        except Exception:
                            pass
                        pending.pop(cs, None)
                        try:
                            cs.close()
                        except OSError:
                            pass
                        continue
                    nl = info["buf"].find(b"\n")
                    if nl != -1:
                        line = bytes(info["buf"][:nl])
                        leftover = bytes(info["buf"][nl + 1:])
                        try:
                            sel.unregister(cs)
                        except Exception:
                            pass
                        pending.pop(cs, None)
                        try:
                            hs = json.loads(line.decode("utf-8"))
                            ok = (
                                isinstance(hs, dict)
                                and hs.get("bridgeId") == bid
                                and isinstance(hs.get("token"), str)
                                and hmac.compare_digest(hs["token"], token)
                            )
                        except Exception:
                            ok = False
                        if not ok:
                            try:
                                cs.close()
                            except OSError:
                                pass
                        else:
                            promote_client(cs, hs, leftover)
                            if client is not None and client_inbuf:
                                process_client_frames()
                elif kind == "out":
                    try:
                        data = os.read(out_fd, CHUNK)
                    except BlockingIOError:
                        data = None
                    except OSError:
                        data = b""
                    if data is None:
                        continue
                    if not data:
                        try:
                            sel.unregister(out_fd)
                        except Exception:
                            pass
                        try:
                            child.stdout.close()
                        except Exception:
                            pass
                        out_fd = None
                    else:
                        stdout_ring.append(data)
                        pump_client_replay()
                elif kind == "err":
                    try:
                        data = os.read(err_fd, CHUNK)
                    except BlockingIOError:
                        data = None
                    except OSError:
                        data = b""
                    if data is None:
                        continue
                    if not data:
                        try:
                            sel.unregister(err_fd)
                        except Exception:
                            pass
                        try:
                            child.stderr.close()
                        except Exception:
                            pass
                        err_fd = None
                    else:
                        stderr_ring.append(data)
                        pump_client_replay()
                elif kind == "in":
                    if not stdin_chunks:
                        if stdin_registered and in_fd is not None:
                            try:
                                sel.unregister(in_fd)
                            except Exception:
                                pass
                            stdin_registered = False
                        if stdin_eof_req:
                            close_in_fd()
                        continue
                    head_chunk = stdin_chunks[0]
                    try:
                        n = os.write(in_fd, head_chunk)
                        if n >= len(head_chunk):
                            stdin_chunks.pop(0)
                        elif n > 0:
                            stdin_chunks[0] = head_chunk[n:]
                    except BlockingIOError:
                        pass
                    except OSError:
                        stdin_chunks.clear()
                        close_in_fd()
                    if not stdin_chunks:
                        if stdin_registered and in_fd is not None:
                            try:
                                sel.unregister(in_fd)
                            except Exception:
                                pass
                            stdin_registered = False
                        if stdin_eof_req:
                            close_in_fd()
                elif kind == "client":
                    if client is None:
                        continue
                    if mask & selectors.EVENT_READ:
                        try:
                            data = client.recv(CHUNK)
                        except BlockingIOError:
                            data = None
                        except OSError:
                            data = b""
                        if data == b"":
                            drop_client()
                            continue
                        if data:
                            client_inbuf.extend(data)
                            process_client_frames()
                            if client is None:
                                continue
                    if (mask & selectors.EVENT_WRITE) and client is not None and client_outbuf:
                        try:
                            n = client.send(client_outbuf[:CHUNK])
                            if n > 0:
                                del client_outbuf[:n]
                        except BlockingIOError:
                            pass
                        except OSError:
                            drop_client()
                            continue
                        if client is not None:
                            pump_client_replay()
                            if client is not None:
                                update_client_events()

            now = time.monotonic()
            for cs in list(pending.keys()):
                if now - pending[cs]["at"] > 5.0:
                    try:
                        sel.unregister(cs)
                    except Exception:
                        pass
                    pending.pop(cs, None)
                    try:
                        cs.close()
                    except OSError:
                        pass

            if child_rc is None:
                rc = child.poll()
                if rc is not None:
                    child_rc = rc
                    close_in_fd()

            if stop_requested and child_rc is None and stop_deadline is not None and now >= stop_deadline and now - last_sigkill_at >= 0.4:
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except OSError:
                    pass
                last_sigkill_at = now

            if child_rc is not None and out_fd is None and err_fd is None and not child_exited:
                child_exited = True
                child_exited_at = now
                if child_rc >= 0:
                    exit_code = child_rc
                    exit_signal = None
                else:
                    exit_code = None
                    exit_signal = sig_name(-child_rc)
                tmp = exit_path + ".tmp"
                try:
                    with open(tmp, "w", encoding="utf-8") as f:
                        json.dump({"code": exit_code, "signal": exit_signal}, f)
                    os.replace(tmp, exit_path)
                except OSError:
                    pass
                pump_client_replay()

            if client is not None and now - last_client_send >= hb_interval:
                queue_client(pack(F_PING, 0))

            if child_exited:
                if exit_acked and (client is None or not client_outbuf):
                    break
                if stop_requested and (client is None or ((client_exit_sent or client_no_replay) and not client_outbuf)):
                    break
                if client is None and child_exited_at is not None and now - child_exited_at >= post_exit_ttl:
                    break
            elif client is None and detached_since is not None and now - detached_since >= orphan_ttl:
                initiate_stop(False)
    finally:
        drop_client()
        for cs in list(pending.keys()):
            try:
                cs.close()
            except OSError:
                pass
        try:
            sel.close()
        except Exception:
            pass
        try:
            srv.close()
        except OSError:
            pass
        safe_unlink(sock_path)
        safe_unlink(pid_path)
        if exit_acked or stop_requested:
            safe_unlink(exit_path)

def proxy_loop(sock, initial_to_sock):
    if not write_all_fd(1, MAGIC):
        try:
            sock.close()
        except OSError:
            pass
        return
    sock.setblocking(False)
    os.set_blocking(0, False)
    os.set_blocking(1, False)
    sel = selectors.SelectSelector()
    sel.register(0, selectors.EVENT_READ, "stdin")
    sel.register(sock, selectors.EVENT_READ, "sock")
    to_sock = bytearray(initial_to_sock)
    to_stdout = bytearray()
    stdin_eof = False
    sock_eof = False
    eof_drain_deadline = None

    def sync_reg():
        if not sock_eof:
            ev = selectors.EVENT_READ | (selectors.EVENT_WRITE if to_sock else 0)
            try:
                sel.modify(sock, ev, "sock")
            except Exception:
                pass
        if to_stdout:
            try:
                sel.get_key(1)
            except KeyError:
                sel.register(1, selectors.EVENT_WRITE, "stdout")
        else:
            try:
                sel.unregister(1)
            except Exception:
                pass

    sync_reg()
    try:
        while True:
            if sock_eof and not to_stdout:
                break
            if stdin_eof and not to_sock:
                if eof_drain_deadline is None:
                    break
            if stdin_eof and eof_drain_deadline is not None and time.monotonic() >= eof_drain_deadline:
                break
            for key, mask in sel.select(timeout=0.1):
                tag = key.data
                if tag == "stdin":
                    try:
                        data = os.read(0, CHUNK)
                    except BlockingIOError:
                        continue
                    except OSError:
                        data = b""
                    if not data:
                        stdin_eof = True
                        if to_sock:
                            eof_drain_deadline = time.monotonic() + 1.0
                        try:
                            sel.unregister(0)
                        except Exception:
                            pass
                    else:
                        to_sock.extend(data)
                elif tag == "sock":
                    if mask & selectors.EVENT_READ:
                        try:
                            data = sock.recv(CHUNK)
                        except BlockingIOError:
                            data = None
                        except OSError:
                            data = b""
                        if data == b"":
                            sock_eof = True
                            try:
                                sel.unregister(sock)
                            except Exception:
                                pass
                        elif data:
                            to_stdout.extend(data)
                    if (mask & selectors.EVENT_WRITE) and to_sock and not sock_eof:
                        try:
                            n = sock.send(to_sock[:CHUNK])
                            if n > 0:
                                del to_sock[:n]
                        except BlockingIOError:
                            pass
                        except OSError:
                            sock_eof = True
                            try:
                                sel.unregister(sock)
                            except Exception:
                                pass
                elif tag == "stdout":
                    if to_stdout:
                        try:
                            n = os.write(1, to_stdout[:CHUNK])
                            if n > 0:
                                del to_stdout[:n]
                        except BlockingIOError:
                            pass
                        except OSError:
                            return
            sync_reg()
    finally:
        try:
            sel.close()
        except Exception:
            pass
        try:
            sock.close()
        except OSError:
            pass

def main():
    daemon_spec = globals().get("AA_DAEMON_SPEC")
    if isinstance(daemon_spec, dict):
        run_daemon(daemon_spec)
        return
    if hasattr(signal, "SIGPIPE"):
        signal.signal(signal.SIGPIPE, signal.SIG_IGN)
    line, rest = read_handshake_line(0)
    if not line:
        sys.exit(2)
    req = json.loads(line.decode("utf-8"))
    op = req.get("op")
    bid = req["bridgeId"]
    token = req["token"]
    bdir = resolve_dir(req.get("bridgeDir"))
    sock_path = os.path.join(bdir, f"{bid}.sock")
    err_path = os.path.join(bdir, f"{bid}.err")
    exit_path = os.path.join(bdir, f"{bid}.exit.json")

    if op == "start":
        sweep_stale(bdir)
        r_fd, w_fd = os.pipe()
        os.set_inheritable(r_fd, True)
        daemon_spec = dict(req)
        daemon_spec["bridgeDir"] = bdir
        launcher_code = os.environ.get("AA_BR_SRC")
        if not launcher_code:
            gfile = globals().get("__file__")
            if isinstance(gfile, str) and os.path.exists(gfile):
                launcher_code = open(gfile, "r", encoding="utf-8").read()
        if not launcher_code:
            raise RuntimeError("bridge source unavailable")
        daemon_spec["src"] = launcher_code
        boot = "import json,os,sys\nfd=int(sys.argv[1])\nb=bytearray()\nwhile True:\n c=os.read(fd,65536)\n if not c: break\n b.extend(c)\nos.close(fd)\nd=json.loads(b.decode('utf-8'))\nexec(compile(d.pop('src'),'aa-ssh-bridge','exec'),{'__name__':'__main__','AA_DAEMON_SPEC':d})"
        proc = subprocess.Popen(
            [sys.executable, "-u", "-c", boot, str(r_fd)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            pass_fds=(r_fd,),
            close_fds=True,
            start_new_session=True,
        )
        os.close(r_fd)
        write_all_fd(w_fd, json.dumps(daemon_spec).encode("utf-8"))
        os.close(w_fd)

        deadline = time.monotonic() + 8.0
        sock = None
        while time.monotonic() < deadline:
            if os.path.exists(err_path):
                try:
                    err_raw = open(err_path, "rb").read()
                except OSError:
                    err_raw = json.dumps({"code": "SPAWN_ERROR", "message": "remote bridge failed to start"}).encode("utf-8")
                safe_unlink(err_path)
                write_all_fd(1, MAGIC + pack(F_ERROR, 0, err_raw))
                return
            try:
                s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                s.connect(sock_path)
                sock = s
                break
            except OSError:
                try:
                    s.close()
                except Exception:
                    pass
                if proc.poll() is not None and not os.path.exists(err_path):
                    msg = json.dumps({"code": "BRIDGE_EXITED", "message": f"remote bridge daemon exited ({proc.returncode})"}).encode("utf-8")
                    write_all_fd(1, MAGIC + pack(F_ERROR, 0, msg))
                    return
                time.sleep(0.02)
        if sock is None:
            msg = json.dumps({"code": "BRIDGE_TIMEOUT", "message": "timed out waiting for remote bridge socket"}).encode("utf-8")
            write_all_fd(1, MAGIC + pack(F_ERROR, 0, msg))
            return
        hs = (json.dumps({"bridgeId": bid, "token": token, "stdoutOff": 0, "stderrOff": 0, "wantReady": True}) + "\n").encode("utf-8")
        sock.sendall(hs)
        proxy_loop(sock, rest)
    elif op == "attach":
        try:
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.connect(sock_path)
        except OSError:
            try:
                sock.close()
            except Exception:
                pass
            if os.path.exists(exit_path):
                try:
                    raw = open(exit_path, "rb").read()
                except OSError:
                    raw = json.dumps({"code": None, "signal": None}).encode("utf-8")
                safe_unlink(exit_path)
                write_all_fd(1, MAGIC + pack(F_EXIT, 0, raw))
                return
            write_all_fd(1, MAGIC + pack(F_GONE, 0, json.dumps({"reason": "remote bridge socket not found"}).encode("utf-8")))
            return
        hs = (json.dumps({
            "bridgeId": bid,
            "token": token,
            "stdoutOff": int(req.get("stdoutOff") or 0),
            "stderrOff": int(req.get("stderrOff") or 0),
            "wantReady": False,
        }) + "\n").encode("utf-8")
        sock.sendall(hs)
        proxy_loop(sock, rest)
    elif op == "stop":
        pid_path = os.path.join(bdir, f"{bid}.pid")
        for _ in range(10):
            try:
                sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                sock.settimeout(1.5)
                sock.connect(sock_path)
                hs = (json.dumps({"bridgeId": bid, "token": token, "stdoutOff": 0, "stderrOff": 0, "wantReady": False, "noReplay": True}) + "\n").encode("utf-8")
                sock.sendall(hs + pack(F_STOP, 0, json.dumps({"immediate": bool(req.get("immediate"))}).encode("utf-8")))
                try:
                    sock.recv(1024)
                except OSError:
                    pass
                sock.close()
                break
            except OSError:
                try:
                    sock.close()
                except Exception:
                    pass
                if not os.path.exists(pid_path):
                    break
                time.sleep(0.03)

main()
`.trim()

const REMOTE_BRIDGE_B64 = Buffer.from(REMOTE_BRIDGE_PY, 'utf8').toString('base64')

/** Build the remote POSIX command that launches our Python 3 persistent bridge via base64 (shell-agnostic for sh/bash/zsh/fish/csh/tcsh, avoiding double-base64 bloat). */
export function buildRemoteBridgeShellCommand(remotePathPrefix: string): string {
  const prefixB64 = Buffer.from(remotePathPrefix, 'utf8').toString('base64')
  // Zero single quotes, zero backslashes, zero newlines, zero `!` inside the outer `'...'` so it works verbatim under sh/bash/zsh/fish/csh/tcsh.
  const pyCode = 'import base64,os,sys;s=base64.b64decode(sys.argv[1]).decode();os.environ[sys.argv[2]]=s;exec(compile(s,sys.argv[3],sys.argv[4]))'
  return `exec /bin/sh -c 'eval "$(printf %s ${prefixB64} | (base64 -d 2>/dev/null || base64 -D 2>/dev/null || openssl base64 -d -A 2>/dev/null))" && exec python3 -u -c "${pyCode}" ${REMOTE_BRIDGE_B64} AA_BR_SRC aa-ssh-bridge exec'`
}

interface PendingStdinEntry {
  seq: number
  data: Buffer
}

class VirtualBridgeChild extends EventEmitter {
  readonly stdout: PassThrough
  readonly stderr: PassThrough
  readonly stdin: Writable
  readonly stdio: [Writable, PassThrough, PassThrough, null, null]
  pid: number | undefined = undefined
  killed = false
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  private readonly onKill: (signal?: NodeJS.Signals | number) => boolean

  constructor(
    stdin: Writable,
    stdout: PassThrough,
    stderr: PassThrough,
    onKill: (signal?: NodeJS.Signals | number) => boolean,
  ) {
    super()
    this.stdin = stdin
    this.stdout = stdout
    this.stderr = stderr
    this.stdio = [stdin, stdout, stderr, null, null]
    this.onKill = onKill
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true
    return this.onKill(signal)
  }

  ref(): this { return this }
  unref(): this { return this }
}

/**
 * Local handle implementing `SupervisedProcess` backed by the remote detached Python 3 bridge.
 * Transparently survives arbitrary SSH disconnects and replays missed output on reconnect.
 */
export class PersistentSshProcess implements SupervisedProcess {
  readonly child: ChildProcess
  /** Remote PIDs must NEVER be registered in the local host's `ProviderOwnershipJournal`. */
  readonly pgid: Promise<number | null> = Promise.resolve(null)

  private readonly spec: PersistentSshSpawnSpec
  private readonly bridgeId: string
  private readonly token: string
  private readonly virtualStdout = new PassThrough()
  private readonly virtualStderr = new PassThrough()
  private readonly virtualStdin: Writable
  private readonly virtualChild: VirtualBridgeChild

  private readonly heartbeatIntervalSec: number
  private readonly heartbeatTimeoutMs: number
  private readonly wakeProbeTimeoutMs: number
  private readonly reconnectInitialMs: number
  private readonly reconnectMaxMs: number
  private readonly maxReconnectMs: number
  private readonly orphanTtlSec: number
  private readonly postExitTtlSec: number
  private readonly maxStdoutBufBytes: number
  private readonly maxStderrBufBytes: number
  private readonly remoteBridgeDir: string | undefined

  private attachProc: SupervisedProcess | undefined
  private attachGen = 0
  private magicSynced = false
  private preMagicBuf: Buffer = Buffer.alloc(0)
  private frameBuf: Buffer = Buffer.alloc(0)
  private attachStderrTail = ''

  private started = false
  private attached = false
  private stopping = false
  private stopImmediate = false
  private terminated = false
  private stdinEofRequested = false

  private stdoutOff = 0
  private stderrOff = 0
  private nextStdinSeq = 1
  private nextPingSeq = 1
  private readonly pendingStdin: PendingStdinEntry[] = []
  private pendingStdinBytes = 0
  private pendingWriteWaiters: Array<() => void> = []

  private lastFrameAt = Date.now()
  private disconnectedSince: number | undefined
  private reconnectAttempt = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined
  private wakeProbeTimer: ReturnType<typeof setTimeout> | undefined
  private stopResolve: (() => void) | undefined
  private readonly stopDone: Promise<void>

  constructor(spec: PersistentSshSpawnSpec) {
    this.spec = spec
    this.bridgeId = randomBytes(8).toString('hex')
    this.token = randomBytes(16).toString('hex')

    const t = spec.tuning
    this.heartbeatIntervalSec = t?.heartbeatIntervalSec ?? DEFAULT_HEARTBEAT_INTERVAL_SEC
    this.heartbeatTimeoutMs = t?.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS
    this.wakeProbeTimeoutMs = t?.wakeProbeTimeoutMs ?? DEFAULT_WAKE_PROBE_TIMEOUT_MS
    this.reconnectInitialMs = t?.reconnectInitialMs ?? DEFAULT_RECONNECT_INITIAL_MS
    this.reconnectMaxMs = t?.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS
    this.maxReconnectMs = t?.maxReconnectMs ?? DEFAULT_MAX_RECONNECT_MS
    this.orphanTtlSec = t?.orphanTtlSec ?? DEFAULT_ORPHAN_TTL_SEC
    this.postExitTtlSec = t?.postExitTtlSec ?? DEFAULT_POST_EXIT_TTL_SEC
    this.maxStdoutBufBytes = t?.maxStdoutBufBytes ?? 16 * 1024 * 1024
    this.maxStderrBufBytes = t?.maxStderrBufBytes ?? 1024 * 1024
    this.remoteBridgeDir = t?.remoteBridgeDir

    this.stopDone = new Promise<void>((resolve) => { this.stopResolve = resolve })

    this.virtualStdin = new Writable({
      write: (chunk: Buffer | string, encoding: BufferEncoding, cb: (err?: Error | null) => void) => {
        if (this.terminated || this.stopping) {
          cb(new Error('Persistent SSH bridge stdin is closed'))
          return
        }
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding)
        if (data.length === 0) {
          cb()
          return
        }
        if (this.pendingStdinBytes + data.length > MAX_PENDING_STDIN_BYTES) {
          cb(new Error('Persistent SSH bridge stdin buffer exceeded while disconnected'))
          return
        }
        const seq = this.nextStdinSeq++
        const entry: PendingStdinEntry = { seq, data }
        this.pendingStdin.push(entry)
        this.pendingStdinBytes += data.length
        if (this.attached && this.attachProc?.child.stdin && !this.attachProc.child.stdin.destroyed) {
          this.writeAttachFrame(packFrame(F_STDIN, seq, data))
        }
        if (this.pendingStdinBytes >= STDIN_BACKPRESSURE_BYTES) {
          this.pendingWriteWaiters.push(() => cb())
        } else {
          cb()
        }
      },
      final: (cb: (err?: Error | null) => void) => {
        this.stdinEofRequested = true
        if (this.attached && this.pendingStdin.length === 0) {
          this.writeAttachFrame(packFrame(F_STDIN_EOF, 0))
        }
        cb()
      },
    })
    this.virtualStdin.on('error', () => {})

    this.virtualChild = new VirtualBridgeChild(
      this.virtualStdin,
      this.virtualStdout,
      this.virtualStderr,
      (sig) => {
        void this.stop({ immediate: sig === 'SIGKILL' })
        return true
      },
    )
    this.child = this.virtualChild as unknown as ChildProcess

    this.startHeartbeatWatchdog()
    this.launchAttach('start')
  }

  /** Expose the bridge id (for diagnostics and tests). */
  get id(): string {
    return this.bridgeId
  }

  /** Expose current local attach child process (mainly for tests to simulate abrupt SSH drops). */
  currentAttachProcess(): SupervisedProcess | undefined {
    return this.attachProc
  }

  /**
   * Wake the bridge after OS sleep/resume or network recovery.
   * - If detached & waiting on reconnect backoff: immediately attempts reattach now.
   * - If currently attached: sends a fast liveness `PING` probe; if no reply arrives within
   *   `wakeProbeTimeoutMs`, kills the stale half-open local `ssh` and immediately reattaches.
   */
  wake(): void {
    if (this.terminated || this.stopping) return
    if (!this.started) return
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
      this.reconnectAttempt = 0
      this.launchAttach('attach')
      return
    }
    if (this.attached && this.attachProc && this.wakeProbeTimer === undefined) {
      const probeSeq = this.nextPingSeq++
      this.writeAttachFrame(packFrame(F_CLIENT_PING, probeSeq))
      const expectedGen = this.attachGen
      this.wakeProbeTimer = setTimeout(() => {
        this.wakeProbeTimer = undefined
        if (this.terminated || this.stopping || this.attachGen !== expectedGen) return
        this.spec.log?.('warn', 'persistent ssh bridge liveness probe timed out after wake; reconnecting', {
          host: this.spec.label,
          bridgeId: this.bridgeId,
        })
        this.recycleStaleAttach()
      }, this.wakeProbeTimeoutMs)
      this.wakeProbeTimer.unref?.()
    }
  }

  async stop(opts?: { immediate?: boolean }): Promise<void> {
    if (this.terminated) return
    const immediate = opts?.immediate === true
    if (this.stopping) {
      if (immediate && !this.stopImmediate) {
        this.stopImmediate = true
        if (this.attached) this.writeAttachFrame(packFrame(F_STOP, 0, Buffer.from(JSON.stringify({ immediate: true }), 'utf8')))
      }
      await this.stopDone
      return
    }
    this.stopping = true
    this.stopImmediate = immediate
    this.clearTimers()

    const curAttach = this.attachProc
    if (this.attached && curAttach) {
      this.writeAttachFrame(packFrame(F_STOP, 0, Buffer.from(JSON.stringify({ immediate }), 'utf8')))
      const waitMs = immediate ? 600 : 1_800
      await Promise.race([
        this.stopDone,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, waitMs)
          t.unref?.()
        }),
      ])
      if (!this.terminated) {
        await curAttach.stop({ immediate: true }).catch(() => undefined)
        this.finishTerminal(null, immediate ? 'SIGKILL' : 'SIGTERM')
      }
      return
    }

    // Detached or still starting: stop any in-flight local ssh attach, and send a bounded
    // best-effort one-shot stop command (awaited so callers like `dispose()` never race cleanup).
    if (curAttach) {
      this.attachProc = undefined
      await curAttach.stop({ immediate: true }).catch(() => undefined)
    }
    if (this.attachGen > 0) {
      await this.sendDetachedStopBestEffort(immediate)
    }
    this.finishTerminal(null, immediate ? 'SIGKILL' : 'SIGTERM')
  }

  reapNow(): void {
    void this.stop({ immediate: true })
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
    if (this.wakeProbeTimer !== undefined) {
      clearTimeout(this.wakeProbeTimer)
      this.wakeProbeTimer = undefined
    }
  }

  private clearWakeProbe(): void {
    if (this.wakeProbeTimer !== undefined) {
      clearTimeout(this.wakeProbeTimer)
      this.wakeProbeTimer = undefined
    }
  }

  private startHeartbeatWatchdog(): void {
    const checkMs = Math.max(200, Math.min(5_000, Math.floor(this.heartbeatTimeoutMs / 3)))
    this.heartbeatTimer = setInterval(() => {
      if (this.terminated || this.stopping) return
      if (!this.attached || !this.attachProc) return
      if (Date.now() - this.lastFrameAt >= this.heartbeatTimeoutMs) {
        this.spec.log?.('warn', 'persistent ssh bridge heartbeat timed out; reconnecting', {
          host: this.spec.label,
          bridgeId: this.bridgeId,
          silentMs: Date.now() - this.lastFrameAt,
        })
        this.recycleStaleAttach()
      }
    }, checkMs)
    this.heartbeatTimer.unref?.()
  }

  private recycleStaleAttach(): void {
    const stale = this.attachProc
    if (!stale) return
    this.attachProc = undefined
    this.attached = false
    this.virtualChild.pid = undefined
    this.clearWakeProbe()
    void stale.stop({ immediate: true }).catch(() => undefined)
    this.scheduleReconnect()
  }

  private writeAttachFrame(frame: Buffer): void {
    const stdin = this.attachProc?.child.stdin
    if (!stdin || stdin.destroyed || !stdin.writable) return
    try {
      stdin.write(frame)
    } catch {
      /* attach closing; reconnect will replay unacked stdin */
    }
  }

  private flushPendingStdin(): void {
    if (!this.attached) return
    for (const entry of this.pendingStdin) {
      this.writeAttachFrame(packFrame(F_STDIN, entry.seq, entry.data))
    }
    if (this.stdinEofRequested && this.pendingStdin.length === 0) {
      this.writeAttachFrame(packFrame(F_STDIN_EOF, 0))
    }
  }

  private ackStdinUpTo(seq: number): void {
    while (this.pendingStdin.length > 0 && this.pendingStdin[0]!.seq <= seq) {
      const removed = this.pendingStdin.shift()!
      this.pendingStdinBytes = Math.max(0, this.pendingStdinBytes - removed.data.length)
    }
    if (this.pendingStdinBytes < STDIN_BACKPRESSURE_BYTES && this.pendingWriteWaiters.length > 0) {
      const waiters = this.pendingWriteWaiters.splice(0)
      for (const fn of waiters) fn()
    }
    if (this.stdinEofRequested && this.pendingStdin.length === 0 && this.attached) {
      this.writeAttachFrame(packFrame(F_STDIN_EOF, 0))
    }
  }

  private launchAttach(op: 'start' | 'attach'): void {
    if (this.terminated || this.stopping) return
    const gen = ++this.attachGen
    this.magicSynced = false
    this.preMagicBuf = Buffer.alloc(0)
    this.frameBuf = Buffer.alloc(0)
    this.attachStderrTail = ''
    this.attached = false
    this.lastFrameAt = Date.now()
    this.clearWakeProbe()

    const remoteCmd = buildRemoteBridgeShellCommand(this.spec.remotePathPrefix)
    const sshArgs = [...this.spec.sshBaseArgs, this.spec.destination, remoteCmd]
    const proc = spawnSupervisedProcess({
      command: this.spec.sshBin,
      args: sshArgs,
      cwd: process.cwd(),
      env: this.spec.localEnv,
      lifetime: 'session',
      closeRequest: 'stdin-end-and-sigterm',
      direct: this.spec.directSsh,
    })
    this.attachProc = proc
    this.virtualChild.pid = proc.child.pid

    const handshake = op === 'start'
      ? {
          op: 'start',
          bridgeId: this.bridgeId,
          token: this.token,
          command: this.spec.command,
          args: [...this.spec.args],
          ...(this.spec.cwd ? { cwd: this.spec.cwd } : {}),
          ...(this.spec.env ? { env: this.spec.env } : {}),
          heartbeatIntervalSec: this.heartbeatIntervalSec,
          orphanTtlSec: this.orphanTtlSec,
          postExitTtlSec: this.postExitTtlSec,
          maxStdoutBufBytes: this.maxStdoutBufBytes,
          maxStderrBufBytes: this.maxStderrBufBytes,
          ...(this.remoteBridgeDir ? { bridgeDir: this.remoteBridgeDir } : {}),
        }
      : {
          op: 'attach',
          bridgeId: this.bridgeId,
          token: this.token,
          stdoutOff: this.stdoutOff,
          stderrOff: this.stderrOff,
          ...(this.remoteBridgeDir ? { bridgeDir: this.remoteBridgeDir } : {}),
        }

    proc.child.stdin?.on('error', () => {})
    proc.child.stdout?.on('error', () => {})
    proc.child.stderr?.on('error', () => {})

    try {
      proc.child.stdin?.write(`${JSON.stringify(handshake)}\n`)
    } catch {
      /* exit handler will recover or fail */
    }

    proc.child.stdout?.on('data', (chunk: Buffer | string) => {
      if (this.terminated || this.attachGen !== gen) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
      this.onAttachStdout(buf)
    })

    proc.child.stderr?.setEncoding('utf8')
    proc.child.stderr?.on('data', (chunk: string) => {
      if (this.attachGen !== gen) return
      this.attachStderrTail = (this.attachStderrTail + chunk).slice(-4_096)
    })

    let handledExit = false
    const onAttachEnded = (code: number | null, signal: NodeJS.Signals | null, err?: Error): void => {
      if (handledExit || this.attachGen !== gen) return
      handledExit = true
      if (this.attachProc === proc) {
        this.attachProc = undefined
      }
      this.attached = false
      this.virtualChild.pid = undefined
      this.clearWakeProbe()

      if (this.terminated) return
      if (this.stopping) {
        this.finishTerminal(code, signal)
        return
      }

      // Before initial READY: fail immediately (e.g., SSH unreachable, auth error, python3 missing).
      if (!this.started) {
        const cleanErr = this.attachStderrTail.trim()
        if (cleanErr) {
          this.virtualStderr.write(`${cleanErr}\n`)
        }
        if (err) {
          this.finishTerminal(code, signal, err)
        } else {
          this.finishTerminal(code ?? 255, signal)
        }
        return
      }

      // Already started: SSH transport dropped! Remote process is STILL running independently.
      if (this.disconnectedSince === undefined) {
        this.disconnectedSince = Date.now()
      }
      this.spec.log?.('warn', 'persistent ssh bridge detached; keeping remote task alive and reconnecting', {
        host: this.spec.label,
        bridgeId: this.bridgeId,
        code,
        signal,
        stderr: this.attachStderrTail.trim().slice(-200) || undefined,
      })
      this.scheduleReconnect()
    }

    proc.child.once('error', (err) => onAttachEnded(null, null, err))
    proc.child.once('close', (code, signal) => onAttachEnded(code, signal))
  }

  private scheduleReconnect(): void {
    if (this.terminated || this.stopping) return
    if (this.reconnectTimer !== undefined) return
    if (this.disconnectedSince === undefined) {
      this.disconnectedSince = Date.now()
    }
    const elapsed = Date.now() - this.disconnectedSince
    if (elapsed >= this.maxReconnectMs) {
      const detail = this.attachStderrTail.trim() ? `: ${this.attachStderrTail.trim().slice(-300)}` : ''
      const err = new Error(`SSH connection to ${this.spec.label} lost and could not reconnect after ${Math.round(elapsed / 1_000)}s${detail}`)
      this.virtualStderr.write(`${err.message}\n`)
      this.finishTerminal(255, null, err)
      return
    }
    const delayMs = Math.min(this.reconnectMaxMs, this.reconnectInitialMs * 2 ** Math.min(this.reconnectAttempt, 6))
    this.reconnectAttempt++
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      if (!this.terminated && !this.stopping) {
        this.launchAttach('attach')
      }
    }, delayMs)
  }

  private onAttachStdout(chunk: Buffer): void {
    if (!this.magicSynced) {
      this.preMagicBuf = this.preMagicBuf.length === 0 ? chunk : Buffer.concat([this.preMagicBuf, chunk])
      const idx = this.preMagicBuf.indexOf(BRIDGE_MAGIC)
      if (idx === -1) {
        if (this.preMagicBuf.length > MAX_PRE_MAGIC_BYTES) {
          this.preMagicBuf = this.preMagicBuf.subarray(this.preMagicBuf.length - BRIDGE_MAGIC.length)
        }
        return
      }
      this.magicSynced = true
      const rest = this.preMagicBuf.subarray(idx + BRIDGE_MAGIC.length)
      this.preMagicBuf = Buffer.alloc(0)
      if (rest.length > 0) {
        this.frameBuf = Buffer.from(rest)
      }
    } else {
      this.frameBuf = this.frameBuf.length === 0 ? chunk : Buffer.concat([this.frameBuf, chunk])
    }

    while (this.frameBuf.length >= HEADER_BYTES) {
      const ftype = this.frameBuf.readUInt8(0)
      const seq = Number(this.frameBuf.readBigUInt64BE(1))
      const len = this.frameBuf.readUInt32BE(9)
      if (len > MAX_FRAME_BYTES) {
        this.spec.log?.('warn', 'persistent ssh bridge frame exceeded max size; reconnecting', {
          host: this.spec.label,
          bridgeId: this.bridgeId,
          len,
        })
        this.recycleStaleAttach()
        return
      }
      if (this.frameBuf.length < HEADER_BYTES + len) return
      const payload = Buffer.from(this.frameBuf.subarray(HEADER_BYTES, HEADER_BYTES + len))
      this.frameBuf = this.frameBuf.length === HEADER_BYTES + len
        ? Buffer.alloc(0)
        : Buffer.from(this.frameBuf.subarray(HEADER_BYTES + len))
      this.handleFrame(ftype, seq, payload)
      if (this.terminated) return
    }
  }

  private handleFrame(ftype: number, seq: number, payload: Buffer): void {
    this.lastFrameAt = Date.now()
    this.clearWakeProbe()

    switch (ftype) {
      case F_READY: {
        if (!this.started) {
          this.started = true
          this.disconnectedSince = undefined
          this.reconnectAttempt = 0
          this.virtualChild.emit('spawn')
        }
        break
      }

      case F_ATTACH_OK: {
        let info: { lastStdinSeq?: number } = {}
        try {
          info = JSON.parse(payload.toString('utf8')) as { lastStdinSeq?: number }
        } catch { /* ignore */ }
        const wasDetached = this.disconnectedSince !== undefined
        this.attached = true
        this.disconnectedSince = undefined
        this.reconnectAttempt = 0
        if (typeof info.lastStdinSeq === 'number' && info.lastStdinSeq > 0) {
          this.ackStdinUpTo(info.lastStdinSeq)
        }
        this.flushPendingStdin()
        if (this.stopping) {
          this.writeAttachFrame(packFrame(F_STOP, 0, Buffer.from(JSON.stringify({ immediate: this.stopImmediate }), 'utf8')))
        }
        if (wasDetached) {
          this.spec.log?.('info', 'persistent ssh bridge reattached cleanly', {
            host: this.spec.label,
            bridgeId: this.bridgeId,
            stdoutOff: this.stdoutOff,
            stderrOff: this.stderrOff,
          })
        }
        break
      }

      case F_STDOUT: {
        if (payload.length === 0) break
        const startOff = seq - payload.length
        if (seq <= this.stdoutOff) break
        const slice = startOff < this.stdoutOff
          ? payload.subarray(this.stdoutOff - startOff)
          : payload
        this.stdoutOff = seq
        if (slice.length > 0 && !this.virtualStdout.writableEnded) {
          this.virtualStdout.write(slice)
        }
        break
      }

      case F_STDERR: {
        if (payload.length === 0) break
        const startOff = seq - payload.length
        if (seq <= this.stderrOff) break
        const slice = startOff < this.stderrOff
          ? payload.subarray(this.stderrOff - startOff)
          : payload
        this.stderrOff = seq
        if (slice.length > 0 && !this.virtualStderr.writableEnded) {
          this.virtualStderr.write(slice)
        }
        break
      }

      case F_STDIN_ACK: {
        this.ackStdinUpTo(seq)
        break
      }

      case F_PING: {
        if (seq === 0) {
          this.writeAttachFrame(packFrame(F_PONG, 0))
        }
        break
      }

      case F_EXIT: {
        let code: number | null = null
        let sig: NodeJS.Signals | null = null
        try {
          const parsed = JSON.parse(payload.toString('utf8')) as { code?: number | null; signal?: string | null }
          code = typeof parsed.code === 'number' ? parsed.code : null
          sig = typeof parsed.signal === 'string' && parsed.signal ? parsed.signal as NodeJS.Signals : null
        } catch { /* ignore */ }
        this.writeAttachFrame(packFrame(F_ACK_EXIT, 0))
        const cur = this.attachProc
        this.attachProc = undefined
        this.attached = false
        if (cur) {
          // Let ssh flush F_ACK_EXIT to the remote daemon so it exits and unlinks its socket/pid/exit
          // files cleanly; fall back to forced local ssh teardown only if it lingers.
          try { cur.child.stdin?.end() } catch { /* ignore */ }
          const fallback = setTimeout(() => {
            void cur.stop({ immediate: true }).catch(() => undefined)
          }, 2_000)
          fallback.unref?.()
          cur.child.once('close', () => clearTimeout(fallback))
        }
        this.finishTerminal(code, sig)
        break
      }

      case F_GONE: {
        let reason = 'remote bridge process is no longer running'
        try {
          const parsed = JSON.parse(payload.toString('utf8')) as { reason?: string }
          if (parsed.reason) reason = parsed.reason
        } catch { /* ignore */ }
        const cur = this.attachProc
        this.attachProc = undefined
        this.attached = false
        if (cur) void cur.stop({ immediate: true }).catch(() => undefined)
        this.virtualStderr.write(`Remote process on ${this.spec.label} disappeared (${reason})\n`)
        this.finishTerminal(null, null)
        break
      }

      case F_ERROR: {
        let code = 'SPAWN_ERROR'
        let message = 'remote process failed to start'
        try {
          const parsed = JSON.parse(payload.toString('utf8')) as { code?: string; message?: string }
          if (parsed.code) code = String(parsed.code)
          if (parsed.message) message = String(parsed.message)
        } catch { /* ignore */ }
        const cur = this.attachProc
        this.attachProc = undefined
        this.attached = false
        if (cur) void cur.stop({ immediate: true }).catch(() => undefined)
        this.virtualStderr.write(`${PROVIDER_SPAWN_FAILURE_MARKER}${JSON.stringify({ thrown: false, code, message })}\n`)
        const err = Object.assign(new Error(message), { code })
        this.finishTerminal(127, null, err)
        break
      }

      default:
        break
    }
  }

  private async sendDetachedStopBestEffort(immediate: boolean): Promise<void> {
    const remoteCmd = buildRemoteBridgeShellCommand(this.spec.remotePathPrefix)
    const sshArgs = [...this.spec.sshBaseArgs, this.spec.destination, remoteCmd]
    const hs = `${JSON.stringify({
      op: 'stop',
      bridgeId: this.bridgeId,
      token: this.token,
      immediate,
      ...(this.remoteBridgeDir ? { bridgeDir: this.remoteBridgeDir } : {}),
    })}\n`
    await new Promise<void>((resolve) => {
      const child = execFile(
        this.spec.sshBin,
        sshArgs,
        {
          timeout: immediate ? 1_200 : 3_000,
          env: this.spec.localEnv,
          windowsHide: true,
        },
        () => resolve(),
      )
      try { child.stdin?.end(hs) } catch { /* ignore */ }
    })
  }

  private finishTerminal(code: number | null, signal: NodeJS.Signals | null, err?: Error): void {
    if (this.terminated) return
    this.terminated = true
    this.attached = false
    this.clearTimers()

    const waiters = this.pendingWriteWaiters.splice(0)
    for (const fn of waiters) fn()
    this.pendingStdin.length = 0
    this.pendingStdinBytes = 0

    this.virtualChild.exitCode = code
    this.virtualChild.signalCode = signal
    this.virtualChild.pid = undefined

    if (!this.virtualStdout.writableEnded) this.virtualStdout.end()
    if (!this.virtualStderr.writableEnded) this.virtualStderr.end()
    if (!this.virtualStdin.destroyed) this.virtualStdin.destroy()

    if (err && !this.started && this.virtualChild.listenerCount('error') > 0) {
      this.virtualChild.emit('error', err)
    }
    this.virtualChild.emit('exit', code, signal)
    this.virtualChild.emit('close', code, signal)
    this.stopResolve?.()
    this.spec.onTerminated?.()
  }
}
