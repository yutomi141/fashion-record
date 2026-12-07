# ふくログ（app）

要件は `../docs/要件定義書.md`、作る順番は `../docs/実装手順.md`。

## 手元で動かす

```bash
npm install
npm run db:migrate:local   # ローカルの D1 にテーブルを作る（最初の 1 回と、migrations/ を足したとき）
npm run db:seed:local      # 試作のデータ（コーデ 8 件・アイテム 27 件）を入れる。2 回流しても重複しない
npm run dev                # http://localhost:5273
```

```bash
npm test                   # サーバーのテスト（ローカルの D1 と R2 を使う）
npm run typecheck
```

D1 と R2 は、どちらもローカルの再現（`.wrangler/state/`）を使う。

試作の画像（`prototype/img/`）は他人の投稿のスクショなので、リポジトリに入れていない（`.gitignore`）。`npm run db:seed-images:local` は、手元にその画像があるときだけ使える。試作のデータのアカウント名は架空の名前（`sample_style_a` など）に置き換えてある。

## デプロイ

公開先は個人の Cloudflare アカウント（`wrangler.jsonc` の `account_id`）。`wrangler login` のアカウントとは別なので、個人アカウントの API トークンを読み込んでから実行する。トークンはリポジトリの外のファイルに置く。

```bash
set -a && . /path/to/cloudflare.env && set +a        # リポジトリの外に置いた、トークンを書いたファイル
npx wrangler whoami                                   # 個人アカウントであることを確かめる
npx wrangler d1 migrations apply fukulog --remote     # migrations/ を足したときだけ
npm run build && npx wrangler deploy
```

トークンを読み込まずに `wrangler deploy` や `--remote` つきのコマンドを実行しない。手順と経緯は `../docs/実装手順.md` の「Cloudflare に接続するときの決まり」と第 2 段にある。
