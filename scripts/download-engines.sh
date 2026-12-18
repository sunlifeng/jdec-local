#!/usr/bin/env bash
# Downloads all 4 decompiler engine jars into engines/.
# Bash version of download-engines.ps1 for Docker / Linux / macOS builds.
#
# Sources:
#   Vineflower — GitHub release (prebuilt jar)
#   CFR         — GitHub release (prebuilt jar)
#   Procyon     — GitHub release, with JitPack fallback
#   Fernflower  — JetBrains IntelliJ repository (prebuilt, no build needed)
set -euo pipefail

# Resolve engines/ dir relative to this script (scripts/ -> ../engines)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENGINES_DIR="$(cd "$SCRIPT_DIR/.." && pwd)/engines"
mkdir -p "$ENGINES_DIR"

download() {
  local url="$1" out="$2" label="$3"
  if [ -f "$out" ]; then
    local size
    size=$(stat -c%s "$out" 2>/dev/null || stat -f%z "$out" 2>/dev/null || echo 0)
    if [ "$size" -gt 100000 ]; then
      echo "$label already downloaded ($size bytes), skipping"
      return 0
    fi
  fi
  echo "Downloading $label -> $out"
  if curl -L --retry 3 --connect-timeout 30 -o "$out" "$url" 2>/dev/null; then
    local size
    size=$(stat -c%s "$out" 2>/dev/null || stat -f%z "$out" 2>/dev/null || echo 0)
    if [ "$size" -gt 100000 ]; then
      echo "  $size bytes"
      return 0
    fi
  fi
  echo "  WARNING: download failed or too small"
  return 1
}

echo "Installing decompiler engines into $ENGINES_DIR"

# Vineflower 1.12.0
download \
  'https://github.com/Vineflower/vineflower/releases/download/1.12.0/vineflower-1.12.0.jar' \
  "$ENGINES_DIR/vineflower-1.12.0.jar" \
  'Vineflower 1.12.0' || true

# CFR 0.152
download \
  'https://github.com/leibnitz27/cfr/releases/download/0.152/cfr-0.152.jar' \
  "$ENGINES_DIR/cfr-0.152.jar" \
  'CFR 0.152' || true

# Procyon 0.6.0 — GitHub release primary, JitPack fallback
if ! download \
  'https://github.com/mstrobel/procyon/releases/download/v0.6.0/procyon-decompiler-0.6.0.jar' \
  "$ENGINES_DIR/procyon-decompiler-0.6.0.jar" \
  'Procyon 0.6.0'; then
  echo "GitHub failed for Procyon, trying JitPack..."
  download \
    'https://jitpack.io/com/github/mstrobel/procyon/procyon-decompiler/v0.6.0/procyon-decompiler-v0.6.0.jar' \
    "$ENGINES_DIR/procyon-decompiler-0.6.0.jar" \
    'Procyon 0.6.0 (JitPack)' || true
fi

# Fernflower (IntelliJ 2024.3 build, Java 17 compatible)
download \
  'https://jetbrains.com/intellij-repository/releases/com/jetbrains/intellij/java/java-decompiler-engine/243.28141.41/java-decompiler-engine-243.28141.41.jar' \
  "$ENGINES_DIR/fernflower.jar" \
  'Fernflower (IntelliJ 243.28141.41)' || true

echo ""
echo "Engines installed in $ENGINES_DIR :"
ls -lh "$ENGINES_DIR"/*.jar 2>/dev/null | awk '{print "  " $NF " " $5}' || echo "  (no jars found)"
