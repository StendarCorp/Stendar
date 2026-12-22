---
title: Remote agents
description: Let an agent that runs elsewhere, such as a hosted bot, use Stendar's MCP tools through your own Cloudflare Tunnel or Tailscale, and know what that trusts.
sidebar:
  order: 3
---

Use this guide when a hosted agent connects to MCP by URL. Run `stendar-mcp-http` on the machine that runs Stendar. The MCP server listens on a local port, and your tunnel gives the agent an HTTPS URL for that port. Your Stendar daemon keeps the Coinbase key, applies policy and approvals, and records actions in the audit log.

[Set up Stendar and check that the daemon is running](/getting-started/#5-check-the-daemon). If you trade on Coinbase, [connect a key for a dedicated portfolio](/guides/coinbase/#start-with-a-portfolio-for-stendar) with view and trade permissions and transfer permission off. Coinbase enforces that limit even if someone gets the agent's token.

Choose [Cloudflare Tunnel with Access](#cloudflare-tunnel-with-a-cloudflare-access-policy) if the agent cannot join your private network. Use [Tailscale Serve](#tailscale-serve) if the agent can join your tailnet. Set up the tunnel before issuing the token, so you know the hostname and authentication settings.

## How a request reaches Stendar

1. The agent's host sends an HTTPS request to `https://<hostname>/mcp` with `Authorization: Bearer <token>`.
2. Your tunnel, Cloudflare Tunnel or Tailscale Serve, carries it to `127.0.0.1:7341` on your machine.
3. `stendar-mcp-http` checks the token and any Cloudflare Access or Tailscale authentication you configure. It then calls the daemon with the credential assigned to that agent.

The agent's host holds the remote token, and with Cloudflare also a service token. Anyone who can read the host's settings for that connector can use them. Your machine holds the agent's credential and only the SHA-256 digest of the remote token.

## Give the agent a token

After you set up your tunnel, use its hostname and authentication settings to issue a credential and a token for the agent. This example uses Cloudflare Access.

Syntax:

```sh
stendar mcp remote add grok-bot --allowed-host agent.example.com --cloudflare-access TEAM/AUD --service
```

The command shows the token once and prints the server command. The flags in this example do these things:

- `--allowed-host` lets the server answer requests for your tunnel's hostname.
- `--cloudflare-access` or `--tailscale-login` adds an extra authentication check for your tunnel.
- `--service` writes a systemd user unit on Linux. Run the printed commands to start the service. If the service needs to run after logout or start at boot, run `loginctl enable-linger` once.

To change these flags later, run `stendar mcp remote add` again with the new ones, then run the printed commands to restart the server. The command issues a new credential and token, and the old token stops working.

Each server listens on `127.0.0.1:7341` unless you give `add` a `--port`. Give every further remote agent its own port, such as `--port 7342`, and point its tunnel at that port. `--service` refuses a port that another `stendar-mcp-http` service file of the same kind already uses: your own systemd user units, or the system units on a system install. A port set in a `systemctl edit` drop-in counts. It cannot see servers you started another way, or another account's user units.

The credential holds the `actions:approve-on-card` scope, but card approvals start off, so a card answer from the agent's app decides nothing. `add` prints a line that says so and the command that turns them on. Leave them off for an agent nobody watches. On [the agent's own computer](/guides/agent-computer/), the credential gets no `actions:approve-on-card` scope, so a card answer from its app decides nothing. If your policy requires approval and no standing authorization covers the proposal, it waits for your decision. Decide it in the CLI or in another place to decide, such as [Telegram](/guides/telegram-decisions/).

When a person watches the agent's app and it shows Stendar's card, turn card approvals on in the same step. This example adds an agent named `desk-agent` whose app shows the card:

Syntax:

```sh
stendar mcp remote add desk-agent --allowed-host agent.example.com --cloudflare-access TEAM/AUD --service --allow-card-approvals --card-cap 100 --card-for 8h
```

`add` prints a warning that says what a card from the agent could approve, and until when, before it turns them on. `--card-cap` and `--card-for` are optional. [Turn card approvals on or off for one agent](/guides/financial-controls/#turn-card-approvals-on-or-off-for-one-agent) shows how to change the setting later with `stendar credential card-approvals`. The change needs no new token.

When you run `add` again for the same name, it replaces and revokes every unrevoked credential that the daemon lists with that name for the same OS account. It asks the daemon for the credentials under that name and account, so the credentials of your other agents never crowd that answer out. The agent's token and credential files do not decide what it replaces. Without `--allow-card-approvals`, the new credential gets the strictest card setting among them, and `add` prints that setting. When every credential the daemon lists under the name is revoked, card approvals stay off. When `add` cannot read the credentials under the name from the daemon, card approvals stay off even with `--allow-card-approvals`, and `add` exits `3`. When it reads those credentials but cannot read their card settings, card approvals stay off without that flag, and `add` exits `3`. If `add` cannot set card approvals, it keeps the credential and the token and exits `3` or `6`. When it also could not write the token file or the service file, it still exits `6` for a lost answer. In each case it prints the command that turns them on, as [Reach Stendar from an agent that runs elsewhere](/guides/mcp/#reach-stendar-from-an-agent-that-runs-elsewhere) describes.

On a same-user install, every agent on your machine runs as your OS account, and so does the server that holds this remote agent's credential. An agent that can run shell commands could read another agent's credential file and answer cards with that agent's looser setting, such as one with no agent cap. The shared card cap applies to every card, whichever credential answers it. Set it to the most you would let any card approve, as [Cap what a card can approve](/guides/financial-controls/#cap-what-a-card-can-approve) shows.

On a [headless Linux server](/guides/headless-server/) with a system install, run the server as the agent's own account:

Syntax:

```sh
sudo stendar mcp remote add grok-bot --for-user grok --allowed-host agent.example.com --cloudflare-access TEAM/AUD --service
```

The agent account writes the credential and the token into its own home, and the credential is bound to that account. `--service` writes `/etc/systemd/system/stendar-mcp-http-grok-bot_grok.service`, which runs the server as `grok`, never as `stendar`. `add` refuses root and the `stendar` account, and an account in `sudo`, `wheel`, `adm`, `docker` or `lxd` unless you add `--accept-privileged-account`. Pass `--for-user grok` to `rotate`, `revoke` and `list` too.

[Connect an AI client](/guides/mcp/#reach-stendar-from-an-agent-that-runs-elsewhere) lists every option of `stendar mcp remote`, and the `@stendar/mcp` README in the repository lists every check the server makes.

## Cloudflare Tunnel with a Cloudflare Access policy

You need `cloudflared` on the Stendar machine and a hostname in a domain you manage through Cloudflare. Cloudflare Access checks the agent's service token before the request reaches the tunnel. Stendar checks the signed assertion Cloudflare sends and the agent's Stendar token.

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

   Check it with `cloudflared tunnel ingress validate`, and run the tunnel with `cloudflared tunnel run stendar-agent`. To keep it running, `sudo cloudflared --config "$HOME/.cloudflared/config.yml" service install` installs it as a systemd service.

3. In Cloudflare Zero Trust, go to **Access controls** > **Service credentials** > **Service Tokens** and choose **Create Service Token**. Copy the Client ID and the Client Secret. Cloudflare shows the secret only this once.

4. Add an Access application for `agent.example.com` under **Access controls** > **Applications**. Give it a policy whose action is **Service Auth** and that includes the service token. Then open the application's **Additional settings** and copy the **Application Audience (AUD) Tag**.

5. Issue the Stendar token with the AUD tag and your Cloudflare team name, the part of the team domain before `.cloudflareaccess.com`.

   Syntax:

   ```sh
   stendar mcp remote add grok-bot --allowed-host agent.example.com --cloudflare-access TEAM/AUD --service
   ```

   Run the printed commands to start the MCP server. Configure the agent's MCP client with `https://agent.example.com/mcp` and the headers below.

The agent's host sends three headers with each request: `Authorization: Bearer <remote token>`, `CF-Access-Client-Id: <client ID>` and `CF-Access-Client-Secret: <client secret>`. Cloudflare passes the signed token for the request to the server in `Cf-Access-Jwt-Assertion`, and the server checks it against your team's keys at `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`.

Cloudflare's edge ends TLS, so Cloudflare sees every request, the remote token included.

## Tailscale Serve

Use this when the Stendar machine and the agent's host can join the same Tailscale network, called a tailnet. Serve makes the port available inside the tailnet. Run this on the Stendar machine.

```sh
tailscale serve --bg 7341
```

Serve answers on your machine's tailnet name, such as `stendar-host.TAILNET_NAME.ts.net`, over HTTPS, and keeps running in the background until you turn it off. Name that host with `--allowed-host`.

Issue the Stendar token using the Tailscale login that the agent's host signs in with.

Syntax:

```sh
stendar mcp remote add grok-bot --allowed-host stendar-host.TAILNET_NAME.ts.net --tailscale-login agent@example.com --service
```

Run the printed commands to start the MCP server. Configure the agent's MCP client with `https://stendar-host.<tailnet>.ts.net/mcp` and `Authorization: Bearer <remote token>`.

Serve sets the `Tailscale-User-Login` header for traffic from your tailnet and removes any value the client sends. Tagged devices have no user login header, so `--tailscale-login` rejects requests from them. Use Serve as the only service that forwards to the local port. Programs running on the Stendar machine can connect to that port directly and set their own headers.

:::caution[Tailscale Funnel]
`tailscale funnel` puts the port on the internet, open to anyone. Funnel traffic carries no identity headers, so `--tailscale-login` refuses every request through Funnel. If you omit the flag, the Stendar token is the only credential needed. Use Serve with `--tailscale-login` or Cloudflare Tunnel with an Access policy for a separate authentication check.
:::

## Worked example: Grok Bot

Grok Bot runs on a hosted computer. This example uses Cloudflare Tunnel with Access. If you have configured Grok Bot to reach your tailnet, you can use Tailscale Serve instead. See [Grok Bot's private network setup](https://docs.grok.com/grok-bot/private-networks).

1. Set up the tunnel and the Access application, then run `stendar mcp remote add grok-bot --allowed-host agent.example.com --cloudflare-access TEAM/AUD --service` on your machine. Start the service it wrote, and keep the token it shows for step 4.
2. In Grok Bot, open **Connect apps** and choose **Add a custom connector**.
3. Enter a name, choose the type **Remote HTTPS**, and set the **Server URL** to `https://agent.example.com/mcp`.
4. Under **HTTP headers**, add `Authorization: Bearer <remote token>`, `CF-Access-Client-Id: <client ID>` and `CF-Access-Client-Secret: <client secret>`. Leave the OAuth fields empty.
5. Choose **Add plugin**.

Grok Bot shows its own approval cards, not Stendar's, so leave card approvals off for its credential. Grok Bot's **Allow once** lets the bot call a tool. It never approves a trade in Stendar. If Stendar requires your decision, review the proposal in `stendar proposals` or in another place to decide.

Grok Bot stores the headers in its connector settings. Its host therefore has access to the Stendar token and the Cloudflare service credentials.

## What a stolen token can do

Anyone who presents the remote token and passes the tunnel's authentication checks can act with that agent's credential.

- It can read, plan, propose, request, cancel and stop, as the credential's scopes allow. A trade can run automatically if your policy allows it directly or a standing authorization you granted supplies the required approval. Live trading limits still apply.
- The token gives no access to your human session or Telegram decisions. If card approvals are on for the agent credential, its holder can answer its own approval card, up to the card cap that applies. [Approve on a card in your agent's app](/guides/financial-controls/#approve-on-a-card-in-your-agents-app) explains what the card trusts.
- Coinbase enforces the API key's portfolio restriction and trade and transfer permissions.

The token lasts 30 days by default and never outlives the credential, which lasts 90 days. `stendar doctor` lists each remote token with its credential and its expiry, lists each agent's card setting, and asks you to run `stendar mcp remote rotate NAME` once a token expires within 7 days. Once the credential itself expires within 7 days, a rotated token would expire with it, so doctor asks you to run `stendar mcp remote add NAME` again, with the flags you first gave it, for a new credential and token. Give the new token to the agent's host.

## Turn the endpoint off

Each of these stops the remote agent. The first two take effect on the next request:

- **Revoke it.** `stendar mcp remote revoke NAME` deletes the token file, so the server refuses the token at once, then revokes the credential and deletes its file.
- **Replace the token.** `stendar mcp remote rotate NAME` writes a new token, and the old one stops working.
- **Stop the server.** For the unit `--service` wrote, run `systemctl --user disable --now stendar-mcp-http-NAME.service`, or `sudo systemctl disable --now stendar-mcp-http-NAME_ACCOUNT.service` on a system install. `stendar mcp remote revoke` names a service file it finds still in place.
- **Stop the tunnel.** Stop `cloudflared`, or remove the hostname's ingress rule or DNS route. For the Tailscale Serve example above, run `tailscale serve --bg 7341 off`. If you chose a different port, use the port from your setup.
- **Remove the agent's tunnel access.** Revoke its Cloudflare service token or remove its access from the application's policy. For Tailscale, run `stendar mcp remote add` with a different `--tailscale-login`, then restart the MCP server with the printed commands. This also replaces the Stendar token.
- **Stop what the agent is doing.** An [emergency stop](/guides/financial-controls/#emergency-stop-and-resume) halts the agent's actions until you lift it.

## Sources

See the providers' instructions for configuring your tunnel and agent.

- Cloudflare: [Create a locally-managed tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/create-local-tunnel/), [Configuration file](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/configuration-file/), [Run as a service on Linux](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/as-a-service/linux/), [Service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/) and [Validate JWTs](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/).
- Tailscale: [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve), [tailscale serve](https://tailscale.com/docs/reference/tailscale-cli/serve) and [tailscale funnel](https://tailscale.com/docs/reference/tailscale-cli/funnel).
- Grok Bot: [Computer and apps](https://docs.grok.com/grok-bot/computer-and-apps) and [Private networks](https://docs.grok.com/grok-bot/private-networks).
