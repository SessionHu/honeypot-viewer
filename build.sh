#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$ROOT"

usage() {
  cat <<'EOF'
Usage: ./build.sh [command] [options]

Commands:
  all       build the frontend and CGI backend (default)
  web       build the frontend
  cgi       build the CGI backend
  package   build everything and create a deployment archive
  doctor    check required build tools
  clean     remove generated files
  help      show this help

CGI options (./build.sh cgi):
  --install-deps install build dependencies using apt or apk
  --setcap       set capabilities on cgi-bin/status after building

Examples:
  npm ci
  ./build.sh doctor
  ./build.sh
  ./build.sh cgi --install-deps
  ./build.sh package
  ./build.sh clean

Set LTO=0 to disable full LTO if the local linker has no compatible plugin
EOF
}

log() {
  printf '\n==> %s\n' "$*"
}

fail() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

need() {
  command -v "$1" >/dev/null 2>&1 || fail "missing required command: $1"
}

check_web_tools() {
  need node
  need npm
  [ -d node_modules ] || fail 'frontend dependencies are missing; run npm ci first'
}

check_cgi_tools() {
  need "$LDC"
  need "$CC"
  need "$STRIP"
  [ -f cgi-src/status.d ] || fail 'missing cgi-src/status.d'
}

check_package_tools() {
  need tar
  need zstd
  need sha256sum
  need install
  need mktemp
  need mv
  need basename
  need rm
  need date
  need uname
  need sed
}

build_web() {
  check_web_tools
  log 'building frontend'
  npm run build:web
}

build_cgi() {
  install_deps=0
  set_cap=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --install-deps) install_deps=1 ;;
      --setcap) set_cap=1 ;;
      -h|--help) usage; exit 0 ;;
      *) usage >&2; fail "unknown CGI option: $1" ;;
    esac
    shift
  done

  if [ "$install_deps" -eq 1 ]; then
    install_cgi_dependencies
  fi
  check_cgi_tools
  log 'building dynamically linked CGI backend'
  mkdir -p cgi-bin
  flags='-O3 -release'
  if [ "${LTO:-1}" != 0 ]; then
    flags="$flags -flto=full"
  fi
  # flags are intentionally split into compiler arguments
  # shellcheck disable=SC2086
  "$LDC" $flags cgi-src/status.d -of=cgi-bin/status
  "$STRIP" --strip-all cgi-bin/status
  rm -f cgi-bin/status.o

  if [ "$set_cap" -eq 1 ]; then
    need setcap
    need getcap
    log 'setting process inspection capabilities'
    setcap cap_sys_ptrace,cap_dac_read_search=ep cgi-bin/status
    getcap cgi-bin/status
  else
    log 'capabilities unchanged; set them on the final deployment file if required'
  fi
  log "backend ready: $ROOT/cgi-bin/status (stripped)"
}

install_cgi_dependencies() {
  if command -v apt-get >/dev/null 2>&1; then
    [ "$(id -u)" -eq 0 ] || fail '--install-deps with apt-get requires root'
    packages='gcc ldc llvm-dev libcurl4-openssl-dev libcap2-bin zstd'
    apt-get update
    apt-get install -y --no-install-recommends $packages
  elif command -v apk >/dev/null 2>&1; then
    [ "$(id -u)" -eq 0 ] || fail '--install-deps with apk requires root'
    packages='build-base ldc llvm-dev curl-dev libcap-utils zstd'
    apk add --no-cache $packages
  else
    fail 'unsupported package manager; install LDC, a C linker, LLVM LTO tools, and zstd manually'
  fi
}

build_all() {
  build_web
  build_cgi
}

package_build() {
  check_package_tools
  [ -x cgi-bin/status ] || fail 'CGI binary is missing; build it first'
  [ -f public/index.html ] || fail 'missing public/index.html'
  [ -f public/dist/bundle.js ] || fail 'frontend bundle is missing; build it first'
  [ -f README.md ] || fail 'missing README.md'
  [ -f LICENSE ] || fail 'missing LICENSE'

  package_kind=dynamic
  timestamp=$(date -u +%Y%m%d-%H%M%S)
  output_dir=${BUILD_OUTPUT_DIR:-dist}
  mkdir -p "$output_dir"
  archive="$output_dir/honeypot-viewer-$timestamp-$package_kind.tar.zst"
  archive_tmp="$archive.tmp.$$"
  checksum_tmp="$archive.sha256.tmp.$$"
  tar_tmp="$output_dir/.honeypot-viewer-package.$$.tar"
  stage=$(mktemp -d "$output_dir/.honeypot-viewer-package.XXXXXX")
  cleanup() {
    rm -rf "$stage"
    rm -f "$archive_tmp" "$checksum_tmp" "$tar_tmp"
  }
  trap cleanup EXIT
  trap 'exit 1' HUP INT TERM

  mkdir -p "$stage/cgi-bin" "$stage/public/dist"
  install -m 0755 cgi-bin/status "$stage/cgi-bin/status"
  install -m 0644 public/index.html "$stage/public/index.html"
  install -m 0644 public/dist/bundle.js "$stage/public/dist/bundle.js"
  if [ -f public/dist/bundle.js.map ]; then
    install -m 0644 public/dist/bundle.js.map "$stage/public/dist/bundle.js.map"
  fi
  install -m 0644 README.md "$stage/README.md"
  install -m 0644 LICENSE "$stage/LICENSE"

  cat > "$stage/DEPLOY.md" <<'EOF'
# deployment

Extract this archive into the application directory

```sh
tar --zstd -xvf honeypot-viewer-*.tar.zst
sha256sum -c SHA256SUMS
```

After copying the CGI binary to its final path, set and verify its capabilities

```sh
chmod 0755 cgi-bin/status
sudo setcap cap_sys_ptrace,cap_dac_read_search=ep cgi-bin/status
getcap cgi-bin/status
```

The archive intentionally does not store Linux file capabilities

Point the web server document root at `public` and configure `/cgi-bin/status` to execute `cgi-bin/status` through FastCGI

Run the CGI once and confirm it returns a JSON array before switching traffic
EOF

  {
    printf 'built_at_utc: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf 'backend_linkage: %s\n' "$package_kind"
    printf 'operating_system: %s\n' "$(uname -s)"
    printf 'architecture: %s\n' "$(uname -m)"
    printf 'backend_compiler: %s\n' "${LDC:-ldc2}"
    printf 'frontend_node: %s\n' "$(node --version 2>/dev/null || printf unavailable)"
  } > "$stage/BUILD-INFO.txt"
  (cd "$stage" && sha256sum cgi-bin/status public/index.html public/dist/bundle.js README.md LICENSE > SHA256SUMS)
  [ ! -f "$stage/public/dist/bundle.js.map" ] || (cd "$stage" && sha256sum public/dist/bundle.js.map >> SHA256SUMS)

  log "creating $archive"
  tar -C "$stage" -cf "$tar_tmp" .
  zstd -19 -T0 "$tar_tmp" -o "$archive_tmp"
  mv "$archive_tmp" "$archive"
  (cd "$output_dir" && sha256sum "$(basename "$archive")") > "$checksum_tmp"
  mv "$checksum_tmp" "$archive.sha256"
  printf '\npackage ready\n  archive: %s\n  checksum: %s\n' "$archive" "$archive.sha256"
}

command_name=${1:-all}
if [ "$#" -gt 0 ]; then shift; fi
if [ "$command_name" != cgi ] && [ "$#" -gt 0 ]; then
  usage >&2
  fail "unexpected argument: $1"
fi
LDC=${LDC:-ldc2}
CC=${CC:-cc}
STRIP=${STRIP:-strip}

case "$command_name" in
  all)
    build_all
    ;;
  web)
    build_web
    ;;
  cgi)
    build_cgi "$@"
    ;;
  package)
    check_package_tools
    build_all
    package_build
    ;;
  doctor)
    check_web_tools
    check_cgi_tools
    check_package_tools
    log 'tool versions'
    node --version
    npm --version
    "${LDC:-ldc2}" --version | sed -n '1,2p'
    zstd --version | sed -n '1p'
    log 'build tools look ready'
    ;;
  clean)
    log 'removing generated build output'
    rm -rf cgi-bin public/dist dist
    ;;
  help|-h|--help)
    usage
    ;;
  *)
    usage >&2
    fail "unknown command: $command_name"
    ;;
esac
