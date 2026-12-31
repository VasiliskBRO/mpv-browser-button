"""Short-lived loopback mailbox for one Prism window. No remote commands."""
import http.server
import json
import os
from pathlib import Path
import re
import secrets
import sys
import tempfile
import time
import urllib.parse


def serve(port, token, uid, pid):
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.restype = wintypes.HANDLE
    process = kernel.OpenProcess(0x100000, False, pid)
    if not process:
        return
    prefix = Path(tempfile.gettempdir()) / ("prism-kodik-" + uid)
    request, reply, alive = [prefix.with_suffix(s) for s in (".ask", ".reply", ".alive")]

    def publish(path, text):
        tmp = path.with_suffix(".tmp")
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, path)

    class Mailbox(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            if (self.path != "/prism" or self.headers.get("Host") != f"127.0.0.1:{port}"
                    or not secrets.compare_digest(self.headers.get("X-Prism", "").encode(), token.encode())):
                return self.send_error(403)
            try:
                self.connection.settimeout(3)
                size = int(self.headers["Content-Length"])
                if not 0 < size <= 512000:
                    return self.send_error(413)
                body = json.loads(self.rfile.read(size))
                if not isinstance(body, dict):
                    return self.send_error(400)
                if body.get("id") and request.exists():
                    job = json.loads(request.read_text(encoding="utf-8"))
                    if body["id"] == job.get("id") and isinstance(body.get("rows"), list):
                        publish(reply, json.dumps(body, ensure_ascii=False))
                publish(alive, str(int(time.time())))
                data = request.read_bytes() if request.exists() and not reply.exists() else b"{}"
            except (OSError, ValueError, TypeError, AttributeError):
                return self.send_error(400)
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    class Server(http.server.HTTPServer):
        def get_request(self):
            conn, peer = super().get_request()
            conn.settimeout(3)
            return conn, peer

    try:
        with Server(("127.0.0.1", port), Mailbox) as server:
            server.timeout = 1
            while kernel.WaitForSingleObject(wintypes.HANDLE(process), 0) == 258:
                server.handle_request()
    finally:
        kernel.CloseHandle(wintypes.HANDLE(process))
        for path in (request, reply, alive, prefix.with_suffix(".tmp")):
            path.unlink(missing_ok=True)


if __name__ == "__main__":
    port, uid, pid = sys.argv[1:]
    token = os.environ.pop("PRISM_MAILBOX")
    if (49152 <= int(port) <= 65535 and re.fullmatch("[0-9a-f]{32}", uid)
            and re.fullmatch("[0-9a-f]{64}", token)):
        serve(int(port), token, uid, int(pid))
