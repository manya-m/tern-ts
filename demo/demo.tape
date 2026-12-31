# Demo GIF for the README:  vhs demo/demo.tape   (run from the repo root after `npm run build`; one real run, ~$0.001)
# tern-ts fixes two real bugs in demo/project, a fresh copy of which is made in /tmp/tern-ts-demo.

Output demo/demo.gif

Set Shell "bash"
Set FontSize 15
Set Width 1150
Set Height 700
Set Padding 18
Set TypingSpeed 35ms
Set Theme "Catppuccin Mocha"

Hide
Type `export PS1='$ ' && rm -rf /tmp/tern-ts-demo && cp -R demo/project /tmp/tern-ts-demo && alias tern-ts="node $PWD/dist/cli.js" && cd /tmp/tern-ts-demo && clear`
Enter
Show

Type "python3 -m unittest -q 2>&1 | tail -1"
Sleep 400ms
Enter
Sleep 2s

Type "tern-ts --yes --max-cost 0.10"
Sleep 400ms
Enter
Sleep 2s
Type "The tests fail. Find the bugs, fix them, and run the tests."
Sleep 500ms
Enter
Wait+Screen@120s /this turn \$/
Sleep 3s
Type "/exit"
Enter
Sleep 1s

Type "python3 -m unittest -q 2>&1 | tail -1"
Sleep 400ms
Enter
Sleep 4s
