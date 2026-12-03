#!/usr/bin/env bash
# Fails when any tracked or staged file holds U+FFFD (a sign of a broken encoding round trip) or a
# personal string. The personal pattern is written so that this file does not match itself.
set -euo pipefail

replacement_char=$'\xef\xbf\xbd'
if git grep --cached -n -I -F -e "$replacement_char" -- . ; then
  echo 'check-banned-strings: U+FFFD found in the lines above.' >&2
  exit 1
fi
if git grep --cached -n -I -i -E -e 'sea[n]r' -- . ; then
  echo 'check-banned-strings: a personal string was found in the lines above.' >&2
  exit 1
fi
