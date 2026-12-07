import { type FormEvent, useState } from "react";
import { LIMITS } from "../../shared/domain";
import { StatusMessage } from "../components/parts";
import { api } from "../lib/api";
import { useLoad } from "../lib/hooks";
import { BackupSection } from "./BackupSection";

const COPIED_MS = 1600;
const day = (iso: string) => iso.slice(0, 10);

function CopyBox({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), COPIED_MS);
    } catch {
      // コピーできない端末では、表示されている文字を選んでコピーしてもらう
      setCopied(false);
    }
  }
  return (
    <div className="copy-box">
      <code>{text}</code>
      <button type="button" className="btn small" onClick={copy} aria-label={`${label}をコピー`}>
        {copied ? "コピーした" : "コピー"}
      </button>
    </div>
  );
}

export function Settings() {
  const { data, error, loading, reload } = useLoad(() => api.connections(), "connections");
  const [name, setName] = useState("");
  const [newKey, setNewKey] = useState<{ name: string; key: string } | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  // 連打で二重に送らないよう、処理中は次の操作を受け付けない
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      await action();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "処理できなかった");
    } finally {
      setBusy(false);
      reload();
    }
  }

  function issue(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) return setMessage("キーの名前を入れる（例：Muse）");
    void run(async () => {
      const created = await api.createKey(name.trim());
      setNewKey({ name: created.name, key: created.key });
      setName("");
    });
  }

  return (
    <>
      <header className="page-head">
        <h1>設定</h1>
      </header>
      <StatusMessage loading={loading && !data} error={error} onRetry={reload} />
      {data ? (
        <>
          <section className="section">
            <h2>AI から接続するアドレス</h2>
            <p>Claude や Muse に、このアドレスを MCP サーバーとして登録する。</p>
            <CopyBox text={data.mcpUrl} label="アドレス" />
          </section>

          <section className="section">
            <h2>API キー</h2>
            <p>Muse のように、キーで接続する AI に渡す。キーは発行したときに 1 回だけ表示される。</p>
            {newKey ? (
              <div className="new-key" role="status">
                <p>「{newKey.name}」のキー。この画面を離れると、もう表示できない。</p>
                <CopyBox text={newKey.key} label="キー" />
              </div>
            ) : null}
            {data.keys.map((key) => (
              <div className={`row ${key.revokedAt ? "revoked" : ""}`} key={key.id}>
                <div>
                  <div className="row-name">{key.name}</div>
                  <div className="row-sub">{key.revokedAt ? `${day(key.revokedAt)} に失効` : `${day(key.createdAt)} に発行`}</div>
                </div>
                {key.revokedAt ? null : (
                  <button type="button" className="btn small danger" disabled={busy} onClick={() => run(() => api.revokeKey(key.id).then(() => undefined))}>
                    失効させる
                  </button>
                )}
              </div>
            ))}
            <form className="inline-form" onSubmit={issue}>
              <input type="text" value={name} maxLength={LIMITS.name} placeholder="キーの名前（例：Muse）" aria-label="キーの名前" onChange={(e) => setName(e.target.value)} />
              <button type="submit" className="btn small primary" disabled={busy}>
                発行
              </button>
            </form>
          </section>

          <section className="section">
            <h2>接続中の AI</h2>
            <p>認可画面で「許可する」を押した AI。解除すると、その AI は接続し直すまで使えなくなる。</p>
            {data.grants.length === 0 ? <p>まだ無い</p> : null}
            {data.grants.map((grant) => (
              <div className="row" key={grant.id}>
                <div>
                  <div className="row-name">{grant.name}</div>
                  <div className="row-sub">
                    {day(grant.createdAt)} に許可{grant.redirectUri ? `・${new URL(grant.redirectUri).hostname}` : ""}
                  </div>
                </div>
                <button type="button" className="btn small danger" disabled={busy} onClick={() => run(() => api.revokeGrant(grant.id).then(() => undefined))}>
                  解除
                </button>
              </div>
            ))}
          </section>
          <p className="error page-error" role="alert">
            {message}
          </p>
        </>
      ) : null}
      <BackupSection />
    </>
  );
}
