# Glab Stacked Diffs

A VS Code extension for working with GitLab [stacked diffs](https://docs.gitlab.com/user/project/merge_requests/stacked_diffs/) (`glab stack`). It shows your stacks as a tree in the Source Control panel, where you can reorder, split and clean up diffs and commits without writing `git rebase` commands by hand.

```
∨ my-feature ← main
  ∨ ☑ Add API endpoint          !123
    > 1. Add route
    ∨ 2. Add tests
        api.test.ts             src A
  > ☐ Add UI                    no MR
```

> `glab stack` is an experimental feature of the GitLab CLI. This extension reads the metadata that glab stores in `.git/stacked/`, so a future glab release may break it.

## Requirements

- VS Code 1.90 or later
- Git 2.38 or later
- [GitLab CLI (`glab`)](https://gitlab.com/gitlab-org/cli), signed in with `glab auth login`

## Installation

Search for **Glab Stacked Diffs** in the Extensions view of VS Code, or run:

```sh
code --install-extension mhonda27.glab-stacked-diffs
```

To install from source instead:

```sh
npm install
npx @vscode/vsce package
code --install-extension glab-stacked-diffs-0.0.1.vsix
```

Then open the **Glab Stack** section in the Source Control panel.

## Getting started

1. Check out the branch you want to build on. It becomes the base branch of the stack.
2. Click **Create Stack** and enter a name.
3. Edit some files, then click **Save Diff** to save them as the first diff.
4. Repeat step 3 for each further diff.
5. Click **Sync Stack** to push the branches and create the merge requests.

## Toolbar

| Action | What it does |
|---|---|
| Refresh | Reloads the tree. It also reloads by itself when the stacks change. |
| Create Stack | Runs `glab stack create`. |
| Sync Stack | Runs `glab stack sync`. |
| Save Diff | Runs `glab stack save`. If nothing is staged, it asks which files to include. |
| Expand All Diffs | Opens all stacks and diffs, down to the list of commits. |

## Working with the tree

The tree has four levels: stacks, diffs, commits and files. Diffs and commits are listed oldest first. The current stack and the checked-out diff are green.

### Stacks

- **Switch to a stack:** hover over the stack and click the switch icon. This also checks out its newest diff, or the base branch if the stack has no diffs yet.

Right-click a stack:

- **Change Base Branch...** rebases the whole stack onto another branch.
- **Delete Stack** removes the stack but keeps its branches, commits and merge requests.

### Diffs

- **Switch to a diff:** hover over the diff and click the switch icon, or tick its checkbox.
- **Open the merge request:** hover over the diff and click the link icon.
- **Reorder:** drag a diff onto another diff of the same stack.

Right-click a diff:

- **Rename Diff...** changes the name in the stack metadata. Commits stay as they are.
- **Split Diff Before...** moves the first commits into a new diff before this one.
- **Split Diff After...** moves the last commits into a new diff after this one.
- **Delete Diff** removes the diff **and its commits**, and deletes its local branch. The remote branch and merge request are kept.

### Commits

- **Reorder or combine:** drag a commit onto another commit, then choose **Move before**, **Move after**, **Fixup** (keeps the target's message) or **Squash** (combines both messages).
- **Move to another diff:** drag a commit onto the diff. It goes to the end of an earlier diff, or to the start of a later one. If a diff loses its only commit, it is removed from the stack after you confirm.

Right-click a commit:

- **Change Commit Message...** edits the subject line.
- **Split Commit...** splits the commit by files. Uncheck the files to move, then enter a message for the new commit, which is placed right after the original.
- **Copy Commit ID** copies the full ID.
- **Delete Commit** removes the commit and its changes.

### Files

- **Click** a file to open it.
- **Double-click** a file to see what the commit changed in it.

## Rewriting history

Most of the actions above rewrite local commits with `git rebase`.

**Conflicts.** When an action on commits hits a conflict, the rebase pauses. Resolve the conflicts, stage the files and click **Continue Rebase** in the toolbar, or click **Abort Rebase** to go back to the previous state. Changing the base branch, deleting a diff and reordering diffs do not pause: on a conflict they are cancelled and the stack stays as it was.

**Remote branches.** These two actions update branches that already exist on the remote with `git push --force-with-lease`:

- **Split Diff After...**
- Moving a commit to another diff by dropping it on the diff

After any other action that rewrites commits, click **Sync Stack** to update the remote branches and merge requests.

## Limitations

- Only the first folder of a multi-root workspace is used.
- Changes to binary files, such as images, are not displayed properly.

## Troubleshooting

The output of every `glab` command is in the **Glab Stack** channel of the Output panel.

## Development

```sh
npm install
npm run watch
```

Press `F5` in VS Code to start a second window with the extension loaded.

## License

[MIT](LICENSE)
