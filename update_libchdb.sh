#!/bin/bash

# This script will download the latest libchdb release from GitHub and extract
# the libchdb.so file (on Windows, from Git Bash: libchdb.dll and chdb.lib) to
# the current directory. This script is intended to be used by the build process
# to ensure that the latest version of libchdb is used.

# Change directory to the script's directory
cd "$(dirname "$0")"

# Fail fast so a bad download never silently leaves a stale/partial libchdb.
set -e

# The engine has to export the Durable V1 ABI: chdb_backup_database_n,
# chdb_restore_database_n and the chdb_classify_query_n that reports statement
# count and target-database proof. chdb/durable's engine adapter cannot be built
# without them. v26.7.3 is the first stable release that exports them.
#
# The scalar function ABI (chdb_create_scalar_function and
# chdb_drop_scalar_function) needs v26.11.2-rc.3 or later.
#
# The pin is currently a release candidate: v26.12.1-rc.1 is the first release
# with a libchdb for Windows. chdb_version() on it returns the full
# "26.12.1-rc.1", suffix and all. Durable records that string in
# head.engine.version and raises min_reader to it on every write. A pre-release
# sorts below the release it leads to, so an object written against this RC
# stays readable by the eventual stable, but every earlier engine (26.12.0 and
# before) is refused it with engine_incompatible from then on.
#
# The direct Arrow ABI and registration ownership fixes were first validated
# against v26.11.0-rc.3; see docs/arrow-rc3-conformance.md for that scope.
#
# Keep the pin on its own line and literal: the release check greps for it when
# it proposes a bump.
CHDB_ENGINE_PIN=v26.12.1-rc.1

# CHDB_ENGINE_VERSION overrides the pin, which is how the release check runs the
# suite against an engine this repository has not adopted yet. It is a different
# thing from CHDB_LIB_VERSION below, which names the npm subpackage.
LATEST_RELEASE="${CHDB_ENGINE_VERSION:-$CHDB_ENGINE_PIN}"

# Version published for the @chdb/lib-<platform> native subpackages on npm. It
# says which engine is inside, then counts repackagings of that same engine:
#
#   engine v26.7.2        ->  26.7.2-stable.1, .2, ...
#   engine v26.7.3-rc.1   ->  26.7.3-rc.1.1, .2, ...
#
# The counter exists because npm forbids republishing a version, so an addon-only
# change needs a new number even though the engine has not moved. That used to be
# done by inventing patch releases chdb-core never made — 26.5.2 for the
# non-relocatable Linux binary (chdb-io/chdb-node#50), 26.5.3 for the Layer 3
# Arrow exports and .stream() parameter binding that landed after it
# (chdb-io/chdb-node#72) — which read as engine versions and were not.
#
# scripts/check-version-scheme.mjs derives the expected value from
# CHDB_ENGINE_PIN and fails the build if this or the main package's
# optionalDependencies disagree. They have to match exactly: the -suffix makes
# this a semver prerelease, which no range matches, and because those deps are
# optional npm would skip them without an error — the user would meet it as
# ERR_DLOPEN_FAILED instead.
#
# The publish and cleanroom workflows read CHDB_LIB_VERSION from here.
LIBCHDB_NPM_VERSION=26.12.1-rc.1.1

# Download the correct version based on the platform
LIBRARY=libchdb.so
case "$(uname -s)" in
    Linux)
        if [[ $(uname -m) == "aarch64" ]]; then
            PLATFORM="linux-aarch64-libchdb.tar.gz"
        else
            PLATFORM="linux-x86_64-libchdb.tar.gz"
        fi
        ;;
    Darwin)
        if [[ $(uname -m) == "arm64" ]]; then
            PLATFORM="macos-arm64-libchdb.tar.gz"
        else
            PLATFORM="macos-x86_64-libchdb.tar.gz"
        fi
        ;;
    MINGW*|MSYS*|CYGWIN*)
        PLATFORM="windows-x86_64-libchdb.tar.gz"
        LIBRARY=libchdb.dll
        ;;
    *)
        echo "Unsupported platform"
        exit 1
        ;;
esac

DOWNLOAD_URL="https://github.com/chdb-io/chdb-core/releases/download/$LATEST_RELEASE/$PLATFORM"

echo "Downloading $PLATFORM from $DOWNLOAD_URL"

# Download with retries + fail on HTTP errors. The tarball is 100-156 MB and,
# fetched across many parallel CI jobs, a bare curl occasionally returns a
# truncated body -> tar then fails with a confusing "chdb.h: No such file" at
# build time. Retry transient failures and stop early on a hard HTTP error.
curl --fail --location --retry 5 --retry-delay 3 --retry-all-errors \
     --connect-timeout 30 -o libchdb.tar.gz "$DOWNLOAD_URL"

# Verify the archive is intact before extracting, so a truncated download is
# caught here with a clear message instead of downstream as a missing header.
if ! tar -tzf libchdb.tar.gz >/dev/null 2>&1; then
  echo "Downloaded libchdb.tar.gz is corrupt or truncated; aborting." >&2
  exit 1
fi

# Untar the file
tar -xzf libchdb.tar.gz

# Set execute permission for the library
chmod +x "$LIBRARY"

# Clean up
rm -f libchdb.tar.gz
