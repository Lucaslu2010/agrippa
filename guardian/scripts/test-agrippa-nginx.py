#!/usr/bin/env python3
"""Isolated nginx config regression. Never reloads or requests system/public nginx."""
import argparse
import http.server
import json
import pathlib
import socket
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class Echo(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.reply()

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", "0")))
        self.reply()

    def reply(self):
        body = json.dumps(dict(self.headers)).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--nginx", default="nginx")
    parser.add_argument("--config-dir", type=pathlib.Path,
                        default=pathlib.Path(__file__).resolve().parents[1] / "deploy/agrippa")
    args = parser.parse_args()
    src = args.config_dir
    original = (src / "nginx.conf").read_text()
    preamble, _, tls = original.split("server {", 2)
    assert "limit_req_zone $binary_remote_addr zone=agrippa_auth_ip:1m rate=30r/m;" in preamble
    pinned = (src / "cloudflare-realip.conf").read_text()
    assert "set_real_ip_from 0.0.0.0/0" not in pinned
    assert "set_real_ip_from ::/0" not in pinned
    assert "set_real_ip_from 127." not in pinned
    # Echo replaces ONLY the upstream, not the actual nginx route/header/limit rules.
    upstream = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Echo)
    threading.Thread(target=upstream.serve_forever, daemon=True).start()
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    proc = None
    try:
        with tempfile.TemporaryDirectory(prefix="agrippa-nginx-test-") as directory:
            root = pathlib.Path(directory)
            (root / "downloads").mkdir()
            (root / "downloads/releases.json").write_text('{"packages":[]}')
            common = (src / "proxy-common.conf").read_text().replace(
                "127.0.0.1:8765", f"127.0.0.1:{upstream.server_port}")
            (root / "proxy-common.conf").write_text(common)
            (root / "untrusted.conf").write_text(pinned)
            # TEST ONLY: this listener simulates a trusted Cloudflare network.
            (root / "trusted.conf").write_text(pinned + "\nset_real_ip_from 127.0.0.1;\n")
            ports = [free_port(), free_port()]
            while ports[0] == ports[1]:
                ports[1] = free_port()
            servers = []
            for port, trust in zip(ports, ["trusted", "untrusted"]):
                body = "\n".join(line for line in tls.splitlines()
                                 if not line.strip().startswith(("ssl_", "listen [::]")))
                body = body.replace("listen 443 ssl;", f"listen 127.0.0.1:{port};")
                body = body.replace("/etc/agrippa/cloudflare-realip.conf", str(root / f"{trust}.conf"))
                body = body.replace("/etc/agrippa/proxy-common.conf", str(root / "proxy-common.conf"))
                body = body.replace("/opt/agrippa/downloads/", str(root / "downloads") + "/")
                servers.append("server {" + body)
            config = root / "nginx.conf"
            config.write_text(f"daemon off;\npid {root}/nginx.pid;\nerror_log {root}/error.log;\n"
                              "events { worker_connections 64; }\nhttp { access_log off;\n"
                              + preamble + "\n".join(servers) + "\n}\n")
            command = [args.nginx, "-p", str(root), "-c", str(config)]
            subprocess.run(command + ["-t"], check=True, capture_output=True)
            proc = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

            def request(which, path, cf="203.0.113.1", spoof="198.51.100.99"):
                headers = {"Host": "agrippa.wh1spered.com", "CF-Connecting-IP": cf,
                           "X-Real-IP": spoof, "X-Forwarded-For": spoof,
                           "Origin": "https://agrippa.wh1spered.com"}
                if path == "/v1/ws":
                    headers.update({"Upgrade": "websocket", "Connection": "upgrade"})
                data = b"{}" if path.startswith("/v1/auth/") else None
                req = urllib.request.Request(f"http://127.0.0.1:{ports[which]}{path}", data=data, headers=headers)
                try:
                    response = opener.open(req, timeout=3)
                except urllib.error.HTTPError as error:
                    response = error
                with response:
                    body = response.read()
                    assert response.headers.get("Cache-Control") == "no-store"
                    assert response.headers.get("X-Content-Type-Options") == "nosniff"
                    assert response.headers.get("Strict-Transport-Security") == "max-age=15552000"
                    return response.status, json.loads(body) if response.status == 200 else None

            deadline = time.monotonic() + 5
            while True:
                if proc.poll() is not None:
                    raise RuntimeError((root / "error.log").read_text())
                try:
                    assert request(0, "/health")[0] == 200
                    break
                except (OSError, urllib.error.URLError):
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(0.02)

            assert request(0, "/downloads/releases.json") == (200, {"packages": []})
            assert request(0, "/downloads/Agrippa-missing.zip")[0] == 404
            for cf in ["203.0.113.10", "2001:db8::10"]:
                status, h = request(0, "/v1/auth/login", cf)
                assert status == 200
                assert h["X-Real-IP"] == cf and h["X-Forwarded-For"] == cf
                assert h["Host"] == "agrippa.wh1spered.com" and h["X-Forwarded-Proto"] == "https"
            for n in range(13):
                assert request(0, "/v1/auth/login", "203.0.113.20", f"198.51.100.{n}")[0] == 200
            assert request(0, "/v1/auth/register", "203.0.113.20")[0] == 429
            assert request(0, "/v1/auth/password", "203.0.113.20")[0] == 429
            assert request(0, "/v1/auth/register", "2001:db8::20")[0] == 200
            for path in ["/health", "/v1/auth/logout", "/v1/devices", "/app.js", "/v1/ws"]:
                status, h = request(0, path, "203.0.113.20")
                assert status == 200, path
                assert h["X-Real-IP"] == "203.0.113.20", path
                if path == "/v1/ws":
                    assert h["Upgrade"] == "websocket" and h["Connection"] == "upgrade"
                    assert h["Origin"] == "https://agrippa.wh1spered.com"
            for n in range(13):
                status, h = request(1, "/v1/auth/login", f"203.0.113.{n}", f"198.51.100.{n}")
                assert status == 200
                assert h["X-Real-IP"] == "127.0.0.1" and h["X-Forwarded-For"] == "127.0.0.1"
            assert request(1, "/v1/auth/register", "2001:db8::99")[0] == 429
            assert request(1, "/health")[0] == 200
            print(json.dumps({"nginx_syntax": "passed", "downloads": "passed", "trusted_ipv4_ipv6": "passed",
                              "overwrite_and_ws_headers": "passed", "independent_ip_buckets": "passed",
                              "login_register_shared_ingress": "passed", "auth_only_429": "passed",
                              "untrusted_spoofing_ignored": "passed"}, indent=2))
    finally:
        if proc is not None:
            proc.terminate()
            try:
                proc.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.communicate()
        upstream.shutdown()
        upstream.server_close()


if __name__ == "__main__":
    main()
