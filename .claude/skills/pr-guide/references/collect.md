# PR の情報を集める

`<owner>` `<repo>` `<number>` は PR の URL の値で埋める。`gh api` の `{owner}/{repo}` はカレントディレクトリのリポジトリに置き換わり、別の PR を読んでしまうことがある。

```bash
gh pr view <url> --json title,body,author,state,isDraft,baseRefName,headRefName,changedFiles,additions,deletions,baseRefOid,headRefOid,closingIssuesReferences,labels,comments,reviews
gh pr diff <url>
gh api 'repos/<owner>/<repo>/pulls/<number>/files' --paginate      # ファイルごとの行数
gh api 'repos/<owner>/<repo>/pulls/<number>/comments' --paginate   # 行に付いたレビューコメント
gh api 'repos/<owner>/<repo>/compare/<baseRefOid>...<headRefOid>' --jq .merge_base_commit.sha   # 変更前の commit
```

- **大きな差分**: `gh pr diff <url> --name-only` で全体像を掴み、全差分を取ってからファイル単位で絞る。`gh pr diff --exclude` は、除外対象外のファイルまで出力から消えることがあるので使わない
- **背景の資料**: PR 本文から参照されている資料を、Jira のチケットキーだけの参照も含めて辿る。「なぜ変えるのか」「どういう仕様か」の根拠が得られるまで読む。チケットから参照された設計 doc は、この PR に関わる節だけでよい。先行 PR・先行チケットは「何が変わり、何が残ったか」がわかるまで読む
- **レビューでの議論**: 決着した設計判断と、見送られた指摘を拾う。判断してほしい点の材料になる
- **周辺コード**: 差分だけで意味が取れない箇所は、変更前を merge-base、変更後を `headRefOid` に固定して読む。`baseRefOid` は base ブランチの先端で、この PR に無関係な変更を含むことがある。ローカルのチェックアウトも別の commit を指していることがある
  - ローカルにリポジトリがあれば `git show <oid>:<path>`（commit がなければ `git fetch origin <oid>`）
  - なければ `gh api 'repos/<owner>/<repo>/contents/<path>?ref=<oid>' -H 'Accept: application/vnd.github.raw'`
- **行数**: 追加と削除の合計を、実装・テスト・生成物に分けてスクリプトで集計し、総計が `additions` + `deletions` と一致するか確かめる。`gh pr view --json files` は 100 ファイルで切れるので使わない。自動生成のモックや、ほかの定義から書き出した API スキーマの写しも生成物に数える。生成物かどうかは、リポジトリの生成スクリプトや CLAUDE.md で確かめる

読み手はこのページを信じてレビューする。仕様・挙動は読んだものを根拠に書き、推測は推測だとわかるように書く。
