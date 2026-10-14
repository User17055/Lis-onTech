#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR=/opt/lisontech-simplesvet
STAMP="$(date +%Y%m%d-%H%M%S)"
ENV_FILE="$ROOT_DIR/secure/config.env"

cp -a "$ENV_FILE" "$ENV_FILE.bak-$STAMP-grooming"
install -m 0644 /tmp/simplesvet-grooming-os.js "$ROOT_DIR/rpa/simplesvet-grooming-os.js"
install -m 0755 /tmp/simplesvet_grooming.sh "$ROOT_DIR/scripts/simplesvet_grooming.sh"
install -m 0755 /tmp/install_simplesvet_cron.sh "$ROOT_DIR/scripts/install_simplesvet_cron.sh"
mkdir -p "$ROOT_DIR/storage/grooming-os" "$ROOT_DIR/logs"
chmod 700 "$ROOT_DIR/storage/grooming-os"

apt-get install -y -qq fonts-comic-neue
cd "$ROOT_DIR/rpa"
npm install --save-exact pdf-lib@1.17.1 @pdf-lib/fontkit@1.1.1 pdfjs-dist@6.4.299 --omit=dev

while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" ]] && continue
    key="${line%%=*}"
    if grep -q "^${key}=" "$ENV_FILE"; then
        sed -i "s|^${key}=.*|${line}|" "$ENV_FILE"
    else
        printf '%s\n' "$line" >> "$ENV_FILE"
    fi
done < /tmp/grooming.env.example
chmod 600 "$ENV_FILE"

"$ROOT_DIR/scripts/install_simplesvet_cron.sh"

echo "GROOMING_VPS_INSTALLED"
