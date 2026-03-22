# Agent Stuff

Extensions for the [Pi](https://buildwithpi.ai/) coding agent.
Inspired by [mitsuhiko's agent-stuff](https://github.com/mitsuhiko/agent-stuff).

## Install

```bash
pi install git:git@github.com:Julian/agent-stuff
```

## Extensions

Custom extensions are in [`pi-extensions`](pi-extensions):

* [`todos.ts`](pi-extensions/todos.ts) — Git-backed todo manager.
  Stores todos as independent git refs under `refs/todos/<id>`, keeping them out of the working tree and commit history.
  Includes a TUI (`/todos`) and a `todo` tool for the agent.
  Todos can be synced across clones via `git push/fetch`.
