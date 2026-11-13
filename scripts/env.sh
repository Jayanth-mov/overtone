# Overtone build/runtime environment.  SOURCE this file, don't execute it:
#
#     . "/Volumes/Jayanth SSD/Etc/App/scripts/env.sh"
#
# Why this exists: the Mac's internal disk is nearly full (≈14 GB free), so every
# cache, Python environment, Node cache and model download must stay on this SSD.
# Sourcing this file routes all of them into the project folder and puts the
# project-local `uv` on PATH.  Works from bash and zsh.

if [ -n "${BASH_VERSION:-}" ]; then
  _ot_src="${BASH_SOURCE[0]}"
elif [ -n "${ZSH_VERSION:-}" ]; then
  eval '_ot_src="${(%):-%x}"'
else
  _ot_src="$0"
fi
_ot_root="$(cd "$(dirname "$_ot_src")/.." 2>/dev/null && pwd)"
if [ ! -f "$_ot_root/scripts/env.sh" ]; then
  _ot_root="/Volumes/Jayanth SSD/Etc/App"
fi
export OVERTONE_ROOT="$_ot_root"
unset _ot_src _ot_root

# Project-local tools (uv, uvx, uv-managed Pythons)
case ":$PATH:" in
  *":$OVERTONE_ROOT/.tools/bin:"*) ;;
  *) export PATH="$OVERTONE_ROOT/.tools/bin:$PATH" ;;
esac
# uv-managed Python interpreters stay in uv's default location on the internal disk (~100 MB each):
# unpacking them onto this exFAT volume fails. Everything else stays on the SSD.
export UV_PYTHON_PREFERENCE="only-managed"
export UV_CACHE_DIR="$OVERTONE_ROOT/.cache/uv"
export UV_NO_CACHE=1                # a cache would double the file count on exFAT (1 MB per file)
export UV_LINK_MODE="copy"            # exFAT has no hardlinks

# Disposable caches -> .cache/
export PIP_CACHE_DIR="$OVERTONE_ROOT/.cache/pip"
export npm_config_cache="$OVERTONE_ROOT/.cache/npm"
export XDG_CACHE_HOME="$OVERTONE_ROOT/.cache/xdg"
export MPLCONFIGDIR="$OVERTONE_ROOT/.cache/matplotlib"
export NUMBA_CACHE_DIR="$OVERTONE_ROOT/.cache/numba"
export PLAYWRIGHT_BROWSERS_PATH="$OVERTONE_ROOT/.cache/ms-playwright"

# Model weights needed at runtime -> models/ (or a folder you chose before sourcing this file).
# HF_HOME/TORCH_HOME always follow it: a global setting would put downloads on the internal disk.
export OVERTONE_MODELS_DIR="${OVERTONE_MODELS_DIR:-$OVERTONE_ROOT/models}"
export HF_HOME="$OVERTONE_MODELS_DIR/hf"
export TORCH_HOME="$OVERTONE_MODELS_DIR/torch"

# Song library / pipeline outputs -> data/
export OVERTONE_DATA_DIR="${OVERTONE_DATA_DIR:-$OVERTONE_ROOT/data}"

# Runtime behaviour (defaults; a value you set before sourcing this file wins)
export PYTORCH_ENABLE_MPS_FALLBACK="${PYTORCH_ENABLE_MPS_FALLBACK:-1}"   # unsupported Metal ops fall back to CPU
export TOKENIZERS_PARALLELISM="${TOKENIZERS_PARALLELISM:-false}"
# Privacy: always on.
export HF_HUB_DISABLE_TELEMETRY=1
export DO_NOT_TRACK=1
[ -f /etc/ssl/cert.pem ] && export SSL_CERT_FILE="${SSL_CERT_FILE:-/etc/ssl/cert.pem}"

mkdir -p "$OVERTONE_ROOT/.cache" "$OVERTONE_MODELS_DIR" "$OVERTONE_DATA_DIR" 2>/dev/null || true
