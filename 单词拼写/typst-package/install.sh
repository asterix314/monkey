#!/usr/bin/env bash
# Install spelling-worksheet as a Typst local package.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
src="$here/local/spelling-worksheet/0.2.0"
case "$(uname -s)" in
  Darwin) base="$HOME/Library/Application Support/typst/packages/local" ;;
  *)      base="${XDG_DATA_HOME:-$HOME/.local/share}/typst/packages/local" ;;
esac
dest="$base/spelling-worksheet/0.2.0"
mkdir -p "$dest"
cp -R "$src/." "$dest/"
echo "installed: $dest"
echo 'use: #import "@local/spelling-worksheet:0.1.0": spelling-worksheet'
