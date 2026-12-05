#!/usr/bin/env bash
# Install spelling-worksheet as a Typst local package.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
version="0.3.0"
src="$here/local/spelling-worksheet/$version"
case "$(uname -s)" in
  Darwin) base="$HOME/Library/Application Support/typst/packages/local" ;;
  *)      base="${XDG_DATA_HOME:-$HOME/.local/share}/typst/packages/local" ;;
esac
dest="$base/spelling-worksheet/$version"
mkdir -p "$dest"
cp -R "$src/." "$dest/"
echo "installed: $dest"
echo "use: #import \"@local/spelling-worksheet:$version\": spellsheet, default, sepia, sky"
