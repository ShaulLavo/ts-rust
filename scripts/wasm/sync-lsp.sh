#!/usr/bin/env bash
# The two jobs start at the same fork revision. Only the read-only job checks out a candidate.
set -euo pipefail
if [[ ${1:-} == help ]]; then
  echo 'Usage in sync-wasm-lsp.yml: sync-lsp.sh plan | pack | publish'
  exit 0
fi
export GH_REPO=ShaulLavo/ts-rust
[[ $GITHUB_REPOSITORY == "$GH_REPO" && $GITHUB_REF == refs/heads/main ]]
[[ $GITHUB_EVENT_NAME == schedule || $GITHUB_EVENT_NAME == workflow_dispatch ]]
fork="https://github.com/$GH_REPO.git"
prefix=wasm-lsp-v0.1.
bot=(-c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com')
out="$RUNNER_TEMP/wasm-lsp"
files=(ts-rust-wasm.tgz ts_rust.wasm LICENSE NOTICE.txt SOURCE)

# Substitute the fork's workflows *before* merging. A conflict anywhere else must fail.
# The temporary commit only provides a tree. The public merge has the real upstream parent.
merge_upstream() {
  local upstream=$1 filtered tree timestamp
  local GIT_INDEX_FILE GIT_AUTHOR_DATE GIT_COMMITTER_DATE
  export GIT_INDEX_FILE="$RUNNER_TEMP/sync-index"
  git read-tree "$upstream"
  git restore --source="$base" --staged -- .github/workflows
  filtered=$(git "${bot[@]}" commit-tree "$(git write-tree)" -p "$upstream" -m 'Keep fork workflows')
  tree=$(git merge-tree --write-tree "$base" "$filtered") || {
    echo "Cannot merge upstream $upstream into $base. Resolve source conflicts manually." >&2
    exit 1
  }
  git diff --quiet "$base" "$tree" -- .github/workflows scripts/wasm/{sync,test}-lsp.sh
  timestamp=$(git log -1 --format=%ct "$base" "$upstream")
  export GIT_AUTHOR_DATE="@$timestamp +0000" GIT_COMMITTER_DATE="@$timestamp +0000"
  candidate=$(git "${bot[@]}" commit-tree "$tree" -p "$base" -p "$upstream" -m "Merge pingdotgg/ts-rust at $upstream")
}

latest_patch() {
  awk -v p="$prefix" 'index($0,p) == 1 && substr($0,length(p)+1) ~ /^[1-9][0-9]*$/' | sort -V | tail -1
}

plan() {
  local latest published previous upstream stamp released
  git fetch --no-tags "$fork" refs/heads/main
  base=$(git rev-parse FETCH_HEAD)
  releases=$(gh api --paginate "repos/$GH_REPO/releases?per_page=100" --jq '.[] | [.tag_name, .draft] | @tsv')
  latest=$(git tag --list "$prefix*" | latest_patch)
  published=$(awk '$2 == "false" { print $1 }' <<< "$releases" | latest_patch)
  previous=${published##*.}
  tag="$prefix$(( ${previous:-0} + 1 ))"

  if [[ -n $published ]]; then
    released=$(git rev-parse "refs/tags/$published^{commit}")
    git merge-base --is-ancestor "$released" "$base"
  fi

  if [[ $latest != "$published" ]]; then
    # The atomic push succeeded but publication stopped. Reuse the sealed artifact,
    # even when another commit has arrived or the compiler toolchain has changed.
    [[ $latest == "$tag" && $(git cat-file -t "refs/tags/$tag") == tag ]]
    candidate=$(git rev-parse "refs/tags/$tag^{commit}")
    git merge-base --is-ancestor "$candidate" "$base"
    stamp=$(git for-each-ref --format='%(subject)' "refs/tags/$tag")
    [[ $stamp =~ ^SHA256SUMS\ ([0-9a-f]{64})\ artifact\ ([1-9][0-9]*)$ ]]
    saved_sums=${BASH_REMATCH[1]}
    saved_id=${BASH_REMATCH[2]}
    echo "Resuming $tag at $candidate."
    return
  fi

  candidate=$base
  if [[ $GITHUB_EVENT_NAME == schedule ]]; then
    git fetch --no-tags https://github.com/pingdotgg/ts-rust.git refs/heads/main
    upstream=$(git rev-parse FETCH_HEAD)
    if git merge-base --is-ancestor "$upstream" "$base"; then
      echo 'Fork main already includes upstream main.'
      exit 0
    fi
    merge_upstream "$upstream"
  elif [[ ${released:-} == "$candidate" ]]; then
    echo "Already released as $latest."
    exit 0
  fi
  [[ $GITHUB_SHA == "$base" ]] || { echo 'Fork main moved. Start a new run.' >&2; exit 1; }
}

provenance() {
  git show -s --format='commit %H%ntree %T%nparents %P' "$SOURCE"
}

pack() {
  [[ $(git rev-parse HEAD) == "$SOURCE" ]]
  git diff --quiet HEAD
  mkdir "$out"
  (cd npm/wasm && npm pack --ignore-scripts --pack-destination "$out")
  mv "$out"/*.tgz "$out/ts-rust-wasm.tgz"
  cp npm/wasm/{ts_rust.wasm,LICENSE,NOTICE.txt} "$out/"
  provenance > "$out/SOURCE"
  cd "$out"
  for file in ts_rust.wasm LICENSE NOTICE.txt; do
    tar -xOf ts-rust-wasm.tgz "package/$file" | cmp - "$file"
  done
  sha256sum "${files[@]}" > SHA256SUMS
  echo "sums=$(sha256sum SHA256SUMS | cut -d' ' -f1)" >> "$GITHUB_OUTPUT"
}

verify() {
  [[ $SOURCE == "$candidate" && $ARTIFACT =~ ^[1-9][0-9]*$ && $SUMS =~ ^[0-9a-f]{64}$ ]]
  [[ -z ${saved_sums:-} || $SUMS == "$saved_sums" ]]
  mkdir "$out"
  gh api "repos/$GH_REPO/actions/artifacts/$ARTIFACT/zip" > "$RUNNER_TEMP/wasm-lsp.zip"
  # Extract only known data files. Never execute or follow links from the build job.
  for file in "${files[@]}" SHA256SUMS; do
    unzip -p "$RUNNER_TEMP/wasm-lsp.zip" "$file" > "$out/$file"
  done
  provenance | cmp - "$out/SOURCE"
  (cd "$out" && echo "$SUMS  SHA256SUMS" | sha256sum -c - && sha256sum "${files[@]}" | cmp - SHA256SUMS)
}

publish() {
  local id notes draft
  notes="Built from $candidate. The SHA-256 digest of SHA256SUMS is $SUMS."
  draft=$(awk -v t="$tag" '$1 == t && $2 == "true" { print $1 }' <<< "$releases")
  if [[ -z ${saved_id:-} ]]; then
    [[ -z $draft ]] || { echo "An unrelated draft already uses $tag." >&2; exit 1; }
    git "${bot[@]}" tag -a "$tag" "$candidate" -m "SHA256SUMS $SUMS artifact $ARTIFACT"
    git -c credential.helper= -c 'credential.helper=!gh auth git-credential' \
      push --atomic "$fork" "$candidate:refs/heads/main" "refs/tags/$tag"
  fi
  if [[ -z $draft ]]; then
    gh release create "$tag" --verify-tag --draft --title "Wasm LSP ${tag#wasm-lsp-v}" \
      --notes "$notes"
  fi
  id=$(gh release view "$tag" --json isDraft,databaseId,body |
    jq -er --arg notes "$notes" 'select(.isDraft and .body == $notes) | .databaseId')
  [[ $id =~ ^[1-9][0-9]*$ ]]
  cd "$out"
  gh release upload "$tag" --clobber "${files[@]}" SHA256SUMS
  gh api --paginate "repos/$GH_REPO/releases/$id/assets" --jq '.[] | "\(.digest)  \(.name)"' |
    sort > "$RUNNER_TEMP/uploaded"
  sha256sum "${files[@]}" SHA256SUMS | sed 's/^/sha256:/' | sort | diff - "$RUNNER_TEMP/uploaded"
  gh release edit "$tag" --draft=false --latest
}

case $1 in
  plan)
    plan
    echo "source=$candidate" >> "$GITHUB_OUTPUT"
    # After artifact expiry a rebuild must still match the digest on the existing tag.
    if [[ -n ${saved_id:-} ]] &&
      gh api "repos/$GH_REPO/actions/artifacts/$saved_id" --jq .expired | grep -Fxq false; then
      printf 'artifact=%s\nsums=%s\n' "$saved_id" "$saved_sums" >> "$GITHUB_OUTPUT"
    else
      echo 'build=true' >> "$GITHUB_OUTPUT"
    fi
    ;;
  pack) pack ;;
  publish) plan; verify; publish ;;
  *) exit 1 ;;
esac
