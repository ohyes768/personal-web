"""One local SSE session for adb reverse. No clipboard payload or request logging."""
from http.server import BaseHTTPRequestHandler, HTTPServer
from time import sleep


class Events(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path != "/events":
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for number in range(1, 13):
            sleep(5)
            self.wfile.write(f"data: {number}\n\n".encode())
            self.wfile.flush()


if __name__ == "__main__":
    with HTTPServer(("127.0.0.1", 18763), Events) as server:
        server.timeout = 120
        server.handle_request()
