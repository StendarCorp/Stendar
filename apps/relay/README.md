# @stendar/relay

`stendar-relay` is a public WebSocket relay. It passes end-to-end-encrypted frames between one person's Stendar daemon, the runtime, and the phones paired with it, the devices. It stores nothing. It has no database, writes no user data to disk, and queues no frames. [`@stendar/relay-protocol`](https://github.com/StendarCorp/Stendar/blob/main/harness/relay-protocol/README.md) defines the registration, the notices, and the refusal codes.

## Mailboxes

A runtime opens a mailbox when it registers for it. A device can join a mailbox only while a runtime holds it. Each connection belongs to one mailbox. A newer registration for the same role and mailbox closes the older connection with `REPLACED`.

The address of each connection carries a routing key that both sides derive from the mailbox ID, such as `/relay?r=7`. The relay refuses a registration with `MAILBOX_MISMATCH` when the key is missing or belongs to another mailbox. A daemon from before the routing key sends none, so when you run your own relay, update the daemon first and the relay after it. A relay from before the routing key ignores it. [The protocol README](https://github.com/StendarCorp/Stendar/blob/main/harness/relay-protocol/README.md#routing-key) defines the key.

The relay forwards each binary frame to the other side when it arrives. When the other side is not connected, the relay drops the frame and answers `PEER_OFFLINE`. When the runtime disconnects, its device receives a `peer offline` notice and stays connected until its idle timeout. When the runtime registers again, the device receives a `peer online` notice.

The relay holds mailbox IDs and connection counts in memory only. It keeps no token and no token hash after it checks a registration. A restart forgets every mailbox, so each runtime registers again before its devices can join.

## Admission

`STENDAR_RELAY_ADMISSION` decides which runtimes may open a mailbox. A device needs no admission.

- `open` admits every runtime.
- `shared-secret` admits a runtime whose `admission` value equals `STENDAR_RELAY_SHARED_SECRET`. The relay compares the SHA-256 digests of the two values in constant time.
- `token` passes the runtime's `admission` value to the `AdmissionCheck` that the caller of `startRelay` supplies. The relay refuses the runtime when the check answers false or fails. The `stendar-relay` binary ships no check, so it refuses to start in `token` mode.

## Configuration

The relay reads these environment variables once at start. When one is invalid, it logs `relay could not start` with the variable's name and exits with code 1. An empty value uses the default when one is available.

| Variable                                                   | Default     | Meaning                                                                                                                                                                                                                   |
| ---------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STENDAR_RELAY_HOST`                                       | `127.0.0.1` | The address to listen on.                                                                                                                                                                                                 |
| `STENDAR_RELAY_PORT`                                       | `8080`      | The port to listen on, from 0 to 65535. Port 0 picks a free port.                                                                                                                                                         |
| `RELAY_EDGE_SECRET`                                        | required    | The secret shared with the reverse proxy. Use a valid HTTP header value of at most 1,024 bytes without surrounding whitespace.                                                                                            |
| `STENDAR_RELAY_ADMISSION`                                  | `open`      | `open`, `shared-secret`, or `token`.                                                                                                                                                                                      |
| `STENDAR_RELAY_SHARED_SECRET`                              | unset       | 32 to 1,024 bytes. The relay requires it in `shared-secret` mode and refuses to start when it is set in another mode.                                                                                                     |
| `STENDAR_RELAY_PAGE_DIRECTORY`                             | unset       | The directory of phone page files. The directory may be empty or absent.                                                                                                                                                  |
| `STENDAR_RELAY_TRUSTED_PROXIES`                            | unset       | The IP addresses or address ranges, such as `10.0.0.0/8`, of the reverse proxies in front of the relay, separated by commas. See [Deployment](#deployment).                                                               |
| `STENDAR_RELAY_MAX_FRAME_BYTES`                            | `65536`     | The largest message, from 1,024 bytes to 8 MiB. A larger message closes its sender with close code 1009.                                                                                                                  |
| `STENDAR_RELAY_MAX_FRAMES_PER_SECOND`                      | `50`        | Data frames each connection may send per second, as a token bucket that refills at this rate. One more closes the sender with `RATE_LIMITED`.                                                                             |
| `STENDAR_RELAY_MAX_CONNECTIONS_PER_ADDRESS`                | `16`        | Open connections from one address. The relay answers one more with HTTP 429 as soon as it connects.                                                                                                                       |
| `STENDAR_RELAY_MAX_NEW_CONNECTIONS_PER_ADDRESS_PER_MINUTE` | `60`        | New connections from one address in one minute, counted from the first. The relay answers one more with HTTP 429 as soon as it connects, until that minute ends.                                                          |
| `STENDAR_RELAY_MAX_CONNECTIONS`                            | `1024`      | Open TCP connections in total, page connections included. The relay closes one more as soon as it connects, without an answer.                                                                                            |
| `STENDAR_RELAY_REGISTRATION_TIMEOUT_MS`                    | `10000`     | Time a WebSocket has to finish its registration, including the admission check. One that is not registered by then closes with `REGISTRATION_TIMEOUT`. The HTTP timeout takes the same value.                             |
| `STENDAR_RELAY_IDLE_TIMEOUT_MS`                            | `300000`    | A connection that sends no message or ping and receives no data frame for this long closes with `IDLE_TIMEOUT`.                                                                                                           |
| `STENDAR_RELAY_MAX_BUFFERED_BYTES`                         | `262144`    | Unsent bytes the relay holds for one receiver, from the frame size limit to 8 MiB. A receiver that falls further behind is disconnected without a close frame, and its sender receives `peer offline` and `PEER_OFFLINE`. |

The relay holds frames in memory only while it passes them on. At most, it holds `STENDAR_RELAY_MAX_CONNECTIONS` × `STENDAR_RELAY_MAX_BUFFERED_BYTES` of unsent frames and `STENDAR_RELAY_MAX_CONNECTIONS` × `STENDAR_RELAY_MAX_FRAME_BYTES` of frames still arriving. With the defaults, that is 256 MiB and 64 MiB. Size the host's memory for both, or lower the limits.

The relay has no setting of its own for the HTTP timeout. It takes the value of `STENDAR_RELAY_REGISTRATION_TIMEOUT_MS`. A connection has that long to send its whole HTTP request, and the relay closes an HTTP connection that sends or reads nothing for that long.

The relay refuses an upgrade on any path other than `/relay` with HTTP 404, and an upgrade whose target is not a valid URL with HTTP 400. It closes a connection as soon as it has sent a refusal, even when the client keeps its side open. When a registration fails inside the relay, the relay closes that connection with close code 1011 and no notice. On `SIGTERM`, `SIGINT` or `SIGHUP`, it closes every connection with close code 1001 and exits with status 0 after it logs `relay stopped`. If closing fails, it logs `relay could not stop cleanly` and exits with status 1. If closing takes longer than five seconds, it exits then with the signal's status, `143`, `130` or `129`.

## Deployment

Set `RELAY_EDGE_SECRET` to a randomly generated value. Configure the reverse proxy to replace any incoming `x-relay-edge-secret` header with that value on each forwarded HTTP request and WebSocket upgrade. The relay requires exactly one matching header and returns HTTP 403 if the check fails. This check runs before the relay reads a forwarded client address.

The reverse proxy must forward the query of each request unchanged. Without the routing key in it, the relay refuses every registration with `MAILBOX_MISMATCH`.

A plain GET or HEAD request whose target is exactly `/health` skips the edge check, so a hosting platform's health check can reach the relay directly. A plain request has no `Content-Length`, `Transfer-Encoding`, `Expect` or `Upgrade` header. The relay answers it with HTTP 200 and the body `ok` followed by a newline, sends no version, configuration or state, and closes the connection. It answers before it reads a forwarded client address, so a health check through a listed proxy is not counted against its forwarded client address. A health check that connects directly still counts toward the per-address limits by its peer address. Any other `/health` request, including one with a query or a WebSocket upgrade, still needs the edge header, as does every other target.

The relay speaks plain HTTP and WebSocket. Run it behind a reverse proxy that terminates TLS, so clients connect with `wss://`. Every page answer and every refusal the relay writes itself carries `Strict-Transport-Security: max-age=63072000`, so a browser that has reached the relay over HTTPS once uses HTTPS for its host for two years, even when a person types the address without `https://`. Handshake errors that the WebSocket library or Node's HTTP parser write do not carry it, and a browser ignores the header on a plain HTTP answer. The proxy must answer plain HTTP with a redirect to HTTPS, because the relay never sees that request when the proxy owns the HTTP port. The relay listens on loopback unless `STENDAR_RELAY_HOST` names another address. The container image sets `STENDAR_RELAY_HOST=0.0.0.0` because the proxy reaches it over the container network, so the container must sit behind that proxy. See [Container image](#container-image).

The per-address limits count each TCP connection by the address of its peer. They count an IPv6 address by its /64 prefix, because one host can hold a whole /64, and an IPv4-mapped IPv6 address as its IPv4 address. Behind a reverse proxy, the peer of every connection is the proxy, so all clients share one address and the per-address limits apply to all of them together. List each proxy in `STENDAR_RELAY_TRUSTED_PROXIES` to count clients apart. Where a hosting platform's proxies change address, list the range they connect from, such as its private network, instead of single addresses. The relay then counts each page request and each WebSocket upgrade that a listed proxy forwards as a new connection of a client address from `X-Forwarded-For`, open until its response ends or its WebSocket closes. It reads the header from the right and counts the first address that is not a listed proxy. A client cannot choose that address, because each listed proxy appends the address its own connection came from. The relay answers a forwarded request over a per-address limit with HTTP 429 and closes that proxy connection. Each file of a page load counts, so raise `STENDAR_RELAY_MAX_NEW_CONNECTIONS_PER_ADDRESS_PER_MINUTE` for a page of many files. A connection whose peer is not listed is counted by its peer address, and the relay ignores its `X-Forwarded-For` header. A listed proxy's own connections count toward the total limit only.

The relay keeps an idle HTTP connection open for 5 seconds after a response.

## Page files

Apart from the health check in [Deployment](#deployment), a GET or HEAD request on any other path serves a file from `STENDAR_RELAY_PAGE_DIRECTORY`, and `/` serves `index.html`. The relay streams each file from disk and holds no whole file in memory. It sends a file at the length it had when the request arrived, even when the file grows while the relay sends it. Other methods get HTTP 405, and a target that is not a valid URL or not valid percent-encoding gets HTTP 400. The relay answers HTTP 404 in these cases:

- The variable is unset, or the directory does not exist.
- The file is missing or is a directory.
- A path segment starts with a dot.
- The path resolves outside the directory, including through a symbolic link.

The relay host chooses the page files, so it chooses the code that runs on the phone. The page reads the pairing code from the fragment of the pairing link, and it reads what the daemon sends the phone. The end-to-end channel keeps those out of the frames the relay forwards, not out of the page the relay serves.

Every page response carries this policy, so the page can load only its own files and connect only to its own origin:

```text
Content-Security-Policy: default-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```

Under [CSP Level 3](https://www.w3.org/TR/CSP3/#match-url-to-source-expression), `'self'` matches a `wss:` URL on the page's own host and port, so `connect-src 'self'` admits the relay's WebSocket and no other origin.

## Logs

The relay writes JSON lines to stderr through the shared redacting logger in `@stendar/core`. It queues them, so it still answers while a pipe that takes its stderr is full. It writes these lines and no others:

- `relay started`, with the port.
- `relay stopped`, or `relay could not stop cleanly` with the error code.
- `relay could not start`, with the invalid variable's name or the error code, such as `EADDRINUSE`.
- `relay admission check failed`, `relay registration failed`, `relay page read failed`, and `relay server error`.
- `relay refused routing keys`, with how many registrations it refused for each key, or for a `missing` or `invalid` one. It writes this line at most once a minute, and when it stops only if it has refusals it hasn't reported yet.
- `relay dropped log lines that did not fit in its log queue`, with how many.

No line holds an address, a token, a token hash, a mailbox ID, an admission value, or frame content.

## Container image

Build the image from the repository root:

```bash
docker build -f apps/relay/Dockerfile -t stendar-relay .
```

The build stage copies only the root manifests, the lockfile, `patches`, and the workspace packages that the relay and the [phone page](https://github.com/StendarCorp/Stendar/blob/main/apps/phone-page/README.md) need, which includes the control contracts the page bundles. [The image test](https://github.com/StendarCorp/Stendar/blob/main/tests/integration/relay-image.test.ts) derives that dependency closure from the manifests and fails when a `COPY` line is missing, so a new dependency cannot leave the image unable to install or build. `Dockerfile.dockerignore` keeps local `node_modules`, `dist`, `.turbo`, coverage, and `.env` files out of the build context. Node no longer ships Corepack, so the build stage first installs the Corepack version that `scripts/security/node-artifacts.json` pins. It installs the packages from the committed lockfile and builds them, the phone page included. Before it deploys the relay's production dependencies with `pnpm deploy`, it drops the root manifest's development dependencies, because they name workspace packages the image leaves out, and it allows the unused patches of those packages. The final stage holds Node, the deployed relay in `/relay`, and the built phone page in `/relay/page`. It runs as the `node` user and listens on port 8080.

Inside the container, the relay listens on every interface and serves plain HTTP. Publish its port only to the TLS-terminating proxy, never to the internet. With the proxy on the same host, publish it on loopback:

```bash
docker run --rm -p 127.0.0.1:8080:8080 -e RELAY_EDGE_SECRET -e STENDAR_RELAY_TRUSTED_PROXIES=proxy-address stendar-relay
```

Replace `proxy-address` with the address the relay sees for the proxy's connections, such as the Docker bridge gateway.

## Host build

A hosting platform that runs Node without the container image builds the relay and the phone page from the repository root with:

```bash
node apps/relay/scripts/host-build.ts
```

The script installs the Corepack version that `scripts/security/node-artifacts.json` pins into a temporary directory of its own, so it never writes into a directory the host's image owns, such as a read-only `/usr/bin` that already holds a Corepack or pnpm. It installs the relay's and the phone page's packages from the committed lockfile, builds them, and removes the temporary directory. Each step gets only the host's path, home, user, temporary directory, locale, time zone, certificate and proxy settings, so other variables in the build environment, such as deploy credentials, never reach an install script or a build. That includes `NODE_V8_COVERAGE`, which Node otherwise passes on to every child process by itself. Start the relay with `node apps/relay/dist/main.js` and point `STENDAR_RELAY_PAGE_DIRECTORY` at `apps/phone-page/dist/page`.

## Commands

```bash
pnpm --filter @stendar/relay build
pnpm --filter @stendar/relay test
```

For local development, generate a test-only secret and use the same value in the local proxy or test client.

```bash
export RELAY_EDGE_SECRET="$(node -p "require('node:crypto').randomBytes(32).toString('base64url')")"
pnpm --filter @stendar/relay start
```
