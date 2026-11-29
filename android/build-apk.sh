#!/usr/bin/env bash
# Build with an installed Android SDK/JDK or Debian/Ubuntu packages extracted
# below BTSMAPA_TOOLS_ROOT. The optional MAPLIBRE_ASSET_DIR supplies verified
# maplibre-gl.js, maplibre-gl.css and LICENSE.txt for offline builds.
set -euo pipefail

project=$(cd -- "$(dirname -- "$0")" && pwd)
output=${1:-"$project/build/btsmapa-android.apk"}
if [[ $# -gt 1 || $output = --help ]]; then
    cat <<'HELP'
Usage: build-apk.sh [output.apk]
Set ANDROID_HOME and JAVA_HOME for a standard SDK, or BTSMAPA_TOOLS_ROOT for
an extracted Ubuntu OpenJDK 17 and AOSP toolchain. Set BTSMAPA_SIGN_DIR to a
private directory outside the source tree to hold the local test signing key.
Keep that key for updates. MAPLIBRE_ASSET_DIR optionally enables offline builds.
HELP
    exit 0
fi

workspace=$(mktemp -d)
trap 'rm -rf -- "$workspace"' EXIT
classes="$workspace/classes"
mkdir -p -- "$classes" "$(dirname -- "$output")"
umask 077

if [[ -n ${BTSMAPA_TOOLS_ROOT:-} ]]; then
    # Package paths are relative to the extraction root; no system install is needed.
    toolroot=$BTSMAPA_TOOLS_ROOT
    jvms=("$toolroot"/usr/lib/jvm/java-17-openjdk-*)
    jvm=${BTSMAPA_JDK:-${jvms[0]}}
    buildtools="$toolroot/usr/lib/android-sdk/build-tools/debian"
    android_jar="$toolroot/usr/share/java/com.android.android-23.jar"
    framework="$toolroot/usr/share/android-framework-res/framework-res.apk"
    multiarch=$(dpkg-architecture -qDEB_HOST_MULTIARCH)
    libs="usr/lib/$multiarch"
    export LD_LIBRARY_PATH="$toolroot/$libs/android:$toolroot/$libs:$toolroot/usr/lib:/$libs/android${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
    dex=("$jvm/bin/java" -cp "$toolroot/usr/share/java/com.android.dx.jar" com.android.dx.command.Main --dex)
    signer=("$jvm/bin/java" -cp "$toolroot/usr/share/java/apksigner.jar:$toolroot/usr/share/java/apksig.jar" com.android.apksigner.ApkSignerTool)
else
    sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:?Set ANDROID_HOME or BTSMAPA_TOOLS_ROOT}}
    jvm=${JAVA_HOME:?Set JAVA_HOME to the JDK installation}
    buildtools=$(find "$sdk/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -1)
    android_jar=$(find "$sdk/platforms" -name android.jar | sort -V | tail -1)
    framework=$android_jar
    dex=("$buildtools/d8" --min-api 23 --lib "$android_jar")
    signer=("$buildtools/apksigner")
fi

python3 "$project/package-assets.py" "$workspace/assets"
mapfile -d '' -t sources < <(find "$project/src" -type f -name '*.java' -print0 | sort -z)
if [[ ! -f $project/AndroidManifest.xml || ${#sources[@]} -eq 0 ]]; then
    echo 'Missing application sources or AndroidManifest.xml.' >&2
    exit 1
fi
"$jvm/bin/javac" -source 7 -target 7 -Xlint:-options -encoding UTF-8 -bootclasspath "$android_jar" -d "$classes" "${sources[@]}"
"$jvm/bin/jar" cf "$workspace/classes.jar" -C "$classes" .
if [[ -n ${BTSMAPA_TOOLS_ROOT:-} ]]; then
    "${dex[@]}" --min-sdk-version=23 --output="$workspace/classes.dex" "$workspace/classes.jar"
else
    "${dex[@]}" --output "$workspace" "$workspace/classes.jar"
fi
"$buildtools/aapt2" link -o "$workspace/unpacked.apk" --manifest "$project/AndroidManifest.xml" \
    -I "$framework" -A "$workspace/assets"
python3 - "$workspace" <<'PY'
from pathlib import Path
import sys, zipfile
base = Path(sys.argv[1])
with zipfile.ZipFile(base / "unpacked.apk", "a", compression=zipfile.ZIP_DEFLATED) as apk:
    apk.write(base / "classes.dex", "classes.dex")
PY
"$buildtools/zipalign" -f 4 "$workspace/unpacked.apk" "$workspace/aligned.apk"

# The signing identity is user-owned and never part of the APK sources.
private_data=${XDG_DATA_HOME:-${HOME:?}/.local/share}
sign_dir=${BTSMAPA_SIGN_DIR:-"$private_data/btsmapa/android-signing"}
case "$(realpath -m "$sign_dir")/" in
    "$(dirname -- "$project")/"*) echo 'Use a signing directory outside the project.' >&2; exit 1;;
esac
mkdir -p -m 700 -- "$sign_dir"
if [[ ! -O $sign_dir || -L $sign_dir || $(stat -c '%a' -- "$sign_dir") != 700 ]]; then
    echo 'Signing directory must be owned by this user and have mode 0700.' >&2
    exit 1
fi
exec 9>"$sign_dir/build.lock"
flock 9
keystore="$sign_dir/test.p12"
passfile="$sign_dir/test.pass"
if [[ ! -e $keystore && ! -e $passfile ]]; then
    keytmp=$(mktemp -d "$sign_dir/.sign-XXXXXX")
    if ! (openssl rand -hex 32 > "$keytmp/pass" &&
        "$jvm/bin/keytool" -genkeypair -alias btsmapa-test -storetype PKCS12 -keystore "$keytmp/key.p12" \
            -keyalg RSA -keysize 3072 -sigalg SHA256withRSA -validity 7300 -dname "CN=BTSmapa Android Test" \
            -storepass:file "$keytmp/pass" -keypass:file "$keytmp/pass"); then
        rm -rf -- "$keytmp"
        exit 1
    fi
    mv -- "$keytmp/key.p12" "$keystore"
    mv -- "$keytmp/pass" "$passfile"
    rmdir -- "$keytmp"
fi
if [[ ! -f $keystore || ! -f $passfile || -L $keystore || -L $passfile ]]; then
    echo 'Incomplete signing identity. Restore the original test keystore and its password file.' >&2
    exit 1
fi
"${signer[@]}" sign --ks "$keystore" --ks-key-alias btsmapa-test --ks-pass "file:$passfile" \
    --v4-signing-enabled false --out "$workspace/signed.apk" "$workspace/aligned.apk"
"${signer[@]}" verify --verbose --print-certs "$workspace/signed.apk"
"$buildtools/zipalign" -c 4 "$workspace/signed.apk"
"$buildtools/aapt" dump badging "$workspace/signed.apk" | sed -n -e '/^package:/p' -e '/^sdkVersion:/p' -e '/^targetSdkVersion:/p' -e '/^launchable-activity:/p'
install -m 0644 -- "$workspace/signed.apk" "$output"
sha256sum -- "$output"
