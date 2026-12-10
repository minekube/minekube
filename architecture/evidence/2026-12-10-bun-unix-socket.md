# Bun over a Unix socket

Date: 2026-12-10. Bun 1.4.4 on macOS arm64.

A `Bun.serve({ unix })` server answered with the `Host` header and path it received, and echoed WebSocket messages with the `Host` of the upgrade.

| Client | Result |
|---|---|
| `fetch("http://friends.example/rpc", { unix: path })` | `host=friends.example path=/rpc`: the URL's host arrives as `Host`, so a server on the socket can route by it |
| `new WebSocket("ws+unix://<path>:/rpc")` | connects and echoes; the upgrade carries `Host: localhost`, so a domain has to travel in the path |

Not measured: whether Bun's `WebSocket` honours `HTTPS_PROXY` with CONNECT, as its `fetch` does.
