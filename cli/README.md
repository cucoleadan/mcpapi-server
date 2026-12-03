# @mcpapi/cli

[MCPAPI](https://getmcpapi.com)'s three tools from a terminal: search the APIs in your workspace in plain words, read one operation's schema, and run it. An agent with a shell (Claude Code, Codex, a CI job) can use every API you've connected without carrying any tool definitions.

```sh
npx @mcpapi/cli login                      # or: npm install -g @mcpapi/cli, then mcpapi login
mcpapi search "refund a charge"
mcpapi details stripe.PostRefunds
mcpapi run stripe.PostRefunds --args '{"charge":"ch_123"}'
```

Sign in with `mcpapi login` (opens your browser; you pick a workspace), or set `MCPAPI_KEY` to a key from the dashboard's Connected Agents page. The key wins when both are there. Full reference: https://docs.mcpapi.one/reference/cli/

No dependencies; Node 20 or later. MIT licensed.
