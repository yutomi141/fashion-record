# ふくログ

インスタで見つけたコーデと、その服を季節ごとに記録する個人用の Web アプリ（iPhone のホーム画面に置く PWA）。
「このコーデのうち、手持ちの服で何点そろっているか」を一覧で見られる。スクショの整理は、MCP でつないだ AI（Claude や ChatGPT など）に任せる。

<p>
  <img src="screenshots/home.png" width="260" alt="季節ごとのコーデの一覧。服を並べた絵と、そろった数の目盛り">
  <img src="screenshots/look.png" width="260" alt="コーデの詳細。アイテムごとに所有か気になるかを出す">
  <img src="screenshots/compose.png" width="260" alt="自分で組む。登録済みのアイテムを選んでコーデを作る">
</p>

画面の画像は、写真の無い架空のデータで撮ったもの。写真の無いアイテムは、種類ごとの影絵で並ぶ。

## できること

- **季節ごとのコーデの一覧**: 春・夏・秋・冬で切り替え、「フルセット（全部持っている）／あと 1 点／すべて」とタグで絞り込む。「あと 1 点」のコーデには足りない服を出す。季節をまたいで探せる
- **そろい具合**: コーデの枠ごとに、お手本の服・代わりに着る手持ちの服（代用）・「手持ちのどれか」を記録し、そろった数を目盛りで出す
- **服を並べた絵**: 写真の無いコーデ（自分で組んだもの）は、登録した服の画像を着たときの位置に並べた絵を表紙にする
- **着た記録**: 「今日着た」で記録し、コーデとアイテムごとに着た回数と最後に着た日を出す。着方やサイズ感のメモも残せる
- **3 つの登録の経路**: スクショから／登録済みの服を選んで自分で組む／アイテムを 1 点だけ
- **AI による整理**: スクショを「未整理」に入れておき、AI に片付けを頼むと、ブランド・商品名を読み取り、商品を調べて商品写真を付けた登録案を作る。登録は本人が内容を確かめてから行う。AI はタグ付け・着た日の記録・重複の指摘・手持ちの服での代用の候補もできる（代用にするかは本人が決める）
- **書き出しと復元**: データと画像をまとめて書き出し、戻せる。毎日 3 時に R2 へ自動でバックアップを取る

## 構成

| 層 | 使っているもの |
|---|---|
| 画面 | React 19、Vite、PWA |
| サーバー | Cloudflare Workers、Hono |
| データ | D1（SQLite）、R2（画像とバックアップ）、KV（OAuth の登録） |
| ログイン | Cloudflare Access（アプリ）、OAuth と API キー（AI 向けの MCP） |
| AI 向け | MCP（Streamable HTTP）。未整理と登録案（`list_inbox`・`get_inbox_image`・`save_drafts`・`get_drafts`・`suggest_discard_inbox`）、画像（`import_product_image`・`replace_item_image`）、検索・タグ・表紙・代用の候補（`search_items`・`search_looks`・`set_look_tags`・`update_look_cover`・`suggest_substitute`）、着た記録（`log_wear`・`search_wears`）、変化の記録（`list_activity`） |
| テスト | Vitest（`@cloudflare/vitest-pool-workers` で、ローカルの D1 と R2 を使う） |

AI には、削除・所有の切り替え・登録案の確定を公開していない。未整理の破棄も、AI はすすめるだけで、破棄は本人が行う。

## フォルダ

```
app/           アプリ本体（画面・サーバー・テスト・データベースの移行）
screenshots/   この README の画像
```

## 手元で動かす

```bash
cd app
npm install
npm run db:migrate:local
npm run dev        # http://localhost:5273
npm test
```

デプロイの手順は [app/README.md](app/README.md) にある。

## 注意

一人で使うためのアプリで、本番は Cloudflare Access で本人だけが開ける。動かすには、自分の Cloudflare アカウントで D1・R2・KV を作り、`app/wrangler.jsonc` の ID とアカウント ID を置き換える。
