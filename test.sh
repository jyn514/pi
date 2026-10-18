#!/usr/bin/env bash
set -euo pipefail

usage() {
	printf 'Usage: %s [-- <command> <args...>]\n' "$0"
	printf 'With no arguments, run npm test. Commands run from the caller working directory.\n'
}

if [[ $# -eq 0 ]]; then
	set -- npm test
elif [[ $# -eq 1 && ( "$1" == --help || "$1" == -h ) ]]; then
	usage
	exit 0
elif [[ "$1" == -- && $# -gt 1 && -n "$2" ]]; then
	shift
else
	printf 'Expected no arguments or -- followed by a command.\n' >&2
	usage >&2
	exit 2
fi

# Isolate user resources, credentials, temporary files, and tool configuration.
temp_parent="${TMPDIR:-/tmp}"
temp_parent="${temp_parent%/}"
test_root="$(mktemp -d "$temp_parent/pi-test.XXXXXX")"
git_askpass="$(type -P false)"
readonly temp_parent test_root git_askpass

mkdir -p "$test_root/home/.config" "$test_root/tmp" "$test_root/cache/npm"
# Default Linux credentials use Secret Service. Keep all tests off the real user bus.
script_dir="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
mkdir -p "$test_root/bin" "$test_root/keychain"
cp "$script_dir/packages/coding-agent/test/fixtures/keychain/secret-tool.mjs" "$test_root/bin/secret-tool"
chmod 700 "$test_root/bin/secret-tool"
# Mark the generated root so cleanup can verify ownership before deleting it.
touch "$test_root/.pi-test-owned" "$test_root/npm-userconfig" "$test_root/npm-globalconfig"

# Only remove the marked directory created above, never an unverified path.
cleanup() {
	local status=$?
	trap - EXIT

	case "$test_root" in
		"$temp_parent"/pi-test.*)
			if [[ -d "$test_root" && ! -L "$test_root" && -f "$test_root/.pi-test-owned" ]]; then
				rm -rf -- "$test_root"
			else
				printf "Refusing to remove unverified test directory: %s\n" "$test_root" >&2
				[[ $status -ne 0 ]] || status=1
			fi
			;;
		*)
			printf "Refusing to remove unexpected test directory: %s\n" "$test_root" >&2
			[[ $status -ne 0 ]] || status=1
			;;
	esac

	exit "$status"
}
trap cleanup EXIT

# Start from an empty environment and allow only required platform and test settings.
test_env=(
	"PATH=$test_root/bin:$PATH"
	"TEST_KEYCHAIN_DIRECTORY=$test_root/keychain"
	"PWD=$PWD"
	"HOME=$test_root/home"
	"USERPROFILE=$test_root/home"
	"TMPDIR=$test_root/tmp"
	"TMP=$test_root/tmp"
	"TEMP=$test_root/tmp"
	"XDG_CONFIG_HOME=$test_root/home/.config"
	"XDG_CACHE_HOME=$test_root/cache"
	"LANG=C"
	"LC_ALL=C"
	"TZ=UTC"
	"GIT_CONFIG_NOSYSTEM=1"
	"GIT_CONFIG_GLOBAL=/dev/null"
	"GIT_TERMINAL_PROMPT=0"
	"GIT_ASKPASS=$git_askpass"
	"GIT_EDITOR=true"
	"GIT_SEQUENCE_EDITOR=true"
	"NPM_CONFIG_USERCONFIG=$test_root/npm-userconfig"
	"NPM_CONFIG_GLOBALCONFIG=$test_root/npm-globalconfig"
	"NPM_CONFIG_CACHE=$test_root/cache/npm"
	"PI_NO_LOCAL_LLM=1"
	"AWS_EC2_METADATA_DISABLED=true"
)

# Preserve platform launch settings, including the sandbox ripgrep wrapper's backend.
for name in SystemRoot SYSTEMROOT WINDIR COMSPEC PATHEXT RG_REAL; do
	value="${!name-}"
	[[ -z "$value" ]] || test_env+=("$name=$value")
done

# Trust extra certificates of proxies that inspect HTTPS (corporate proxies, sandboxes).
# Network tests fail with self-signed certificate errors without it.
value="${NODE_EXTRA_CA_CERTS-}"
[[ -z "$value" ]] || test_env+=("NODE_EXTRA_CA_CERTS=$value")

# The pi-env tests build their daemon with cargo, whose toolchains live under the real home.
test_env+=("RUSTUP_HOME=${RUSTUP_HOME:-$HOME/.rustup}" "CARGO_HOME=${CARGO_HOME:-$HOME/.cargo}")

# Preserve CI detection only for runner behavior and test reporting.
for name in CI GITHUB_ACTIONS; do
	value="${!name-}"
	[[ -z "$value" ]] || test_env+=("$name=$value")
done

# Arguments replace the command run in the isolated environment (CI runs one suite: scripts/test-suite.sh <suite>).
[[ $# -gt 0 ]] || set -- npm test
echo "Running tests without API keys in isolated home: $test_root/home"
env -i "${test_env[@]}" "$@"
