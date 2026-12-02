---
"@knightcodeai/cli": patch
---

Fixed long or multi-line bash commands running only partly under Git Bash on Windows, with exit code 0. The command is now passed in `KNIGHTCODE_BASH_COMMAND`. Extensions that start the shell from `getShellConfig()` must set that variable (`SHELL_COMMAND_ENV_VAR`) when `commandTransport` is `"env"`.
