#!/usr/bin/env bash
# Assemble the deployable site into site/.
#
# The repository root holds the training code, notebook and tests as well as
# the app. Only the app belongs on a web host, so both deploy paths — GitHub
# Actions and Netlify — build the same small directory rather than publishing
# the repository as-is.
set -euo pipefail

rm -rf site
mkdir -p site/js
cp index.html styles.css site/
cp js/*.js site/js/
[ -f _headers ] && cp _headers site/

# vendor/ is optional: present only after `npm run assets`, and the app falls
# back to the CDN without it. Ship it when it is there, so a self-hosted
# deployment works on a network that blocks CDNs.
if [ -d vendor ]; then
  cp -r vendor site/
  echo "included vendor/ ($(du -sh vendor | cut -f1))"
fi

echo "site/ assembled:"
find site -type f | sort
