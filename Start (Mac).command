#!/bin/bash
# Double-click to start the recorder on a Mac (or run it on Linux).
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$PATH"
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1
if ! command -v node >/dev/null 2>&1; then
  echo "The recorder needs Node.js. Install the current LTS version from https://nodejs.org/en/download"
  echo "then double-click Start again."
  (command -v open >/dev/null && open "https://nodejs.org/en/download") || (command -v xdg-open >/dev/null && xdg-open "https://nodejs.org/en/download")
else
  node launch.mjs
fi
echo
read -r -p "The recorder has stopped. Press Enter to close this window. "
