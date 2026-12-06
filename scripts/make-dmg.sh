#!/bin/sh
# Builds dist/Agent PokePets.dmg: the app plus an Applications shortcut to drag it onto.
set -e
cd "$(dirname "$0")/.."
APP="dist/Agent PokePets-darwin-arm64/Agent PokePets.app"
STAGE="dist/dmg"
rm -rf "$STAGE" "dist/Agent PokePets.dmg"
mkdir -p "$STAGE"
cp -R "$APP" "$STAGE/"
ln -s /Applications "$STAGE/Applications"
hdiutil create -volname "Agent PokePets" -srcfolder "$STAGE" -ov -format UDZO "dist/Agent PokePets.dmg" >/dev/null
rm -rf "$STAGE"
echo "Wrote dist/Agent PokePets.dmg ($(du -h "dist/Agent PokePets.dmg" | cut -f1))"
