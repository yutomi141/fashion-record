// 言葉で探す小さな入力欄。右の × で空にする。
// コーデの一覧（サーバーで探す）と、アイテムの一覧・選ぶ画面（画面の中で絞り込む）で共通に使う
export function SearchBox({
  value,
  onChange,
  label,
  placeholder,
  maxLength,
  className = "",
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  placeholder: string;
  maxLength?: number;
  className?: string;
}) {
  return (
    <div className={`search-box ${value ? "filled" : ""} ${className}`} role="search">
      <input
        type="search"
        enterKeyHint="search"
        value={value}
        maxLength={maxLength}
        placeholder={placeholder}
        aria-label={label}
        autoCapitalize="none"
        autoComplete="off"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          // Enter でフォームを送らず、キーボードを閉じる（日本語の変換の確定は除く）
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
      />
      {value ? (
        <button type="button" className="search-clear" aria-label="検索の言葉を消す" onClick={() => onChange("")}>
          ×
        </button>
      ) : null}
    </div>
  );
}
