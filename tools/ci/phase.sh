# Sourced by Linux provisioning steps. /proc/uptime is monotonic, including across subprocesses.
# Use a subshell/EXIT trap so a failed command keeps its status under errexit.
phase() (
  local label=$1 start end
  shift
  read -r start _ </proc/uptime
  printf 'START provision %s\n' "$label"
  finish() {
    read -r end _ </proc/uptime
    awk -v name="$label" -v start="$start" -v end="$end" -v status="$1" \
      'BEGIN {printf "END provision %s status=%d %.2fs\n", name, status, end-start}'
  }
  trap 'finish "$?"' EXIT
  "$@"
)
