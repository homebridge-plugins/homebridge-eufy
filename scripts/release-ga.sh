#!/usr/bin/env bash
# Stable patch release (maintainers): master + the eufy SDK pinned to a published version.
# Usage: scripts/release-ga.sh <X.Y.Z> <sdk-version> <notes.md> <pr-body.md>
# Re-runnable: each step skips once done. Works in its own worktree, so the checkout it runs from is untouched.
# Once released, beta-X.Y.Z (holding the changelog commit) is folded into the newest open beta and deleted.
# Merging master into that beta stays by hand: the pin conflicts, and the beta keeps its own version.
set -euo pipefail
v=$1 sdk=$2 notes=$(realpath "$3") body=$(realpath "$4")
R=homebridge-plugins/homebridge-eufy B=beta-$v W=${TMPDIR:-/tmp}/hb-ga-$v pkg=@mega-yfue/eufy-sdk
repo=$(git rev-parse --show-toplevel)
cd "$repo"
git fetch -q origin

# 0. The pin commit on master, verified against the published tarball.
if [ ! -d "$W" ]; then
  gh release view "v$v" -R $R >/dev/null 2>&1 && { echo "v$v is already released"; exit 1; }
  git worktree add -q -B "ga-$v" "$W" origin/master
  cd "$W" && npm ci >/dev/null 2>&1
  lock=$(mktemp -d) && cp package.json package-lock.json "$lock/"
  (cd "$lock" && npm install --prefer-online --package-lock-only --save-exact --ignore-scripts "$pkg@$sdk" >/dev/null)
  cp "$lock/package.json" "$lock/package-lock.json" . && rm -rf "$lock"
  tgz=${TMPDIR:-/tmp}/$(npm pack "$pkg@$sdk" --prefer-online --pack-destination "${TMPDIR:-/tmp}" --min-release-age=0 2>/dev/null | tail -1)
  rm -rf "node_modules/$pkg" && mkdir -p "node_modules/$pkg" && tar xzf "$tgz" --strip-components=1 -C "node_modules/$pkg" && rm -f "$tgz"
  npm run verify >"$W.verify.log" 2>&1 || { tail -30 "$W.verify.log"; exit 1; }
  npm run qualify:release 2>&1 | tail -1
  npm version "$v" --no-git-tag-version --allow-same-version >/dev/null
  git commit -q -am "chore(deps): pin the eufy SDK to $sdk"
fi
cd "$W" && git fetch -q origin
pin=$(git rev-parse HEAD)
{ [ "$(git rev-parse HEAD~1)" = "$(git rev-parse origin/master)" ] || git merge-base --is-ancestor HEAD origin/master; } ||
  { echo "the pin commit is neither on top of master nor in it: rm the worktree and start over"; exit 1; }

# 1. beta-X.Y.Z = the pin commit.
git merge-base --is-ancestor HEAD "origin/$B" 2>/dev/null || git push -q origin "HEAD:refs/heads/$B"
# 2. Release PR, found by its head (the branch is reused for side PRs), merged with the admin bypass.
pr=$(gh pr list -R $R --head $B --base master --state all --json number,headRefOid --jq ".[]|select(.headRefOid==\"$pin\").number")
[ -n "$pr" ] || pr=$(gh pr create -R $R -B master -H $B -t "chore(release): $v" -F "$body" | sed 's#.*/##')
echo "PR #$pr"
if [ "$(gh pr view "$pr" -R $R --json state --jq .state)" = OPEN ]; then
  gh pr checks "$pr" -R $R --watch --fail-fast >/dev/null || { echo "PR checks failed"; exit 1; }
  gh pr merge "$pr" -R $R --merge --admin --match-head-commit "$pin"
fi
sha=$(gh pr view "$pr" -R $R --json mergeCommit --jq .mergeCommit.oid)
[ ${#sha} -eq 40 ] || { echo "no merge commit"; exit 1; }
git fetch -q origin && git merge-base --is-ancestor "$pin" "$sha" || { echo "merge ${sha:0:7} does not contain the pin, no release"; exit 1; }
# 3. Auto-delete removed the branch; the release's changelog job pushes there.
git ls-remote --exit-code --heads origin $B >/dev/null || git push -q origin "$sha:refs/heads/$B"
# 4. CI never runs on a master push: the merge commit's run comes from that branch push.
for _ in $(seq 30); do
  run=$(gh run list -R $R -w CI -e push -c "$sha" -L 1 --json databaseId --jq '.[0].databaseId // empty'); [ -n "$run" ] && break; sleep 10
done
[ -n "$run" ] || { echo "no CI run on ${sha:0:7}"; exit 1; }
gh run watch "$run" -R $R --exit-status >/dev/null || { echo "CI failed on ${sha:0:7}, no release"; exit 1; }
gh release view "v$v" -R $R >/dev/null 2>&1 || gh release create "v$v" -R $R --target "$sha" -t "v$v" -F "$notes"
sleep 15
rel=$(gh run list -R $R -w Release -b "v$v" -L 1 --json databaseId --jq '.[0].databaseId')
gh run watch "$rel" -R $R --exit-status >/dev/null || { echo "Release run failed"; exit 1; }
for _ in $(seq 40); do
  tag=$(curl -s "https://registry.npmjs.org/@homebridge-plugins%2fhomebridge-eufy" | jq -r '."dist-tags".latest')
  [ "$tag" = "$v" ] && break; sleep 15
done
[ "$tag" = "$v" ] || { echo "npm latest is still $tag"; exit 1; }
echo "$v on npm latest"

# 5. The changelog job commits the entry to beta-X.Y.Z: fold it into the newest open beta, then delete the branch.
if git ls-remote --exit-code --heads origin "$B" >/dev/null; then
  nb=$(git ls-remote --heads origin 'beta-*' | sed 's#.*refs/heads/##' | grep -vx "$B" | sort -V | tail -1)
  for _ in $(seq 20); do
    git fetch -q origin
    git log --format=%s "$sha..origin/$B" | grep -qx "docs(changelog): add $v" && break; sleep 15
  done
  git log --format=%s "$sha..origin/$B" | grep -qx "docs(changelog): add $v" || { echo "no changelog commit on $B yet: re-run later"; exit 1; }
  git switch -q --detach "origin/$nb"
  if ! git merge -q --no-edit -m "Merge branch '$B' into $nb" "origin/$B" >/dev/null 2>&1; then
    [ "$(git diff --name-only --diff-filter=U)" = CHANGELOG.md ] || { echo "folding $B into $nb conflicts beyond CHANGELOG.md"; exit 1; }
    # Keep the beta's changelog and put this entry above the previous stable one, newest version first.
    git checkout -q --ours CHANGELOG.md
    E=$(git diff "$sha" "origin/$B" -- CHANGELOG.md | grep -v '^+++' | sed -n 's/^+//p') \
      awk '!done && /^## [0-9]+\.[0-9]+\.[0-9]+ /{print ENVIRON["E"]; print ""; done=1} {print}' CHANGELOG.md >CHANGELOG.md.new
    mv CHANGELOG.md.new CHANGELOG.md && git add CHANGELOG.md && git commit -q --no-edit
  fi
  git push -q origin "HEAD:refs/heads/$nb"
  git fetch -q origin && git merge-base --is-ancestor "origin/$B" "origin/$nb" && git push -q origin --delete "$B"
  echo "$B folded into $nb and deleted"
fi
cd "$repo" && git worktree remove --force "$W" && git branch -D "ga-$v" >/dev/null
