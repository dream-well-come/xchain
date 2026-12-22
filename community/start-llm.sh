#!/usr/bin/env bash
# 仅在本机启动。首次准备权重时可使用 --prepare，日常运行不访问外网。
set -euo pipefail
export LC_ALL=C
cd "$(dirname "$0")"
mkdir -p models/generative
cd models/generative
model=Qwen2.5-1.5B-Instruct-Q4_K_M.gguf
digest=6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e
verified() { [[ -f "$1" && "$(openssl dgst -sha256 "$1")" == *" $2" ]]; }
download() {
  if verified "$1" "$2"; then return; fi
  curl -fSL --retry 2 -C - -o "$1.part" "$3"
  verified "$1.part" "$2" || { echo "SHA-256 mismatch: $1" >&2; exit 1; }
  mv "$1.part" "$1"
}
if [[ "${1:-}" == --prepare ]]; then
  download "$model" "$digest" https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/91cad51170dc346986eccefdc2dd33a9da36ead9/qwen2.5-1.5b-instruct-q4_k_m.gguf
  if [[ "$(uname -sm)" == 'Darwin x86_64' ]]; then
    download llama-b5046.zip 49ccbdfdc1c03371ba669753e43a4a1fd4f9b1606b502d724f36b5587777ee68 https://github.com/ggml-org/llama.cpp/releases/download/b5046/llama-b5046-bin-macos-x64.zip
    unzip -oq llama-b5046.zip 'build/bin/LICENSE*' 'build/bin/lib*.dylib' build/bin/llama-server
  fi
  exit
fi
verified "$model" "$digest" || { echo '请先运行 bash community/start-llm.sh --prepare' >&2; exit 1; }
server=llama-server
if [[ -x build/bin/llama-server ]]; then server=build/bin/llama-server; fi
command -v "$server" >/dev/null || { echo '请先安装 llama.cpp 的 llama-server' >&2; exit 1; }
echo 'Qwen2.5-1.5B-Instruct · http://127.0.0.1:18081'
exec "$server" -m "$model" --alias qwen2.5-1.5b --host 127.0.0.1 --port 18081 -c 4096 -np 1 --no-webui --log-disable
