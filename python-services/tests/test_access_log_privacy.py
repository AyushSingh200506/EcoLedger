"""Exercise real Uvicorn access logging without loading environment files."""

import subprocess
import sys
import textwrap
from pathlib import Path


def test_default_uvicorn_access_logs_do_not_include_sensitive_query():
    script = textwrap.dedent(
        """
        import http.client
        import logging
        import socket
        import threading
        import time
        import dotenv

        dotenv.load_dotenv = lambda *args, **kwargs: False
        from app.main import app
        import uvicorn

        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        sock.listen(128)
        port = sock.getsockname()[1]
        server = uvicorn.Server(uvicorn.Config(app, lifespan="off"))
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        access = logging.getLogger("uvicorn.access")
        filters = list(access.filters)
        try:
            for _ in range(200):
                if server.started:
                    break
                time.sleep(0.05)
            assert server.started
            def request(marker):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
                try:
                    conn.request("GET", "/health?token=" + marker)
                    response = conn.getresponse()
                    assert response.status == 200
                    response.read()
                finally:
                    conn.close()
            # Positive control proves that this server would otherwise log queries.
            for item in filters:
                access.removeFilter(item)
            request("control-marker")
            for item in filters:
                access.addFilter(item)
            request("synthetic-sensitive-marker")
            time.sleep(0.1)
        finally:
            server.should_exit = True
            thread.join(5)
            sock.close()
        """
    )
    result = subprocess.run(
        [sys.executable, "-B", "-c", script],
        cwd=Path(__file__).resolve().parents[1],
        capture_output=True,
        text=True,
        timeout=20,
        check=True,
    )
    output = result.stdout + result.stderr
    assert "control-marker" in output
    assert "synthetic-sensitive-marker" not in output
