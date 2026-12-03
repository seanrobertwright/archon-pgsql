#!/bin/sh
# Installs the archon-pgsql skill for Claude Code, Codex and pi by symlinking skills/archon-pgsql
# into each of their skills folders that exists. Run it again after moving this checkout.
set -eu

repo=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
source_dir="$repo/skills/archon-pgsql"
linked=0

for skills_dir in "$HOME/.claude/skills" "$HOME/.agents/skills" "$HOME/.pi/agent/skills"; do
  [ -d "$skills_dir" ] || continue
  target="$skills_dir/archon-pgsql"
  if [ -L "$target" ]; then
    if [ "$(readlink "$target")" = "$source_dir" ]; then
      echo "already installed: $target"
      linked=$((linked + 1))
      continue
    fi
    rm "$target"
  elif [ -e "$target" ]; then
    echo "skipped: $target exists and is not a symlink; move it aside to install here" >&2
    continue
  fi
  ln -s "$source_dir" "$target"
  echo "installed: $target -> $source_dir"
  linked=$((linked + 1))
done

if [ "$linked" -eq 0 ]; then
  echo 'No skills folder found. Create one of ~/.claude/skills, ~/.agents/skills or ~/.pi/agent/skills, or copy the folder by hand (see README.md).' >&2
  exit 1
fi
