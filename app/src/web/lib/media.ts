import { useEffect, useState } from "react";

// 広い画面（PC）とみなす幅。styles.css の @media (min-width: 900px) と合わせる
export const WIDE_QUERY = "(min-width: 900px)";

// メディアクエリが合っているか。画面の幅が変わったら描き直す
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => typeof window !== "undefined" && window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const onChange = () => setMatches(list.matches);
    onChange();
    list.addEventListener("change", onChange);
    return () => list.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}
