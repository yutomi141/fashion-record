import { useRef, useState } from "react";
import { BACKUP_COUNT_LABEL, type BackupCounts, RESTORE_CONFIRM_WORD, type RestoreCheckResponse, type RestoreResponse, backupFileName } from "../../shared/backup";
import { api, fetchImageBlob } from "../lib/api";
import { CancelledError, type ParsedBackup, buildBackupTar, parseBackupFile, throwIfCancelled } from "../lib/backupFile";
import { StatusMessage } from "../components/parts";
import { notifyDataChanged, useBusy, useLoad } from "../lib/hooks";

const MB = 1024 * 1024;
// ダウンロード用の一時的な URL を、保存が始まるまで残しておく時間
const REVOKE_MS = 60_000;

const sizeText = (bytes: number) => (bytes >= MB ? `${(bytes / MB).toFixed(1)}MB` : `${Math.max(1, Math.round(bytes / 1024))}KB`);
const countsText = (counts: BackupCounts) =>
  (Object.keys(BACKUP_COUNT_LABEL) as (keyof BackupCounts)[]).map((key) => `${BACKUP_COUNT_LABEL[key]} ${counts[key]}`).join("・");
const errorOf = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

// 端末に保存する。iPhone では保存先を選ぶ画面か、ファイルの表示が開く
function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_MS);
}

function ProgressLine({ label, done, total }: { label: string; done: number; total: number }) {
  return (
    <div className="progress-line" role="status">
      <span>
        {label} {done} / {total} 枚
      </span>
      <progress max={Math.max(total, 1)} value={total === 0 ? 1 : done} />
    </div>
  );
}

// ── 書き出し ──
type ExportState = { phase: "idle" } | { phase: "running"; done: number; total: number } | { phase: "done"; file: File };

function ExportPart() {
  const [state, setState] = useState<ExportState>({ phase: "idle" });
  const [error, setError] = useState("");
  const abortRef = useRef<AbortController | null>(null);

  async function start() {
    if (abortRef.current) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setError("");
    setState({ phase: "running", done: 0, total: 0 });
    try {
      const now = new Date();
      const data = await api.backupData(controller.signal);
      throwIfCancelled(controller.signal);
      const blob = await buildBackupTar(data, (key) => fetchImageBlob(key, controller.signal), {
        signal: controller.signal,
        now,
        onProgress: ({ done, total }) => setState({ phase: "running", done, total }),
      });
      const file = new File([blob], backupFileName(now), { type: "application/x-tar" });
      setState({ phase: "done", file });
      if (data.missingImages.length > 0) {
        setError(`${data.missingImages.length} 枚の画像が保存先に見つからなかったため、ファイルに含めていない`);
      }
      saveBlob(file, file.name);
    } catch (e) {
      setState({ phase: "idle" });
      setError(controller.signal.aborted || e instanceof CancelledError ? "書き出しを途中でやめた" : errorOf(e, "書き出せなかった"));
    } finally {
      abortRef.current = null;
    }
  }

  async function share(file: File) {
    try {
      await navigator.share({ files: [file] });
    } catch (e) {
      // 共有の画面を閉じただけのときは何も出さない
      if (!(e instanceof DOMException && e.name === "AbortError")) setError("共有できなかった。「もう一度保存する」を試す");
    }
  }

  const canShare = state.phase === "done" && typeof navigator.canShare === "function" && navigator.canShare({ files: [state.file] });

  return (
    <section className="section">
      <h2>書き出し</h2>
      <p>コーデ・アイテム・未整理・登録案・着た写真と、それらの画像を 1 つのファイル（.tar）にまとめて、この端末に保存する。API キーは含めない（復元した後に発行し直す）。</p>
      {state.phase === "running" ? (
        <>
          <ProgressLine label="画像を集めている" done={state.done} total={state.total} />
          <div className="actions">
            <button type="button" className="btn" onClick={() => abortRef.current?.abort()}>
              やめる
            </button>
          </div>
        </>
      ) : (
        <div className="actions">
          <button type="button" className="btn primary" onClick={start}>
            書き出す
          </button>
        </div>
      )}
      {state.phase === "done" ? (
        <div className="backup-result" role="status">
          <p>
            {state.file.name}（{sizeText(state.file.size)}）を作った。保存の画面が開かなければ、下のボタンで保存する。
          </p>
          <div className="actions">
            <button type="button" className="btn small" onClick={() => saveBlob(state.file, state.file.name)}>
              もう一度保存する
            </button>
            {canShare ? (
              <button type="button" className="btn small" onClick={() => share(state.file)}>
                共有して保存する
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      <p className="error" role="alert">
        {error}
      </p>
    </section>
  );
}

// ── 復元 ──
type RestoreState =
  | { phase: "idle" }
  | { phase: "reading" }
  | { phase: "ready"; fileName: string; parsed: ParsedBackup; check: RestoreCheckResponse; confirming: boolean }
  | { phase: "running"; stage: "images" | "data"; done: number; total: number }
  | { phase: "done"; result: RestoreResponse };

function RestorePart() {
  const [state, setState] = useState<RestoreState>({ phase: "idle" });
  const [word, setWord] = useState("");
  const [error, setError] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  const busyRef = useRef(false);

  async function choose(file: File | null) {
    if (!file || busyRef.current) return;
    busyRef.current = true;
    setError("");
    setWord("");
    setState({ phase: "reading" });
    try {
      const parsed = await parseBackupFile(file);
      // 行の中身はサーバーが検証する。ここでは何も書き換えない
      const check = await api.restoreCheck(parsed.data);
      setState({ phase: "ready", fileName: file.name, parsed, check, confirming: false });
    } catch (e) {
      setState({ phase: "idle" });
      setError(errorOf(e, "ファイルを読み取れなかった"));
    } finally {
      busyRef.current = false;
    }
  }

  async function run(ready: Extract<RestoreState, { phase: "ready" }>, confirm: string | null) {
    if (busyRef.current) return;
    busyRef.current = true;
    const controller = new AbortController();
    abortRef.current = controller;
    setError("");
    // すでに同じ大きさで保存先にある画像は送り直さない（やり直しのときに速く終わる）
    const present = new Set(ready.check.present);
    const pending = [...ready.parsed.images].filter(([key]) => !present.has(key));
    const total = ready.parsed.images.size;
    let done = total - pending.length;
    setState({ phase: "running", stage: "images", done, total });
    try {
      for (const [key, image] of pending) {
        throwIfCancelled(controller.signal);
        await api.restoreImage(key, image, controller.signal);
        done++;
        setState({ phase: "running", stage: "images", done, total });
      }
      throwIfCancelled(controller.signal);
      // ここから先はやめられない（行の入れ替えは 1 回で終わる）
      abortRef.current = null;
      setState({ phase: "running", stage: "data", done, total });
      const result = await api.restore(ready.parsed.data, confirm);
      setState({ phase: "done", result });
      notifyDataChanged();
    } catch (e) {
      setState({ ...ready, confirming: false });
      setWord("");
      setError(
        controller.signal.aborted || e instanceof CancelledError
          ? "復元を途中でやめた。今のデータは変えていない"
          : `${errorOf(e, "復元できなかった")}（今のデータは変えていない。同じファイルで、もう一度復元できる）`,
      );
    } finally {
      abortRef.current = null;
      busyRef.current = false;
    }
  }

  const reset = () => {
    setState({ phase: "idle" });
    setWord("");
    setError("");
  };

  return (
    <section className="section">
      <h2>復元</h2>
      <p>書き出したファイルから、データと画像を戻す。データが空のときは、そのまま復元できる。</p>

      {state.phase === "idle" || state.phase === "reading" || state.phase === "done" ? (
        <div className="file-row backup-pick">
          <label className={`file-pick ${state.phase === "reading" ? "disabled" : ""}`}>
            {state.phase === "reading" ? "ファイルを読み取っている" : "ファイルを選ぶ"}
            <input
              type="file"
              disabled={state.phase === "reading"}
              onChange={(e) => {
                void choose(e.target.files?.[0] ?? null);
                e.target.value = "";
              }}
            />
          </label>
        </div>
      ) : null}

      {state.phase === "ready" ? (
        <div className="backup-result">
          <p className="row-name">{state.fileName}</p>
          <p>
            {state.parsed.data.exportedAt.slice(0, 10)} に書き出したファイル。{countsText(state.check.incoming)}
          </p>
          {state.check.empty ? (
            <div className="actions">
              <button type="button" className="btn primary" onClick={() => run(state, null)}>
                復元する
              </button>
              <button type="button" className="btn" onClick={reset}>
                やめる
              </button>
            </div>
          ) : (
            <div className="danger-zone">
              <h3>今のデータを消して置き換える</h3>
              <p>
                今のデータ（{countsText(state.check.counts)}）と画像を<b>すべて消して</b>、このファイルの内容に置き換える。消したデータは戻せない。API キーと AI の接続は残る。
              </p>
              {state.confirming ? (
                <form
                  className="confirm-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (word.trim() === RESTORE_CONFIRM_WORD) void run(state, RESTORE_CONFIRM_WORD);
                  }}
                >
                  <label className="field">
                    <span>確かめるため「{RESTORE_CONFIRM_WORD}」と入力する</span>
                    <input type="text" value={word} autoComplete="off" onChange={(e) => setWord(e.target.value)} />
                  </label>
                  <div className="actions">
                    <button type="submit" className="btn danger-solid" disabled={word.trim() !== RESTORE_CONFIRM_WORD}>
                      すべて消して置き換える
                    </button>
                    <button type="button" className="btn" onClick={reset}>
                      やめる
                    </button>
                  </div>
                </form>
              ) : (
                <div className="actions">
                  <button type="button" className="btn danger" onClick={() => setState({ ...state, confirming: true })}>
                    置き換えて復元する
                  </button>
                  <button type="button" className="btn" onClick={reset}>
                    やめる
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      ) : null}

      {state.phase === "running" ? (
        <>
          {state.stage === "images" ? (
            <ProgressLine label="画像を送っている" done={state.done} total={state.total} />
          ) : (
            <p className="progress-line" role="status">
              データを書き込んでいる
            </p>
          )}
          {state.stage === "images" ? (
            <div className="actions">
              <button type="button" className="btn" onClick={() => abortRef.current?.abort()}>
                やめる
              </button>
            </div>
          ) : null}
        </>
      ) : null}

      {state.phase === "done" ? (
        <p className="backup-result" role="status">
          復元した。{countsText(state.result.counts)}
        </p>
      ) : null}

      <p className="error" role="alert">
        {error}
      </p>
    </section>
  );
}

// ── 毎日の自動バックアップ ──
// サーバーが毎日 3 時（日本時間）に控えを取る。ここでは残っている日付を出し、選んだ日の状態に戻せる。
// 今のデータはすべて置き換わるので、ファイルからの復元と同じ確認の言葉を求める
function AutoBackupPart() {
  const loaded = useLoad(() => api.autoBackups(), "auto-backups");
  const [date, setDate] = useState("");
  const [word, setWord] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<RestoreResponse | null>(null);
  const { busy, error, run } = useBusy();
  const dates = loaded.data?.dates ?? [];
  const chosen = date || dates[0] || "";

  const restore = () =>
    run(async () => {
      const done = await api.restoreAutoBackup(chosen, RESTORE_CONFIRM_WORD);
      setResult(done);
      setConfirming(false);
      setWord("");
      notifyDataChanged();
    }, "戻せなかった（今のデータは変えていない）");

  return (
    <section className="section">
      <h2>毎日の自動バックアップ</h2>
      {loaded.data ? (
        dates.length > 0 ? (
          <>
            <p>
              毎日 3 時に、データと画像の控えをサーバーに取っている。最後は {dates[0]}。{loaded.data.keepDays} 日分を残す。
            </p>
            <div className="danger-zone">
              <h3>選んだ日の状態に戻す</h3>
              <label className="field">
                <span>戻す日</span>
                <select value={chosen} disabled={busy} onChange={(e) => setDate(e.target.value)}>
                  {dates.map((d) => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                </select>
              </label>
              <p>
                今のデータと画像を<b>すべて消して</b>、{chosen} の控えの状態に置き換える。それより後に足したものは消える。API キーと AI の接続は残る。
              </p>
              {confirming ? (
                <form
                  className="confirm-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (word.trim() === RESTORE_CONFIRM_WORD) void restore();
                  }}
                >
                  <label className="field">
                    <span>確かめるため「{RESTORE_CONFIRM_WORD}」と入力する</span>
                    <input type="text" value={word} autoComplete="off" onChange={(e) => setWord(e.target.value)} />
                  </label>
                  <div className="actions">
                    <button type="submit" className="btn danger-solid" disabled={busy || word.trim() !== RESTORE_CONFIRM_WORD}>
                      {busy ? "戻している" : "すべて消して置き換える"}
                    </button>
                    <button type="button" className="btn" disabled={busy} onClick={() => setConfirming(false)}>
                      やめる
                    </button>
                  </div>
                </form>
              ) : (
                <div className="actions">
                  <button type="button" className="btn danger" onClick={() => setConfirming(true)}>
                    この日の状態に戻す
                  </button>
                </div>
              )}
            </div>
          </>
        ) : (
          <p>毎日 3 時に、データと画像の控えをサーバーに取る。まだ 1 回も取っていない。</p>
        )
      ) : (
        <StatusMessage loading={loaded.loading} error={loaded.error} onRetry={loaded.reload} />
      )}
      {result ? (
        <p className="backup-result" role="status">
          戻した。{countsText(result.counts)}
        </p>
      ) : null}
      <p className="error" role="alert">
        {error}
      </p>
    </section>
  );
}

export function BackupSection() {
  return (
    <>
      <ExportPart />
      <RestorePart />
      <AutoBackupPart />
    </>
  );
}
