# agentmemory-cli

Persistent memory for AI coding agents — save, search, and recall context across sessions from the command line.

Re-implemented from [rohitg00/agentmemory](https://github.com/rohitg00/agentmemory) as a standalone headless CLI. Zero external dependencies. SQLite-backed.

## Installation

### From GitHub Releases (recommended)

```bash
curl -LO https://github.com/javimosch/agentmemory-cli/releases/latest/download/agentmemory-cli-linux-amd64
chmod +x agentmemory-cli-linux-amd64
sudo mv agentmemory-cli-linux-amd64 /usr/local/bin/agentmemory-cli
```

### Build from source

```bash
git clone https://github.com/javimosch/agentmemory-cli.git
cd agentmemory-cli
bun build --compile index.ts --outfile bin/agentmemory-cli
sudo mv bin/agentmemory-cli /usr/local/bin/
```

## Usage

```bash
# Save a memory
agentmemory-cli save "JWT auth uses jose middleware in src/middleware/auth.ts" --project myapp --tags auth,jwt

# Save with named flags
agentmemory-cli save --text "Rate limiting uses @upstash/ratelimit" --project myapp --tags infra

# Search memories
agentmemory-cli search "database optimization"
agentmemory-cli search --query "auth middleware" --project myapp

# List recent memories
agentmemory-cli list
agentmemory-cli list --project myapp --limit 5

# Forget a memory
agentmemory-cli forget <memory-id>

# Show stats
agentmemory-cli profile

# Seed demo data
agentmemory-cli demo

# Import from JSONL
agentmemory-cli import sessions.jsonl

# JSON output for scripting
agentmemory-cli search "query" --json
```

## Features

- **Save** — Store text memories with project and tag metadata
- **Search** — Full-text search (FTS5) with LIKE fallback
- **List** — Browse memories with project filtering
- **Forget** — Delete memories by ID
- **Stats** — Memory count, project breakdown, top tags
- **Import** — Import from JSONL files
- **JSON output** — `--json` flag for programmatic use
- **Zero dependencies** — Standalone compiled binary
- **SQLite-backed** — Data stored in `~/.agentmemory/memory.db`

## Data Storage

All data is stored in `~/.agentmemory/memory.db`. To reset:

```bash
rm -f ~/.agentmemory/memory.db
```

## License

MIT — Copyright (c) 2025 Javier Leandro Arancibia
