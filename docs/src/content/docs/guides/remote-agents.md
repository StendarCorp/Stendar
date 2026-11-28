---
title: Remote agents
description: Let an agent that runs elsewhere, such as a hosted bot, use Stendar's MCP tools through your own Cloudflare Tunnel or Tailscale, and know what that trusts.
sidebar:
  order: 3
---

An agent that runs on someone else's computer, such as a hosted bot, cannot start `stendar-mcp-stdio` on your machine. `stendar-mcp-http` serves the same MCP tools on a local HTTP port instead, and you put your own tunnel in front of it. Stendar hosts nothing and runs no tunnel. The daemon on your machine still decides, executes and audits every action.

Start with the exchange key. Connect a Coinbase key that can trade but not transfer, restricted to a portfolio of its own that holds only what you are willing to lose, as [Start with a portfolio for Stendar](/guides/coinbase/#start-with-a-portfolio-for-stendar) explains. That key is the one limit nobody who reaches the endpoint can get around.

## How a request reaches Stendar

1. The agent's host sends an MCP request to a hostname you own, with `Authorization: Bearer <token>`.
2. Your tunnel, Cloudflare Tunnel or Tailscale Serve, carries it to `127.0.0.1:7341` on your machine.
3. `stendar-mcp-http` checks the token, and the second lock when you set one, then calls the daemon with the agent's own credential.

The agent's host holds the remote token, and with Cloudflare also a service token. Anyone who can read the host's settings for that connector can use them. Your machine holds the agent's credential and only the SHA-256 digest of the remote token.

## Give the agent a token

Set up your tunnel first, as one of the sections below shows, because the command takes your tunnel's hostname and second lock. Then issue a credential and a token for the agent. With Cloudflare, for example:

```sh
stendar mcp remote add grok-bot --allowed-host agent.example.com --cloudflare-access <team>/<aud> --service
```

The command shows the token once and prints the server command. `--allowed-host` lets the server answer requests for your tunnel's hostname. `--service` writes a systemd user unit on Linux, or a launchd agent on macOS, that starts the server and keeps it running. Stendar starts nothing itself, so run the start commands the command prints. A systemd user unit runs only while you are logged in, unless you run `loginctl enable-linger` once, which starts your user services at boot and keeps them running after you log out. `--cloudflare-access` or `--tailscale-login` adds the second lock for your tunnel. To change these flags later, run `stendar mcp remote add` again with the new ones, then run the start commands it prints again, which restart the server with them. That issues a new credential and token, and the old token stops working.

Each server listens on `127.0.0.1:7341` unless you give `add` a `--port`. Give every further remote agent its own port, such as `--port 7342`, and point its tunnel at that port. `--service` refuses a port that another `stendar-mcp-http` service file of the same kind already uses: your own user units or launchd agents, or the system units on a system install. A port set in a `systemctl edit` drop-in counts. It cannot see servers you started another way, or another account's user units.

The credential leaves out the `actions:approve-on-card` scope unless you name it with `--scope`. Leave it out for an agent nobody watches. Its proposals outside your standing authorizations then wait for you in the CLI or a [Telegram decision](/guides/telegram-decisions/).

On a [headless Linux server](/guides/headless-server/) with a system install, run the server as the agent's own account:

```sh
sudo stendar mcp remote add grok-bot --for-user grok --allowed-host agent.example.com --cloudflare-access <team>/<aud> --service
```

The agent account writes the credential and the token into its own home, and the credential is bound to that account. `--service` writes `/etc/systemd/system/stendar-mcp-http-grok-bot_grok.service`, which runs the server as `grok`, never as `stendar`. `add` refuses root and the `stendar` account, and an account in `sudo`, `wheel`, `adm`, `docker` or `lxd` unless you add `--accept-privileged-account`. Pass `--for-user grok` to `rotate`, `revoke` and `list` too.

The [MCP guide](/guides/mcp/#reach-stendar-from-an-agent-that-runs-elsewhere) lists every option of `stendar mcp remote`, and the `@stendar/mcp` README in the repository lists every check the server makes.

## Cloudflare Tunnel with a Cloudflare Access policy

Use this when the agent's host is outside your private network, as for a hosted bot. Cloudflare's edge checks a service token before a request reaches your tunnel, and the server checks the token Cloudflare signs for that request. A request then needs two secrets.

1. Create a tunnel and point your hostname at it. On the machine that runs Stendar:

   ```sh
   cloudflared tunnel login
   cloudflared tunnel create stendar-agent
   cloudflared tunnel route dns stendar-agent agent.example.com
   ```

2. Write `~/.cloudflared/config.yml`. The last rule is the catch-all every file with ingress rules needs:

   ```yaml
   tunnel: <tunnel UUID>
   credentials-file: /home/<you>/.cloudflared/<tunnel UUID>.json
   ingress:
     - hostname: agent.example.com
       service: http://localhost:7341
     - service: http_status:404
   ```

   Check it with `cloudflared tunnel ingress validate`, and run the tunnel with `cloudflared tunnel run stendar-agent`. To keep it running, `sudo cloudflared --config /home/<you>/.cloudflared/config.yml service install` installs it as a systemd service.

3. In Cloudflare Zero Trust, go to **Access controls** > **Service credentials** > **Service Tokens** and choose **Create Service Token**. Copy the Client ID and the Client Secret. Cloudflare shows the secret only this once.

4. Add an Access application for `agent.example.com` under **Access controls** > **Applications**. Give it a policy whose action is **Service Auth** and that includes the service token. Then open the application's **Additional settings** and copy the **Application Audience (AUD) Tag**.

5. Give the agent its token with your team name, the part before `.cloudflareaccess.com` in your team domain, and the AUD tag:

   ```sh
   stendar mcp remote add grok-bot --allowed-host agent.example.com --cloudflare-access <team>/<aud> --service
   ```

The agent's host sends three headers with each request: `Authorization: Bearer <remote token>`, `CF-Access-Client-Id: <client ID>` and `CF-Access-Client-Secret: <client secret>`. Cloudflare passes the signed token for the request to the server in `Cf-Access-Jwt-Assertion`, and the server checks it against your team's keys at `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`.

Cloudflare's edge ends TLS, so Cloudflare sees every request, the remote token included.

## Tailscale Serve

Use this when the agent's host can join your tailnet. Serve shares the port with your tailnet only, and nothing reaches it from the internet.

```sh
tailscale serve --bg 7341
```

Serve answers on your machine's tailnet name, such as `stendar-host.<tailnet>.ts.net`, over HTTPS, and keeps running in the background until you turn it off. Name that host with `--allowed-host`.

Give the agent its token, with the Tailscale login the agent's host signs in with as the second lock:

```sh
stendar mcp remote add grok-bot --allowed-host stendar-host.<tailnet>.ts.net --tailscale-login agent@example.com --service
```

Serve sets the `Tailscale-User-Login` header for traffic from your tailnet and removes one that a client sends. It sets none for a tagged device, so this lock refuses an agent host that runs as a tagged device. The lock holds only while Serve is the one thing that forwards to the port, because any program on your machine can connect to `127.0.0.1:7341` and set the header itself.

:::caution[Tailscale Funnel]
`tailscale funnel` puts the port on the internet, open to anyone. Funnel traffic carries no identity headers, so `--tailscale-login` refuses every request through Funnel, and without it the remote token is the only secret between the internet and your agent tools. Use Serve with `--tailscale-login`, or Cloudflare Tunnel with a Cloudflare Access policy, so a request needs a second secret.
:::

## Worked example: Grok Bot

Grok Bot, the hosted agent from xAI, runs on a cloud computer that Cursor operates, and adds an MCP server by URL. It reaches a private network, such as your tailnet, only through Team Setup Scripts on the Enterprise plan, so use the Cloudflare setup above.

1. Set up the tunnel and the Access application, then run `stendar mcp remote add grok-bot --allowed-host agent.example.com --cloudflare-access <team>/<aud> --service` on your machine. Start the service it wrote, and keep the token it shows for step 4.
2. In Grok Bot, open **Connect apps** and choose **Add a custom connector**.
3. Enter a name, choose the type **Remote HTTPS**, and set the **Server URL** to `https://agent.example.com/mcp`.
4. Under **HTTP headers**, add `Authorization: Bearer <remote token>`, `CF-Access-Client-Id: <client ID>` and `CF-Access-Client-Secret: <client secret>`. Leave the OAuth fields empty.
5. Choose **Add plugin**.

Grok Bot shows its own approval cards, not Stendar's, so leave `actions:approve-on-card` off its credential. Grok Bot's **Allow once** lets the bot call a tool. It never approves a trade in Stendar. A proposal outside your standing authorizations waits for you in `stendar proposals` or a Telegram decision.

Grok Bot keeps the headers on its connector settings, so Grok Bot and Cursor hold the remote token and the service token from then on.

## What a stolen token can do

Whoever holds the remote token, and gets past the second lock, acts as that agent:

- It can read, plan, propose, request, cancel and stop, as the credential's scopes allow. A trade runs without you only within your policy and the standing authorizations you accepted.
- It can never approve. The token opens no human session and reaches neither the CLI nor a Telegram decision. Only when you gave the credential `actions:approve-on-card` can its holder answer its own approval card, as [Approve on a card in your agent's app](/guides/financial-controls/#approve-on-a-card-in-your-agents-app) explains.
- The exchange key is the hard limit. A key that can trade but not transfer, on a portfolio of its own, bounds what anyone with the token can cost you.

The token lasts 30 days by default and never outlives the credential, which lasts 90 days. `stendar doctor` lists each remote token with its credential, its expiry and whether the credential holds the card scope, and asks you to run `stendar mcp remote rotate <name>` once a token expires within 7 days. Once the credential itself expires within 7 days, a rotated token would expire with it, so doctor asks you to run `stendar mcp remote add <name>` again, with the flags you first gave it, for a new credential and token. Give the new token to the agent's host.

## Turn the endpoint off

Each of these stops the remote agent. The first two take effect on the next request:

- **Revoke it.** `stendar mcp remote revoke <name>` deletes the token file, so the server refuses the token at once, then revokes the credential and deletes its file.
- **Replace the token.** `stendar mcp remote rotate <name>` writes a new token, and the old one stops working.
- **Stop the server.** For the unit `--service` wrote, run `systemctl --user disable --now stendar-mcp-http-<name>.service`, `sudo systemctl disable --now stendar-mcp-http-<name>_<account>.service` on a system install, or `launchctl bootout gui/$(id -u)/com.stendar.mcp-http.<name>` on macOS. `stendar mcp remote revoke` names a service file it finds still in place.
- **Stop the tunnel.** Stop `cloudflared`, or remove the hostname's ingress rule or DNS route. For Tailscale, run `tailscale serve reset`, or `tailscale funnel reset` for Funnel.
- **Close the second lock.** Revoke the service token or remove the Access policy in Cloudflare Zero Trust. For Tailscale, run `stendar mcp remote add` again without that `--tailscale-login`, or with a different one, and run the start commands it prints to restart the server.
- **Stop what the agent is doing.** An [emergency stop](/guides/financial-controls/#emergency-stop-and-resume) halts the agent's actions until you lift it.

## Sources

The Cloudflare, Tailscale and Grok Bot steps follow these pages, read on November 24, 2026:

- Cloudflare: [Create a locally-managed tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/create-local-tunnel/), [Configuration file](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/configuration-file/), [Run as a service on Linux](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/as-a-service/linux/), [Service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/) and [Validate JWTs](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/).
- Tailscale: [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve), [tailscale serve](https://tailscale.com/docs/reference/tailscale-cli/serve) and [tailscale funnel](https://tailscale.com/docs/reference/tailscale-cli/funnel).
- Grok Bot: [Computer and apps](https://docs.x.ai/grok-bot/computer-and-apps) and [Private networks](https://docs.x.ai/grok-bot/private-networks).
