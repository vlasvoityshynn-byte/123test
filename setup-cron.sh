#!/usr/bin/env bash
# Installs a cron job that runs the aggregator every 30 minutes.
# Usage: bash setup-cron.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_BIN="$(command -v node)"
LOG_FILE="$SCRIPT_DIR/aggregator.log"
CRON_ENTRY="*/30 * * * * cd \"$SCRIPT_DIR\" && \"$NODE_BIN\" aggregator.js >> \"$LOG_FILE\" 2>&1"

# Check .env exists
if [ ! -f "$SCRIPT_DIR/.env" ]; then
  echo "ERROR: .env not found. Copy .env.example to .env and set ANTHROPIC_API_KEY."
  exit 1
fi

# Add to crontab if not already present
( crontab -l 2>/dev/null | grep -v "aggregator.js"; echo "$CRON_ENTRY" ) | crontab -

echo "Cron job installed. Runs every 30 minutes."
echo "Logs: $LOG_FILE"
echo ""
echo "To remove: crontab -e  (delete the aggregator.js line)"
echo "To run now: node $SCRIPT_DIR/aggregator.js"
