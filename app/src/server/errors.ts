// API が利用者に返すエラー。status と、画面にそのまま出せる日本語の文を持つ
export class AppError extends Error {
  constructor(
    public readonly status: 400 | 403 | 404 | 409 | 413 | 415 | 502,
    message: string,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const notFound = (what: string) => new AppError(404, `${what}が見つからない`);
