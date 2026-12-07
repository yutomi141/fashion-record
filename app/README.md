# ふくログ（app）

## 手元で動かす

```bash
npm install
cp .dev.vars.example .dev.vars   # ローカルだけの設定
npm run db:migrate:local         # ローカルの D1 にテーブルを作る（最初の 1 回と、migrations/ を足したとき）
npm run dev                      # http://localhost:5273
```

```bash
npm test                         # サーバーのテスト（ローカルの D1 と R2 を使う）
npm run typecheck
```

D1 と R2 は、どちらもローカルの再現（`.wrangler/state/`）を使う。

## デプロイ

デプロイ先のアカウントは `wrangler.jsonc` の `account_id` で固定している。`wrangler login` のアカウントは使わず、デプロイ先のアカウントで発行した API トークンを環境変数で渡す。トークンはリポジトリの外のファイルに置く。

```bash
set -a && . /path/to/cloudflare.env && set +a        # CLOUDFLARE_API_TOKEN と CLOUDFLARE_ACCOUNT_ID を書いたファイル
npx wrangler whoami                                   # デプロイ先のアカウントであることを確かめる
npx wrangler d1 migrations apply fukulog --remote     # migrations/ を足したときだけ
npm run build && npx wrangler deploy
```

本番の秘密（Cloudflare Access の設定、本人のメールアドレス、画像 URL の署名の鍵）は `wrangler secret` で Cloudflare 側にだけ置く。
