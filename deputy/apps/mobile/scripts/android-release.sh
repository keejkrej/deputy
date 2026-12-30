#!/bin/sh
set -eu
umask 077

: "${EXPO_PUBLIC_DEPUTY_ORIGIN:?Set EXPO_PUBLIC_DEPUTY_ORIGIN to the HTTPS origin of your Deputy deployment}"
: "${ANDROID_HOME:?Set ANDROID_HOME to the Android SDK directory}"
tools="$ANDROID_HOME/build-tools/37.0.0"
signing="${DEPUTY_ANDROID_SIGNING_DIR:-$HOME/.config/deputy/android}"
test -r "$signing/deputy.p12" && test -r "$signing/deputy.pass" || {
  echo "The existing Deputy Android signing files are required." >&2
  exit 1
}
export NODE_ENV=production EXPO_NO_TELEMETRY=1
expo prebuild --platform android --no-install
(
  cd android
  ./gradlew --no-daemon --no-watch-fs --max-workers=3 -PreactNativeArchitectures=arm64-v8a \
    -Pandroid.builder.sdkDownload=false :app:assembleRelease
)

# Expo's generated Gradle project signs release builds with its development
# certificate. Replace it locally, keeping credentials out of the build.
output=android/app/build/outputs/apk/release
apk="$output/Deputy-Android.apk"
"$tools/apksigner" sign --ks "$signing/deputy.p12" --ks-key-alias deputy \
  --ks-pass "file:$signing/deputy.pass" --out "$apk" "$output/app-release.apk"
"$tools/apksigner" verify --verbose "$apk"
"$tools/zipalign" -c -P 16 4 "$apk"
echo "$apk"
