# Chat Demo Cloud

[中文部署指南](README.zh-CN.md) · [安全评审和上线验收](deploy/SECURITY.zh-CN.md) · [ZIP format](src/services/chat/history/README.md)

A private, invitation-only fork of [DeepSeek Chat Demo](https://github.com/deepseek-ai/chat-demo). The web app supports streaming replies, branching conversations, search, attachments, speech, and chat history import and export. The browser uses a same-origin login session. Running the site requires both backend services.

- **app** serves the frontend, authenticates manually created accounts, and stores each account's chats and original attachments in SQLite. It calls the gateway with one shared private credential.
- **gateway** holds the provider key and a digest of the private credential. It allows four operations, limits concurrent calls and requests, and reserves an estimated cost in a separate SQLite ledger before forwarding a request.

## Deploy on a single host

Install Docker Engine with Compose, Bash, OpenSSL, and Caddy. Point a domain at the host. Run these commands in the project directory.

```sh
cp -n .env.example .env
bash deploy/keys.sh
```

Enter the official DeepSeek key at the hidden prompt. Keep the generated `secrets/` directory private. Set `APP_ORIGIN` in `.env` to the exact public HTTPS origin without a trailing slash. Review the shared quotas before starting the services.

```sh
docker compose config --quiet
COMPOSE_PARALLEL_LIMIT=1 docker compose build
docker compose up -d
docker compose exec -T app node build/cloud/app/user.js create alice
```

Give the initial password to the account holder privately. Configure the host's Caddy service using [the example site block](deploy/Caddyfile) and your domain. The app binds to the host's loopback port 3000. The entry bridge uses `172.30.73.0/24` by default. Change `ENTRY_NETWORK_PREFIX` if that range overlaps your networks. The app trusts forwarded addresses only from this bridge's gateway. Keep gateway port 3001 unpublished. Run one replica of each service. On small machines, consider building the images elsewhere and transferring them to the host.

See the [deployment guide in Chinese](README.zh-CN.md) for account management, key rotation, backups, and recovery. Use `bash deploy/backup.sh` to snapshot both databases. Encrypt snapshots and keep copies off the host, separate from the keys.

## Privacy and cost

The administrator can read stored data. DeepSeek processes submitted content, including selected files and speech. Deleting a chat does not immediately remove provider copies or backups. ZIP import replaces that account's history. ZIP exports include original images when available and omit original non-image files. Export from the original static app first to migrate browser-only history.

The default site-wide budgets are CNY 5 per day and CNY 50 per month, using Beijing time. These estimates can differ from the [provider's bill](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) due to tools, files, interrupted calls, and price changes. Image reservations use up to 1,024 tokens per image. For documents without a readable PDF page count, `DOCUMENT_FALLBACK_PAGES` defaults to 100. Inspect a single day with `docker compose exec -T gateway node build/cloud/gateway/status.js YYYY-MM-DD`. The report separates reserved and estimated costs. Use provider-side controls for a firm financial limit. Both containers share a host and trust its administrators.

## Development

Use Node.js 24.15+ and pnpm 10.34.10. Tests run against a simulated provider without credentials.

```sh
pnpm install --frozen-lockfile
pnpm type
pnpm lint
pnpm test
pnpm build
```

For local use with the real provider, initialize secrets as above. Run each server in its own terminal.

```sh
GATEWAY_KEY_HASH_FILE=secrets/gateway_key_hash DEEPSEEK_API_KEY_FILE=secrets/official_key pnpm gateway
```

```sh
pnpm user create alice
GATEWAY_KEY_FILE=secrets/gateway_key pnpm start
```

Open http://localhost:3000. The browser build in `dist/` depends on the app's API.

## License

[MIT](LICENSE). Preserve the included license when distributing the application. Third-party dependencies retain their own licenses.
