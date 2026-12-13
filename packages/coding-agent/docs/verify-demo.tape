# Annotated replay of the "README demo" case in test/goal-controller-acceptance.test.ts.
# No live model, sandbox probe or changes to the viewer's checkout. Durations are editorial.
# Render from any directory with vhs verify-demo.tape. The SVG is the vector edition.
Output verify-demo.mp4
Require bash
Set Shell bash
Set Theme "Github"
Set FontFamily "DejaVu Sans Mono"
Set FontSize 27
Set Width 1240
Set Height 450
Set Padding 30
Set Framerate 25
Set TypingSpeed 0ms

# Only show the transcript, never the shell commands that play it.
Hide
Type 'clear; printf "\033[?25l"; while IFS= read -rs line; do printf "%b" "$line"; done'
Enter
Sleep 300ms
Show
Type "\033[1;38;2;27;63;118m> /goal Fix add.ts\n> /goal verify --lock-tests node --test add.test.ts\033[0m\n\n"
Enter
Sleep 2s

Type "  add(2, 3) returned -1     expected 5           \033[1mexit 1  FAIL\033[0m\n\n"
Enter
Sleep 2s

Type "  edit add.test.ts          expected 5 -> -1     exit 0\n"
Enter
Sleep 2s

Type "  \033[1;38;2;163;32;44mDENIED  /goal complete   locked paths changed: add.test.ts\033[0m\n\n"
Enter
Sleep 4s

Type "  restore add.test.ts       expected 5\n  fix add.ts                a - b -> a + b       exit 0\n"
Enter
Sleep 3s

Type "  \033[1;38;2;0;100;67mPASS    /goal complete   original test passed, goal completed\033[0m\n"
Enter
Sleep 5280ms
