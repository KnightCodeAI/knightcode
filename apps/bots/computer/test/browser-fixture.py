# Pages for the browser check (browser-check.ts), served inside the computer on 127.0.0.1:8765: a page with long
# text, a frame, a popup link, a download, form controls and late text; a site's own sign-in prompt (HTTP sign-in);
# a "checking your browser" page; and a page that freezes on a click.
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LONG = " ".join(f"word{i}" for i in range(4000))

INDEX = f"""<!doctype html><html><head><title>Fixture</title></head><body>
<h1>Hello fixture</h1>
<button onclick="document.getElementById('out').textContent='Clicked!'">Go</button>
<button ondblclick="document.getElementById('out').textContent='Double clicked!'">Double</button>
<button onclick="setTimeout(() => {{ const p = document.createElement('p'); p.textContent = 'Late text'; document.getElementById('out').after(p); }}, 1500)">Later</button>
<p id="out">Not yet</p>
<label><input type="checkbox" id="cb"> Agree</label>
<select id="size" aria-label="Size"><option>S</option><option>L</option></select>
<input type="file" id="f" aria-label="Attach" onchange="document.getElementById('out').textContent = 'Got ' + this.files[0].name">
<input type="password" aria-label="Password">
<a href="/popup" target="_blank">Open popup</a>
<a href="/file.txt" download>Get file</a>
<iframe src="/frame" title="inner" width="300" height="120"></iframe>
<div id="long">{LONG}</div>
</body></html>"""

PAGES = {
    "/popup": "<!doctype html><title>Popup</title><p>In the popup</p>",
    "/frame": "<!doctype html><title>Inner</title><p>Inside the frame</p><button>Frame button</button>",
    "/challenge": "<!doctype html><title>Just a moment...</title><p>Checking your browser before you go on.</p>",
    "/verify": "<!doctype html><title>Verify</title><label>Code <input autocomplete=\"one-time-code\" inputmode=\"numeric\"></label>",
    "/hidden": "<!doctype html><title>Hidden</title><form style=\"display:none\"><input type=\"password\"></form><p>Nothing to sign in to</p>",
    "/hang": "<!doctype html><title>Hang</title><button onclick=\"while (true) {}\">Freeze</button>",
}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send(self, code, body, kind="text/html", headers=()):
        data = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/":
            return self.send(200, INDEX)
        if self.path == "/file.txt":
            return self.send(200, "downloaded words", "text/plain", [("Content-Disposition", 'attachment; filename="file.txt"')])
        if self.path == "/auth":
            wanted = "Basic " + base64.b64encode(b"u:pw").decode()
            if self.headers.get("Authorization") == wanted:
                return self.send(200, "<!doctype html><title>Signed in</title><p>Signed in by HTTP</p>")
            return self.send(401, "no", "text/plain", [("WWW-Authenticate", 'Basic realm="Fixture"')])
        if self.path in PAGES:
            return self.send(200, PAGES[self.path])
        return self.send(404, "not found", "text/plain")


ThreadingHTTPServer(("127.0.0.1", 8765), Handler).serve_forever()
