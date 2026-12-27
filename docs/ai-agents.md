---
description: Point your coding agent to the documentation inside the package, which always matches the version that you have installed.
---

# Use Mongodash with a coding agent

A coding agent knows Mongodash only from its training data, which can be old or empty. The package contains the whole documentation as Markdown, in the version that you have installed. Your agent only has to know that it is there.

## Tell your agent where to look

Add this to the `AGENTS.md`, `CLAUDE.md` or rules file of your project:

```md
## mongodash
See how this project calls `init()` first. Then, before you write mongodash code,
read `node_modules/mongodash/docs/AGENTS.md` and the page it names for your task.
These docs match the installed version; your training data may describe 2.x.
```

The file `AGENTS.md` is in the package from 3.0.1 on. For 3.0.0, name the online list `https://vaclavobornik.github.io/mongodash/llms.txt` instead. The file is short. It says which page belongs to which task, lists the ten rules that prevent the usual mistakes, and names what 3.0 changed.

## Read the documentation online

Every page of this site is also available as plain Markdown: add `.md` to its address, or `index.md` if it ends with a slash, for example [guarantees.md](https://vaclavobornik.github.io/mongodash/guarantees.md). The file [llms.txt](https://vaclavobornik.github.io/mongodash/llms.txt) lists all pages with one sentence about each. At the top of each page there is a link to its Markdown, which you can paste into a chat.

These pages describe the newest version. For an older one, use the files in the package.

## Give your agent the state of your tasks

The dashboard has an HTTP API that lists tasks with their errors and runs them again. Its OpenAPI document is in the package, `node_modules/mongodash/dist/openapi.json`, so an agent can use it to find out why a task has failed. The API allows the same actions as the dashboard, so [protect it](./dashboard.md#protect-it), and decide whether your agent may retry tasks or only read.
