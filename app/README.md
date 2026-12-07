# ふくログ（app）

要件は `../docs/要件定義書.md`、作る順番は `../docs/実装手順.md`。

## 手元で動かす

```bash
npm install
npm run db:migrate:local   # ローカルの D1 にテーブルを作る（最初の 1 回と、migrations/ を足したとき）
npm run dev                # http://localhost:5273
```

```bash
npm test                   # サーバーのテスト（ローカルの D1 と R2 を使う）
npm run typecheck
```

D1 と R2 は、どちらもローカルの再現（`.wrangler/state/`）を使う。

## Cloudflare に接続するコマンドを実行しない

wrangler のログイン先は、このアプリのアカウントとは限らない。`wrangler deploy`、`wrangler d1 create`、`--remote` つきのコマンドは、`../docs/実装手順.md` の「Cloudflare に接続するときの決まり」の手順を踏むまで実行しない。
