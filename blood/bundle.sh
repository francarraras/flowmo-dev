#!/bin/sh
# Builds "Flowmo 2.app" on an Apple Silicon Mac: ./bundle.sh [OUTPUT_DIR]
# Signed for this Mac only (ad hoc); it is not notarized.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=${1:-"$here/dist"}
app="$out/Flowmo 2.app"
icons="$here/../Apps/Assets.xcassets/AppIcon.appiconset"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cd "$here"
blood build flowmo.main.main --release -o "$work/flowmo"

mkdir "$work/icon.iconset"
for pair in 16:16x16 32:16x16@2x 32:32x32 64:32x32@2x 128:128x128 256:128x128@2x 256:256x256 512:256x256@2x 512:512x512 1024:512x512@2x; do
    cp "$icons/icon-${pair%%:*}.png" "$work/icon.iconset/icon_${pair#*:}.png"
done
iconutil -c icns "$work/icon.iconset" -o "$work/Flowmo.icns"

rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$work/flowmo" "$app/Contents/MacOS/Flowmo2"
cp "$work/Flowmo.icns" "$app/Contents/Resources/Flowmo.icns"
cp "$here/Info.plist" "$app/Contents/Info.plist"
cp "$here/../LICENSE" "$app/Contents/Resources/LICENSE.txt"
cp "$here/BLOOD-LICENSE.txt" "$app/Contents/Resources/BLOOD-LICENSE.txt"
plutil -lint "$app/Contents/Info.plist"
codesign --force --sign - "$app"
codesign --verify --strict "$app"
echo "$app"
