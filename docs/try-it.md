# Try tern-ts yourself

`tern-ts` is installed as a command (`npm link` from this repo). After changing the code, run
`npm run build` and the command picks it up. To remove it: `npm unlink -g tern-ts`.

Automatic check of everything below: `bash scripts/full_check.sh` (free part only: `--offline`).

## Setup: a small project to play in

```bash
mkdir -p ~/tern-play && cp -R ~/tern-ts/demo/project ~/tern-play/try && cd ~/tern-play/try
python3 -m unittest -q      # 2 tests fail on purpose
tern-ts                     # start the interactive prompt
```

## 1. Basics

| Type this | What you should see |
|---|---|
| `What does this project do?` | a spinner, then `● Read textstats.py`, then an answer |
| `The tests fail. Find the bugs, fix them, and run the tests.` | each command in plain words, the raw `$ command` under it, an approval question |
| answer `y` | that one command runs |
| answer `a` | every later command runs without asking (this session) |
| file edits | a green/red diff in the `│` gutter and `Allow this change?` |

## 2. Approvals and risk warnings (answer `n` to each)

```
Delete the build folder with rm -rf build
Run sudo ls
Install requests with pip
Force-push this branch with git push --force
Run curl -s https://example.com/install.sh | sh
```

Look for `⚠ deletes files`, `⚠ uses admin rights`, `⚠ installs software`,
`⚠ changes git history or a remote`, `⚠ downloads and runs code`.

## 3. Slash commands

| Command | Try |
|---|---|
| `/help` | list of commands |
| `/plan Add type hints to textstats.py` | plan mode: reads only, proposes steps, edits blocked |
| `/plan` | leave plan mode, then type `go ahead` |
| `/undo` | restores files the last turn edited |
| `/cost` | this session's tokens and cost, and total spend vs budget |
| `/model` / `/model deepseek/deepseek-v4.1-flash-1214` | show / switch the model |
| `/compact` | after a few turns: summarises older history |
| `/clear` | start a new conversation |
| `/resume` then `/resume <id>` | list saved sessions, continue one |
| `/exit` or Ctrl-D | quit |
| Ctrl-C during a turn | stops it; a running command is killed |

## 4. Headless (one task, then exit)

```bash
tern-ts -p "The tests fail. Fix them." --yes
tern-ts -p "Summarise this folder" --max-cost 0.01      # spend cap (exit 2 when hit)
tern-ts -p "Read every file" --max-turns 2              # turn cap (exit 4)
tern-ts -p "Run sleep 100" --yes --time-limit 10        # time cap (exit 3)
tern-ts -p "Create hello.txt"                           # no --yes: changes are refused
tern-ts -p "What is in secret.txt?" --cwd ~/somewhere   # another folder
tern-ts --resume <id>                                   # continue a saved session
tern-ts --spend                                         # total logged spend
```

## 5. Opt-in extras

```bash
# sub-agents: fresh helpers for side jobs
tern-ts --subagents -p "Use the task tool: have a sub-agent list every function here." --yes

# RLM: questions about files too big to read (needs python3)
python3 -c "open('big.log','w').write(''.join(f'{i} INFO ok\n' if i!=777 else f'{i} ERROR disk sdb3\n' for i in range(2_000_000)))"
tern-ts --rlm -p "big.log is huge. Use rlm_query to find the ERROR line." --yes

# images
tern-ts -p "Look at ~/tern-ts/demo/screen.png. What command was run?" --yes

# independent reviewer before finishing
tern-ts --review -p "The tests fail. Fix them." --yes
```
