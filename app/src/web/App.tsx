import { useEffect, useState } from "react";

type Health = "確認中" | "接続できた" | "接続できない";

export function App() {
  const [health, setHealth] = useState<Health>("確認中");

  useEffect(() => {
    fetch("/api/health")
      .then((res) => setHealth(res.ok ? "接続できた" : "接続できない"))
      .catch(() => setHealth("接続できない"));
  }, []);

  return (
    <main className="page">
      <h1>ふくログ</h1>
      <p>サーバー: {health}</p>
    </main>
  );
}
