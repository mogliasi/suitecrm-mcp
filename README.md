# SuiteCRM 7 MCP Server (local)

A small, dependency-free [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server that lets AI assistants such as Claude query a **SuiteCRM 7** instance through its legacy **REST API v4_1**.

It runs as a single Docker container (ideal for a Portainer stack), uses only Node.js built-ins (no `npm install` at startup) and is **read-only by default**.

> **Status:** experimental. Meant for local/internal testing. Review the security notes below before exposing it to a network.

## Features

- Works with SuiteCRM 7.x via the `v4_1` REST API (username + password, no OAuth client needed)
- Two MCP transports: legacy SSE (`/sse`) and streamable HTTP (`/mcp`)
- Read-only by default; create/update tool must be enabled explicitly
- Automatic re-login when the SuiteCRM session expires
- Optional bearer-token protection for the MCP endpoint
- No third-party dependencies: the script is embedded in the stack file

## Requirements

- SuiteCRM 7.x with the REST API v4_1 reachable from the Docker host
- Docker with Compose 2.23+ (the script is embedded via the Compose `configs` `content` field; Swarm mode is not supported)
- A dedicated SuiteCRM user with limited permissions (do not use an administrator)

## Quick start (Portainer)

1. Go to **Stacks -> Add stack -> Web editor** and paste the content of `suitecrm-mcp-stack.yml`.
2. Set the environment variables listed below (at least the first three).
3. Deploy, then check `http://<docker-host>:3101/health`: it must answer `ok`.

## Environment variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `SUITECRM_URL` | yes | – | Base URL of SuiteCRM as reachable **from inside the container**, e.g. `https://crm.example.com`. The path `/service/v4_1/rest.php` is appended automatically. Do not use `localhost`/`127.0.0.1` unless SuiteCRM runs in the same container. |
| `SUITECRM_USERNAME` | yes | – | SuiteCRM user used for all requests. Use a dedicated, low-privilege account. |
| `SUITECRM_PASSWORD` | yes | – | Password of that user. It is sent to SuiteCRM as an MD5 hash, as required by the v4_1 API. |
| `SUITECRM_ALLOW_WRITES` | no | `false` | Set to `true` to enable the `suitecrm_save` tool (create/update records). Leave `false` for read-only use. |
| `MCP_AUTH_TOKEN` | no | empty | If set, clients must send `Authorization: Bearer <token>`. The `/health` endpoint stays open. |
| `TLS_REJECT_UNAUTHORIZED` | no | `1` | Passed to Node as `NODE_TLS_REJECT_UNAUTHORIZED`. Set to `0` to accept self-signed or internal-CA certificates. **Testing only**; prefer `NODE_EXTRA_CA_CERTS` (see below). |
| `PORT` | no | `3101` | Port the server listens on inside the container. |
| `SUITECRM_MAX_RESULTS` | no | `50` | Upper limit for records returned per search. Not in the stack file by default: add it under `environment` to change it. |
| `SUITECRM_TIMEOUT_MS` | no | `30000` | Timeout of each request to SuiteCRM, in milliseconds. Same note as above. |
| `NODE_EXTRA_CA_CERTS` | no | – | Path to a PEM file with your internal CA, e.g. `/certs/ca.crt`. Mount the file as a volume and use this instead of disabling TLS verification. |

## Available tools

| Tool | Description |
|---|---|
| `suitecrm_list_modules` | List the available modules |
| `suitecrm_get_module_fields` | List the fields of a module |
| `suitecrm_search` | Search a module with an optional SQL `WHERE` clause, fields, ordering and paging |
| `suitecrm_get` | Get one record by id |
| `suitecrm_count` | Count records matching an optional `WHERE` clause |
| `suitecrm_save` | Create or update a record (only when `SUITECRM_ALLOW_WRITES=true`) |

Example `query` values: `accounts.name LIKE '%Acme%'`, `contacts.last_name = 'Rossi'`.

## Connecting a client

**Claude Code**

```bash
claude mcp add --transport sse suitecrm http://<docker-host>:3101/sse
```

**Claude Desktop** (local servers are configured in `claude_desktop_config.json` through the `mcp-remote` bridge):

```json
{
  "mcpServers": {
    "suitecrm": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "http://<docker-host>:3101/sse", "--allow-http"]
    }
  }
}
```

If `MCP_AUTH_TOKEN` is set, add the header (no space after the colon in the argument, to avoid quoting issues on Windows):

```json
"args": ["-y", "mcp-remote", "http://<docker-host>:3101/sse", "--allow-http",
         "--header", "Authorization:${AUTH_HEADER}"],
"env": { "AUTH_HEADER": "Bearer <your-token>" }
```

Fully quit and restart Claude Desktop after editing the file.

## Quick test without a client

```bash
curl -s -X POST http://<docker-host>:3101/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"suitecrm_list_modules","arguments":{}}}'
```

## Troubleshooting

When the container cannot reach SuiteCRM, the tool returns `Cannot reach SuiteCRM at ... (CODE)` and the same line appears in the container logs.

| Code | Meaning | Fix |
|---|---|---|
| `ECONNREFUSED` | Port closed, or `SUITECRM_URL` points to `localhost` | Use the real IP/host of SuiteCRM |
| `ENOTFOUND` | Host name not resolvable from the container | Use an IP address, or fix DNS |
| `ETIMEDOUT` | Firewall or Docker network issue | Check routing/firewall from the Docker host |
| `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `SELF_SIGNED_CERT_IN_CHAIN` | Certificate from an internal CA | Mount the CA and set `NODE_EXTRA_CA_CERTS` (or `TLS_REJECT_UNAUTHORIZED=0` for tests) |
| `Invalid Login` | Wrong credentials | Check `SUITECRM_USERNAME` / `SUITECRM_PASSWORD` |

Other symptoms:

- **`mcp-remote` shows "Authentication required" and hangs:** the server answered 401 because `MCP_AUTH_TOKEN` is set and the client did not send it. Add the header or unset the variable.
- **"fetch failed" from the client:** the client cannot reach port 3101. Check `http://<docker-host>:3101/health` from the client machine.

## Security notes

- The `query` parameter is a raw SQL `WHERE` fragment passed to SuiteCRM, as the v4_1 API allows. Limit the SuiteCRM user's permissions and keep writes disabled unless needed.
- The v4_1 login uses an MD5 hash of the password. Treat it as equivalent to the password and do not expose port 3101 to untrusted networks.
- Prefer `NODE_EXTRA_CA_CERTS` over `TLS_REJECT_UNAUTHORIZED=0`.
- Pin the Docker image tag if you want reproducible deployments.

## Limitations

- Targets SuiteCRM 7 and the legacy v4_1 API. SuiteCRM 8 users should look at servers based on its newer APIs.
- No streaming or server-initiated messages (the streamable HTTP endpoint is stateless).
- Relationships/subpanels and attachments are not exposed yet.

## License

MIT, see the LICENSE file.
