#!/bin/sh
# Imports every workflow JSON in /workflows into n8n's database, then publishes (activates) the
# ids listed in PUBLISH_IDS. Run it while the n8n service is stopped, or restart n8n afterwards,
# so the running instance registers the webhooks.
set -eu
n8n import:workflow --separate --input=/workflows
for id in ${PUBLISH_IDS:-}; do
  n8n publish:workflow --id="$id"
done
