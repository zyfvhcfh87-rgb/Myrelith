# Issue #200 failed browser attempts

The four early failure bundles contained 37,313,531 bytes of traces, screenshots,
source snapshots and logs. They remain in Git history. The current tree keeps
the diagnoses, original outcomes, archive hashes and subsequent acceptance
evidence. The temporary paths in the original reports describe the test machine
at the time of each run.

| Original bundle | Stopping point and outcome | Metadata |
| --- | --- | --- |
| `g3-1fff897-first-failure.tar.gz` | [Text content locator timed out](g3-first-authoring-failure.md). 0 passed, 1 failed, 5 unrun. Recovery also showed an error. | [SHA-256](g3-1fff897-first-failure.sha256.json) |
| `g3-cd24868-motion-failure.tar.gz` | [Motion preview stayed disabled](g3-motion-strictmode-failure.md). 2 passed, 1 failed, 3 unrun. | [SHA-256](g3-cd24868-motion-failure.sha256.json) |
| `keyboard-b2fc657-first-failure.tar.gz` | [Safe-guide label overflow](keyboard-first-failure.md). 0 passed, 1 failed, 3 unrun. | [SHA-256](keyboard-b2fc657-first-failure.sha256.json) |
| `keyboard-4727236-second-failure.tar.gz` | [Home left the closed select unchanged](keyboard-second-failure.md). 0 passed, 1 failed, 3 unrun. | [SHA-256](keyboard-4727236-second-failure.sha256.json) |

Subsequent runs covered [six functional flows](g3-functional-results.md) and
[staged keyboard checks](keyboard-results.md). Native Mac font-popup selection
remains unverified.

## Recover a raw bundle

From the repository root in a clone containing the pre-cleanup commit, substitute
any filename from the table. Compare the result to the corresponding metadata.

```sh
file=keyboard-b2fc657-first-failure.tar.gz
mkdir -p .tmp
git show "7d7773d93fe2141b68b6bfb28e13db1a1a11f4f7:docs/evidence/issue200/$file" > ".tmp/$file"
shasum -a 256 ".tmp/$file"
```
