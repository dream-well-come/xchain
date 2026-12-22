#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
cd "$(dirname "$0")"
mkdir -p models
cd models

verified() {
  [[ -f "$1" && "$(openssl dgst -sha256 "$1")" == *" $2" ]]
}

fetch_file() {
  local path=$1 hash=$2 url=$3
  if verified "$path" "$hash"; then return; fi
  mkdir -p "$(dirname "$path")"
  echo "Downloading $path"
  curl --http1.1 -fsSL --retry 2 -C - "$url" -o "$path.part"
  if ! verified "$path.part" "$hash"; then
    mv "$path.part" "$path.invalid"
    echo "SHA-256 mismatch: $path" >&2
    exit 1
  fi
  mv "$path.part" "$path"
}

while read -r path hash; do
  if verified "$path" "$hash"; then continue; fi
  fetch_file transformers-3.8.1.tgz 207714c36765b87accfd9b7b0672c3505805af97140990e0d9f8ac6e3cd5471e \
    https://registry.npmjs.org/@huggingface/transformers/-/transformers-3.8.1.tgz
  tar -xzf transformers-3.8.1.tgz --strip-components=1 "package/$path"
  verified "$path" "$hash" || { echo "SHA-256 mismatch: $path" >&2; exit 1; }
done <<'RUNTIME'
LICENSE cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30
dist/transformers.min.js aa5002b70e789798da263f5f99c62bd3e8fcd0c119258a493c40c180648365fa
dist/ort-wasm-simd-threaded.jsep.mjs 08fb86ec433c78bfb032c5d84a68b8e8e5a8d81268fa39e24314179a5767a5b9
dist/ort-wasm-simd-threaded.jsep.wasm c46655e8a94afc45338d4cb2b840475f88e5012d524509916e505079c00bfa39
RUNTIME

while read -r model file hash; do
  case "$model" in
    bge-small-zh-v1.5) revision=75c43b069aac4d136ba6bc1122f995fedcfd2781 ;;
    multilingual-e5-small) revision=761b726dd34fb83930e26aab4e9ac3899aa1fa78 ;;
  esac
  fetch_file "$model/$file" "$hash" "https://huggingface.co/Xenova/$model/resolve/$revision/$file"
done <<'MODELS'
bge-small-zh-v1.5 config.json d4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f
bge-small-zh-v1.5 tokenizer_config.json e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a
bge-small-zh-v1.5 tokenizer.json 48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26
bge-small-zh-v1.5 onnx/model_quantized.onnx 15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc
multilingual-e5-small config.json cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1
multilingual-e5-small tokenizer_config.json a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b
multilingual-e5-small tokenizer.json 0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39
multilingual-e5-small onnx/model_quantized.onnx f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193
MODELS
echo 'All local model files verified.'
