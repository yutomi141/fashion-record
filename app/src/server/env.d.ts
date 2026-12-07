import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

// wrangler.jsonc に書かない設定の型。値は Cloudflare のシークレットか、ローカルの .dev.vars で渡す。
// AUTH_MODE（"dev" のとき localhost に限って本人確認を省く）は、wrangler types が .dev.vars から型を作る。
// 自動生成の Env は 2 か所（グローバルと Cloudflare 名前空間）にあるので、両方に同じ項目を足す
declare global {
  interface Env {
    // OAuth のライブラリが、リクエストごとに差し込む補助関数
    OAUTH_PROVIDER: OAuthHelpers;
    // Cloudflare Access の設定。本番では必須
    ACCESS_TEAM_DOMAIN?: string;
    ACCESS_AUD?: string;
    // 設定した場合、このメールアドレスでログインした人だけを本人とみなす
    OWNER_EMAIL?: string;
    // 公開しているアドレス（例: https://fukulog.example.workers.dev）。未設定ならリクエストのアドレスを使う
    PUBLIC_ORIGIN?: string;
    // 未整理の画像の短時間 URL（/shared/images/*）の署名の鍵。32 文字以上。未設定なら URL を発行しない
    IMAGE_URL_SECRET?: string;
  }
  namespace Cloudflare {
    interface Env {
      OAUTH_PROVIDER: OAuthHelpers;
      ACCESS_TEAM_DOMAIN?: string;
      ACCESS_AUD?: string;
      OWNER_EMAIL?: string;
      PUBLIC_ORIGIN?: string;
      IMAGE_URL_SECRET?: string;
    }
  }
}
