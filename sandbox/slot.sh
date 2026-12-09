#!/usr/bin/env bash
set -euo pipefail

home=${NANOEVAL_HOME:-$HOME/.nanoeval}
rt=$home/rt
krun=$rt/krun
net=$rt/nanoeval-net
cache=${NANOEVAL_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/nanoeval}
disks=$cache/disks
self=$(readlink -f "$0")
agent_home=/var/lib/nanoeval-agent
tools=/var/cache/nanoeval-verifier
trusted='seen=" "; for path in /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt /etc/ssl/cert.pem; do [ -f "$path" ] || continue; real=$(readlink -f "$path") || exit 1; case $seen in *" $real "*) continue ;; esac; seen="$seen$real "; [ -z "$(tail -c 1 "$real")" ] || printf "\\n" >>"$real" || exit 1; cat /opt/nanoeval/ca.pem >>"$real" || exit 1; done'
trust='CARGO_HTTP_CAINFO CURL_CA_BUNDLE GIT_SSL_CAINFO NODE_EXTRA_CA_CERTS PIP_CERT REQUESTS_CA_BUNDLE SSL_CERT_FILE'
cgroups=/sys/fs/cgroup
boot=/proc/sys/kernel/random/boot_id
capabilities=-all,+audit_write,+chown,+dac_override,+fowner,+fsetid,+kill,+net_bind_service,+net_raw,+setfcap,+setgid,+setpcap,+setuid,+sys_chroot
masked='acpi kcore keys latency_stats sched_debug scsi timer_list timer_stats'
guarded='bus fs irq sys sysrq-trigger'
subnet=10.213
links=4096
oserr=71
vmm_mib=256
side=''
PATH=$PATH:/usr/sbin:/sbin
umask 022

die() {
  printf 'nanoeval-slot: %s\n' "$*" >&2
  exit 2
}

valid() {
  [[ $1 =~ ^[a-z0-9][a-z0-9_-]{0,47}$ ]] || die "invalid slot name: $1"
}

fault() {
  local code=$?
  if [ "$code" != 0 ] && [ "$side" = machine ]; then exit "$oserr"; fi
}

spawn() {
  local status=$1 log=$2
  shift 2
  printf 'running\n' >"$status"
  setsid nohup bash -c 'status=$1; shift; "$@"; code=$?; printf "exit:%s\n" "$code" >"$status.tmp"; mv "$status.tmp" "$status"' bash "$status" "$@" >"$log" 2>&1 </dev/null &
  printf '%s\n' "$!" >"$status.pid"
}

reap() {
  local file
  for file in "$1"/*.status.pid; do
    [ -f "$file" ] || continue
    [ "$(state "${file%.pid}")" = running ] || continue
    pkill -KILL -s "$(cat "$file")" 2>/dev/null || true
  done
}

state() {
  if [ -f "$1" ]; then tr -d '\n' <"$1"; else printf 'none'; fi
}

has() {
  command -v "$1" >/dev/null 2>&1
}

key() {
  printf '%s' "$1" | sha256sum | cut -c1-24
}

launcher() {
  if [ -x "$rt/ld.so" ]; then
    printf '%s\n' "$1/ld.so" --library-path "$1/lib" "$1/nanocode"
  else
    printf '%s\n' "$1/nanocode"
  fi
}

vm() {
  local dir=$1
  shift
  (cd "$dir" && exec "$krun/nanoeval-krun" "$@")
}

place() {
  cp -L "$1" "$2.$$"
  mv "$2.$$" "$2"
}

format() {
  truncate -s "$2M" "$1"
  PATH=$PATH:/usr/sbin:/sbin mke2fs -q -t ext4 -O '^has_journal' -E root_owner=0:0 "$1"
}

guest_options() {
  local dir=$1 name
  printf '%s\n' --socket vm.sock --cwd "$(cat "$dir/workdir")" --user "$(cat "$dir/user")" --env-file "$dir/cpus.env" --env-file "$dir/image.env"
  if [ -f "$rt/trust" ]; then
    for name in $trust; do printf '%s\n' --env "$name=/opt/nanoeval/ca.pem"; done
  fi
  if [ -n "${NANOEVAL_SLOT_ENV:-}" ]; then printf '%s\n' --env-file "$NANOEVAL_SLOT_ENV"; fi
  if [ -f "$dir/env" ]; then printf '%s\n' --env-file "$dir/env"; fi
}

env_options() {
  local file line
  for file; do
    [ -f "$file" ] || continue
    while IFS= read -r line || [ -n "$line" ]; do
      if [ -n "$line" ]; then printf '%s\n' "$line"; fi
    done <"$file"
  done
}

guest_copy() {
  local dir=$1 name=$2
  shift 2
  rm -rf "$dir/io/$name"
  cp -R "$dir/task/$name" "$dir/io/$name"
  vm "$dir" exec "$@" --user 0 -- sh -c 'rm -rf "$1"' sh "/$name"
  vm "$dir" copy-in --socket vm.sock "$name" "/$name"
  rm -rf "$dir/io/$name"
}

empty() {
  while [ -d "$1" ]; do
    printf '1\n' 2>/dev/null >"$1/cgroup.kill" || true
    rmdir "$1" 2>/dev/null || sleep 0.01
  done
}

stop_process() {
  local dir=$1 pid
  pid=$(cat "$dir/$2" 2>/dev/null) || return 0
  [ "$(readlink "/proc/$pid/cwd" 2>/dev/null)" = "$(readlink -f "$dir")" ] || return 0
  kill -KILL "$pid" 2>/dev/null || true
  tail --pid="$pid" -f /dev/null -s 0.01
}

wait_dead() {
  local pid=$1 i stat
  for ((i = 0; i < 100; i++)); do
    [ -d "/proc/$pid" ] || return 0
    stat=$(awk '{ sub(/.*\) /, ""); print $1 }' "/proc/$pid/stat" 2>/dev/null) || return 0
    [ "$stat" = Z ] && return 0
    sleep 0.01
  done
}

stop_group() {
  local dir=$1 pid real
  pid=$(cat "$dir/$2" 2>/dev/null) || return 0
  [[ $pid =~ ^[0-9]+$ ]] || return 0
  real=$(readlink -f "$dir" 2>/dev/null) || return 0
  [ "$(readlink "/proc/$pid/cwd" 2>/dev/null)" = "$real" ] || return 0
  kill -KILL -- -"$pid" "$pid" 2>/dev/null || true
  pkill -KILL -s "$pid" 2>/dev/null || true
  wait_dead "$pid"
}

stop_home_processes() {
  local real=$1 keep=' ' p=$BASHPID ppid cwd
  local -a pids=()
  while [[ $p =~ ^[0-9]+$ ]] && [ "$p" -gt 1 ]; do
    keep="$keep$p "
    ppid=$(awk '{ sub(/.*\) /, ""); print $2 }' "/proc/$p/stat" 2>/dev/null) || break
    [ -n "$ppid" ] && [ "$ppid" != "$p" ] || break
    p=$ppid
  done
  for p in /proc/[0-9]*; do
    p=${p#/proc/}
    case $keep in *" $p "*) continue ;; esac
    cwd=$(readlink "/proc/$p/cwd" 2>/dev/null) || continue
    case $cwd in
      "$real" | "$real"/*)
        kill -KILL "$p" 2>/dev/null || true
        pids+=("$p")
        ;;
    esac
  done
  for p in "${pids[@]}"; do
    wait_dead "$p"
  done
}

unmount_home() {
  local real=$1 mount
  while IFS= read -r mount; do
    [ -n "$mount" ] || continue
    umount -l "$mount" 2>/dev/null || true
  done < <(awk -v home="$real/" 'index($2, home) == 1 { print $2 }' /proc/mounts 2>/dev/null | sort -r)
}

forwards() {
  local forward
  for forward in ${NANOEVAL_SLOT_FORWARD:-}; do
    [[ $forward =~ ^127(\.[0-9]{1,3}){3}:[0-9]{1,5}$ ]] || die "NANOEVAL_SLOT_FORWARD lists loopback ADDRESS:PORT pairs: $forward"
    printf '%s\n' "$forward"
  done
}

hosts() {
  [ -n "${NANOEVAL_SLOT_FORWARD:-}" ] || return 0
  forwards | awk 'NR == FNR { sub(/:[0-9]+$/, ""); kept[$0]; kept["::ffff:" $0]; next } { sub(/#.*/, "") } NF > 1 && ($1 in kept) { address = $1; $1 = ""; sub(/^ /, ""); print address "	" $0 }' - /etc/hosts
}

reach() {
  local dir=$1 phase=$2 state=up
  [ -f "$dir/forwards" ] || return 0
  printf '%s\n' "$phase" >"$dir/phase"
  if grep -qx "$phase" "$dir/offline" 2>/dev/null; then
    state=down
    rm -f "$dir/net/open"
    : >"$dir/allow.tmp"
  else
    : >"$dir/net/open"
    cp "$dir/forwards" "$dir/allow.tmp"
  fi
  mv "$dir/allow.tmp" "$dir/allow"
  if [ -s "$dir/link" ]; then ip link set "$(cat "$dir/link")" "$state"; fi
}

relay() {
  local dir=$1
  mkdir -p "$dir/net"
  forwards >"$dir/forwards"
  reach "$dir" agent
  (cd "$dir" && exec "$net" detach relay.log host net/relay.sock allow) >"$dir/relay.pid"
}

session() {
  local dir=$1 url=$2
  [ "$(cat "$dir/network" 2>/dev/null)" = private ] || return 0
  case $url in
    wss://*)
      if grep -qx agent "$dir/offline" 2>/dev/null; then die "a slot whose agent has no network reaches its session only at ws://127.x.x.x:PORT: $url"; fi
      ;;
    *)
      [[ $url =~ ^ws://(127(\.[0-9]{1,3}){3}:[0-9]{1,5})(/|$) ]] || die "a private slot reaches its session over wss:// or at ws://127.x.x.x:PORT: $url"
      printf '%s\n' "${BASH_REMATCH[1]}"
      ;;
  esac
}

endpoint() {
  local dir=$1 url=$2
  [ "$(cat "$dir/network" 2>/dev/null)" = private ] || return 0
  case $url in
    https://*)
      if grep -qx agent "$dir/offline" 2>/dev/null; then die "a slot whose agent has no network reaches its model endpoint only at http://127.x.x.x:PORT: $url"; fi
      ;;
    *)
      [[ $url =~ ^http://(127(\.[0-9]{1,3}){3}:[0-9]{1,5})(/|$) ]] || die "a private slot reaches its model endpoint over https:// or at http://127.x.x.x:PORT: $url"
      printf '%s\n' "${BASH_REMATCH[1]}"
      ;;
  esac
}

cmd_probe() {
  local cpus memory kvm=false microvm=false userns=false bwrap=false ca_bundle=false slot_env=false slot_forward=false cgroup=false ns=false
  cpus=$(getconf _NPROCESSORS_ONLN)
  if [ -r /proc/meminfo ]; then memory=$(awk '/MemTotal/ {print int($2 / 1024)}' /proc/meminfo); else memory=$(( $(sysctl -n hw.memsize) / 1024 / 1024 )); fi
  if [ -c /dev/kvm ] && [ -r /dev/kvm ] && [ -w /dev/kvm ]; then kvm=true; fi
  if [ "$kvm" = true ] && [ -x "$krun/nanoeval-krun" ] && "$krun/nanoeval-krun" check >/dev/null 2>&1; then microvm=true; fi
  if has unshare && unshare -U true >/dev/null 2>&1; then userns=true; fi
  if has bwrap; then bwrap=true; fi
  if [ -s "$home/limits" ]; then cgroup=true; fi
  if (namespaces) >/dev/null 2>&1; then ns=true; fi
  if [ -f "$rt/trust" ]; then ca_bundle=true; fi
  if [ -n "${NANOEVAL_SLOT_ENV:-}" ]; then slot_env=true; fi
  if [ -n "${NANOEVAL_SLOT_FORWARD:-}" ]; then slot_forward=true; fi
  printf '{"arch":"%s","backend":"%s","bwrap":%s,"ca_bundle":%s,"cgroup":%s,"cpus":%s,"fork":true,"fork_live":true,"kernel":"%s","krun":%s,"kvm":%s,"memory_mb":%s,"network":"%s","ns":%s,"slot_env":%s,"slot_forward":%s,"userns":%s}\n' \
    "$(uname -m)" "$(cat "$home/backend" 2>/dev/null || printf none)" "$bwrap" "$ca_bundle" "$cgroup" "$cpus" "$(uname -r)" "$microvm" "$kvm" "$memory" "$(cat "$home/network" 2>/dev/null || printf none)" "$ns" "$slot_env" "$slot_forward" "$userns"
}

asked() {
  cat "$boot"
  sha256sum "$self" | cut -d' ' -f1
  printf '%s\n' "$*" "NANOEVAL_CA_BUNDLE=${NANOEVAL_CA_BUNDLE:-}" "NANOEVAL_KRUN=${NANOEVAL_KRUN:-}" "NANOEVAL_KRUN_SOURCE=${NANOEVAL_KRUN_SOURCE:-}" "NANOEVAL_NANOCODE=${NANOEVAL_NANOCODE:-}" "NANOEVAL_SLOT_FORWARD=${NANOEVAL_SLOT_FORWARD:-}"
}

cmd_setup() {
  mkdir -p "$home/slots"
  case $(state "$home/setup.status") in
    running) return 0 ;;
    exit:0) [ "$(cat "$home/setup.for" 2>/dev/null)" != "$(asked "$@")" ] || return 0 ;;
  esac
  spawn "$home/setup.status" "$home/setup.log" bash "$self" _setup "$@"
}

built() {
  local package=$1 target=${2:-}
  if [ -n "${NANOEVAL_KRUN:-}" ]; then
    printf '%s\n' "$NANOEVAL_KRUN/$package"
  elif [ -n "${NANOEVAL_KRUN_SOURCE:-}" ]; then
    has cargo || PATH=$HOME/.cargo/bin:$PATH
    has cargo || die "$package is built with cargo, which is not installed"
    (cd "$NANOEVAL_KRUN_SOURCE" && flock . cargo build --release --locked -p "$package" ${target:+--target "$target"}) >&2
    printf '%s\n' "${CARGO_TARGET_DIR:-$NANOEVAL_KRUN_SOURCE/target}/${target:+$target/}release/$package"
  else
    die "$package comes from NANOEVAL_KRUN, a directory with the built binaries, or from NANOEVAL_KRUN_SOURCE, the krun workspace"
  fi
}

setup_krun() {
  [ -c /dev/kvm ] && [ -r /dev/kvm ] && [ -w /dev/kvm ] || die 'the krun backend needs read and write access to /dev/kvm'
  launcher_files
  awk '$1 == "nameserver"' /etc/resolv.conf >"$krun/resolv.conf"
  [ -s "$krun/resolv.conf" ] || die 'the krun backend found no nameserver in /etc/resolv.conf'
  if awk '$2 ~ /^127\./ || $2 == "::1" { loopback = 1 } END { exit !loopback }' "$krun/resolv.conf"; then
    printf 'options use-vc\n' >>"$krun/resolv.conf"
  fi
  "$krun/nanoeval-krun" check >/dev/null
}

namespaces() {
  local tool
  [ "$(id -u)" = 0 ] || die 'the ns backend needs root'
  grep -qw overlay /proc/filesystems || die 'the ns backend needs overlayfs in the kernel'
  for tool in chroot losetup mke2fs mount mountpoint pgrep setpriv unshare; do
    has "$tool" || die "the ns backend needs $tool"
  done
  env --default-signal true 2>/dev/null || die 'the ns backend needs env --default-signal, of coreutils 8.31 or later'
}

launcher_files() {
  local guest host
  host=$(built nanoeval-krun)
  guest=$(built nanoeval-krun-guest "$(uname -m)-unknown-linux-musl")
  mkdir -p "$krun/boot/dev" "$krun/boot/mnt" "$krun/boot/proc" "$krun/boot/sys" "$disks"
  cp "$host" "$krun/nanoeval-krun.$$"
  mv "$krun/nanoeval-krun.$$" "$krun/nanoeval-krun"
  cp "$guest" "$krun/nanoeval-krun-guest.$$"
  mv "$krun/nanoeval-krun-guest.$$" "$krun/boot/nanoeval-krun-guest"
}

firewall() {
  nft -f - <<EOF
table ip nanoeval
delete table ip nanoeval
table ip nanoeval {
  chain compose {
  }
  chain forward {
    type filter hook forward priority filter; policy accept;
    jump compose
    iifname "nev*" oifname "nev*" drop
    iifname "nev*" oifname != "nev*" accept
    oifname "nev*" ct state established,related accept
  }
  chain input {
    type filter hook input priority filter; policy accept;
    iifname "nev*" drop
    meta l4proto tcp ct state invalid drop
  }
  chain postrouting {
    type nat hook postrouting priority srcnat; policy accept;
    ip saddr $subnet.0.0/16 oifname != "nev*" masquerade
  }
}
EOF
}

compose_firewall_add() {
  local link=$1
  nft -f - 2>/dev/null <<EOF || true
add rule ip nanoeval compose iifname "$link" oifname "$link" accept comment "$link"
EOF
}

compose_firewall_del() {
  local link=$1 handle
  while IFS= read -r handle; do
    [ -n "$handle" ] && nft delete rule ip nanoeval compose handle "$handle" 2>/dev/null || true
  done < <(nft -a list chain ip nanoeval compose 2>/dev/null | awk -v c="\"$link\"" '$0 ~ ("comment " c " # handle ") { print $NF }')
}

setup_ns() {
  local network=$1 tool
  namespaces
  launcher_files
  if [ "$network" = private ]; then
    for tool in ip nft; do
      has "$tool" || die "the private network of ns slots needs $tool"
    done
    awk '$1 == "nameserver" && $2 !~ /^127\./ && $2 != "::1"' /etc/resolv.conf >"$krun/resolv.conf"
    [ -s "$krun/resolv.conf" ] || die 'the private network of ns slots needs a nameserver that is not on the loopback of the machine'
    printf '1\n' >/proc/sys/net/ipv4/ip_forward
    if ! nft list chain ip nanoeval forward 2>/dev/null | grep -q 'jump compose'; then firewall; fi
  else
    awk '$1 == "nameserver"' /etc/resolv.conf >"$krun/resolv.conf"
    [ -s "$krun/resolv.conf" ] || die 'the ns backend found no nameserver in /etc/resolv.conf'
  fi
  rm -f "$home/limits"
  if [ -e "$(dirname "$self")/no-limits" ]; then
    printf 'nanoeval-slot: no-limits beside slot.sh, so ns slots run without CPU and memory limits\n' >&2
    return 0
  fi
  if grep -qw memory "$cgroups/cgroup.controllers" 2>/dev/null; then
    mkdir -p "$cgroups/nanoeval"
    if printf '+cpu +memory\n' >"$cgroups/cgroup.subtree_control" && printf '+cpu +memory\n' >"$cgroups/nanoeval/cgroup.subtree_control"; then
      printf '%s\n' "$cgroups/nanoeval" >"$home/limits"
    fi
  fi
  if [ ! -s "$home/limits" ]; then printf 'nanoeval-slot: no cgroup v2 memory controller here, so ns slots run without CPU and memory limits\n' >&2; fi
}

setup_scope() {
  rm -f "$home/scope"
  if has systemd-run && systemd-run --user --scope --quiet --collect -p MemoryMax=infinity -- true >/dev/null 2>&1; then
    printf 'systemd\n' >"$home/scope"
  else
    printf 'nanoeval-slot: no systemd user manager answers here, so each microVM runs in the control group of the runner, where a kill for memory can end the runner with it\n' >&2
  fi
}

setup_private() {
  local backend=$1 helper
  forwards >/dev/null
  helper=$(built nanoeval-net "$(uname -m)-unknown-linux-musl")
  mkdir -p "$rt/net"
  place "$helper" "$net"
  if [ "$backend" = krun ]; then
    has passt || die 'the private network of krun slots needs passt, which is not installed'
  fi
}

cmd__setup() {
  local release=$1 sum=$2 backend=${3:-krun} network=${4:-host} dir id target tmp
  case $backend-$network in
    dir-host | krun-host | krun-private | ns-host | ns-private) ;;
    *) die "the $backend backend has no $network network" ;;
  esac
  id=$(cat "$boot")
  if [ -f "$home/setup.for" ] && [ "$(head -n 1 "$home/setup.for")" != "$id" ]; then
    for dir in "$home"/slots/*/; do
      [ -d "$dir" ] || continue
      rm -rf "${dir%/}"
      printf 'nanoeval-slot: removed %s, a slot of an earlier boot of this machine\n' "${dir%/}" >&2
    done
  fi
  mkdir -p "$rt/lib"
  if [ -n "${NANOEVAL_NANOCODE:-}" ]; then
    place "$NANOEVAL_NANOCODE" "$rt/nanocode"
    rm -f "$rt/nanocode.sha256"
  elif [ ! -x "$rt/nanocode" ] || [ "$(cat "$rt/nanocode.sha256" 2>/dev/null)" != "$sum" ]; then
    case $(uname -m) in
      x86_64) target=x86_64-unknown-linux-gnu ;;
      aarch64 | arm64) target=aarch64-unknown-linux-gnu ;;
      *) die "nanocode has no build for $(uname -m)" ;;
    esac
    tmp=$(mktemp -d)
    curl -fsSL "$release/nanocode-$target.gz" -o "$tmp/nanocode.gz"
    [ "$(sha256sum "$tmp/nanocode.gz" | cut -d' ' -f1)" = "$sum" ] || die "checksum mismatch for nanocode-$target.gz"
    gunzip -c "$tmp/nanocode.gz" >"$rt/nanocode.$$"
    mv "$rt/nanocode.$$" "$rt/nanocode"
    printf '%s\n' "$sum" >"$rt/nanocode.sha256"
    rm -rf "$tmp"
  fi
  chmod +x "$rt/nanocode"
  local interpreter library bundle
  interpreter=$(ldd "$rt/nanocode" | awk '$1 ~ /^\/.*ld-linux/ {print $1}')
  if [ -n "$interpreter" ]; then
    place "$interpreter" "$rt/ld.so"
    ldd "$rt/nanocode" | awk '$2 == "=>" && $3 ~ /^\// {print $3}' | while read -r library; do
      place "$library" "$rt/lib/${library##*/}"
    done
  fi
  if [ -n "${NANOEVAL_CA_BUNDLE:-}" ]; then
    [ -f "$NANOEVAL_CA_BUNDLE" ] || die "NANOEVAL_CA_BUNDLE is not a file: $NANOEVAL_CA_BUNDLE"
    place "$NANOEVAL_CA_BUNDLE" "$rt/ca.pem"
    : >"$rt/trust"
  else
    rm -f "$rt/trust"
    for bundle in /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt /etc/ssl/cert.pem; do
      if [ -f "$bundle" ]; then
        place "$bundle" "$rt/ca.pem"
        break
      fi
    done
  fi
  mapfile -t run < <(launcher "$rt")
  "${run[@]}" --version
  mkdir -p "$krun"
  hosts >"$krun/hosts"
  if [ "$backend" = krun ]; then
    setup_krun
    setup_scope
  fi
  if [ "$backend" = ns ]; then setup_ns "$network"; fi
  if [ "$network" = private ]; then setup_private "$backend"; fi
  printf '%s\n' "$backend" >"$home/backend"
  printf '%s\n' "$network" >"$home/network"
  asked "$@" >"$home/setup.for.$$"
  mv "$home/setup.for.$$" "$home/setup.for"
}

cmd_agents() {
  local kind=$1 version=$2 entry=$3 format=$4
  shift 4
  [[ $kind =~ ^[a-z][a-z0-9-]*$ ]] || die "invalid agent: $kind"
  local target=$rt/agents/$kind store=$cache/agents/$kind-$version machine variable override libc sum url tmp
  mkdir -p "$cache/agents" "$rt/agents"
  exec 9>"$cache/agents/$kind.lock"
  flock 9
  variable=NANOEVAL_AGENT_$(printf '%s' "$kind" | tr 'a-z-' 'A-Z_')
  override=${!variable:-}
  if [ "$(cat "$target/version" 2>/dev/null)" = "$version ${override:-release}" ]; then return 0; fi
  rm -rf "$target.new"
  mkdir -p "$target.new"
  if [ -n "$override" ]; then
    [ -f "$override" ] || die "$variable is not a file: $override"
    mkdir -p "$(dirname "$target.new/any/$entry")"
    cp "$override" "$target.new/any/$entry"
    chmod 755 "$target.new/any/$entry"
  else
    machine=$(uname -m)
    if [ "$machine" = arm64 ]; then machine=aarch64; fi
    while [ $# -ge 4 ]; do
      if [ "$1" = "$machine" ]; then
        libc=$2 sum=$3 url=$4
        if [ ! -f "$store/$libc/.complete" ]; then
          tmp=$(mktemp -d "$cache/agents/fetch.XXXXXX")
          curl -fsSL "$url" -o "$tmp/download"
          [ "$(sha256sum "$tmp/download" | cut -d' ' -f1)" = "$sum" ] || die "checksum mismatch for $url"
          mkdir -p "$tmp/out"
          case $format in
            file)
              mkdir -p "$(dirname "$tmp/out/$entry")"
              mv "$tmp/download" "$tmp/out/$entry"
              chmod 755 "$tmp/out/$entry"
              ;;
            tar.gz) tar -xzf "$tmp/download" -C "$tmp/out" ;;
            *) die "unknown release format: $format" ;;
          esac
          [ -x "$tmp/out/$entry" ] || die "the release of $kind has no $entry"
          : >"$tmp/out/.complete"
          rm -rf "${store:?}/$libc"
          mkdir -p "$store"
          mv "$tmp/out" "$store/$libc"
          rm -rf "$tmp"
        fi
        if ! cp -al "$store/$libc" "$target.new/$libc" 2>/dev/null; then
          rm -rf "${target:?}.new/$libc"
          cp -a "$store/$libc" "$target.new/$libc"
        fi
      fi
      shift 4
    done
    [ -n "$(ls -A "$target.new")" ] || die "$kind has no build for $machine"
  fi
  printf '%s\n' "$version ${override:-release}" >"$target.new/version"
  rm -rf "$target"
  mv "$target.new" "$target"
}

cmd_up() {
  local slot=$1
  valid "$slot"
  local dir=$home/slots/$slot
  case $(state "$dir/up.status") in
    running | exit:0) return 0 ;;
  esac
  side=machine
  trap fault EXIT
  spawn "$dir/up.status" "$dir/up.log" bash "$self" _up "$@"
}

disk_referenced() {
  local hash=${1##*/} parent root dir file
  [[ $hash =~ ^[0-9a-f]{64}$ ]] || return 1
  parent=$(dirname "$home")
  for root in "$home" "$parent"/*; do
    [ -d "$root/slots" ] || continue
    for dir in "$root"/slots/*/; do
      [ -d "$dir" ] || continue
      for file in "$dir/disk" "$dir/up.args" "$dir/separate/up" "$dir"/compose/*.disk; do
        [ -f "$file" ] || continue
        if grep -Fq -- "$hash" "$file" 2>/dev/null; then return 0; fi
      done
    done
  done
  return 1
}

drop_disk() {
  local base=$1
  [ -f "$base.ext4" ] || return 0
  if disk_referenced "$base"; then return 1; fi
  flock -xn "$base.use" bash "$self" _drop "$base"
}

cmd__drop() {
  local base=$1
  if disk_referenced "$base"; then exit 1; fi
  if [ -d "$base.mnt" ]; then
    if mountpoint -q "$base.mnt"; then umount "$base.mnt"; fi
    rmdir "$base.mnt"
  fi
  rm -f "$base.ext4" "$base.env" "$base.user" "$base.workdir"
}

cmd_drop() {
  local base=$1
  [ "${base%/*}" = "$disks" ] || die "drop removes a disk of the cache, $disks: $base"
  drop_disk "$base" || true
}

cmd_fork() {
  local slot=$1 branch=$2 when=${3:-start}
  valid "$slot"
  valid "$branch"
  local dir=$home/slots/$slot to=$home/slots/$branch
  [ "$(state "$dir/up.status")" = exit:0 ] || die "slot $slot is not up"
  case $when in
    start) [ "$(state "$dir/hand.status")" = none ] || die "slot $slot forks before its hand starts" ;;
    live) [ "$(state "$dir/hand.status")" = running ] || die "slot $slot forks live only while its hand runs" ;;
    *) die "a fork is at start or live, not $when" ;;
  esac
  case $(state "$to/up.status") in
    running | exit:0) return 0 ;;
  esac
  side=machine
  trap fault EXIT
  mkdir -p "$to"
  spawn "$to/up.status" "$to/up.log" bash "$self" _fork "$slot" "$branch" "$when"
}

cmd__fork() {
  local slot=$1 branch=$2 when=$3
  local dir=$home/slots/$slot to=$home/slots/$branch archive name args=()
  side=machine
  trap fault EXIT
  mapfile -t args <"$dir/up.args"
  for archive in "$dir"/*.tar; do
    [ -f "$archive" ] || continue
    cp "$archive" "$to/"
  done
  for name in env mcp.json offline solution.env verifier.cache verifier.env; do
    if [ -f "$dir/$name" ]; then cp "$dir/$name" "$to/$name"; fi
  done
  if [ -d "$dir/separate" ]; then cp -R "$dir/separate" "$to/separate"; fi
  if [ -d "$dir/compose" ]; then cp -R "$dir/compose" "$to/compose"; fi
  case $(cat "$dir/backend") in
    krun | ns)
      mapfile -t options < <(guest_options "$dir")
      vm "$dir" exec "${options[@]}" --user 0 -- sync
      cp --reflink=auto --sparse=always "$dir/upper.ext4" "$to/upper.ext4"
      : >"$to/forked"
      ;;
  esac
  cmd__up "$branch" "${args[@]:1}"
  case $(cat "$dir/backend") in
    dir)
      rm -rf "$to/work"
      cp -a --reflink=auto "$dir/work" "$to/work"
      for p in tests solution oracle; do
        if [ -e "$to/work/$p" ]; then echo "/$p"; fi
      done >"$to/hidden"
      ;;
    krun | ns)
      mapfile -t options < <(guest_options "$to")
      if [ "$when" = live ]; then
        vm "$to" exec "${options[@]}" --user 0 -- rm -rf /tmp/.nanoeval-hand
      fi
      vm "$to" exec "${options[@]}" --user 0 -- sh -c 'for p in /tests /solution /oracle; do if [ -e "$p" ]; then echo "$p"; fi; done' >"$to/hidden"
      ;;
  esac
  printf '%s\n' "$slot" >"$to/fork"
}

cmd_tools() {
  mkdir -p "$rt"
  if [ -c /dev/kvm ] && [ -r /dev/kvm ] && [ -w /dev/kvm ]; then setup_krun; else launcher_files; fi
}

boot() {
  local dir=$1 slot=$2 backend=$3 cpus=$4 memory=$5 network=$6 storage=$7 base=$8
  local options=() forward
  [ -n "$base" ] || die "a $backend slot boots an environment disk and was given none"
  side=machine
  [ -x "$krun/nanoeval-krun" ] || die "the sandbox was not set up for the $backend backend"
  if [ -n "${NANOEVAL_SLOT_ENV:-}" ] && [ ! -f "$NANOEVAL_SLOT_ENV" ]; then die "NANOEVAL_SLOT_ENV is not a file: $NANOEVAL_SLOT_ENV"; fi
  exec 8>"$base.use"
  flock -s 8
  side=task
  [ -f "$base.ext4" ] || die "the environment disk $base.ext4 is not in the cache"
  local vcpus workdir
  vcpus=$(awk -v cpus="$cpus" 'BEGIN { whole = int(cpus); print (whole < cpus ? whole + 1 : whole) }')
  printf 'OMP_THREAD_LIMIT=%s\n' "$vcpus" >"$dir/cpus.env"
  cat "$base.env" >"$dir/image.env"
  cat "$base.user" >"$dir/user"
  workdir=$(cat "$base.workdir")
  printf '%s\n' "${workdir:-/}" >"$dir/workdir"
  : >"$dir/vm.log"
  if [ ! -f "$dir/forked" ]; then format "$dir/upper.ext4" "$storage"; fi
  side=machine
  if [ "$backend" = ns ]; then
    mkdir -p "$dir/ctl/io"
    chmod 700 "$dir/ctl"
    ln -sfn ctl "$dir/net"
    ln -sfn ctl/io "$dir/io"
    ln -sfn ctl/vm.sock "$dir/vm.sock"
    if [ -f "$dir/compose/main.shm" ]; then cp "$dir/compose/main.shm" "$dir/shm"; fi
    if [ -d "$dir/compose" ]; then printf 'main\n' >"$dir/hostname"; else printf 'localhost\n' >"$dir/hostname"; fi
    if [ -f "$dir/compose/hosts" ]; then cp "$dir/compose/hosts" "$dir/ctl/hosts"; fi
    if [ "$network" = private ] && [ ! -f "$dir/relay.pid" ]; then relay "$dir" 8>&-; fi
    namespace "$dir" "$slot" "$base" "$network" "$vcpus" "$memory" 8>&-
  else
    mkdir -p "$dir/io"
    if [ "$network" = private ]; then
      if [ ! -f "$dir/relay.pid" ]; then relay "$dir" 8>&-; fi
      options+=(--passt "$(command -v passt)" --relay net/relay.sock)
      if [ -s "$dir/offline" ]; then options+=(--gate net/open); fi
      while IFS= read -r forward; do options+=(--forward "$forward"); done <"$dir/forwards"
    fi
    local scope=()
    if [ -s "$home/scope" ]; then scope=(systemd-run --user --scope --quiet --collect --unit "nanoeval-slot-$(key "$dir")" -p "MemoryMax=$((memory + vmm_mib))M" -p MemorySwapMax=0 --); fi
    (cd "$dir" && printf '1000\n' >/proc/self/oom_score_adj && exec "${scope[@]}" "$krun/nanoeval-krun" vm --boot "$krun/boot" --rt "$rt" --io io --socket vm.sock --cpus "$vcpus" --memory-mib "$memory" --lower "$base.ext4" --upper upper.ext4 "${options[@]}") >"$dir/vm.log" 2>&1 </dev/null 8>&- &
    printf '%s\n' "$!" >"$dir/vm.pid"
  fi
  (cd "$dir" && exec tail --pid="$(cat "$dir/vm.pid")" -f /dev/null -s 0.01) >/dev/null 2>&1 </dev/null &
  printf '%s\n' "$!" >"$dir/use.pid"
  side=task
  if ! vm "$dir" ready --log vm.log --pid "$(cat "$dir/vm.pid")" --socket vm.sock; then
    cat "$dir/vm.log" >&2
    exit 1
  fi
}

runner_tag() {
  local base
  base=$(readlink -f "$home" 2>/dev/null) || base=$home
  printf '%s' "$base" | sha256sum | cut -c1-4
}

net_link() {
  printf 'nev%s_%s\n' "$1" "$2"
}

net_peer_link() {
  printf 'nv%s_%ss%s\n' "$1" "$2" "$3"
}

halt() {
  local dir=$1 link peer tag
  compose_down "$dir"
  stop_process "$dir" vm.pid
  stop_process "$dir" use.pid
  if [ -s "$dir/link" ]; then
    link=$(cat "$dir/link")
    compose_firewall_del "$link"
    ip link delete "$link" 2>/dev/null || true
  fi
  if [ -s "$dir/net.peer" ]; then
    peer=$(cat "$dir/net.peer")
    ip link delete "$peer" 2>/dev/null || true
  elif [ -s "$dir/net.index" ]; then
    tag=$(cat "$dir/net.tag" 2>/dev/null || true)
    if [ -n "$tag" ]; then
      ip link delete "$(net_peer_link "$tag" "$(cat "$dir/net.index")" 0)" 2>/dev/null || true
    else
      ip link delete "nv$(cat "$dir/net.index")s0" 2>/dev/null || true
    fi
  fi
  if [ -s "$dir/cgroup" ]; then empty "$(cat "$dir/cgroup")"; fi
  rm -f "$dir/address" "$dir/cgroup" "$dir/ctl/vm.sock" "$dir/link" "$dir/net.gw" "$dir/net.index" "$dir/net.mode" "$dir/net.peer" "$dir/net.tag" "$dir/ns.pid" "$dir/use.pid" "$dir/vm.pid" "$dir/vm.sock"
}

compose_down() {
  local dir=$1 service
  [ -d "$dir/compose" ] || return 0
  reap "$dir/compose"
  for service in "$dir"/services/*/; do
    [ -d "$service" ] || continue
    stop_process "$service" vm.pid
    stop_process "$service" use.pid
    if [ -s "$service/link" ]; then ip link delete "$(cat "$service/link")" 2>/dev/null || true; fi
    if [ -s "$service/cgroup" ]; then empty "$(cat "$service/cgroup")"; fi
  done
  rm -rf "$dir/services" "$dir"/compose/*.healthy "$dir"/compose/*.status
}

compose_at() {
  if [ "$2" = main ]; then printf '%s\n' "$1"; else printf '%s\n' "$1/services/$2"; fi
}

compose_boot() {
  local dir=$1 slot=$2 name=$3 storage=$4
  local at=$dir/services/$name base cgroup='' child isolated=0 mem='' net_service='' options=(--mount --pid --ipc --uts --fork --kill-child) parent svcpus=''
  base=$(cat "$dir/compose/$name.disk")
  side=task
  [ -f "$base.ext4" ] || die "the disk of the service $name is not in the cache"
  side=machine
  mkdir -p "$at/ctl/io"
  chmod 700 "$at/ctl"
  ln -sfn ctl/io "$at/io"
  ln -sfn ctl/vm.sock "$at/vm.sock"
  cp "$dir/compose/hosts" "$at/ctl/hosts"
  printf '%s\n' "$name" >"$at/hostname"
  if [ -f "$dir/compose/$name.shm" ]; then cp "$dir/compose/$name.shm" "$at/shm"; fi
  cp "$dir/cpus.env" "$at/cpus.env"
  cp "$dir/compose/$name.env" "$at/image.env"
  cp "$dir/compose/$name.user" "$at/user"
  cp "$dir/compose/$name.workdir" "$at/workdir"
  format "$at/upper.ext4" "$storage"
  (
    flock 9
    if ! mountpoint -q "$base.mnt"; then
      mkdir -p "$base.mnt"
      mount -o loop,ro,noload "$base.ext4" "$base.mnt"
    fi
  ) 9>"$disks/mounts.lock"
  if [ -s "$home/limits" ]; then
    cgroup=$(cat "$home/limits")/$(key "$at")
    mkdir -p "$cgroup"
    if [ -s "$dir/compose/$name.memory" ]; then mem=$(cat "$dir/compose/$name.memory"); else mem=$(cat "$dir/memory" 2>/dev/null || true); fi
    if [ -s "$dir/compose/$name.cpus" ]; then svcpus=$(cat "$dir/compose/$name.cpus"); else svcpus=$(cat "$dir/vcpus" 2>/dev/null || true); fi
    if [ -n "$mem" ]; then
      printf '%sM\n' "$mem" >"$cgroup/memory.max"
      if [ -f "$cgroup/memory.swap.max" ]; then printf '0\n' >"$cgroup/memory.swap.max"; fi
    fi
    if [ -n "$svcpus" ]; then
      local quota
      quota=$(awk -v cpus="$svcpus" 'BEGIN { q = int(cpus * 100000); print (q < 10000 ? 10000 : q) }')
      printf '%s 100000\n' "$quota" >"$cgroup/cpu.max"
    fi
    printf '%s\n' "$cgroup" >"$at/cgroup"
    options+=(--cgroup)
  fi
  net_service=$(cat "$dir/compose/main.network_service" 2>/dev/null || true)
  if [ "$(cat "$dir/net.mode" 2>/dev/null)" = bridge ] && [ -s "$dir/compose/$name.ip" ] && [ "$name" != "$net_service" ]; then
    isolated=1
    options+=(--net)
  fi
  (
    if [ -n "$cgroup" ]; then printf '%s\n' "$BASHPID" >"$cgroup/cgroup.procs"; fi
    printf '1000\n' >/proc/self/oom_score_adj
    if [ "$isolated" = 1 ]; then
      cd "$at" && exec unshare "${options[@]}" bash "$self" _ns "$slot/services/$name" "$base.mnt" peer
    else
      cd "$at" && exec nsenter --target "$(cat "$dir/ns.pid")" --net -- unshare "${options[@]}" bash "$self" _ns "$slot/services/$name" "$base.mnt" joined
    fi
  ) >"$at/vm.log" 2>&1 </dev/null 8>&- &
  parent=$!
  printf '%s\n' "$parent" >"$at/vm.pid"
  if [ "$isolated" = 1 ]; then
    side=task
    until child=$(pgrep -P "$parent") && [ -n "$child" ]; do
      kill -0 "$parent" 2>/dev/null || die "the service $name ended before its namespaces existed: $(cat "$at/vm.log")"
      sleep 0.01
    done
    side=machine
    local br_idx br_link br_tag ip gw peer_link
    br_idx=$(cat "$dir/net.index")
    br_link=$(cat "$dir/link")
    br_tag=$(cat "$dir/net.tag" 2>/dev/null || runner_tag)
    gw=$(cat "$dir/net.gw")
    ip=$(cat "$dir/compose/$name.ip")
    peer_link=$(net_peer_link "$br_tag" "$br_idx" "$(cat "$dir/compose/$name.offset")")
    ip link add "$peer_link" type veth peer name eth0 netns "$child"
    ip link set "$peer_link" master "$br_link"
    ip link set "$peer_link" up
    printf '%s\n' "$peer_link" >"$at/link"
    printf '%s %s\n' "$ip/28" "$gw" >"$at/address.tmp"
    mv "$at/address.tmp" "$at/address"
  fi
  (cd "$at" && exec flock -s "$base.use" tail --pid="$(cat "$at/vm.pid")" -f /dev/null -s 0.01) >/dev/null 2>&1 </dev/null 8>&- &
  printf '%s\n' "$!" >"$at/use.pid"
  side=task
  if ! vm "$at" ready --log vm.log --pid "$(cat "$at/vm.pid")" --socket vm.sock; then
    printf 'the service %s did not come up\n' "$name" >&2
    cat "$at/vm.log" >&2
    exit 1
  fi
  if [ -f "$rt/trust" ]; then
    vm "$at" exec --socket vm.sock --user 0 -- sh -c "$trusted" sh || die "the service $name cannot add the CA bundle of the machine to the system bundles of its image"
  fi
}

compose_start() {
  local dir=$1 name=$2 at argv=() options=()
  at=$(compose_at "$dir" "$name")
  mapfile -d '' -t argv <"$dir/compose/$name.argv"
  mapfile -t options < <(guest_options "$at")
  spawn "$dir/compose/$name.status" "$dir/compose/$name.log" bash -c 'cd "$1" && shift && exec "$@"' bash "$at" "$krun/nanoeval-krun" exec "${options[@]}" -- "${argv[@]}"
}

compose_ended() {
  local dir=$1 name=$2 status
  status=$(state "$dir/compose/$name.status")
  [[ $status == exit:* ]] || return 1
  printf 'the service %s ended with %s: %s\n' "$name" "$status" "$(tail -c 2000 "$dir/compose/$name.log")" >&2
}

compose_healthy() {
  local dir=$1 name=$2 at began failures=0 interval retries start timeout test=() options=()
  [ ! -f "$dir/compose/$name.healthy" ] || return 0
  at=$(compose_at "$dir" "$name")
  read -r interval timeout retries start <"$dir/compose/$name.check"
  mapfile -d '' -t test <"$dir/compose/$name.test"
  mapfile -t options < <(guest_options "$at")
  began=$(date +%s.%N)
  while :; do
    if (cd "$at" && exec timeout -k 1 "$timeout" "$krun/nanoeval-krun" exec "${options[@]}" -- "${test[@]}") >"$dir/compose/$name.check.log" 2>&1 </dev/null; then
      : >"$dir/compose/$name.healthy"
      return 0
    fi
    if compose_ended "$dir" "$name"; then exit 1; fi
    if awk -v began="$began" -v now="$(date +%s.%N)" -v start="$start" 'BEGIN { exit !(now - began >= start) }'; then failures=$((failures + 1)); fi
    if [ "$failures" -ge "$retries" ]; then
      printf 'the service %s is unhealthy after %s checks: %s\n' "$name" "$retries" "$(tail -c 2000 "$dir/compose/$name.check.log")" >&2
      printf 'its output: %s\n' "$(tail -c 2000 "$dir/compose/$name.log" 2>/dev/null)" >&2
      exit 1
    fi
    sleep "$interval"
  done
}

compose_completed() {
  local dir=$1 name=$2
  until [[ $(state "$dir/compose/$name.status") == exit:* ]]; do sleep 0.1; done
  [ "$(state "$dir/compose/$name.status")" = exit:0 ] && return 0
  compose_ended "$dir" "$name"
  exit 1
}

compose_up() {
  local dir=$1 slot=$2 storage=$3 name need condition
  [ -d "$dir/compose" ] || return 0
  [ "$(cat "$dir/backend")" = ns ] && [ -s "$dir/ns.pid" ] || die 'the services of a Compose task run on ns slots on a private network'
  while read -r -u 6 name; do
    while read -r -u 7 need condition; do
      case $condition in
        healthy) compose_healthy "$dir" "$need" ;;
        completed) compose_completed "$dir" "$need" ;;
      esac
    done 7<"$dir/compose/$name.needs"
    if [ "$name" != main ]; then compose_boot "$dir" "$slot" "$name" "$storage"; fi
    if [ -s "$dir/compose/$name.argv" ]; then compose_start "$dir" "$name"; fi
  done 6<"$dir/compose/order"
  while read -r -u 6 name; do
    if [ -f "$dir/compose/$name.check" ]; then compose_healthy "$dir" "$name"; fi
  done 6<"$dir/compose/order"
}

cmd__up() {
  local slot=$1 backend=$2 cpus=$3 memory=$4 network=$5 storage=$6 base=${7:-}
  local dir=$home/slots/$slot archive
  side=machine
  trap fault EXIT
  printf '%s\n' "$@" >"$dir/up.args"
  rm -rf "$dir/task" "$dir/verifier"
  mkdir -p "$dir/task" "$dir/verifier"
  side=task
  for archive in "$dir"/*.tar; do
    [ -f "$archive" ] || continue
    tar -xf "$archive" -C "$dir/task"
  done
  printf '%s\n' "$backend" >"$dir/backend"
  case $backend-$network in
    dir-host | krun-host | krun-private | ns-host | ns-private) ;;
    *) die "the $backend backend has no $network network" ;;
  esac
  if [ "$network" = private ] && [ "$(cat "$home/network" 2>/dev/null)" != private ]; then die 'the sandbox was not set up for the private network'; fi
  if [ -s "$dir/offline" ] && [ "$network" != private ]; then die "a $backend slot on the $network network cannot close its network"; fi
  printf '%s\n' "$network" >"$dir/network"
  case $backend in
    dir)
      side=machine
      mkdir -p "$dir/work"
      side=task
      if [ -d "$dir/task/environment" ]; then
        tar -C "$dir/task/environment" --exclude=./Dockerfile -cf - . | tar -C "$dir/work" -xf -
      fi
      printf '%s\n' "$dir/work" >"$dir/workdir"
      ;;
    krun | ns)
      printf '%s\n' "$base" >"$dir/disk"
      boot "$dir" "$slot" "$backend" "$cpus" "$memory" "$network" "$storage" "$base"
      if [ -f "$rt/trust" ] && [ ! -f "$dir/forked" ]; then
        vm "$dir" exec --socket vm.sock --user 0 -- sh -c "$trusted" sh || die 'the slot cannot add the CA bundle of the machine to the system bundles of its image'
      fi
      compose_up "$dir" "$slot" "$storage"
      local forward
      if [ -f "$dir/archive" ] && [ "$network" = private ] && ! grep -qx verifier "$dir/offline" 2>/dev/null; then
        read -r forward _ <"$dir/archive"
        vm "$dir" exec --socket vm.sock --forward "$forward" -- sh -c : || die "the slot cannot listen for the package archive of its verifier on $forward"
      fi
      ;;
    *) die "unsupported backend: $backend" ;;
  esac
}

namespace() {
  local dir=$1 slot=$2 base=$3 network=$4 vcpus=$5 memory=$6
  local cgroup='' child index='' options=(--mount --pid --ipc --uts --fork --kill-child) parent third fourth forwards=()
  printf '%s\n' "$vcpus" >"$dir/vcpus"
  printf '%s\n' "$memory" >"$dir/memory"
  (
    flock 9
    if ! mountpoint -q "$base.mnt"; then
      mkdir -p "$base.mnt"
      mount -o loop,ro,noload "$base.ext4" "$base.mnt"
    fi
  ) 9>"$disks/mounts.lock"
  if [ -s "$home/limits" ]; then
    cgroup=$(cat "$home/limits")/$(key "$dir")
    mkdir "$cgroup"
    printf '%sM\n' "$memory" >"$cgroup/memory.max"
    if [ -f "$cgroup/memory.swap.max" ]; then printf '0\n' >"$cgroup/memory.swap.max"; fi
    printf '%s 100000\n' "$((vcpus * 100000))" >"$cgroup/cpu.max"
    printf '%s\n' "$cgroup" >"$dir/cgroup"
    options+=(--cgroup)
  fi
  if [ "$network" = private ]; then
    options+=(--net)
    mapfile -t forwards <"$dir/forwards"
  fi
  (
    if [ -n "$cgroup" ]; then printf '%s\n' "$BASHPID" >"$cgroup/cgroup.procs"; fi
    printf '1000\n' >/proc/self/oom_score_adj
    cd "$dir" && exec unshare "${options[@]}" bash "$self" _ns "$slot" "$base.mnt" "$network" "${forwards[@]}"
  ) >"$dir/vm.log" 2>&1 </dev/null &
  parent=$!
  printf '%s\n' "$parent" >"$dir/vm.pid"
  [ "$network" = private ] || return 0
  side=task
  until child=$(pgrep -P "$parent") && [ -n "$child" ]; do
    kill -0 "$parent" 2>/dev/null || die "the slot ended before its namespaces existed: $(cat "$dir/vm.log")"
    sleep 0.01
  done
  side=machine
  local tag start step link gw main_ip peer_link chosen=''
  tag=$(runner_tag)
  start=$((16#$tag % links))
  for ((step = 0; step < links; step++)); do
    index=$(((start + step) % links))
    link=$(net_link "$tag" "$index")
    [ ! -e "/sys/class/net/$link" ] || continue
    [ ! -e "/sys/class/net/nev$index" ] || continue
    compgen -G "/sys/class/net/nev*_$index" >/dev/null && continue
    third=$((index * 16 / 256))
    fourth=$((index * 16 % 256))
    gw="$subnet.$third.$((fourth + 1))"
    if ip -4 addr show to "$gw/28" 2>/dev/null | grep -q .; then continue; fi
    if [ -d "$dir/compose" ] && ip link add "$link" type bridge 2>"$dir/link.log"; then
      printf 'bridge\n' >"$dir/net.mode"
      chosen=$index
      break
    fi
    if ip link add "$link" type veth peer name eth0 netns "$child" 2>"$dir/link.log"; then
      rm -f "$dir/net.mode"
      chosen=$index
      break
    fi
    [ -e "/sys/class/net/$link" ] || die "the slot got no network link: $(cat "$dir/link.log")"
  done
  [ -n "$chosen" ] || die "every one of the $links network links of ns slots is taken"
  index=$chosen
  link=$(net_link "$tag" "$index")
  printf '%s\n' "$child" >"$dir/ns.pid"
  third=$((index * 16 / 256))
  fourth=$((index * 16 % 256))
  gw="$subnet.$third.$((fourth + 1))"
  main_ip="$subnet.$third.$((fourth + 2))"
  ip address add "$gw/28" dev "$link"
  printf '%s\n' "$link" >"$dir/link"
  printf '%s\n' "$index" >"$dir/net.index"
  printf '%s\n' "$tag" >"$dir/net.tag"
  printf '%s\n' "$gw" >"$dir/net.gw"
  if [ "$(cat "$dir/net.mode" 2>/dev/null)" = bridge ]; then
    local net_service='' off=3 svc svc_ip
    compose_firewall_del "$link"
    compose_firewall_add "$link"
    net_service=$(cat "$dir/compose/main.network_service" 2>/dev/null || true)
    peer_link=$(net_peer_link "$tag" "$index" 0)
    ip link add "$peer_link" type veth peer name eth0 netns "$child"
    ip link set "$peer_link" master "$link"
    ip link set "$peer_link" up
    printf '%s\n' "$peer_link" >"$dir/net.peer"
    {
      printf '127.0.0.1\tlocalhost\n'
      printf '%s\tmain\n' "$main_ip"
      while IFS= read -r svc; do
        [ -n "$svc" ] && [ "$svc" != main ] || continue
        if [ "$svc" = "$net_service" ]; then
          svc_ip=$main_ip
        elif [ "$off" -lt 15 ]; then
          svc_ip="$subnet.$third.$((fourth + off))"
          printf '%s\n' "$svc_ip" >"$dir/compose/$svc.ip"
          printf '%s\n' "$off" >"$dir/compose/$svc.offset"
          off=$((off + 1))
        else
          svc_ip=$main_ip
        fi
        printf '%s\t%s\n' "$svc_ip" "$svc"
      done <"$dir/compose/order"
    } >"$dir/compose/hosts.tmp"
    mv "$dir/compose/hosts.tmp" "$dir/compose/hosts"
    cp "$dir/compose/hosts" "$dir/ctl/hosts"
  fi
  if ! grep -qx "$(cat "$dir/phase" 2>/dev/null)" "$dir/offline" 2>/dev/null; then ip link set "$link" up; fi
  printf '%s %s\n' "$main_ip/28" "$gw" >"$dir/address.tmp"
  mv "$dir/address.tmp" "$dir/address"
}

cmd__ns() {
  local slot=$1 lower=$2 network=$3
  shift 3
  local dir=$home/slots/$slot address arguments=() forward gateway name root
  root=$dir/root
  mount --make-rprivate /
  mkdir -p "$dir/upper" "$root"
  mount -o loop,nobarrier "$dir/upper.ext4" "$dir/upper"
  mkdir -p "$dir/upper/upper" "$dir/upper/work"
  mount -t overlay overlay -o "lowerdir=$lower,upperdir=$dir/upper/upper,workdir=$dir/upper/work" "$root"
  mkdir -p "$root/.nanoeval" "$root/dev" "$root/opt/nanoeval" "$root/proc" "$root/sys"
  chmod 700 "$root/.nanoeval"
  mount -t proc -o nosuid,nodev,noexec proc "$root/proc"
  for name in $guarded; do
    [ -e "$root/proc/$name" ] || continue
    mount --bind "$root/proc/$name" "$root/proc/$name"
    mount -o remount,bind,ro "$root/proc/$name"
  done
  for name in $masked; do
    if [ -d "$root/proc/$name" ]; then
      mount -t tmpfs -o ro,size=0 tmpfs "$root/proc/$name"
    elif [ -e "$root/proc/$name" ]; then
      mount --bind /dev/null "$root/proc/$name"
    fi
  done
  mount -t sysfs -o ro,nosuid,nodev,noexec sysfs "$root/sys"
  if [ -s "$dir/cgroup" ]; then mount -t cgroup2 -o ro,nosuid,nodev,noexec cgroup2 "$root/sys/fs/cgroup"; fi
  mount -t tmpfs -o nosuid,mode=755 tmpfs "$root/dev"
  mknod -m 666 "$root/dev/null" c 1 3
  mknod -m 666 "$root/dev/zero" c 1 5
  mknod -m 666 "$root/dev/full" c 1 7
  mknod -m 666 "$root/dev/random" c 1 8
  mknod -m 666 "$root/dev/urandom" c 1 9
  mknod -m 666 "$root/dev/tty" c 5 0
  mkdir "$root/dev/pts" "$root/dev/shm"
  mount -t devpts -o newinstance,ptmxmode=0666,mode=620,gid=5 devpts "$root/dev/pts"
  if [ -s "$dir/shm" ]; then
    mount -t tmpfs -o "nosuid,nodev,mode=1777,size=$(cat "$dir/shm")M" tmpfs "$root/dev/shm"
  else
    mount -t tmpfs -o nosuid,nodev,mode=1777 tmpfs "$root/dev/shm"
  fi
  ln -s pts/ptmx "$root/dev/ptmx"
  ln -s /proc/self/fd "$root/dev/fd"
  ln -s /proc/self/fd/0 "$root/dev/stdin"
  ln -s /proc/self/fd/1 "$root/dev/stdout"
  ln -s /proc/self/fd/2 "$root/dev/stderr"
  mount --bind "$rt" "$root/opt/nanoeval"
  mount -o remount,bind,ro "$root/opt/nanoeval"
  mount --bind "$dir/ctl" "$root/.nanoeval"
  if [ "$network" = private ] || [ "$network" = peer ]; then
    until [ -s "$dir/address" ]; do sleep 0.01; done
    read -r address gateway <"$dir/address"
    ip link set lo up
    ip address add "$address" dev eth0
    ip link set eth0 up
    ip route add default via "$gateway"
  fi
  if has hostname; then hostname "$(cat "$dir/hostname" 2>/dev/null || printf localhost)"; fi
  ulimit -H -c unlimited
  for forward; do arguments+=("forward=$forward"); done
  cd "$root"
  mount --move . /
  local bounding=$capabilities
  if grep -qx SYS_PTRACE "$dir/compose/main.caps" 2>/dev/null; then bounding=$bounding,+sys_ptrace; fi
  exec env --default-signal setpriv --bounding-set "$bounding" chroot . /opt/nanoeval/krun/boot/nanoeval-krun-guest ns "${arguments[@]}"
}

cmd_hand() {
  local slot=$1 url=$2 name=$3
  valid "$slot"
  local dir=$home/slots/$slot token
  [ "$(state "$dir/up.status")" = exit:0 ] || die "slot $slot is not up"
  if [ "$(state "$dir/hand.status")" = running ]; then return 0; fi
  session "$dir" "$url" >/dev/null
  IFS= read -r token
  NANOCODE_RUNNER_TOKEN=$token spawn "$dir/hand.status" "$dir/hand.log" bash "$self" _hand "$slot" "$url" "$name"
}

cmd__hand() {
  local slot=$1 url=$2 name=$3
  local dir=$home/slots/$slot workdir session options=()
  workdir=$(cat "$dir/workdir")
  session=$(session "$dir" "$url")
  if [ -n "$session" ]; then printf '%s\n' "$session" >>"$dir/allow"; fi
  case $(cat "$dir/backend") in
    dir)
      mkdir -p "$dir/nanocode"
      if [ -f "$dir/mcp.json" ]; then cp "$dir/mcp.json" "$dir/nanocode/mcp.json"; fi
      mapfile -t run < <(launcher "$rt")
      mapfile -t options < <(env_options "$dir/env")
      cd "$workdir"
      printf '%s\n' "$$" >"$dir/hand.pid"
      exec env "${options[@]}" NANOCODE_HOME="$dir/nanocode" "${run[@]}" hand "$url" --name "$name" -C "$workdir" --own-processes
      ;;
    krun | ns)
      mapfile -t run < <(launcher /opt/nanoeval)
      mapfile -t options < <(guest_options "$dir")
      if [ -f "$dir/mcp.json" ]; then
        cp "$dir/mcp.json" "$dir/io/mcp.json"
        vm "$dir" copy-in --socket vm.sock mcp.json /tmp/.nanoeval-hand/mcp.json
        rm -f "$dir/io/mcp.json"
      fi
      if [ -f "$rt/ca.pem" ] && ! vm "$dir" exec "${options[@]}" -- sh -c 'test -f /etc/ssl/certs/ca-certificates.crt || test -f /etc/ssl/cert.pem || test -f /etc/pki/tls/certs/ca-bundle.crt'; then
        options+=(--env SSL_CERT_FILE=/opt/nanoeval/ca.pem)
      fi
      if [ -n "$session" ]; then options+=(--forward "$session"); fi
      cd "$dir"
      printf '%s\n' "$$" >"$dir/hand.pid"
      exec "$krun/nanoeval-krun" exec "${options[@]}" --env NANOCODE_RUNNER_TOKEN --env NANOCODE_HOME=/tmp/.nanoeval-hand -- \
        "${run[@]}" hand "$url" --name "$name" -C "$workdir" --own-processes
      ;;
  esac
}

cmd_agent() {
  local slot=$1 url=$3
  valid "$slot"
  local dir=$home/slots/$slot token
  [ "$(state "$dir/up.status")" = exit:0 ] || die "slot $slot is not up"
  [ -f "$dir/agent/run.sh" ] && [ -f "$dir/agent/instruction.md" ] || die "slot $slot has no agent to run"
  case $(state "$dir/agent.status") in
    running | exit:*) return 0 ;;
  esac
  endpoint "$dir" "$url" >/dev/null
  IFS= read -r token
  NANOEVAL_AGENT_TOKEN=$token spawn "$dir/agent.status" "$dir/agent.log" bash "$self" _agent "$@"
}

cmd__agent() {
  local slot=$1 seconds=$2 url=$3
  local dir=$home/slots/$slot workdir address run options=()
  workdir=$(cat "$dir/workdir")
  address=$(endpoint "$dir" "$url")
  if [ -n "$address" ]; then printf '%s\n' "$address" >>"$dir/allow"; fi
  run=$(cat "$dir/agent/run.sh")
  case $(cat "$dir/backend") in
    dir)
      mapfile -t options < <(env_options "$dir/env")
      cd "$workdir"
      printf '%s\n' "$$" >"$dir/agent.pid"
      exec env "${options[@]}" NANOEVAL_AGENT_HOME="$dir/agent/home" NANOEVAL_AGENT_RT="$rt" timeout -k 10 "$seconds" sh -c "$run" sh <"$dir/agent/instruction.md" >"$dir/agent.out" 2>"$dir/agent.err"
      ;;
    krun | ns)
      mapfile -t options < <(guest_options "$dir")
      if [ -f "$rt/ca.pem" ] && ! vm "$dir" exec "${options[@]}" -- sh -c 'test -f /etc/ssl/certs/ca-certificates.crt || test -f /etc/ssl/cert.pem || test -f /etc/pki/tls/certs/ca-bundle.crt'; then
        options+=(--env SSL_CERT_FILE=/opt/nanoeval/ca.pem)
      fi
      vm "$dir" exec "${options[@]}" --user 0 -- sh -c 'mkdir -p "$1" && chmod 1777 "$1"' sh "$agent_home"
      if [ -n "$address" ]; then options+=(--forward "$address"); fi
      cd "$dir"
      printf '%s\n' "$$" >"$dir/agent.pid"
      exec timeout -k 10 "$seconds" "$krun/nanoeval-krun" exec "${options[@]}" --env NANOEVAL_AGENT_TOKEN --env NANOEVAL_AGENT_HOME="$agent_home" --env NANOEVAL_AGENT_RT=/opt/nanoeval -- \
        sh -c "$run" sh <"$dir/agent/instruction.md" >"$dir/agent.out" 2>"$dir/agent.err"
      ;;
  esac
}

cmd_preflight() {
  local slot=$1 seconds=$2
  valid "$slot"
  local dir=$home/slots/$slot options=()
  [ "$(state "$dir/up.status")" = exit:0 ] || die "slot $slot is not up"
  case $(cat "$dir/backend") in
    dir)
      mapfile -t options < <(env_options "$dir/env")
      cd "$(cat "$dir/workdir")"
      env "${options[@]}" timeout -k 10 "$seconds" sh
      ;;
    krun | ns)
      mapfile -t options < <(guest_options "$dir")
      cd "$dir"
      timeout -k 10 "$seconds" "$krun/nanoeval-krun" exec "${options[@]}" -- sh
      ;;
  esac
}

stop_hand() {
  local slot=$1
  local dir=$home/slots/$slot
  local file pid tries
  for file in hand.pid agent.pid; do
    [ -f "$dir/$file" ] || continue
    if [ "$file" = agent.pid ] && [ "$(state "$dir/agent.status")" != running ]; then continue; fi
    pid=$(cat "$dir/$file")
    if kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null || true
      tries=0
      while kill -0 "$pid" 2>/dev/null && [ "$tries" -lt 20 ]; do
        sleep 0.1
        tries=$((tries + 1))
      done
      if kill -0 "$pid" 2>/dev/null; then kill -KILL "$pid" 2>/dev/null || true; fi
    fi
  done
  reach "$dir" "$(cat "$dir/phase" 2>/dev/null || printf agent)"
}

cmd_solve() {
  local slot=$1
  valid "$slot"
  local dir=$home/slots/$slot
  [ "$(state "$dir/up.status")" = exit:0 ] || die "slot $slot is not up"
  [ -f "$dir/task/solution/solve.sh" ] || die "slot $slot has no solution/solve.sh"
  case $(state "$dir/solve.status") in
    running | exit:*) return 0 ;;
  esac
  spawn "$dir/solve.status" "$dir/solve.log" bash "$self" _solve "$@"
}

cmd__solve() {
  local slot=$1 seconds=$2
  local dir=$home/slots/$slot workdir
  workdir=$(cat "$dir/workdir")
  local run='if command -v bash >/dev/null 2>&1; then exec bash "$1"; else exec sh "$1"; fi'
  local options=()
  case $(cat "$dir/backend") in
    dir)
      mapfile -t options < <(env_options "$dir/env" "$dir/solution.env")
      cd "$workdir"
      exec env "${options[@]}" timeout -k 10 "$seconds" sh -c "$run" sh "$dir/task/solution/solve.sh"
      ;;
    krun | ns)
      mapfile -t options < <(guest_options "$dir")
      guest_copy "$dir" solution "${options[@]}"
      if [ -f "$dir/solution.env" ]; then options+=(--env-file "$dir/solution.env"); fi
      cd "$dir"
      exec timeout -k 10 "$seconds" "$krun/nanoeval-krun" exec "${options[@]}" -- sh -c "$run" sh /solution/solve.sh
      ;;
  esac
}

carry() {
  local from=$1 to=$2 exclude options=()
  shift 2
  for exclude; do options+=("--exclude=$exclude"); done
  if [ -L "$from" ]; then
    mkdir -p "$(dirname "$to")"
    cp -P "$from" "$to"
  elif [ -d "$from" ]; then
    mkdir -p "$to"
    tar -C "$from" "${options[@]}" -cf - . | tar -C "$to" -xf -
  elif [ -e "$from" ]; then
    mkdir -p "$(dirname "$to")"
    cp "$from" "$to"
  fi
}

prepare_artifact_dir() {
  local dir=$1 source=$2
  shift 2
  local options=() excludes=() arg trimmed=$source
  while [ "$#" -gt 0 ]; do
    arg=$1
    shift
    if [ "$arg" = -- ]; then
      excludes=("$@")
      break
    fi
    options+=("$arg")
  done
  while [[ $trimmed == */ ]]; do trimmed=${trimmed%/}; done
  if [ -z "$trimmed" ]; then
    vm "$dir" exec "${options[@]}" --user 0 -- sh -c 'mkdir -p -- "$1"' sh "$source"
  elif [ "${#excludes[@]}" -eq 0 ]; then
    vm "$dir" exec "${options[@]}" --user 0 -- sh -c 'rm -rf -- "$1" && mkdir -p -- "$1"' sh "$source"
  else
    vm "$dir" exec "${options[@]}" --user 0 -- sh -c '
      src=$1; shift
      if [ ! -d "$src" ] || [ -L "$src" ]; then
        rm -rf -- "$src" && mkdir -p -- "$src"
        exit 0
      fi
      kept() {
        k_rel=$1; k_base=$2; shift 2
        for k_pat in "$@"; do
          while :; do
            case $k_pat in
              ./*) k_pat=${k_pat#./} ;;
              /*) k_pat=${k_pat#/} ;;
              */) k_pat=${k_pat%/} ;;
              *) break ;;
            esac
          done
          [ -n "$k_pat" ] || continue
          case $k_rel in $k_pat) return 0 ;; esac
          case $k_base in $k_pat) return 0 ;; esac
        done
        return 1
      }
      clean() {
        c_dir=$1; c_pre=$2; shift 2
        for c_entry in "$c_dir"/* "$c_dir"/.[!.]* "$c_dir"/..?*; do
          [ -e "$c_entry" ] || [ -L "$c_entry" ] || continue
          c_base=${c_entry##*/}
          c_rel=${c_pre:+$c_pre/}$c_base
          if kept "$c_rel" "$c_base" "$@"; then continue; fi
          if [ -d "$c_entry" ] && [ ! -L "$c_entry" ]; then
            ( clean "$c_entry" "$c_rel" "$@" )
            rmdir -- "$c_entry" 2>/dev/null || true
          else
            rm -f -- "$c_entry"
          fi
        done
      }
      clean "$src" "" "$@"
    ' sh "$source" "${excludes[@]}"
  fi
}

separate() {
  local slot=$1 seconds=$2
  local dir=$home/slots/$slot code=0 each fields hook hook_options=() index=0 options=() root source workdir
  workdir=$(cat "$dir/workdir")
  case $(cat "$dir/backend") in
    dir)
      root=$dir/separate.root
      rm -rf "$root"
      mkdir -p "$root"
      mapfile -t hook_options < <(env_options "$dir/env")
      while read -r -u 7 each hook _; do
        (cd "$workdir" && env "${hook_options[@]}" timeout -k 10 "$each" bash -c "$(cat "$dir/separate/$hook")") || true
      done 7<"$dir/separate/hooks"
      while IFS=$'\t' read -r -u 7 -a fields; do
        carry "$workdir${fields[1]}" "$root${fields[1]}" "${fields[@]:2}"
      done 7<"$dir/separate/artifacts"
      chmod +x "$dir/task/tests/test.sh"
      mapfile -t options < <(env_options "$dir/verifier.env")
      (cd "$root" && env "${options[@]}" NANOEVAL_VERIFIER_LOGS="$dir/verifier" timeout -k 10 "$seconds" "$dir/task/tests/test.sh") || code=$?
      ;;
    krun | ns)
      local args=() base cpus memory storage
      mapfile -t args <"$dir/up.args"
      read -r cpus memory storage base <"$dir/separate/up"
      local at service shell
      while read -r -u 7 each hook service; do
        at=$(compose_at "$dir" "$service")
        mapfile -t options < <(guest_options "$at")
        shell=sh
        if vm "$at" exec "${options[@]}" --user 0 -- test -x /bin/bash 2>/dev/null; then shell=bash; fi
        local rc=0
        (cd "$at" && timeout -k 10 "$each" "$krun/nanoeval-krun" exec "${options[@]}" -- "$shell" -c "$(cat "$dir/separate/$hook")") || rc=$?
        if [ "$rc" != 0 ]; then
          printf 'nanoeval-slot: verifier.collect on %s exited %s\n' "$service" "$rc" >&2
        fi
      done 7<"$dir/separate/hooks"
      while IFS=$'\t' read -r -u 7 -a fields; do
        index=$((index + 1))
        at=$(compose_at "$dir" "${fields[0]}")
        rm -rf "$at/io/artifact" "$dir/io/artifact.$index"
        if vm "$at" copy-out --socket vm.sock "${fields[1]}" artifact; then
          carry "$at/io/artifact" "$dir/io/artifact.$index" "${fields[@]:2}"
        else
          printf 'nanoeval-slot: artifact copy-out failed for %s:%s\n' "${fields[0]}" "${fields[1]}" >&2
        fi
        rm -rf "$at/io/artifact"
      done 7<"$dir/separate/artifacts"
      halt "$dir"
      reach "$dir" verifier
      rm -rf "$dir/compose" "$dir/ctl/hosts" "$dir/env" "$dir/forked" "$dir/hostname" "$dir/shm" "$dir/upper.ext4"
      boot "$dir" "$slot" "${args[1]}" "$cpus" "$memory" "${args[4]}" "$storage" "$base"
      if [ -f "$rt/trust" ]; then
        vm "$dir" exec --socket vm.sock --user 0 -- sh -c "$trusted" sh || die 'the verifier slot cannot add the CA bundle of the machine to its image'
      fi
      mapfile -t options < <(guest_options "$dir")
      vm "$dir" exec "${options[@]}" --user 0 -- sh -c 'rm -rf /logs/verifier && mkdir -p /logs/verifier && chmod 777 /logs/verifier'
      index=0
      while IFS=$'\t' read -r -u 7 -a fields; do
        index=$((index + 1))
        source=${fields[1]}
        if [ -d "$dir/io/artifact.$index" ]; then
          prepare_artifact_dir "$dir" "$source" "${options[@]}" -- "${fields[@]:2}"
          vm "$dir" copy-in --socket vm.sock "artifact.$index" "$source"
          vm "$dir" exec "${options[@]}" --user 0 -- chmod -R a+rX "$source"
        elif [ -e "$dir/io/artifact.$index" ] || [ -L "$dir/io/artifact.$index" ]; then
          vm "$dir" exec "${options[@]}" --user 0 -- mkdir -p "$(dirname "$source")"
          vm "$dir" copy-in --socket vm.sock "artifact.$index" "$source"
          vm "$dir" exec "${options[@]}" --user 0 -- chmod a+r "$source"
        fi
        rm -rf "$dir/io/artifact.$index"
      done 7<"$dir/separate/artifacts"
      if ! vm "$dir" exec "${options[@]}" --user 0 -- test -f /tests/test.sh; then
        rm -rf "$dir/io/tests"
        cp -R "$dir/task/tests" "$dir/io/tests"
        vm "$dir" copy-in --socket vm.sock tests /tests
        rm -rf "$dir/io/tests"
      fi
      if ! vm "$dir" exec "${options[@]}" -- test -x /tests/test.sh; then
        vm "$dir" exec "${options[@]}" --user 0 -- chmod +x /tests/test.sh
      fi
      if [ -f "$dir/verifier.env" ]; then options+=(--env-file "$dir/verifier.env"); fi
      (cd "$dir" && timeout -k 10 "$seconds" "$krun/nanoeval-krun" exec "${options[@]}" -- /tests/test.sh) || code=$?
      rm -rf "$dir/io/verifier"
      if vm "$dir" copy-out --socket vm.sock /logs/verifier verifier; then cp -R "$dir/io/verifier/." "$dir/verifier/"; fi
      count_oom "$dir" "${options[@]}"
      ;;
  esac
  return "$code"
}

cmd_verify() {
  local slot=$1 round=${3:-1}
  valid "$slot"
  local dir=$home/slots/$slot
  [ "$(state "$dir/up.status")" = exit:0 ] || die "slot $slot is not up"
  if [ "$(cat "$dir/verify.round" 2>/dev/null || printf 1)" = "$round" ]; then
    case $(state "$dir/verify.status") in
      running | exit:*) return 0 ;;
    esac
  fi
  [ "$(state "$dir/verify.status")" != running ] || die "slot $slot is still verifying"
  printf '%s\n' "$round" >"$dir/verify.round"
  stop_hand "$slot"
  if [ ! -d "$dir/separate" ]; then reach "$dir" verifier; fi
  spawn "$dir/verify.status" "$dir/verify.log" bash "$self" _verify "$@"
}

cmd__verify() {
  local slot=$1 seconds=$2
  local dir=$home/slots/$slot workdir code=0
  workdir=$(cat "$dir/workdir")
  local run='if command -v bash >/dev/null 2>&1; then exec bash "$1"; else exec sh "$1"; fi'
  local options=()
  rm -rf "$dir/verifier"
  mkdir -p "$dir/verifier"
  if [ -d "$dir/separate" ]; then
    separate "$slot" "$seconds" || code=$?
    return "$code"
  fi
  case $(cat "$dir/backend") in
    dir)
      mapfile -t options < <(env_options "$dir/env" "$dir/verifier.env")
      (cd "$workdir" && env "${options[@]}" NANOEVAL_VERIFIER_LOGS="$dir/verifier" timeout -k 10 "$seconds" sh -c "$run" sh "$dir/task/tests/test.sh") || code=$?
      ;;
    krun | ns)
      mapfile -t options < <(guest_options "$dir")
      vm "$dir" exec "${options[@]}" --user 0 -- sh -c 'rm -rf /logs/verifier "$1" && mkdir -p /logs/verifier && chmod 777 /logs/verifier' sh "$agent_home"
      guest_copy "$dir" tests "${options[@]}"
      local kept='' fill='' key mode user
      if [ -f "$dir/verifier.cache" ]; then
        read -r key mode <"$dir/verifier.cache"
        kept=$cache/verifier/$key
        if [ -d "$kept" ]; then
          rm -rf "$dir/io/cache"
          cp -R "$kept" "$dir/io/cache"
          vm "$dir" exec "${options[@]}" --user 0 -- rm -rf "$tools"
          vm "$dir" copy-in --socket vm.sock cache "$tools"
          rm -rf "$dir/io/cache"
        elif [ "$mode" = write ]; then
          fill=1
          vm "$dir" exec "${options[@]}" --user 0 -- sh -c 'rm -rf "$1" && mkdir -p "$1"' sh "$tools"
        else
          kept=''
        fi
      fi
      if [ -n "$kept" ]; then
        user=$(cat "$dir/user")
        if [ -n "$user" ]; then vm "$dir" exec "${options[@]}" --user 0 -- chown -R "$user" "$tools"; fi
        options+=(--env "UV_CACHE_DIR=$tools/uv" --env "UV_PYTHON_CACHE_DIR=$tools/python")
      fi
      if [ -f "$dir/verifier.env" ]; then options+=(--env-file "$dir/verifier.env"); fi
      if [ -f "$dir/archive" ] && ! grep -qx verifier "$dir/offline" 2>/dev/null; then
        local archive names named='^[a-z0-9.-]+( [a-z0-9.-]+)*$'
        read -r archive names <"$dir/archive"
        [[ $archive =~ ^127(\.[0-9]{1,3}){3}:[0-9]{1,5}$ ]] || die "the package archive of a verifier is a loopback ADDRESS:PORT: $archive"
        [[ $names =~ $named ]] || die "the package archive of a verifier answers for host names: $names"
        if [ ! -f "$dir/archive.named" ]; then
          vm "$dir" exec "${options[@]}" --user 0 -- sh -c 'if [ -d /etc/apt/apt.conf.d ]; then for name in $2; do printf "Acquire::http::Proxy::%s \"http://%s\";\n" "$name" "$1"; done >/etc/apt/apt.conf.d/nanoeval-package-archive; fi' sh "$archive" "$names"
          : >"$dir/archive.named"
        fi
        if [ "$(cat "$dir/network")" = private ]; then
          printf '%s\n' "$archive" >>"$dir/allow"
          options+=(--forward "$archive")
        fi
      fi
      (cd "$dir" && timeout -k 10 "$seconds" "$krun/nanoeval-krun" exec "${options[@]}" -- sh -c "$run" sh /tests/test.sh) || code=$?
      if [ -n "$fill" ] && [ "$code" = 0 ]; then
        rm -rf "$dir/io/cache"
        if vm "$dir" copy-out --socket vm.sock "$tools" cache && [ -n "$(ls -A "$dir/io/cache")" ]; then
          mkdir -p "$cache/verifier"
          mv "$dir/io/cache" "$kept.$$"
          mv -T "$kept.$$" "$kept" 2>/dev/null || rm -rf "$kept.$$"
        fi
        rm -rf "$dir/io/cache"
      fi
      rm -rf "$dir/io/verifier"
      if vm "$dir" copy-out --socket vm.sock /logs/verifier verifier; then cp -R "$dir/io/verifier/." "$dir/verifier/"; fi
      count_oom "$dir" "${options[@]}"
      ;;
  esac
  return "$code"
}

cmd_down() {
  local slot=$1 release=${2:-keep}
  valid "$slot"
  local dir=$home/slots/$slot disk='' sep_disk='' cgroup=''
  case $release in
    keep | remove) ;;
    *) die "down keeps or removes the environment disk: $release" ;;
  esac
  if [ -f "$dir/disk" ]; then disk=$(cat "$dir/disk"); fi
  if [ -f "$dir/separate/up" ]; then read -r _ _ _ sep_disk <"$dir/separate/up" || true; fi
  stop_hand "$slot"
  reap "$dir"
  compose_down "$dir"
  stop_process "$dir" vm.pid
  stop_process "$dir" use.pid
  stop_process "$dir" relay.pid
  if [ -s "$dir/cgroup" ]; then cgroup=$(cat "$dir/cgroup"); fi
  if [ -n "$cgroup" ]; then empty "$cgroup"; fi
  rm -rf "$dir"
  if [ "$release" = remove ]; then
    if [ -n "$disk" ]; then drop_disk "$disk" || true; fi
    if [ -n "$sep_disk" ] && [ "$sep_disk" != "$disk" ]; then drop_disk "$sep_disk" || true; fi
  fi
}

cmd_prune() {
  local mode=${1:-remove} base blob
  case $mode in
    dry-run | remove) ;;
    *) die "prune takes dry-run or nothing: $mode" ;;
  esac
  for base in "$disks"/*.ext4; do
    [ -f "$base" ] || continue
    base=${base%.ext4}
    if [ "$mode" = dry-run ]; then
      if disk_referenced "$base" || ! flock -xn "$base.use" true; then printf 'used disk %s\n' "$base.ext4"; else printf 'unused disk %s\n' "$base.ext4"; fi
    elif drop_disk "$base"; then
      rm -f "$base.use" "$base.lock"
      printf 'removed disk %s\n' "$base.ext4"
    else
      printf 'kept disk %s\n' "$base.ext4"
    fi
  done
  for base in "$cache"/verifier/*; do
    [ -d "$base" ] || continue
    if [ "$mode" = dry-run ]; then
      printf 'verifier cache %s\n' "$base"
    else
      rm -rf "$base"
      printf 'removed verifier cache %s\n' "$base"
    fi
  done
  for blob in "$cache"/blobs/*; do
    [ -f "$blob" ] || continue
    if [ "$mode" = dry-run ]; then
      printf 'cached blob %s\n' "$blob"
    else
      rm -f "$blob"
      printf 'removed blob %s\n' "$blob"
    fi
  done
}

cmd_destroy() {
  local attempt cgroup dir link real
  real=$(readlink -f "$home" 2>/dev/null) || real=$home
  stop_group "$home" runner.pid
  for dir in "$home" "$home"/slots/*/; do
    [ -d "$dir" ] || continue
    compose_down "$dir" || true
    reap "$dir" || true
    stop_process "$dir" relay.pid || true
    stop_process "$dir" vm.pid || true
    stop_process "$dir" use.pid || true
    if [ -s "$dir/link" ]; then
      link=$(cat "$dir/link" 2>/dev/null) || link=''
      if [ -n "$link" ]; then
        compose_firewall_del "$link" || true
        ip link delete "$link" 2>/dev/null || true
      fi
    fi
    if [ -s "$dir/net.peer" ]; then
      link=$(cat "$dir/net.peer" 2>/dev/null) || link=''
      if [ -n "$link" ]; then ip link delete "$link" 2>/dev/null || true; fi
    fi
    cgroup=$(cat "$dir/cgroup" 2>/dev/null) || cgroup=''
    if [ -n "$cgroup" ]; then empty "$cgroup" || true; fi
  done
  pkill -KILL -f "$home/rt/nanocode hand" >/dev/null 2>&1 || true
  pkill -KILL -f "$krun/nanoeval-krun vm " >/dev/null 2>&1 || true
  stop_home_processes "$real"
  unmount_home "$real"
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    [ -e "$home" ] || return 0
    rm -rf "$home" 2>/dev/null && [ ! -e "$home" ] && return 0
    stop_home_processes "$real"
    unmount_home "$real"
    sleep 0.1
  done
  rm -rf "$home"
}

reward() {
  local file=$1/verifier/reward.txt json=$1/verifier/reward.json value
  if [ -f "$file" ]; then
    value=$(tr -d ' \n\r' <"$file")
    if [[ $value =~ ^-?[0-9]+(\.[0-9]+)?$ ]]; then
      printf '%s' "$value"
      return
    fi
  fi
  if [ -f "$json" ]; then
    value=$(tr '\n\r' '  ' <"$json" | sed -n 's/.*"reward"[[:space:]]*:[[:space:]]*\(-\{0,1\}[0-9][0-9]*\(\.[0-9][0-9]*\)\{0,1\}\).*/\1/p')
    if [[ $value =~ ^-?[0-9]+(\.[0-9]+)?$ ]]; then
      printf '%s' "$value"
      return
    fi
  fi
  printf 'null'
}

oom() {
  local value
  value=$(cat "$1/oom" 2>/dev/null) || true
  if [[ $value =~ ^[0-9]+$ ]]; then printf '%s' "$value"; else printf 'null'; fi
}

free_disk() {
  local paths=("$home")
  if [ -d "$cache" ]; then paths+=("$cache"); fi
  df --output=avail -BM "${paths[@]}" 2>/dev/null | awk 'NR > 1 { free = $1 + 0; if (least == "" || free < least) least = free } END { print least == "" ? 0 : least }'
}

count_oom() {
  local dir=$1
  shift
  if [ -s "$dir/cgroup" ]; then
    awk '$1 == "oom_kill" { print $2 }' "$(cat "$dir/cgroup")/memory.events" >"$dir/oom"
  elif [ "$(cat "$dir/backend")" = krun ]; then
    vm "$dir" exec "$@" --user 0 -- /opt/nanoeval/krun/boot/nanoeval-krun-guest oom-kills >"$dir/oom" 2>/dev/null || true
  fi
}

cmd_oom() {
  local slot=$1
  valid "$slot"
  local dir=$home/slots/$slot options=()
  [ "$(state "$dir/up.status")" = exit:0 ] || return 0
  case $(cat "$dir/backend") in
    krun | ns)
      mapfile -t options < <(guest_options "$dir")
      count_oom "$dir" "${options[@]}"
      ;;
  esac
}

cmd_gone() {
  local slot=$1 pid
  valid "$slot"
  local dir=$home/slots/$slot
  [ "$(state "$dir/up.status")" = exit:0 ] || return 0
  pid=$(cat "$dir/vm.pid" 2>/dev/null) || return 0
  if ! kill -0 "$pid" 2>/dev/null || ! grep -q '^VmSize:' "/proc/$pid/status" 2>/dev/null; then printf 'the %s slot %s is not running any more: its process %s is gone\n' "$(cat "$dir/backend")" "$slot" "$pid"; fi
}

cmd_status() {
  local first=1 dir slot
  printf '{"disk_mb":%s,"setup":"%s","slots":{' "$(free_disk)" "$(state "$home/setup.status")"
  for dir in "$home"/slots/*/; do
    [ -d "$dir" ] || continue
    dir=${dir%/}
    slot=${dir##*/}
    [ "$first" = 1 ] || printf ','
    first=0
    printf '"%s":{"hand":"%s","oom":%s,"reward":%s,"solve":"%s","up":"%s","verify":"%s"}' \
      "$slot" "$(state "$dir/hand.status")" "$(oom "$dir")" "$(reward "$dir")" "$(state "$dir/solve.status")" "$(state "$dir/up.status")" "$(state "$dir/verify.status")"
  done
  printf '}}\n'
}

cmd_log() {
  local slot=$1 phase=$2 bytes=${3:-65536} file size
  case $phase in
    setup) file=$home/setup.log ;;
    up | hand | solve | verify)
      valid "$slot"
      file=$home/slots/$slot/$phase.log
      ;;
    agent)
      valid "$slot"
      file=$home/slots/$slot/agent.err
      ;;
    judge)
      valid "$slot"
      file=$home/slots/$slot/verifier/judge-request.json
      ;;
    *) die "unknown log: $phase" ;;
  esac
  [ -f "$file" ] || return 0
  size=$(stat -c %s "$file")
  if [ "$size" -gt "$bytes" ]; then printf 'nanoeval-slot: the last %s of the %s bytes of this log follow\n' "$bytes" "$size"; fi
  tail -c "$bytes" "$file"
}

cmd_files() {
  local slot=$1
  valid "$slot"
  local dir=$home/slots/$slot/verifier
  [ -d "$dir" ] || return 0
  (cd "$dir" && find . -type f ! -name $'*[\t\n]*' -printf '%s\t%P\n' | LC_ALL=C sort -t $'\t' -k 2)
}

cmd_file() {
  local slot=$1 path=$2
  valid "$slot"
  local dir file
  dir=$(readlink -f "$home/slots/$slot/verifier")
  file=$(readlink -f "$dir/$path")
  [ -f "$file" ] && [ "${file#"$dir"/}" != "$file" ] || die "slot $slot has no verifier file $path"
  base64 -w 0 "$file"
}

command=${1:-}
[ -n "$command" ] || die 'usage: nanoeval-slot <probe|setup|tools|agents|up|fork|hand|preflight|agent|solve|verify|oom|gone|down|drop|destroy|prune|status|log|files|file> ...'
shift
case $command in
  probe | setup | _setup | tools | agents | up | _up | fork | _fork | _ns | drop | _drop | hand | _hand | preflight | agent | _agent | solve | _solve | verify | _verify | oom | gone | down | destroy | prune | status | log | files | file)
    "cmd_$command" "$@"
    ;;
  *) die "unknown command: $command" ;;
esac
