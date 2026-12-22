# Start coding agents inside tmux, so Agencia can show their live terminals.
# Only a new chat, a continued chat or a quoted prompt goes into tmux. Anything else runs as usual.
_agencia_start() {
  local arg chat=
  case "${2-}" in
    '' | -c | --continue | -r | --resume | resume | *' '*) chat=1 ;;
  esac
  for arg in "${@:2}"; do
    case "$arg" in -p | --print) chat= ;; esac
  done
  if [[ -z $chat || -n ${TMUX-} || ! -t 0 || ! -t 1 ]]; then
    command "$@"
    return
  fi
  # tmux reads a final ; in an argument as its own, so escape it. After an error, wait so the message can be read.
  tmux new-session -e "PATH=$PATH" -- bash -c \
    '"$@"; code=$?; case $code in 0 | 130) ;; *) read -rp "Stopped with error $code. Press Enter to close. " ;; esac' \
    agencia "${@/%;/\\;}"
}
claude() { _agencia_start claude "$@"; }
codex() { _agencia_start codex "$@"; }
grok() { _agencia_start grok "$@"; }
agy() { _agencia_start agy "$@"; }
opencode() { _agencia_start opencode "$@"; }
