# Local AI IDE

A desktop code editor for macOS with an AI coding agent that runs on your own machine. The agent reads, explains and edits your project using a small [Ollama](https://ollama.com) model, so your code is never sent to a cloud AI service.

## Features

- **Projects from a prompt:** describe an app, a website or a game, and the agent builds it in a new folder.
- **Coding agent:** explores the project, edits files and runs commands. It checks each edit, looks for new TypeScript errors, and tries to fix the ones it caused.
- **Approval first:** every command, and every change to an existing project, waits for you to approve or reject it.
- **Editor:** file explorer, tabs, syntax highlighting, quick open (`⌘P`) and save (`⌘S`).
- **Panels:** live agent activity, problems, diffs, git status and project output.
- **Project runner:** installs dependencies and starts or stops your project.
- **Starter templates:** an empty folder, TypeScript, React, or a NestJS API with Swagger.

## Requirements

- A Mac with Apple silicon and 8 GB of memory
- [Ollama](https://ollama.com/download)
- [Node.js](https://nodejs.org) 22.12 or newer, to build the app and to run your own projects in it

The default model, `qwen2.5-coder:3b`, is a 1.9 GB download and uses about 2.4 GB of memory while running.

## Install

```bash
ollama pull qwen2.5-coder:3b
git clone https://github.com/Harshith-M-17/Local-AI-IDE.git
cd Local-AI-IDE
npm install
npm run package
```

Open the `.dmg` file in the `release` folder and drag **Local AI IDE** to Applications.

The app is not signed with an Apple developer certificate. It opens normally on the Mac that built it. On another Mac, macOS blocks the first launch; allow it in **System Settings → Privacy & Security**.

## Use

1. Make sure Ollama is running. The label at the top right should say **Ollama ready**.
2. Start something new, or continue with existing code:
   - **New project:** type what you want in the chat, for example "Make a todo app".
   - **Existing project:** choose **Open folder** (`⌘O`) or **Reopen**, then ask for a change and approve or reject what the agent proposes.

Quitting also stops any project you started from the app.

### Projects from a prompt

The app starts without a folder. Your first prompt creates one in `~/local-ai-projects`, and the agent writes the files there without asking for approval, because nothing in it can be overwritten. This usually takes one to three minutes, and longer when the Mac is low on memory.

| Say | You get | To run it |
|---|---|---|
| Anything else | A web page in HTML, CSS and JavaScript | Click **Preview** |
| "in React" | A Vite and TypeScript app | Accept the install prompt, then **Open in browser** in the Terminal panel |
| "CLI" or "Node" | A TypeScript program | Accept the install prompt |
| "Python" | `main.py` | `python3 main.py` in Terminal |
| "API" or "NestJS" | A starter API with an `items` example | Accept the install prompt; the docs are at `/api` |

Each file is checked for errors and fixed up to twice. Web pages are also opened in a hidden window, where every button is pressed once. These checks find crashes, not wrong behaviour, so try the result yourself.

With a project open, add "from scratch" or "new project" to your prompt to start a separate one.

### Getting good results

The default model is small, so short and specific requests work best:

- Good: "In `src/tools/files.ts`, throw an error when the path is empty."
- Too broad: "Improve my project."

For a new project, start small, then add one feature at a time.

### From the terminal

The agent also runs without the app, on this repository's own folder:

```bash
npm run agent -- "Explain src/ai/model.ts"
```

## Configuration

Every setting is optional. To change one, copy `.env.example` to the matching place below and restart the app.

- Installed app: `~/Library/Application Support/Local AI IDE/.env`
- Running from source: `.env` in this folder

| Variable | Default | Purpose |
|---|---|---|
| `OLLAMA_URL` | `http://localhost:11434` | Ollama address |
| `OLLAMA_MODEL` | `qwen2.5-coder:3b` | Model to use; pull it first |
| `OLLAMA_NUM_PREDICT` | `1024` | Longest reply, in tokens |
| `OLLAMA_TIMEOUT_MS` | `180000` | How long to wait for a reply, in milliseconds |

## Security

The app can edit files and run commands as your user.

- The app opens no network port. Its interface runs in a sandbox and can only call a fixed list of functions.
- File access is limited to the open project, and `node_modules` and `.git` are blocked. Projects must be inside your home folder.
- The agent can only propose commands from a short list, such as `npm`, `node`, `git` and `tsc`. Known dangerous ones, such as `sudo` and `git push`, are refused.
- **Approved commands are not sandboxed.** Read each one before you approve it.

## Development

```bash
npm start        # build and run
npm run dev      # run with hot reload for the interface
npm run package  # build the .app and .dmg into release/
```

With `npm run dev`, restart after changing anything outside `src/frontend`.

Before committing:

```bash
npm run check
npm test
```

The tests use scripted model replies, so they do not need Ollama.

```text
src/
  ai/         Agent loop, model client, tool execution, framework tips
  api/        Calls from the interface to the main process, and shared types
  backend/    Agent sessions, approvals, project runner
  electron/   Main process: window, menu, calls from the interface
  events/     Agent event types
  frontend/   React app and Monaco editor
  tools/      Files, search, code intelligence, diagnostics, diffs, terminal
```

## Troubleshooting

| Message | Fix |
|---|---|
| Ollama offline | Open the Ollama app or run `ollama serve` |
| *model* not installed | Run `ollama pull <model>` |
| Open a folder first | Choose **Open folder** in the explorer |
| Folder must be inside your home directory | Move the project into your home folder |
| `npm` or `node` not found | Install Node.js, check that `npm -v` works in Terminal, then restart the app |

## Known limitations

- Symbol search and error checking support TypeScript and JavaScript only.
- The editor cannot save into an empty file. Ask the agent to write it instead.
- Chat history is lost when you quit or switch projects.
- Only built and tested for Macs with Apple silicon.
