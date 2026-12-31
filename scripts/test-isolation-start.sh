operation=launch
if [ "${1-}" = "--self-check" ]; then operation=self-check; fi
if [ "${1-}" = "--check-collector-isolation" ]; then operation=collector-isolation; fi

fail() {
  printf 'test isolation: %s failed (%s)\n' "$operation" "$1" >&2
  exit 1
}

if [ "$operation" = collector-isolation ] && [ "$#" -ne 1 ]; then fail arguments; fi

if [ -f /opt/homebrew/bin/node ] && [ -x /opt/homebrew/bin/node ]; then
  node_path=/opt/homebrew/bin/node
elif [ -f /usr/local/bin/node ] && [ -x /usr/local/bin/node ]; then
  node_path=/usr/local/bin/node
else
  fail preflight-node
fi

case "${TZ-}" in
  UTC|Asia/Shanghai) timezone=$TZ ;;
  *) fail preflight-timezone ;;
esac

case "$0" in
  */*) script_dir=${0%/*} ;;
  *) fail preflight-path ;;
esac
script_dir=$({ CDPATH= cd -P "$script_dir" && pwd -P; } 2>/dev/null) || fail preflight-directory
launcher="$script_dir/test-isolation-launcher.mjs"
[ -f "$launcher" ] && [ -r "$launcher" ] && [ ! -L "$launcher" ] || fail preflight-launcher
[ -f /usr/bin/env ] && [ -x /usr/bin/env ] || fail preflight-env

{
  if output=$(/usr/bin/env -i "TZ=$timezone" "__CF_USER_TEXT_ENCODING=0x0:0:0" \
    "$node_path" "$launcher" "$@" && printf '.'); then
    printf '%s' "${output%.}"
    exit $?
  fi
} 2>/dev/null

case "$output" in
  preparation|runtime|launcher-env|launcher-extra-env|launcher-platform-encoding-missing|\
  launcher-platform-encoding-mismatch|launcher-timezone|layout|arguments|tools|workspace|\
  controls|aliases|profile|policy|spawn|worker|worker-preflight|worker-encoding-missing|\
  worker-encoding-mismatch|descendant|descendant-preflight|descendant-encoding-missing|\
  descendant-encoding-mismatch|collector-receipt|receipt|cleanup) fail "$output" ;;
  *) fail preflight-launcher ;;
esac
