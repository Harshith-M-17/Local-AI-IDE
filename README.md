# Local AI IDE

A code editor with an AI coding agent that runs on your own machine. The agent reads, explains and edits your project using a small [Ollama](https://ollama.com) model, so your code is never sent to a cloud AI service.

## Features

- **Coding agent:** explores the project, edits files and runs commands. It checks each edit, looks for new TypeScript errors, and tries to fix the ones it caused.
- **Approval first:** every file change and command the agent proposes waits for you to approve or reject it.
- **Editor:** file explorer, tabs, syntax highlighting, quick open (`⌘P` / `Ctrl+P`) and save (`⌘S` / `Ctrl+S`).
- **Panels:** live agent activity, problems, diffs, git status and project output.
- **Project runner:** installs dependencies and starts or stops your project.
- **Starter templates:** an empty folder, TypeScript, or a NestJS API with Swagger.

## Requirements

- [Node.js](https://nodejs.org) 22.12 or newer
- [Ollama](https://ollama.com/download)
- 8 GB of memory. The default model, `qwen2.5-coder:3b`, is a 1.9 GB download and uses about 2.4 GB while running.

Tested on macOS with Apple silicon.

## Setup

```bash
git clone https://github.com/Harshith-M-17/Local-AI-IDE.git
cd Local-AI-IDE
npm install
ollama pull qwen2.5-coder:3b
```

## Run

Make sure Ollama is running, then:

```bash
npm start
```

Open <http://127.0.0.1:3000>. The label at the top right should say **Ollama ready**.

The IDE starts in its own folder. Click **⌂** in the explorer to open your project, or **＋** to create a new one. Press `Ctrl+C` in the terminal to stop the IDE and any project it started.

### Getting good results

The default model is small, so short and specific requests work best:

- Good: "In `src/tools/files.ts`, throw an error when the path is empty."
- Too broad: "Improve my project."

### From the terminal

The agent also runs without the editor, on the IDE's own folder:

```bash
npm run agent -- "Explain src/ai/model.ts"
```

## Configuration

Every setting is optional. To change one, copy `.env.example` to `.env` and restart.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Port the IDE runs on |
| `OLLAMA_URL` | `http://localhost:11434` | Ollama address |
| `OLLAMA_MODEL` | `qwen2.5-coder:3b` | Model to use; pull it first |
| `OLLAMA_NUM_PREDICT` | `1024` | Longest reply, in tokens |
| `OLLAMA_TIMEOUT_MS` | `180000` | How long to wait for a reply, in milliseconds |

## Security

The IDE can edit files and run commands as your user, so keep it on your own machine.

- The server listens on `127.0.0.1` only and refuses requests from other websites. It has no login, so do not expose it through a proxy or tunnel.
- File access is limited to the open project, and `node_modules` and `.git` are blocked. Projects must be inside your home folder.
- The agent can only propose commands from a short list, such as `npm`, `node`, `git` and `tsc`. Known dangerous ones, such as `sudo` and `git push`, are refused.
- **Approved commands are not sandboxed.** Read each one before you approve it.

## Development

Run these in two terminals, then open <http://127.0.0.1:5180>:

```bash
npm run backend
npm run dev
```

Before committing:

```bash
npm run check
npm test
```

The tests use scripted model replies, so they do not need Ollama.

```text
src/
  ai/         Agent loop, model client, tool execution, framework tips
  api/        API client and types used by the frontend
  backend/    HTTP server, request checks, agent sessions, project runner
  events/     Agent event types
  frontend/   React app and Monaco editor
  tools/      Files, search, code intelligence, diagnostics, diffs, terminal
```

## Troubleshooting

| Message | Fix |
|---|---|
| Ollama offline | Open the Ollama app or run `ollama serve` |
| *model* not installed | Run `ollama pull <model>` |
| Port 3000 is already in use | Set another `PORT` in `.env` |
| Backend offline | Restart with `npm start` and check the terminal for errors |
| Origin not allowed | Open the IDE at the address shown above, not through another host or port |

## Known limitations

- Symbol search and error checking support TypeScript and JavaScript only.
- The editor cannot save into an empty file, or save a file after clearing it.
- Chat history is lost when you reload the page or switch projects.
- The interface fonts load from Google Fonts. Offline, the IDE uses system fonts instead.
