# ターミナルで受けた回答を記録する

ターミナルでの回答も受け付ける。ページの決定ログが実際の経緯と食い違わないよう、回答をサーバに POST してから、`SKILL.md` の手順 3 の続きに進む。

```bash
curl -s -X POST -H 'content-type: application/json' \
  -d '{"round":"r03","answers":{"Q7":{"choice":"option","option":"即時失効"},"Q8":{"choice":"other","note":"…"}}}' \
  http://127.0.0.1:<port>/api/answer
```

- 回答ファイルは必ずサーバに書かせる。書き手がサーバだけだから、ブラウザからの同時送信を弾ける。
- `answers` の形は `answers/rNN.json` と同じ。前提への指摘は `"premiseNote": "…"` として `answers` と並べて送る（指摘があれば `answers` は空でもよい）。
- `{"ok":true}` 以外が返ったら、ブラウザから先に送信された可能性がある。`answers/rNN.json` を読み、どちらの回答を採るかをユーザに確かめる。
- POST すると、そのラウンドの待機コマンドも終わって通知が来る。処理済みなので無視してよい。
