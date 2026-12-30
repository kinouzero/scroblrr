#!/usr/bin/env bash
# Version aliases follow the latest publication. Preserve the first build of each revision.
set -euo pipefail
version=${VERSION:?}
revision=${GITHUB_SHA:?}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $revision =~ ^[a-f0-9]{40}$ && $GITHUB_REF_NAME == "v$version" ]]
source="oci-archive:$RUNNER_TEMP/scroblrr.tar"
registry=docker://docker.io/kinouzero/scroblrr
expected=$(skopeo inspect --raw "$source" | sha256sum | cut -d' ' -f1)
output=$(mktemp -d)
trap 'rm -rf "$output"' EXIT

read_digest() {
  if skopeo inspect --raw "$registry:$1" > "$output/manifest" 2> "$output/error"; then
    sha256sum "$output/manifest" | cut -d' ' -f1
  elif grep -Eiq 'manifest unknown|MANIFEST_UNKNOWN' "$output/error"; then
    echo missing
  else
    echo "Unable to verify existing image $1. Stopping publication." >&2
    return 1
  fi
}

tags=("sha-$revision" "$version" "$GITHUB_REF_NAME")
observed=()
for tag in "${tags[@]}"; do
  actual=$(read_digest "$tag")
  observed+=("$actual")
done

for i in "${!tags[@]}"; do
  tag=${tags[i]}
  actual=$(read_digest "$tag")
  if [[ $actual == "$expected" ]]; then continue; fi
  if [[ $actual != "${observed[i]}" ]]; then
    echo "Image $tag changed during publication. Stopping." >&2
    exit 1
  fi
  if [[ $tag == sha-* && $actual != missing ]]; then
    echo "Keeping the original build for $tag at sha256:$actual"
    continue
  fi
  skopeo copy --all --preserve-digests --retry-times 3 "$source" "$registry:$tag"
  [[ $(read_digest "$tag") == "$expected" ]]
done
echo "kinouzero/scroblrr@sha256:$expected"
